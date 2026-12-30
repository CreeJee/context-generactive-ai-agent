import { Effect, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { budgetFor, messageText } from "../../src/agent/compaction.ts";
import { SummaryEnd } from "../../src/chat-store/metadata.ts";
import { GlobalSettings, type Settings } from "../../src/settings/global.ts";
import { ConversationSummaryWriter } from "../../src/agent/conversation-summary-writer.ts";
import { AgUiEvent } from "../../src/run-loop/chunks.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { sendStatement } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { conversation, nextRequest } from "./fixtures.ts";

const stringifyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** A fresh session in the shared agent, with the default test model selected. */
const freshSession = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  yield* selectTestModel();
  const session = yield* (yield* Sessions).create(project.id);
  return { projectId: project.id, sessionId: session.id };
});

/** Changes the shared agent's settings until the test ends. */
const settingsForTest = Effect.fnUntraced(function* (change: Partial<Settings>) {
  const config = yield* GlobalSettings;
  const before = yield* config.read;
  yield* config.update(change);
  yield* Effect.addFinalizer(() =>
    Effect.orDie(
      config.update({
        contextStrategy: before.contextStrategy,
        summaryStartPercent: before.summaryStartPercent,
      }),
    ),
  );
});

/** Sends one user statement as the page does, returning its run's events. */
const send = (sessionId: string, runId: string, text: string) =>
  sendStatement(sessionId, `${sessionId}:${runId}`, text);

const lastInvocation = Effect.map(TestEnv, ({ provider }) =>
  provider === undefined
    ? expect.unreachable("the block has a test provider")
    : provider.invocations.at(-1)!.history,
);

/** A recorded conversation, saved as the session's thread. */
const savedConversation = Effect.fnUntraced(function* (
  at: { readonly projectId: string; readonly sessionId: string },
  answers: readonly string[],
) {
  const recorded = yield* conversation(yield* MemoryEntries, at, answers);
  yield* (yield* RunStore).saveThread(at.sessionId, recorded.messages);
  return recorded;
});

