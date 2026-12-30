import { Array as Arr, Duration, Effect, Layer, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import {
  compactionHook,
  estimateConversation,
  LastRequests,
  nextRequestHistory,
  RequestBasis,
  type CompactionMessage,
  type CompactionSources,
  type RequestPrefix,
  type SentRequest,
} from "../../src/agent/compaction.ts";
import { lookupSources } from "../../src/testing/compaction.ts";
import { SummaryEnd } from "../../src/chat-store/metadata.ts";
import { StoredMessage } from "../../src/chat-store/schema.ts";
import { RunStore } from "../../src/runs/store.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { runTool } from "../../src/tools/run-tool.ts";
import { scriptedRun } from "../support/scripted-run.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { noLimit } from "./fixtures.ts";

const readFile = runTool({
  name: "read_file",
  description: "Read a project file",
  parameters: Schema.Struct({ path: Schema.String }),
  // About 1,000 tokens a result.
  handler: () => Effect.succeed({ content: "y".repeat(4_000) }),
});

const readCall = (id: string): ScriptedResponse => ({
  toolCalls: [{ id, name: "read_file", arguments: `{"path":"${id}.ts"}` }],
});

/** Every output can be read again by its call id, so compaction may clear any of them. */
const sources = lookupSources({ toolResultId: (id) => id, memoryEntryText: () => null });

/** A progress memo of one entry, for a request that does not show it yet. */
const memo: CompactionMessage = { role: "user", content: "Progress memo" };
const withMemo: CompactionSources = {
  ...sources,
  memoNote: (sent) => Effect.succeed(Option.liftPredicate(memo, () => !sent.includes(memo))),
};

const sameMessage = Schema.toEquivalence(StoredMessage);

/** What the requests these tests make send before their messages: the same every time. */
const prefix: RequestPrefix = { tools: [["read_file", "{}"]], system: ["시스템"] };

/** Whether `next` sends `previous` again first, so the provider reads it from its cache. */
const startsWith = (next: ReadonlyArray<StoredMessage>, previous: ReadonlyArray<StoredMessage>) =>
  previous.every((message, index) => {
    const other = next[index];
    return other !== undefined && sameMessage(message, other);
  });

/** One run of `responses` after `conversation`; what each of its requests sent. */
const run = Effect.fnUntraced(function* (options: {
  readonly name: string;
  readonly sessionId: string;
  readonly conversation: ReadonlyArray<StoredMessage>;
  readonly responses: readonly [ScriptedResponse, ...Array<ScriptedResponse>];
  readonly leaveOutAt: number;
  readonly lastRequests: LastRequests["Service"];
  readonly promptCacheFor: Duration.Duration;
  readonly sources?: CompactionSources;
}) {
  const compacting = yield* compactionHook({
    sources: options.sources ?? sources,
    budget: { leaveOutAt: options.leaveOutAt, inputCeiling: noLimit },
    restore: () => Effect.succeed(null),
    lastRequests: options.lastRequests,
    promptCacheFor: options.promptCacheFor,
  });
  const { invocations } = yield* scriptedRun({
    responses: options.responses,
    runId: `${options.sessionId}:${options.name}`,
    threadId: options.sessionId,
    conversation: options.conversation,
    tools: [readFile],
    hooks: [compacting.hook],
  });
  return (yield* invocations).map((invocation) => invocation.history);
});

/** A store of its own, so no other test's requests are appended to. */
const freshLastRequests = Effect.gen(function* () {
  const services = yield* Layer.build(LastRequests.layer);
  return yield* Effect.provideContext(LastRequests, services);
});

/**
 * Three runs of a session that each read a file and answer, with requests kept for `cachedFor`:
 * the second run's last request, and the third run's first.
 */
const threeRuns = Effect.fnUntraced(function* (cachedFor: Duration.Duration) {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id);
  const store = yield* RunStore;
  const lastRequests = yield* freshLastRequests;
  const readingRun = Effect.fnUntraced(function* (index: number) {
    const saved = yield* store.thread(session.id);
    return yield* run({
      name: `run-${index}`,
      sessionId: session.id,
      conversation: [...saved, { role: "user", content: `질문 ${index}` }],
      responses: [readCall(`read-${index}`), { text: `답 ${index}` }],
      leaveOutAt: noLimit,
      lastRequests,
      promptCacheFor: cachedFor,
    });
  });
  yield* readingRun(1);
  const second = yield* readingRun(2);
  const third = yield* readingRun(3);
  return { second: second.at(-1) ?? [], third: third[0] ?? [] };
});

