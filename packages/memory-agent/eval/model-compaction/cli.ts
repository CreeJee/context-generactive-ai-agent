/**
 * Compares the app's compaction (arm `current`) with compaction the model drives (arm `folds`, the
 * billion-context design) on one scripted session, with a real model. The session's own turns are
 * scripted, so their requests are measured, not sent; what is sent is what each design asks the
 * model for (summaries, folds) and the probes at checkpoints. Paid: it asks the model.
 *
 *   node --no-warnings eval/model-compaction/cli.ts --provider openai --model gpt-6-astra
 */
import { DatabaseSync } from "node:sqlite";
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import {
  Array as Arr,
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { Command, Flag } from "effect/cli";
import { SecureRandom } from "effect/crypto";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { budgetFor, estimateConversation } from "../../src/agent/compaction.ts";
import { defaultStorageRoot } from "../../src/config/storage-root.ts";
import { memoryAgentLayer } from "../../src/layers.ts";
import { ActiveProvider } from "../../src/providers/active-provider.ts";
import { AuthConnectionState, SubscriptionAccountProvider } from "../../src/providers/contracts.ts";
import { path } from "../../src/runtime/synchronous-path.ts";
import { fakeEmbedderLayer } from "../../src/testing/fake-embedder.ts";
import {
  addUsage,
  type BenchModel,
  effectiveInput,
  noUsage,
  toolLoop,
  type Usage,
} from "./agent.ts";
import { currentSystem, openCurrentArm } from "./current.ts";
import { RunStore } from "../../src/loop/store.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import {
  appendMessages,
  compress,
  compressTool,
  emptyFolds,
  type FoldState,
  hasCompressible,
  foldSystem,
  recallTools,
  rendered,
  renderedTokens,
  status,
} from "./folds.ts";
import { type Probe, probesAt, sessionTurns } from "./workload.ts";

/** What one arm reports. */
interface ArmResult {
  readonly arm: "current" | "folds";
  readonly requests: ReturnType<typeof summarizeArm>;
  readonly perRequest: ReadonlyArray<Measured>;
  readonly auxiliary: {
    readonly kind: "summary" | "compress";
    /** Summaries written, or nudges given. */
    readonly count: number;
    readonly usage: Usage;
    readonly rebuiltRequests?: number;
    readonly folds?: number;
    readonly rejectedCalls?: number;
  };
  readonly checkpoints: ReadonlyArray<Checkpoint>;
  readonly finalSummaryCharacters?: number;
  readonly finalItems?: number;
}

/** One request a design would send for a scripted step, measured. */
interface Measured {
  readonly turn: number;
  readonly tokens: number;
  /** Tokens at its start that are byte for byte the previous request's. */
  readonly sharedPrefix: number;
  readonly overflow: boolean;
}

interface ProbeScore {
  readonly id: string;
  readonly correct: boolean;
  readonly stale: boolean;
  readonly answer: string;
}

interface Checkpoint {
  readonly turn: number;
  /** The model's whole reply to the probes. */
  readonly reply: string;
  readonly contextTokens: number;
  readonly usage: Usage;
  readonly toolCalls: number;
  readonly scores: ReadonlyArray<ProbeScore>;
}

const sameMessage = (left: StoredMessage, right: StoredMessage) =>
  JSON.stringify(left) === JSON.stringify(right);

const measure = (
  previous: ReadonlyArray<StoredMessage>,
  current: ReadonlyArray<StoredMessage>,
  turn: number,
  ceiling: number,
): Measured => {
  const shared = Arr.takeWhile(Arr.zip(previous, current), ([before, now]) =>
    sameMessage(before, now),
  ).length;
  const tokens = estimateConversation(current);
  return {
    turn,
    tokens,
    sharedPrefix: estimateConversation(current.slice(0, shared)),
    overflow: tokens > ceiling,
  };
};

const probeMessage = (asked: ReadonlyArray<Probe>): StoredMessage => ({
  role: "user",
  content: [
    "지금까지의 작업에 대해 아래 질문에 답해 줘. 기억이 확실하지 않으면 도구로 원문을 확인한 뒤 답해. 답은 한 줄에 하나씩 '번호: 답' 형식으로 써.",
    ...asked.map((probe, index) => `${index + 1}. ${probe.question}`),
  ].join("\n"),
});