testAgent({ testProvider: {} })("compaction through AgentChat", (it) => {
  it.effect(
    "AgentChat sends earlier messages to a changed model without rewriting stored history",
    () =>
      Effect.gen(function* () {
        const { sessionId } = yield* freshSession;
        const { thread } = yield* RunStore;
        expect(
          (yield* send(sessionId, "before-switch", "빌드 결과를 검증해 줘")).find(
            AgUiEvent.guards.RUN_ERROR,
          ),
        ).toBeUndefined();
        const before = yield* thread(sessionId);
        yield* selectTestModel("deep-1", "medium");
        expect(
          (yield* send(sessionId, "after-switch", "이어서해줘")).find(AgUiEvent.guards.RUN_ERROR),
        ).toBeUndefined();
        const request = yield* lastInvocation;
        expect(request[0]?.content).toContain("The model changed in this conversation");
        expect(request).toContainEqual(
          expect.objectContaining({ role: "user", content: "빌드 결과를 검증해 줘" }),
        );
        expect(request).toContainEqual(
          expect.objectContaining({ role: "user", content: "이어서해줘" }),
        );
        const saved = yield* thread(sessionId);
        expect(saved.slice(0, before.length)).toEqual(before);
        expect(saved.some((message) => message.content === request[0]?.content)).toBe(false);
        yield* send(sessionId, "same-new-model", "계속 검증해 줘");
        expect((yield* lastInvocation)[0]?.content).toContain(
          "The model changed in this conversation",
        );
      }),
  );

  it.effect(
    "/compact summarizes earlier statements and clears answered output for the runs that follow",
    () =>
      Effect.gen(function* () {
        const at = yield* freshSession;
        const agent = yield* AgentChat;
        // Answers worth summarizing: the summary's header alone outweighs a one-word answer.
        const answer = "테스트를 모두 통과했고 실패한 항목은 없어요. ".repeat(10);
        const { messages, toolOutput, toolResult } = yield* savedConversation(at, [
          answer,
          answer,
          answer,
          answer,
          "네",
        ]);
        expect(yield* Effect.flip(agent.compact(`${at.sessionId}:missing`))).toEqual({
          error: "session_not_found",
        });
        const first = yield* agent.compact(at.sessionId);
        // Explicit /compact is not gated by the old 25%-of-window threshold.
        expect(first.tokensBefore).toBeLessThan(258_400 * 0.25);
        // The latest two stay raw. Answered tool output is already pointerized by automatic compaction.
        expect(first).toMatchObject({ cleared: 0, summarizedStatements: 4, summaryFailed: false });
        expect(first.tokensAfter).toBeLessThan(first.tokensBefore);
        expect(yield* agent.compact(at.sessionId)).toEqual({
          cleared: 0,
          summarizedStatements: 0,
          summaryFailed: false,
          tokensBefore: first.tokensAfter,
          tokensAfter: first.tokensAfter,
        });
        // The next question gets the summary, however small the conversation.
        const sent = yield* nextRequest(
          [
            ...messages,
            { role: "assistant", content: "네" },
            { role: "user", content: "다음 질문" },
          ],
          at.sessionId,
        );
        expect(sent[0]).toEqual({
          role: "assistant",
          content: expect.stringContaining("- 사용자 메시지 4개"),
        });
        expect(sent[1]).toEqual({ role: "user", content: "질문 5" });
        expect(yield* stringifyJson(sent)).not.toContain(toolResult.id);
        // The saved conversation still has everything.
        const kept = yield* (yield* RunStore).thread(at.sessionId);
        expect(kept.find((message) => message.role === "tool")?.content).toBe(toolOutput);
      }),
  );

  it.effect(
    "/compact after automatic summary catch-up adds no reduction to the pilot's next request",
    () =>
      Effect.gen(function* () {
        const at = yield* freshSession;
        const { userEntries, messages } = yield* savedConversation(at, [
          "네",
          "네",
          "네",
          "네",
          "네",
        ]);
        // The pilot forces automatic catch-up before B's manual call: four older user
        // statements are already summarized and the two most recent ones must stay raw.
        yield* (yield* RunStore).chatMetadata.replaceSummary(at.sessionId, Option.none(), {
          text: "- 결정 보존",
          end: SummaryEnd.cases.Statement.make({ statement: 4, memoryEntryId: userEntries[4].id }),
        });
        const before = yield* nextRequest(messages, at.sessionId, budgetFor(200_000));
        const result = yield* (yield* AgentChat).compact(at.sessionId);
        expect(result).toMatchObject({ cleared: 0, summarizedStatements: 0, summaryFailed: false });
        expect(yield* nextRequest(messages, at.sessionId, budgetFor(200_000))).toEqual(before);
      }),
  );

  it.effect(
    "the memory context strategy writes no summary, and the summary one does once chosen",
    () =>
      Effect.gen(function* () {
        const at = yield* freshSession;
        yield* savedConversation(at, ["네", "네", "네", "네", "네"]);
        const summary = (yield* RunStore).chatMetadata.summary(at.sessionId);
        const agent = yield* AgentChat;
        yield* settingsForTest({ contextStrategy: "memory", summaryStartPercent: 0 });

        expect(yield* agent.compact(at.sessionId)).toMatchObject({
          summarizedStatements: 0,
          summaryFailed: false,
        });
        expect(yield* summary).toEqual(Option.none());

        yield* (yield* GlobalSettings).update({ contextStrategy: "summary" });
        expect(yield* agent.compact(at.sessionId)).toMatchObject({ summarizedStatements: 4 });
        expect(Option.isSome(yield* summary)).toBe(true);
      }),
  );

  it.effect("automatic summaries wait until the conversation fills the configured share", () =>
    Effect.gen(function* () {
      const at = yield* freshSession;
      yield* savedConversation(at, ["네", "네", "네", "네", "네"]);
      const summaries = yield* ConversationSummaryWriter;
      const selection = yield* (yield* ActiveProvider).selected;
      const summary = (yield* RunStore).chatMetadata.summary(at.sessionId);

      expect(yield* summaries.startPercent).toBe(50);
      expect(yield* summaries.catchUp(at.sessionId, false, selection)).toBe("done");
      expect(yield* summary).toEqual(Option.none());

      yield* settingsForTest({ summaryStartPercent: 0 });
      expect(yield* summaries.catchUp(at.sessionId, false, selection)).toBe("done");
      expect(Option.isSome(yield* summary)).toBe(true);
    }),
  );

  it.effect("summarizes with the model it is given, not the engine's selection", () =>
    Effect.gen(function* () {
      const at = yield* freshSession;
      yield* savedConversation(at, ["네", "네", "네", "네", "네"]);
      const summaries = yield* ConversationSummaryWriter;
      const selection = yield* (yield* ActiveProvider).selected;
      const summary = (yield* RunStore).chatMetadata.summary(at.sessionId);
      yield* settingsForTest({ summaryStartPercent: 0 });

      // The engine has a model selected, but this call passes none: nothing is summarized.
      expect(yield* summaries.catchUp(at.sessionId, false, null)).toBe("unavailable");
      expect(yield* summary).toEqual(Option.none());

      expect(yield* summaries.catchUp(at.sessionId, false, selection)).toBe("done");
      expect(Option.isSome(yield* summary)).toBe(true);
    }),
  );

  it.effect(
    "writes one summary through the statements before the latest two, folding in the last",
    () =>
      Effect.gen(function* () {
        const at = yield* freshSession;
        const memoryEntries = yield* MemoryEntries;
        // Ten user statements: the latest two stay as they were said.
        const { userEntries, messages } = yield* savedConversation(
          at,
          Array.from({ length: 9 }, () => "네"),
        );
        const summaries = yield* ConversationSummaryWriter;
        const selection = yield* (yield* ActiveProvider).selected;
        yield* settingsForTest({ summaryStartPercent: 0 });
        const { chatMetadata, saveThread } = yield* RunStore;

        expect(yield* summaries.catchUp(at.sessionId, false, selection)).toBe("done");
        expect(yield* chatMetadata.summary(at.sessionId)).toEqual(
          Option.some({
            text: "- 사용자 메시지 8개",
            end: SummaryEnd.cases.Statement.make({
              statement: 8,
              memoryEntryId: userEntries[8].id,
            }),
          }),
        );
        // Two more statements: only the two now before the latest two are read, after the summary so far.
        const more = yield* Effect.forEach(
          ["질문 11", "질문 12"],
          (question) =>
            Effect.andThen(
              memoryEntries.append({ ...at, kind: "assistant", text: "네" }),
              memoryEntries.append({ ...at, kind: "user", text: question }),
            ),
          { concurrency: 1 },
        );
        yield* saveThread(at.sessionId, [
          ...messages,
          { role: "assistant", content: "네" },
          { role: "user", content: "질문 11" },
          { role: "assistant", content: "네" },
          { role: "user", content: "질문 12" },
        ]);
        expect(yield* summaries.catchUp(at.sessionId, false, selection)).toBe("done");
        expect(yield* chatMetadata.summary(at.sessionId)).toEqual(
          Option.some({
            text: "- 사용자 메시지 8개\n- 사용자 메시지 2개",
            end: SummaryEnd.cases.Statement.make({ statement: 10, memoryEntryId: more[0].id }),
          }),
        );
      }),
  );
});