/** The content `request` sends for the call `id`. */
const resultOf = (request: ReadonlyArray<StoredMessage>, id: string) =>
  request.find((message) => message.role === "tool" && message.toolCallId === id)?.content;

/** Twenty steps that each read a file, then the answer. */
const longRun: readonly [ScriptedResponse, ...Array<ScriptedResponse>] = [
  readCall("read-0"),
  ...Array.from({ length: 19 }, (_, step) => readCall(`read-${step + 1}`)),
  { text: "다 읽었어요." },
];

testAgent()("requests append to the one before", (it) => {
  it.effect("a run compacts again only when its requests would pass leaveOutAt", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const leaveOutAt = 12_000;
      const sent = yield* run({
        name: "long",
        sessionId: session.id,
        conversation: [{ role: "user", content: "파일들을 읽어 줘" }],
        responses: longRun,
        leaveOutAt,
        lastRequests: yield* freshLastRequests,
        promptCacheFor: Duration.hours(1),
      });
      const rewritten = sent.filter(
        (request, index) => index > 0 && !startsWith(request, sent[index - 1] ?? []),
      );
      // Twenty steps of about 1,000 tokens pass 12,000 tokens twice, not on every later step.
      expect(rewritten.length).toBeGreaterThan(0);
      expect(rewritten.length).toBeLessThanOrEqual(2);
      expect(sent.every((request) => estimateConversation(request) <= leaveOutAt)).toBe(true);
    }),
  );

  it.effect("the progress memo stays where it was first sent until the run compacts again", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const sent = yield* run({
        name: "memo",
        sessionId: session.id,
        conversation: [{ role: "user", content: "파일들을 읽어 줘" }],
        responses: longRun,
        leaveOutAt: 12_000,
        lastRequests: yield* freshLastRequests,
        promptCacheFor: Duration.hours(1),
        sources: withMemo,
      });
      const rewritten = sent.filter(
        (request, index) => index > 0 && !startsWith(request, sent[index - 1] ?? []),
      );
      expect(rewritten.length).toBeGreaterThan(0);
      expect(rewritten.length).toBeLessThanOrEqual(2);
      expect(
        sent.map((request) => Arr.countBy(request, ({ content }) => content === memo.content)),
      ).toEqual(sent.map(() => 1));
    }),
  );

  it.effect("a progress memo not sent yet goes before the message that starts the run", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const metadata = (yield* RunStore).chatMetadata;
      const before: ReadonlyArray<StoredMessage> = [
        { role: "user", content: "질문" },
        { role: "assistant", content: "답" },
      ];
      const asked: StoredMessage = { role: "user", content: "다음 질문" };
      const previous: SentRequest = {
        from: before,
        messages: before,
        stage: "none",
        manual: { clearedThrough: 0, summarizedStatements: 0 },
        prefix,
      };
      const next = yield* Effect.forEach(
        // After the request before it, and compacted again.
        [Option.some(previous), Option.none()],
        (last) =>
          nextRequestHistory({
            metadata,
            threadId: session.id,
            messages: [...before, asked],
            restored: null,
            sources: withMemo,
            budget: { leaveOutAt: noLimit, inputCeiling: noLimit },
            previous: last,
            prefix,
          }),
        { concurrency: 1 },
      );
      expect(next.map(({ sent }) => sent.messages)).toEqual([
        [...before, memo, asked],
        [...before, memo, asked],
      ]);
    }),
  );

  it.effect("a new run's first request appends to the last one, answered outputs and all", () =>
    Effect.gen(function* () {
      const { second, third } = yield* threeRuns(Duration.hours(1));
      expect(startsWith(third, second)).toBe(true);
      // Compaction would clear the first run's output once a later run answered; appending keeps it.
      expect(resultOf(third, "read-1")).toContain("y".repeat(4_000));
    }),
  );

  it.effect("a run after the provider likely let the last request go is compacted again", () =>
    Effect.gen(function* () {
      const { second, third } = yield* threeRuns(Duration.zero);
      expect(startsWith(third, second)).toBe(false);
      expect(resultOf(third, "read-1")).not.toContain("y".repeat(4_000));
    }),
  );

  it.effect(
    "related memories already sent are not sent again before a message that joins the run",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const session = yield* (yield* Sessions).create(project.id);
        const metadata = (yield* RunStore).chatMetadata;
        const relatedMemories: CompactionMessage = {
          role: "user",
          content: "[Related memories] memory",
        };
        const withRelatedMemories = {
          ...sources,
          relatedMemories: () => Effect.succeed(relatedMemories),
        };
        const asked: StoredMessage = { role: "user", content: "질문" };
        // A request that left content out, with related memories before its run.
        const previous: SentRequest = {
          from: [asked],
          messages: [relatedMemories, asked],
          stage: "leave-out",
          manual: { clearedThrough: 0, summarizedStatements: 0 },
          prefix,
        };
        const step: ReadonlyArray<StoredMessage> = [
          {
            role: "assistant",
            content: null,
            toolCalls: [
              {
                id: "read-0",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"read-0.ts"}' },
              },
            ],
          },
          { role: "tool", toolCallId: "read-0", content: "y".repeat(4_000) },
        ];
        const joined: StoredMessage = { role: "user", content: "그리고 이것도" };
        const next = yield* nextRequestHistory({
          metadata,
          threadId: session.id,
          messages: [asked, ...step, joined],
          restored: null,
          sources: withRelatedMemories,
          budget: { leaveOutAt: noLimit, inputCeiling: noLimit },
          previous: Option.some(previous),
          prefix,
        });
        expect(next.basis).toEqual(RequestBasis.Appended());
        expect(next.sent.messages.filter((message) => message === relatedMemories)).toHaveLength(1);
        expect(next.sent.messages.at(-1)).toEqual(joined);
      }),
  );

  it.effect("a request compacted again past leaveOutAt comes down to half, summaries or not", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const asked: StoredMessage = { role: "user", content: "파일들을 읽어 줘" };
      const steps = Array.from({ length: 14 }, (_, index): ReadonlyArray<StoredMessage> => [
        {
          role: "assistant",
          content: null,
          toolCalls: [
            {
              id: `read-${index}`,
              type: "function",
              function: { name: "read_file", arguments: `{"path":"read-${index}.ts"}` },
            },
          ],
        },
        { role: "tool", toolCallId: `read-${index}`, content: "y".repeat(4_000) },
      ]);
      const sentBefore = [asked, ...steps.slice(0, 10).flat()];
      const leaveOutAt = 12_000;
      const metadata = (yield* RunStore).chatMetadata;
      // The summary takes off four steps: the ten left fit under leaveOutAt, not under half.
      yield* metadata.replaceSummary(session.id, Option.none(), {
        text: "read-0부터 read-3까지 읽었다.",
        end: SummaryEnd.cases.Step.make({ callId: "read-4" }),
      });
      const next = yield* nextRequestHistory({
        metadata,
        threadId: session.id,
        messages: [asked, ...steps.flat()],
        restored: null,
        sources,
        budget: { leaveOutAt, inputCeiling: noLimit },
        previous: Option.some({
          from: sentBefore,
          messages: sentBefore,
          stage: "none",
          manual: { clearedThrough: 0, summarizedStatements: 0 },
          prefix,
        }),
        prefix,
      });
      expect(next.basis).toEqual(RequestBasis.Rebuilt({ reason: "over-budget" }));
      // Short of half, the next few steps would pass leaveOutAt and write it to the cache again.
      expect(next.estimatedTokens).toBeLessThanOrEqual(leaveOutAt / 2);
    }),
  );

  it.effect("a request whose tools or system prompt changed is compacted again", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const metadata = (yield* RunStore).chatMetadata;
      const asked: StoredMessage = { role: "user", content: "질문" };
      const previous: SentRequest = {
        from: [asked],
        messages: [asked],
        stage: "none",
        manual: { clearedThrough: 0, summarizedStatements: 0 },
        prefix,
      };
      const basisWith = (now: RequestPrefix) =>
        Effect.map(
          nextRequestHistory({
            metadata,
            threadId: session.id,
            messages: [
              asked,
              { role: "assistant", content: "답" },
              { role: "user", content: "다음" },
            ],
            restored: null,
            sources,
            budget: { leaveOutAt: noLimit, inputCeiling: noLimit },
            previous: Option.some(previous),
            prefix: now,
          }),
          (next) => next.basis,
        );
      expect(yield* basisWith(prefix)).toEqual(RequestBasis.Appended());
      // The provider caches none of the messages after a changed prefix: they are written anyway.
      expect(
        yield* basisWith({ ...prefix, tools: [...prefix.tools, ["write_file", "{}"]] }),
      ).toEqual(RequestBasis.Rebuilt({ reason: "tools-changed" }));
      expect(yield* basisWith({ ...prefix, system: ["다른 시스템"] })).toEqual(
        RequestBasis.Rebuilt({ reason: "system-changed" }),
      );
    }),
  );
});