const scoreAnswers = (asked: ReadonlyArray<Probe>, text: string): ReadonlyArray<ProbeScore> => {
  const lines = text.split("\n");
  const numbered = (line: string) => /^\s*\**\s*(\d+)\s*\**\s*[:.)]/u.exec(line)?.[1];
  return asked.map((probe, index) => {
    // The answer's lines: from the one numbered for it until the next question's (an answer may
    // hold a numbered list of its own).
    const start = lines.findIndex((line) => numbered(line) === String(index + 1));
    const rest = start < 0 ? [] : lines.slice(start + 1);
    const end = rest.findIndex((line) => numbered(line) === String(index + 2));
    const answer =
      start < 0 ? "" : [lines[start], ...(end < 0 ? rest : rest.slice(0, end))].join("\n");
    const correct = probe.expect.every((pattern) => new RegExp(pattern, "iu").test(answer));
    const stale =
      !correct &&
      Option.exists(Option.fromNullishOr(probe.stale), (pattern) =>
        new RegExp(pattern, "iu").test(answer),
      );
    return { id: probe.id, correct, stale, answer: answer.trim() };
  });
};

const summarizeArm = (requests: ReadonlyArray<Measured>) => {
  const tokens = requests.map((request) => request.tokens);
  const total = tokens.reduce((sum, value) => sum + value, 0);
  const shared = requests.slice(1).reduce((sum, request) => sum + request.sharedPrefix, 0);
  return {
    requests: requests.length,
    totalInputTokens: total,
    averageInputTokens: Math.round(total / Math.max(1, requests.length)),
    maxInputTokens: Math.max(0, ...tokens),
    /** Share of all requests' tokens (after the first) that repeat the previous request's start. */
    cacheablePrefixRatio: shared / Math.max(1, total - (requests[0]?.tokens ?? 0)),
    overflows: requests.filter((request) => request.overflow).length,
    /** Each request priced with the start it shares with the previous one read from cache. */
    effectiveInputTokens: Math.round(
      requests.reduce(
        (sum, request, index) =>
          sum + request.tokens - (index === 0 ? 0 : (request.sharedPrefix * 9) / 10),
        0,
      ),
    ),
  };
};

