import { describe, expect, it } from "@effect/vitest";
import type { SessionUpdate, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { Effect, Option, Ref } from "effect";
import type { GeneratedImage } from "../api/engine-api/image-generation.ts";
import type { CrossProviderImageRunApproval } from "../providers/image-generation-contracts.ts";
import { requestFailure } from "./engine-api.ts";
import { fileImageMarkdown, runImageCommand } from "./image-command.ts";

const made: GeneratedImage = {
  file: "/data/attachments/a1.png",
  imageModel: "gpt-image-1",
};
const approval: CrossProviderImageRunApproval = {
  runId: "run-1",
  initiatorChatRouteId: "chat:anthropic:claude-sonnet",
  imageRouteId: "media:openai:gpt-image-1",
  capability: "media.image.generate",
};
const crossProvider = requestFailure({
  status: 409,
  code: "image_approval_required",
  reason: "RequestRejected",
  refusalReason: "cross_provider",
  approval,
});

/**
 * `/image` against a fake app whose image calls answer `answers` in turn, and an editor that
 * answers its questions with `choices` in turn.
 */
const imageCommand = Effect.fnUntraced(function* (
  prompt: string,
  options: {
    readonly answers?: ReadonlyArray<Effect.Effect<GeneratedImage, typeof crossProvider>>;
    readonly choices?: ReadonlyArray<string>;
    readonly stopped?: Effect.Effect<void>;
  } = {},
) {
  const answers = yield* Ref.make(options.answers ?? []);
  const choices = yield* Ref.make(options.choices ?? []);
  const generated: Array<CrossProviderImageRunApproval | undefined> = [];
  const consents: string[] = [];
  const questions: ToolCallUpdate[] = [];
  const told: SessionUpdate[] = [];
  const text = yield* runImageCommand(
    {
      api: {
        generateImage: (sessionId, image) =>
          Effect.gen(function* () {
            expect([sessionId, image.prompt]).toEqual(["s1", prompt]);
            generated.push(image.approval);
            const [next, ...rest] = yield* Ref.get(answers);
            yield* Ref.set(answers, rest);
            return yield* next ?? Effect.die("no answer left");
          }),
        setClaudeImageConsent: (mode) => Effect.sync(() => void consents.push(mode)),
      },
      sessionId: "s1",
      toolCallId: "image:1",
      ask: (toolCall) =>
        Effect.gen(function* () {
          questions.push(toolCall);
          const [next, ...rest] = yield* Ref.get(choices);
          yield* Ref.set(choices, rest);
          return Option.fromUndefinedOr(next);
        }),
      tell: (update) => Effect.sync(() => void told.push(update)),
      stopped: options.stopped ?? Effect.never,
    },
    prompt,
  );
  const last = told.at(-1);
  return {
    text,
    generated,
    consents,
    questions: questions.map((question) => question.title),
    /** The call's last update: how it ended in the editor. */
    ended:
      last?.sessionUpdate === "tool_call_update"
        ? { status: last.status, rawOutput: last.rawOutput }
        : undefined,
    told,
  };
});

describe("runImageCommand", () => {
  it.effect("asks before the paid run, then shows the image from its stored file", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("노을 지는 바닷가", {
        answers: [Effect.succeed(made)],
        choices: ["allow"],
      });
      expect(result.questions).toEqual(["OpenAI로 이미지를 만들까요? 만들 때마다 비용이 듭니다."]);
      expect(result.generated).toEqual([undefined]);
      expect(result.told[0]).toEqual({
        sessionUpdate: "tool_call",
        toolCallId: "image:1",
        title: "이미지 생성",
        kind: "other",
        status: "pending",
        rawInput: { prompt: "노을 지는 바닷가" },
      });
      expect(result.ended).toEqual({
        status: "completed",
        rawOutput: { savedPath: "/data/attachments/a1.png", model: "gpt-image-1" },
      });
      expect(result.text).toBe(
        "이미지를 만들었습니다. 모델: gpt-image-1.\n\n![](</data/attachments/a1.png>)",
      );
    }),
  );

  it.effect("a declined question makes nothing", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("cat", { choices: ["reject"] });
      expect(result.generated).toEqual([]);
      expect(result.ended).toEqual({ status: "failed", rawOutput: { declined: true } });
      expect(result.text).toBe("이미지를 만들지 않았습니다.");
    }),
  );

  it.effect("a run on another provider asks again and sends the approval back", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("cat", {
        answers: [Effect.fail(crossProvider), Effect.succeed(made)],
        choices: ["allow", "allow"],
      });
      expect(result.questions[1]).toContain("이미지 프롬프트를 OpenAI로 보낼까요?");
      expect(result.generated).toEqual([undefined, approval]);
      expect(result.consents).toEqual([]);
      expect(result.ended?.status).toBe("completed");
    }),
  );

  it.effect("allowing it always keeps the consent, and the run needs no approval then", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("cat", {
        answers: [Effect.fail(crossProvider), Effect.succeed(made)],
        choices: ["allow", "always"],
      });
      expect(result.consents).toEqual(["always"]);
      expect(result.generated).toEqual([undefined, undefined]);
      expect(result.ended?.status).toBe("completed");
    }),
  );

  it.effect("declining the other provider makes nothing", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("cat", {
        answers: [Effect.fail(crossProvider)],
        choices: ["allow", "reject"],
      });
      expect(result.generated).toEqual([undefined]);
      expect(result.text).toBe("이미지를 만들지 않았습니다.");
    }),
  );

  it.effect("a refusal says what to change", () =>
    Effect.gen(function* () {
      const refused = (refusalReason: string) =>
        Effect.map(
          imageCommand("cat", {
            answers: [
              Effect.fail(
                requestFailure({
                  status: 422,
                  code: "image_route_unavailable",
                  reason: "RequestRejected",
                  refusalReason,
                }),
              ),
            ],
            choices: ["allow"],
          }),
          ({ text, ended }) => ({ text, ended }),
        );
      const disabled = yield* refused("consent_disabled");
      expect(disabled.text).toContain('"Claude에서 이미지 생성"');
      expect(disabled.ended).toEqual({
        status: "failed",
        rawOutput: { error: "image_route_unavailable", reason: "consent_disabled" },
      });
      expect((yield* refused("context_denied")).text).toContain('"이미지 생성 사용"을 켜');
      expect((yield* refused("no_direct_route")).text).toContain("OPENAI_API_KEY");
      expect((yield* refused("endpoint_unsupported")).text).toContain("호환 엔드포인트");
      expect((yield* refused("settings_unavailable")).text).toBe(
        "이미지를 만들 수 없습니다: settings_unavailable",
      );
    }),
  );

  it.effect("a stopped turn gives the image up", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("cat", {
        answers: [Effect.never],
        choices: ["allow"],
        stopped: Effect.void,
      });
      expect(result.ended).toEqual({ status: "failed", rawOutput: { stopped: true } });
    }),
  );

  it.effect("an empty prompt asks nothing", () =>
    Effect.gen(function* () {
      const result = yield* imageCommand("");
      expect(result.questions).toEqual([]);
      expect(result.told).toEqual([]);
      expect(result.text).toContain("/image 노을 지는 바닷가");
    }),
  );
});

describe("fileImageMarkdown", () => {
  it("writes a drive path with forward slashes and escapes what a destination splits", () => {
    expect(fileImageMarkdown("C:\\data\\a b.png")).toBe("![](<C:/data/a b.png>)");
    expect(fileImageMarkdown("/data/50%#1?<x>.png")).toBe("![](</data/50%25%231%3F\\<x\\>.png>)");
  });
});
