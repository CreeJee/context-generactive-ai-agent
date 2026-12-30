// Memory the run loop takes while many runs go at once, as a Goal board's Goal task agents do. Each
// scenario runs in a process of its own so peaks do not mix:
//   node --expose-gc --no-warnings eval/run-memory.ts                    all scenarios
//   node --expose-gc --no-warnings eval/run-memory.ts <runs> <messages>  one scenario
// No model is asked: every run streams the same made-up answer and calls one made-up tool. The
// commands Goal tasks start are processes of their own and are not measured here
// (`tools/profile`'s `collect-memory` measures those).
import { NodeCrypto } from "@effect/platform-node";
import {
  Array as Arr,
  Console,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Order,
  Ref,
  Schema,
  Stream,
} from "effect";
import { LanguageModel, type Response, Tool } from "effect/ai";
import * as Num from "effect/Number";
import { DatabaseSync } from "node:sqlite";
import { getHeapStatistics } from "node:v8";

import { disconnectedCallsMessage } from "../src/agent/model-notice.ts";
import type { StoredMessage } from "../src/chat-store/schema.ts";
import { connectionContext } from "../src/db/database.ts";
import { migrations } from "../src/db/migrations.ts";
import { JsonValue } from "../src/json.ts";
import { RunFailed, runChat } from "../src/run-loop/run.ts";
import { DisconnectedCallCheck, RunStore } from "../src/run-loop/store.ts";
import { nodePlatform } from "../src/runtime/node-platform.ts";
import { runProcess } from "../src/runtime/run-process.ts";
import { path } from "../src/runtime/synchronous-path.ts";
import { scriptedSource } from "../src/testing/scripted-model.ts";
import { runTool } from "../src/tools/run-tool.ts";

/** Runs at once and the messages each thread starts with. A message is about 1,500 characters. */
interface Scenario {
  readonly runs: number;
  readonly messages: number;
}

/**
 * A Goal task agent's thread in the user's storage (2026-12-25, 1,690 threads): 165,000 characters at
 * the median, 1.3 million at p95, 21 million at most.
 */
const scenarios: ReadonlyArray<Scenario> = [
  { runs: 1, messages: 900 },
  { runs: 4, messages: 900 },
  { runs: 8, messages: 110 },
  { runs: 8, messages: 900 },
  { runs: 8, messages: 4_000 },
];

const steps = 4;
const deltasPerStep = 60;
const deltaInterval = Duration.millis(50);
const sampleInterval = Duration.millis(100);
const toolResultCharacters = 8_000;

const paragraph =
  "Goal 태스크의 완료 조건을 확인하려고 run_command로 테스트를 돌리고 결과를 읽었다. ";
const messageText = paragraph.repeat(Math.ceil(1_500 / paragraph.length));

/** A finished conversation: a task, then calls and their results by turns. */
const earlierMessages = (run: number, count: number): ReadonlyArray<StoredMessage> =>
  Arr.makeBy(count, (index): StoredMessage =>
    index === 0
      ? { role: "user", content: `${run} ${messageText}` }
      : index % 2 === 1
        ? {
            role: "assistant",
            id: `answer-${run}-${index}`,
            content: `${index} ${messageText}`,
            toolCalls: [
              {
                id: `call-${run}-${index}`,
                type: "function",
                function: { name: "look", arguments: "{}" },
              },
            ],
            source: scriptedSource,
          }
        : {
            role: "tool",
            id: `result-${run}-${index}`,
            toolCallId: `call-${run}-${index - 1}`,
            content: `${index} ${messageText}`,
          },
  );

const look = runTool({
  name: "look",
  description: "Looks at something.",
  parameters: Tool.EmptyParams,
  handler: () => Effect.succeed({ text: "x".repeat(toolResultCharacters) }),
});

/** Streams each step as a provider does, a few characters at a time; the last one calls nothing. */
const streamingModel = Effect.fnUntraced(function* (run: number) {
  const step = yield* Ref.make(0);
  const parts = (index: number): Stream.Stream<Response.StreamPartEncoded> =>
    Stream.fromIterable<Response.StreamPartEncoded>([
      { type: "text-start", id: "text" },
      ...Arr.makeBy(
        deltasPerStep,
        (delta) =>
          ({ type: "text-delta", id: "text", delta: `${delta} 테스트를 읽는다. ` }) as const,
      ),
      { type: "text-end", id: "text" },
      ...(index < steps
        ? [
            {
              type: "tool-call",
              id: `new-call-${run}-${index}`,
              name: "look",
              params: {},
            } as const,
          ]
        : []),
      {
        type: "finish",
        reason: index < steps ? "tool-calls" : "stop",
        usage: { inputTokens: {}, outputTokens: {} },
      },
    ]).pipe(Stream.tap(() => Effect.sleep(deltaInterval)));
  return yield* LanguageModel.make({
    streamText: () => step.pipe(Ref.updateAndGet(Num.increment), Effect.map(parts), Stream.unwrap),
    generateText: () => Effect.succeed([]),
  });
});

const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
const encodeResult = Schema.encodeEffect(Schema.fromJsonString(JsonValue));