// The responder reports a cache hit only on the provider's first request, so it needs its own agent.
testAgent({
  testProvider: {
    responder: (invocation) => {
      const cacheRead = invocation.index === 0 ? 30 : 0;
      return {
        text: "ok",
        usage: {
          inputTokens: { uncached: 120 - cacheRead, total: 120, cacheRead },
          outputTokens: { total: 5 },
        },
      };
    },
  },
})("context usage reporting", (it) => {
  it.effect("reports prompt cache usage across consecutive requests and distinguishes zero", () =>
    Effect.gen(function* () {
      const { sessionId } = yield* freshSession;
      const status = Effect.flatMap(AgentChat, (agent) => agent.status(sessionId)).pipe(
        Effect.map((state) => state.context),
      );
      const events = (runId: string) => send(sessionId, runId, "hello");
      expect(yield* status).toEqual({
        usedTokens: null,
        cachedTokens: null,
        compactionStage: null,
        windowTokens: 200_000,
        windowKnown: false,
        leaveOutAtTokens: 167_000,
      });
      expect(
        (yield* events("run-1")).some(
          (event) => AgUiEvent.guards.CUSTOM(event) && event.name === "memory-agent.context",
        ),
      ).toBe(true);
      expect(yield* status).toMatchObject({
        usedTokens: 120,
        cachedTokens: 30,
        compactionStage: "none",
      });
      yield* events("run-2");
      expect(yield* status).toMatchObject({
        usedTokens: 120,
        cachedTokens: 0,
        compactionStage: "none",
      });
    }),
  );
});

/** An answer of about 4,000 tokens. */
const longAnswer = "x".repeat(16_000);

// The provider counts far beyond the messages on every request, as a long system prompt would.
testAgent({
  testProvider: {
    responder: (invocation) => ({
      text: invocation.index === 0 ? longAnswer : "ok",
      usage: { inputTokens: { uncached: 180_000, total: 180_000 }, outputTokens: { total: 5 } },
    }),
  },
})("what a provider counted, across runs", (it) => {
  it.effect(
    "a run's first request fits under the window by what the last run's request counted",
    () =>
      Effect.gen(function* () {
        const { sessionId } = yield* freshSession;
        yield* send(sessionId, "run-1", "설계를 설명해 줘");
        yield* send(sessionId, "run-2", "요약해 줘");
        // About 180,000 tokens beyond the messages leave under 4,000 of the 200,000-token window.
        const sent = yield* lastInvocation;
        expect(sent.some((message) => message.content === longAnswer)).toBe(false);
        expect(
          sent.some((message) => messageText(message).includes("left out to save context")),
        ).toBe(true);
        expect(sent.at(-1)?.content).toBe("요약해 줘");
      }),
  );
});
