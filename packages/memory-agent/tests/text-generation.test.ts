import { it } from "@effect/vitest";
import { NodeCrypto } from "@effect/platform-node";
import { Array as Arr, Duration, Effect, Fiber, FileSystem, Layer, Queue } from "effect";
import type { LanguageModel } from "effect/ai";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import { GlobalSettings } from "../src/settings/global.ts";
import { EngineDataDirectory } from "../src/settings/storage-folder.ts";
import { TextGeneration } from "../src/text-generation/generate.ts";
import { ActiveProvider } from "../src/providers/active-provider.ts";
import { AuthConnectionState, type ProviderServices } from "../src/providers/contracts.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import {
  scriptedModel,
  scriptedSource,
  shownScriptedFailure,
  type ScriptedResponse,
} from "../src/testing/scripted-model.ts";
import { withTestPlatform } from "./support/platform.ts";

const selection = { provider: "openai", model: "test", reasoningEffort: "medium" } as const;

interface Setup {
  /** The model's responses, in order; one that never comes waits forever. */
  readonly responses: Arr.NonEmptyReadonlyArray<ScriptedResponse>;
  /** The engine has `selection` selected; otherwise no model. */
  readonly selected?: boolean;
  readonly signedIn?: boolean;
  readonly readsImages?: boolean;
}

/** The engine's one provider, listing `selection`'s model, whose model is `model`. */
const provider = (
  model: LanguageModel.LanguageModel,
  { selected = true, signedIn = true, readsImages = false }: Setup,
): ProviderServices => {
  const auth = signedIn
    ? AuthConnectionState["signed-in"]({ provider: "openai" })
    : AuthConnectionState["signed-out"]({ provider: "openai" });
  return {
    provider: "openai",
    auth: {
      provider: "openai",
      status: Effect.succeed(auth),
      connect: Effect.succeed(auth),
      cancel: Effect.succeed(auth),
      disconnect: Effect.succeed(auth),
    },
    models: {
      provider: "openai",
      list: Effect.succeed([
        {
          provider: "openai",
          id: selection.model,
          displayName: "Test",
          isDefault: true,
          defaultReasoningEffort: selection.reasoningEffort,
          supportedReasoningEfforts: [selection.reasoningEffort],
          capabilities: { inputModalities: ["text"], toolCalling: true, reasoning: true },
        },
      ]),
      selected: Effect.succeed(selected ? selection : null),
      acceptsImages: () => Effect.succeed(readsImages),
      cheapestEffort: Effect.succeed,
      select: () => Effect.succeed(selection),
    },
    runtime: {
      provider: "openai",
      model: () =>
        Effect.succeed({
          model,
          source: scriptedSource,
          shownFailure: shownScriptedFailure,
          promptCacheFor: Duration.hours(1),
        }),
      contextWindow: () => 0,
    },
  };
};