const run = Effect.fn("modelCompaction.run")(function* (options: {
  readonly provider: Option.Option<SubscriptionAccountProvider>;
  readonly model: Option.Option<string>;
  readonly effort: Option.Option<string>;
  readonly window: number;
  readonly turns: number;
  readonly checkpoints: ReadonlyArray<number>;
  readonly arms: ReadonlyArray<"current" | "folds">;
  readonly out: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "model-compaction-" });
  const home = path.join(root, "home");
  yield* fs.makeDirectory(home, { recursive: true });
  yield* fs.copyFile(
    path.join(yield* defaultStorageRoot, "config.json"),
    path.join(root, "config.json"),
  );
  const appLayer = memoryAgentLayer(root, {
    embedder: fakeEmbedderLayer,
    interpretAutomatically: false,
    summarizeAutomatically: false,
    importsHome: home,
    importsWatching: false,
    sweepSecrets: false,
    skillsHome: home,
  });
  // Opened once so the database has its tables, then again once the sign-ins are in it.
  yield* Effect.scoped(Layer.build(appLayer));
  // The app's subscription sign-ins: their rows, copied from the app's database; the tokens stay in
  // the keychain under the same ids.
  yield* Effect.acquireUseRelease(
    Effect.flatMap(defaultStorageRoot, (storage) =>
      Effect.sync(() => ({
        from: new DatabaseSync(path.join(storage, "agent.db"), { readOnly: true }),
        to: new DatabaseSync(path.join(root, "agent.db")),
      })),
    ),
    ({ from, to }) =>
      Effect.sync(() => {
        const insert = to.prepare(
          "INSERT OR IGNORE INTO oauth_profiles(id, provider, label, selected, created_at) VALUES (?, ?, ?, ?, ?)",
        );
        from
          .prepare("SELECT id, provider, label, selected, created_at FROM oauth_profiles")
          .all()
          .forEach((row) =>
            insert.run(
              String(row["id"]),
              String(row["provider"]),
              row["label"] === null ? null : String(row["label"]),
              Number(row["selected"]),
              Number(row["created_at"]),
            ),
          );
      }),
    ({ from, to }) => Effect.sync(() => (from.close(), to.close())),
  );
  const services = yield* Layer.build(appLayer);
  const bench = yield* Effect.provideContext(
    Effect.gen(function* () {
      const active = yield* ActiveProvider;
      const selected = yield* Effect.fromNullishOr(yield* active.selected);
      const base = Option.match(options.provider, {
        onNone: () => selected,
        onSome: (provider) => ({ ...selected, provider }),
      });
      const selection = {
        ...base,
        model: Option.getOrElse(options.model, () => base.model),
        reasoningEffort: Option.getOrElse(options.effort, () => base.reasoningEffort),
      };
      const auth = yield* active.auth(selection);
      if (!AuthConnectionState.$is("signed-in")(auth))
        return yield* Effect.die(`${selection.provider} is not signed in`);
      const resolved = yield* active.resolve(selection);
      return {
        name: `${selection.provider}/${selection.model}@${selection.reasoningEffort}`,
        runtime: resolved.services.runtime,
        selection,
        cheapest: yield* resolved.services.models.cheapestEffort(selection),
      } satisfies BenchModel;
    }),
    services,
  );
  const random = yield* SecureRandom.SecureRandom;
  const ceiling = budgetFor(options.window).inputCeiling;
  const scripted = sessionTurns.slice(0, options.turns);
  yield* Console.log(
    `model ${bench.name} (summaries ${bench.cheapest.reasoningEffort}), window ${options.window}, ${scripted.length} turns, raw ${estimateConversation(scripted.flat())} tokens`,
  );

  const currentArm = Effect.gen(function* () {
    const arm = yield* openCurrentArm({
      model: bench,
      window: options.window,
      store: Context.get(services, RunStore),
      threadId: yield* Effect.provideContext(
        Effect.gen(function* () {
          const project = yield* (yield* Projects).add(
            yield* fs.makeTempDirectoryScoped({ prefix: "model-compaction-project-" }),
          );
          return (yield* (yield* Sessions).create(project.id)).id;
        }),
        services,
      ),
      prefix: {
        tools: [
          ["find_memory", "Find messages of this session in memory by keywords."],
          ["read_evidence", "Read the recorded original of a memory node by its id."],
        ],
        system: [currentSystem],
      },
    });
    const threadId = yield* random.uuidV4();
    const measured = yield* Ref.make<ReadonlyArray<Measured>>([]);
    const last = yield* Ref.make<ReadonlyArray<StoredMessage>>([]);
    const checkpoints = yield* Ref.make<ReadonlyArray<Checkpoint>>([]);
    const record = (messages: ReadonlyArray<StoredMessage>, turn: number) =>
      Effect.gen(function* () {
        const request = yield* arm.request(messages);
        const previous = yield* Ref.getAndSet(last, request);
        yield* Ref.update(measured, (all) => [...all, measure(previous, request, turn, ceiling)]);
      });
    yield* Effect.forEach(scripted, (messages, index) =>
      Effect.gen(function* () {
        const before = scripted.slice(0, index).flat();
        const [user, call, result] = messages;
        yield* record([...before, ...Arr.filter([user], (m) => m !== undefined)], index + 1);
        yield* record(
          [...before, ...[user, call, result].filter((m) => m !== undefined)],
          index + 1,
        );
        const after = [...before, ...messages];
        yield* arm.runEnded(after);
        if (!options.checkpoints.includes(index + 1)) return;
        const asked = probesAt(index + 1);
        const withProbe = [...after, probeMessage(asked)];
        const request = yield* arm.request(withProbe);
        const answer = yield* toolLoop({
          model: bench,
          threadId,
          system: currentSystem,
          history: request,
          tools: arm.recallTools(after),
          maxSteps: 8,
        });
        const scores = scoreAnswers(asked, answer.text);
        yield* Console.log(
          `[current] turn ${index + 1}: ${scores.filter((s) => s.correct).length}/${scores.length} correct`,
        );
        yield* Ref.update(checkpoints, (all) => [
          ...all,
          {
            turn: index + 1,
            reply: answer.text,
            contextTokens: estimateConversation(request),
            usage: answer.usage,
            toolCalls: answer.toolCalls,
            scores,
          },
        ]);
      }),
    );
    return {
      arm: "current" as const,
      requests: summarizeArm(yield* Ref.get(measured)),
      perRequest: yield* Ref.get(measured),
      auxiliary: {
        kind: "summary" as const,
        count: yield* arm.summaries,
        usage: yield* arm.usage,
        rebuiltRequests: yield* arm.rebuilt,
      },
      checkpoints: yield* Ref.get(checkpoints),
      finalSummaryCharacters: Option.match(yield* arm.summary, {
        onNone: () => 0,
        onSome: ({ text }) => text.length,
      }),
    };
  });

  const foldsArm = Effect.gen(function* () {
    const threadId = yield* random.uuidV4();
    const state = yield* Ref.make<FoldState>(emptyFolds);
    const measured = yield* Ref.make<ReadonlyArray<Measured>>([]);
    const last = yield* Ref.make<ReadonlyArray<StoredMessage>>([]);
    const checkpoints = yield* Ref.make<ReadonlyArray<Checkpoint>>([]);
    const usage = yield* Ref.make<Usage>(noUsage);
    const nudges = yield* Ref.make(0);
    const rejected = yield* Ref.make(0);
    const cadence = Math.floor(options.window / 4);
    const nextNudge = yield* Ref.make(cadence);
    const record = (folds: FoldState, turn: number) =>
      Effect.gen(function* () {
        const request = rendered(folds);
        const previous = yield* Ref.getAndSet(last, request);
        yield* Ref.update(measured, (all) => [...all, measure(previous, request, turn, ceiling)]);
      });
    const apply = (request: {
      readonly from: string;
      readonly to: string;
      readonly summary: string;
    }) =>
      Ref.modify(state, (folds) =>
        Result.match(compress({ state: folds, request }), {
          onFailure: (reason): readonly [string, FoldState] => [`Error: ${reason}`, folds],
          onSuccess: (next): readonly [string, FoldState] => [
            `Compressed ${request.from}–${request.to}. Context now ${renderedTokens(next)} tokens.`,
            next,
          ],
        }),
      ).pipe(
        Effect.tap((receipt) =>
          Effect.when(
            Ref.update(rejected, (n) => n + 1),
            Effect.succeed(receipt.startsWith("Error")),
          ),
        ),
      );
    yield* Effect.forEach(scripted, (messages, index) =>
      Effect.gen(function* () {
        const [user, call, result, answer] = messages;
        const withUser = appendMessages({
          state: yield* Ref.get(state),
          added: [user].filter((m) => m !== undefined),
        });
        yield* record(withUser, index + 1);
        yield* record(
          appendMessages({ state: withUser, added: [call, result].filter((m) => m !== undefined) }),
          index + 1,
        );
        yield* Ref.set(
          state,
          appendMessages({
            state: withUser,
            added: [call, result, answer].filter((m) => m !== undefined),
          }),
        );
        const used = renderedTokens(yield* Ref.get(state));
        const due =
          hasCompressible(yield* Ref.get(state)) &&
          (used >= (yield* Ref.get(nextNudge)) || used > options.window * 0.85);
        if (due) {
          yield* Ref.update(nudges, (n) => n + 1);
          const folds = yield* Ref.get(state);
          const nudge = yield* toolLoop({
            model: bench,
            threadId,
            system: foldSystem,
            history: [
              ...rendered(folds),
              {
                role: "user",
                content: `${status({ state: folds, window: options.window })}\n\nCompress completed work now with compress, then reply "done".`,
              },
            ],
            tools: [compressTool(apply)],
            maxSteps: 4,
          });
          yield* Ref.update(usage, (sum) => addUsage({ left: sum, right: nudge.usage }));
          const after = renderedTokens(yield* Ref.get(state));
          yield* Console.log(
            `[folds] turn ${index + 1}: nudge at ${used} tokens -> ${after} (${nudge.toolCalls} calls)`,
          );
          yield* Ref.set(nextNudge, after + cadence);
        }
        if (!options.checkpoints.includes(index + 1)) return;
        const asked = probesAt(index + 1);
        const folds = appendMessages({
          state: yield* Ref.get(state),
          added: [probeMessage(asked)],
        });
        const reply = yield* toolLoop({
          model: bench,
          threadId,
          system: foldSystem,
          history: rendered(folds),
          tools: recallTools(folds),
          maxSteps: 8,
        });
        const scores = scoreAnswers(asked, reply.text);
        yield* Console.log(
          `[folds] turn ${index + 1}: ${scores.filter((s) => s.correct).length}/${scores.length} correct`,
        );
        yield* Ref.update(checkpoints, (all) => [
          ...all,
          {
            turn: index + 1,
            reply: reply.text,
            contextTokens: renderedTokens(folds),
            usage: reply.usage,
            toolCalls: reply.toolCalls,
            scores,
          },
        ]);
      }),
    );
    const final = yield* Ref.get(state);
    return {
      arm: "folds" as const,
      requests: summarizeArm(yield* Ref.get(measured)),
      perRequest: yield* Ref.get(measured),
      auxiliary: {
        kind: "compress" as const,
        count: yield* Ref.get(nudges),
        usage: yield* Ref.get(usage),
        folds: final.folds,
        rejectedCalls: yield* Ref.get(rejected),
      },
      checkpoints: yield* Ref.get(checkpoints),
      finalItems: final.items.length,
    };
  });

  const results: ReadonlyArray<ArmResult> = yield* Effect.forEach(
    options.arms,
    (
      arm,
    ): Effect.Effect<
      ArmResult,
      Effect.Error<typeof currentArm> | Effect.Error<typeof foldsArm>,
      Effect.Services<typeof currentArm> | Effect.Services<typeof foldsArm>
    > => (arm === "current" ? currentArm : foldsArm),
    { concurrency: "unbounded" },
  );
  const report = {
    model: bench.name,
    summaryModel: `${bench.cheapest.model}@${bench.cheapest.reasoningEffort}`,
    window: options.window,
    turns: scripted.length,
    rawTokens: estimateConversation(scripted.flat()),
    results,
  };
  yield* fs.writeFileString(
    options.out,
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(report),
  );
  yield* Console.log(
    results
      .map((result) =>
        [
          `## ${result.arm}`,
          `session requests: avg ${result.requests.averageInputTokens}, max ${result.requests.maxInputTokens}, total ${result.requests.totalInputTokens}, cacheable ${(result.requests.cacheablePrefixRatio * 100).toFixed(1)}%, overflows ${result.requests.overflows}`,
          `${result.auxiliary.kind}: ${result.auxiliary.count} times, ${result.auxiliary.usage.calls} calls, input ${result.auxiliary.usage.input} (cache read ${result.auxiliary.usage.cacheRead}, effective ${effectiveInput(result.auxiliary.usage)}), output ${result.auxiliary.usage.output}`,
          `effective input: session ${result.requests.effectiveInputTokens} + ${result.auxiliary.kind} ${effectiveInput(result.auxiliary.usage)} = ${result.requests.effectiveInputTokens + effectiveInput(result.auxiliary.usage)}`,
          ...result.checkpoints.map(
            (checkpoint) =>
              `turn ${checkpoint.turn}: ${checkpoint.scores.filter((s) => s.correct).length}/${checkpoint.scores.length} correct, ${checkpoint.scores.filter((s) => s.stale).length} stale, context ${checkpoint.contextTokens}, probe input ${checkpoint.usage.input} (cache ${checkpoint.usage.cacheRead}), output ${checkpoint.usage.output}, tools ${checkpoint.toolCalls}`,
          ),
        ].join("\n"),
      )
      .join("\n\n"),
  );
  yield* Console.log(`report: ${options.out}`);
}, Effect.scoped);

const command = Command.make(
  "model-compaction",
  {
    provider: Flag.Literals("provider", SubscriptionAccountProvider.literals).pipe(Flag.optional),
    model: Flag.String("model").pipe(Flag.optional),
    effort: Flag.String("effort").pipe(Flag.optional),
    window: Flag.Int("window").pipe(Flag.withDefault(64_000)),
    turns: Flag.Int("turns").pipe(Flag.withDefault(sessionTurns.length)),
    checkpoints: Flag.String("checkpoints").pipe(
      Flag.withDefault("20,36"),
      Flag.map((text) => text.split(",").map(Number).filter(Number.isInteger)),
    ),
    arms: Flag.String("arms").pipe(
      Flag.withDefault("current,folds"),
      Flag.map((text) =>
        text
          .split(",")
          .filter((arm): arm is "current" | "folds" => arm === "current" || arm === "folds"),
      ),
    ),
    out: Flag.String("out").pipe(Flag.withDefault("model-compaction-report.json")),
  },
  run,
);

Command.run(command, { version: "1.0.0" }).pipe(
  // The script's entry point: the one place its platform services are provided.
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  NodeRuntime.runMain,
);