/** The process's physical footprint, which memory pressure counts (macOS). */
const peakFootprint = Effect.gen(function* () {
  const { stdout } = yield* runProcess({ command: "footprint", args: [String(process.pid)] });
  return /phys_footprint_peak: ([0-9.]+ [KMG]B)/.exec(stdout)?.[1] ?? "unknown";
}).pipe(Effect.orElseSucceed(() => "unknown"));

/** One Goal task agent's run, its thread held from before it is read, as a child run holds it. */
const oneRun = Effect.fnUntraced(function* (run: number) {
  const store = yield* RunStore;
  const threadId = `thread-${run}`;
  yield* store.holdThread(threadId);
  yield* Stream.runDrain(
    runChat<never>(
      {
        model: yield* streamingModel(run),
        source: scriptedSource,
        system: [],
        tools: [look],
        hooks: [],
        modelFailure: () => RunFailed.make({ message: "The model failed." }),
        disconnectedCallsMessage,
        checkDisconnectedCall: () => Effect.succeed(DisconnectedCallCheck.NotChecked()),
      },
      {
        threadId,
        runId: `run-${run}`,
        conversation: [
          ...(yield* store.thread(threadId)),
          { role: "user", content: "Go on with the Goal task." },
        ],
        resume: [],
        cancel: Effect.never,
      },
    ),
  );
}, Effect.scoped);

const measured = Effect.fnUntraced(function* ({ runs, messages }: Scenario) {
  const store = yield* RunStore;
  yield* Effect.forEach(
    Arr.range(1, runs),
    (run) => store.saveThread(`thread-${run}`, earlierMessages(run, messages)),
    { discard: true, concurrency: 1 },
  );
  yield* Effect.sync(() => globalThis.gc?.());
  const before = getHeapStatistics();
  /** Heap in use and how much later than asked each sample came: the event loop was busy. */
  const samples = yield* Ref.make<ReadonlyArray<{ readonly heap: number; readonly late: number }>>(
    [],
  );
  const sampler = yield* Effect.timed(Effect.sleep(sampleInterval)).pipe(
    Effect.flatMap(([took]) =>
      Ref.update(samples, (taken) => [
        ...taken,
        {
          heap: getHeapStatistics().used_heap_size,
          late: Duration.toMillis(took) - Duration.toMillis(sampleInterval),
        },
      ]),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  const [elapsed] = yield* Effect.timed(
    Effect.forEach(Arr.range(1, runs), oneRun, { discard: true, concurrency: "unbounded" }),
  );
  yield* Fiber.interrupt(sampler);
  const taken = yield* Ref.get(samples);
  const sorted = (value: (sample: (typeof taken)[number]) => number) =>
    Arr.sort(taken.map(value), Order.Number);
  const late = sorted((sample) => sample.late);
  const after = getHeapStatistics();
  yield* Effect.sync(() => globalThis.gc?.());
  return {
    runs,
    messages,
    threadCharacters: messages * messageText.length,
    peakHeapMB: megabytes(sorted((sample) => sample.heap).at(-1) ?? 0),
    committedHeapMB: megabytes(after.total_heap_size),
    keptHeapMB: megabytes(getHeapStatistics().used_heap_size),
    allocatedMB: megabytes(after.total_allocated_bytes - before.total_allocated_bytes),
    peakFootprint: yield* peakFootprint,
    lateP95Ms: Math.round(late[Math.floor(late.length * 0.95)] ?? 0),
    lateMaxMs: Math.round(late.at(-1) ?? 0),
    seconds: Num.round(Duration.toSeconds(elapsed), 1),
  };
});

/** Runs one scenario in this process on a database file of its own, and prints its line. */
const runScenario = (scenario: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "run-memory-" });
    const sqlite = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const opened = new DatabaseSync(path.join(folder, "agent.db"));
        opened.exec("PRAGMA journal_mode = WAL");
        opened.exec("PRAGMA cache_size = -65536");
        migrations.forEach((migration) => opened.exec(migration));
        return opened;
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    const sql = yield* connectionContext(sqlite);
    const store = yield* Effect.provideContext(Layer.build(RunStore.layer), sql);
    const crypto = yield* Layer.build(NodeCrypto.layer);
    const result = yield* Effect.provideContext(
      measured(scenario),
      Context.merge(Context.merge(sql, store), crypto),
    );
    yield* Effect.flatMap(encodeResult(result), Console.log);
  }).pipe(Effect.scoped);

/** Runs every scenario in a process of its own, one after another, and prints each one's line. */
const runAll = Effect.gen(function* () {
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  yield* Effect.forEach(
    scenarios,
    ({ runs, messages }) =>
      runProcess({
        command: process.execPath,
        args: [...process.execArgv, script, String(runs), String(messages)],
      }).pipe(Effect.flatMap(({ stdout }) => Console.log(stdout.trim()))),
    { discard: true, concurrency: 1 },
  );
});

const [runs, messages] = process.argv.slice(2).map(Number);
await (runs === undefined || messages === undefined
  ? nodePlatform.runPromise(runAll)
  : nodePlatform.runPromise(runScenario({ runs, messages })));