/** The service over a scripted model; `asked` takes each call as the model receives it. */
const generation = Effect.fnUntraced(function* (setup: Setup) {
  const fs = yield* FileSystem.FileSystem;
  const storage = yield* fs.makeTempDirectoryScoped({ prefix: "text-generation-" });
  const asked = yield* Queue.unbounded<number>();
  const scripted = yield* scriptedModel(({ index }) =>
    Queue.offer(asked, index).pipe(
      Effect.andThen(Effect.fromOption(Arr.get(setup.responses, index))),
      Effect.orDie,
    ),
  );
  const openai = provider(scripted.model, setup);
  const services = yield* Layer.build(
    TextGeneration.layer.pipe(
      Layer.provideMerge(ActiveProvider.layer),
      Layer.provideMerge(ProviderRegistry.layer([openai], [openai.runtime])),
      Layer.provideMerge(
        GlobalSettings.layer.pipe(Layer.provide(EngineDataDirectory.layer(storage))),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    ),
  );
  yield* Effect.provideContext(
    Effect.flatMap(GlobalSettings, (config) =>
      config.update({ provider: "openai", model: "test" }),
    ),
    services,
  );
  const { generate } = yield* Effect.provideContext(Effect.service(TextGeneration), services);
  return { generate, asked, invocations: scripted.invocations };
});

const schema = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

describe("text generation", () => {
  it.effect("answers the JSON the model writes, asked once with the schema and no tools", () =>
    Effect.gen(function* () {
      const { generate, invocations } = yield* generation({
        responses: [{ text: '```json\n{"title":"Fix the login"}\n```' }],
      });
      expect(yield* generate({ prompt: "Name this thread.", schema })).toEqual({
        title: "Fix the login",
      });
      const calls = yield* invocations;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.toolNames).toEqual([]);
      expect(calls[0]?.system.join("\n")).toContain('"required":["title"]');
      expect(calls[0]?.history).toMatchObject([{ role: "user", content: "Name this thread." }]);
    }).pipe(withTestPlatform),
  );

  it.effect("refuses an answer the schema does not take, and one that is not JSON", () =>
    Effect.gen(function* () {
      const { generate } = yield* generation({
        responses: [{ text: '{"name":"Fix the login"}' }, { text: "Fix the login" }],
      });
      const mismatch = yield* Effect.flip(generate({ prompt: "Name this thread.", schema }));
      expect(mismatch).toMatchObject({
        error: "output_schema_mismatch",
        issues: expect.arrayContaining([expect.stringContaining('"title"')]),
      });
      const prose = yield* Effect.flip(generate({ prompt: "Name this thread.", schema }));
      expect(prose).toEqual({
        error: "output_schema_mismatch",
        issues: ["#: The answer is not JSON."],
      });
    }).pipe(withTestPlatform),
  );

  it.effect("refuses without asking a model when none is chosen, signed in or listed", () =>
    Effect.gen(function* () {
      const unselected = yield* generation({ responses: [{ text: "{}" }], selected: false });
      expect(yield* Effect.flip(unselected.generate({ prompt: "Name it.", schema }))).toEqual({
        error: "model_selection_required",
      });

      const signedOut = yield* generation({ responses: [{ text: "{}" }], signedIn: false });
      expect(yield* Effect.flip(signedOut.generate({ prompt: "Name it.", schema }))).toEqual({
        error: "login_required",
        auth: AuthConnectionState["signed-out"]({ provider: "openai" }),
      });

      const unlisted = yield* generation({ responses: [{ text: "{}" }] });
      const other = { ...selection, model: "other" };
      expect(
        yield* Effect.flip(unlisted.generate({ prompt: "Name it.", schema, model: other })),
      ).toEqual({ error: "model_unavailable", ...other });

      const calls = yield* Effect.forEach(
        [unselected, signedOut, unlisted],
        ({ invocations }) => invocations,
        { concurrency: 1 },
      );
      expect(calls).toEqual([[], [], []]);
    }).pipe(withTestPlatform),
  );

  it.effect("sends the images only to a model that reads images", () =>
    Effect.gen(function* () {
      const image = { mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
      const request = { prompt: "Name this thread.", schema, images: [image] };
      const answer = { text: '{"title":"Screenshot"}' };

      const reads = yield* generation({ responses: [answer], readsImages: true });
      yield* reads.generate(request);
      expect((yield* reads.invocations)[0]?.history).toMatchObject([
        {
          role: "user",
          content: [
            { type: "text", content: "Name this thread." },
            { type: "image", source: { type: "data", value: image.data, mimeType: "image/png" } },
          ],
        },
      ]);

      const blind = yield* generation({ responses: [answer] });
      yield* blind.generate(request);
      expect((yield* blind.invocations)[0]?.history).toMatchObject([
        { role: "user", content: "Name this thread." },
      ]);
    }).pipe(withTestPlatform),
  );

  it.effect("refuses an answer that has not come in two minutes", () =>
    Effect.gen(function* () {
      const { generate, asked } = yield* generation({ responses: [{ waitFor: Effect.never }] });
      const fiber = yield* Effect.forkChild(generate({ prompt: "Name this thread.", schema }));
      yield* Queue.take(asked);
      yield* TestClock.adjust("2 minutes");
      expect(yield* Effect.flip(Fiber.join(fiber))).toEqual({ error: "text_generation_timeout" });
    }).pipe(withTestPlatform),
  );
});
