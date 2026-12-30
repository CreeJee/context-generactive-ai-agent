import { ConfigProvider, Deferred, Effect, Fiber, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect } from "vite-plus/test";
import { Attachments } from "../src/attachments/attachments.ts";
import { ImageGenerationSettings } from "../src/settings/image-generation-settings.ts";
import {
  ImageApprovalRequired,
  ImageGeneration,
  type ImageGenerationRequest,
} from "../src/providers/image-generation.ts";
import { tinyPng } from "./support/images.ts";
import { testAgent } from "./support/test-env.ts";

const chatGpt = {
  conversationModel: { provider: "openai", model: "gpt-6-astra" },
  prompt: "a small blue bird",
  approved: true,
} satisfies ImageGenerationRequest;
const claude = {
  ...chatGpt,
  conversationModel: { provider: "anthropic", model: "claude-opus-5-6" },
} satisfies ImageGenerationRequest;

const withKey = { OPENAI_API_KEY: "sk-test" };
const imageAnswer = (bytes: Uint8Array) =>
  Response.json({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] });

/** OpenAI's Images API at the fetch boundary, and image generation that reaches it. */
const fakeOpenAI = (answer: (request: Request) => Promise<Response>) => {
  const received: Request[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    received.push(request);
    return answer(request);
  };
  const generate = (request: ImageGenerationRequest, config: Record<string, string> = withKey) =>
    Effect.flatMap(ImageGeneration, (images) => images.generate(request)).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(config)),
    );
  return { generate, received };
};

testAgent()(function (it) {
  it.effect("says what stands in the way, and asks OpenAI for nothing until nothing does", () =>
    Effect.gen(function* () {
      const settings = yield* ImageGenerationSettings;
      const { generate, received } = fakeOpenAI(() => Promise.resolve(imageAnswer(tinyPng)));
      const refusal = (request: ImageGenerationRequest, config?: Record<string, string>) =>
        Effect.flip(generate(request, config));

      yield* settings.setEnabled(false);
      expect(yield* refusal({ ...chatGpt, approved: false })).toMatchObject({
        reason: "paid_execution",
      });
      expect(yield* refusal({ ...chatGpt, prompt: "  " })).toMatchObject({
        reason: "prompt_empty",
      });
      expect(yield* refusal(chatGpt, {})).toMatchObject({ reason: "context_denied" });

      yield* settings.setEnabled(true);
      expect(yield* refusal(chatGpt, {})).toMatchObject({ reason: "no_direct_route" });
      // What a key would not change is said first, and nothing is asked that a missing key wastes.
      expect(yield* refusal(claude, {})).toMatchObject({ reason: "consent_disabled" });
      const endpoint = { provider: "openai-compatible", model: "local" } as const;
      expect(yield* refusal({ ...chatGpt, conversationModel: endpoint }, {})).toMatchObject({
        reason: "endpoint_unsupported",
      });
      yield* settings.setClaudeConsent("ask");
      expect(yield* refusal(claude, {})).toMatchObject({ reason: "no_direct_route" });
      expect(received).toEqual([]);
    }),
  );

  it.effect("keeps the image OpenAI made", () =>
    Effect.gen(function* () {
      yield* (yield* ImageGenerationSettings).setEnabled(true);
      const { generate, received } = fakeOpenAI(() => Promise.resolve(imageAnswer(tinyPng)));

      const asset = yield* generate(chatGpt);

      expect(asset).toMatchObject({ provider: "openai", model: "gpt-image-2" });
      expect(yield* (yield* Attachments).get(asset.attachment.id)).toMatchObject({
        mimeType: "image/png",
        bytes: tinyPng.length,
      });
      const [request] = received;
      expect(request.url).toBe("https://api.openai.com/v1/images/generations");
      expect(request.headers.get("authorization")).toBe("Bearer sk-test");
      expect(yield* Effect.promise(() => request.json())).toEqual({
        model: "gpt-image-2",
        prompt: "a small blue bird",
        output_format: "png",
      });
    }),
  );

  it.effect("a Claude conversation's prompt goes to OpenAI only as the user allowed", () =>
    Effect.gen(function* () {
      const settings = yield* ImageGenerationSettings;
      yield* settings.setEnabled(true);
      yield* settings.setClaudeConsent("ask");
      const { generate, received } = fakeOpenAI(() => Promise.resolve(imageAnswer(tinyPng)));

      const asked = yield* Effect.flip(generate(claude)).pipe(
        Effect.filterOrFail(Schema.is(ImageApprovalRequired)),
      );
      expect(asked.reason).toBe("cross_provider");
      const approval = yield* Effect.fromNullishOr(asked.approval);
      const approved = { ...claude, runId: approval.runId, crossProviderApproval: approval };
      yield* generate(approved);
      expect(received).toHaveLength(1);

      // The approval holds for its own run and conversation model only.
      const reused = [
        { ...approved, runId: "another-run" },
        {
          ...approved,
          conversationModel: { ...claude.conversationModel, model: "claude-fable-5" },
        },
      ];
      yield* Effect.forEach(
        reused,
        (request) =>
          Effect.map(Effect.flip(generate(request)), (failure) =>
            expect(failure).toMatchObject({ reason: "cross_provider" }),
          ),
        { concurrency: 1 },
      );
      yield* settings.setClaudeConsent("disabled");
      expect(yield* Effect.flip(generate(approved))).toMatchObject({ reason: "consent_disabled" });
      expect(received).toHaveLength(1);

      yield* settings.setClaudeConsent("always");
      yield* generate(claude);
      expect(received).toHaveLength(2);
    }),
  );

  it.effect("fails when OpenAI refuses or answers with something other than an image", () =>
    Effect.gen(function* () {
      yield* (yield* ImageGenerationSettings).setEnabled(true);
      const answers = [
        () => new Response("quota", { status: 429 }),
        () => Response.json({ data: [] }),
        () => imageAnswer(Buffer.from("<svg/>")),
      ];
      yield* Effect.forEach(
        answers,
        (answer) =>
          Effect.map(
            Effect.flip(fakeOpenAI(() => Promise.resolve(answer())).generate(chatGpt)),
            (failure) => expect(failure).toMatchObject({ _tag: "ImageExecutionFailed" }),
          ),
        { concurrency: 1 },
      );
    }),
  );

  it.effect("a client that goes away stops the paid request", () =>
    Effect.gen(function* () {
      yield* (yield* ImageGenerationSettings).setEnabled(true);
      const arrived = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      const { generate } = fakeOpenAI((request) => {
        request.signal.addEventListener("abort", () => {
          Deferred.doneUnsafe(aborted, Effect.void);
        });
        Deferred.doneUnsafe(arrived, Effect.void);
        // An answer whose body never ends.
        return Promise.resolve(new Response(new ReadableStream()));
      });

      const running = yield* Effect.forkChild(generate(chatGpt));
      yield* Deferred.await(arrived);
      yield* Fiber.interrupt(running);
      yield* Deferred.await(aborted);
    }),
  );
});
