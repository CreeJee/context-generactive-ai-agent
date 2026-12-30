// Memory search comparison: times each stage of the search pipeline separately so a recall or
// latency problem can be pinned to the stage that causes it. Every stage records both memory search sets
// (memory-search-questions.ts) in one project of its own temporary storage folder.
//   node --no-warnings eval/memory-comparison.ts            all stages, both sets
//   node --no-warnings eval/memory-comparison.ts fake-embed  one stage
// Stages:
//   fake-embed  deterministic hashed vectors + trigram              → isolates the vector+fusion path
//   fts-only    no embedder + trigram                               → the text channel alone
//   morph-only  no embedder + morph terms                           → the morpheme channel alone
//   real-embed  the local model (cpu file, else gpu file) + trigram → model quality vs the fake baseline
//   full        the local model + morph terms + trigram             → the production configuration
// Model stages read the model files under the real storage folder; where they are unreadable the
// stage is skipped with the reason instead of failing the whole run.
import {
  Array as Arr,
  Cause,
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  MutableRef,
  Option,
  Result,
} from "effect";
import { nodePlatform } from "../src/runtime/node-platform.ts";
import { fakeEmbedderLayer } from "../src/testing/fake-embedder.ts";
import { path } from "../src/runtime/synchronous-path.ts";
const { join } = path;
import { SecretStore } from "../src/secrets/store.ts";
import { EngineDataDirectory, defaultStorageFolder } from "../src/settings/storage-folder.ts";
import { memoryAgentLayer } from "../src/layers.ts";
import { Embedder } from "../src/memory/embedding/embedder.ts";
import { type EmbeddingRole, localModel, modelFile } from "../src/memory/embedding/models.ts";
import { Projects } from "../src/projects/projects.ts";
import {
  askQueries,
  indexRecorded,
  noEmbedder,
  memorySearchSets,
  recordSessions,
  scoreAnswers,
  type MemorySearchSet,
} from "./memory-search-questions.ts";

// The comparison runs from packages/memory-agent like the other eval scripts.
const repoRoot = join(process.cwd(), "..", "..");
// Temp roots live under the repo's gitignored node_modules: restricted environments may deny
// the system tmpdir and the real storage folder alike.
const tmpBase = join(repoRoot, "node_modules", ".vp-tmp");
const storagePrefix = "memory-comparison-";
const printedMisses = 6;

const home = await Effect.runPromise(defaultStorageFolder);

interface Stage {
  readonly name: string;
  readonly detail: string;
  readonly embedder: Layer.Layer<Embedder>;
  /** Trigram and short substring ranking on top of the vector channel. */
  readonly text: boolean;
  /** Morph term ranking on top of the vector channel. */
  readonly morph: boolean;
}

const modelIsReadable = (mode: "cpu" | "gpu") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(join(home, "models", localModel.id, modelFile(mode))),
  ).pipe(
    Effect.map((info) => Number(info.size) > 0),
    Effect.orElseSucceed(() => false),
  );
const readableModes = await nodePlatform.runPromise(
  Effect.filter(["cpu", "gpu"] as const, modelIsReadable),
);
const modelStages = Option.match(Arr.head(readableModes), {
  onNone: (): readonly Stage[] => [],
  onSome: (mode) => {
    // The models are the engine's own; a stage's temporary storage would download them again.
    const embedder = Embedder.localFile(mode).pipe(Layer.provide(EngineDataDirectory.layer(home)));
    const model = `로컬 모델(${mode} 파일)`;
    return [
      { name: "real-embed", detail: `${model} + trigram`, embedder, text: true, morph: false },
      { name: "full", detail: `${model} + 형태소 + trigram`, embedder, text: true, morph: true },
    ];
  },
});

const stages: readonly Stage[] = [
  {
    name: "fake-embed",
    detail: "레포의 가짜 임베더(문자 trigram SHA-256) + trigram",
    embedder: fakeEmbedderLayer,
    text: true,
    morph: false,
  },
  {
    name: "fts-only",
    detail: "임베더 없음 + trigram",
    embedder: noEmbedder,
    text: true,
    morph: false,
  },
  {
    name: "morph-only",
    detail: "임베더 없음 + 형태소",
    embedder: noEmbedder,
    text: false,
    morph: true,
  },
  ...modelStages,
];

/** The embedder, adding the time each embedding took to `embedNanos`. */
const timedEmbedder = (
  embedder: Layer.Layer<Embedder>,
  embedNanos: MutableRef.MutableRef<bigint>,
) =>
  Layer.flatMap(embedder, (context) => {
    const inner = Context.get(context, Embedder);
    return Layer.succeed(Embedder, {
      ...inner,
      embed: (texts: readonly string[], role: EmbeddingRole) => {
        const startedAt = process.hrtime.bigint();
        return Effect.tap(inner.embed(texts, role), () =>
          Effect.sync(() =>
            MutableRef.update(embedNanos, (total) => total + process.hrtime.bigint() - startedAt),
          ),
        );
      },
    });
  });

/** One stage's seeding, indexing and timed queries inside its own runtime. */
const runStageEffects = Effect.fn("memorySearch.stage.effects")(function* (
  stage: Stage,
  embedNanos: MutableRef.MutableRef<bigint>,
) {
  // The comparison's project root is the package directory itself, like the product registering the
  // folder it runs in; the temporary storage folder lives outside it under node_modules/.vp-tmp.
  const { id: projectId } = yield* (yield* Projects).add(process.cwd());
  const keys = yield* recordSessions({
    projectId,
    sessions: memorySearchSets.flatMap(({ sessions }) => sessions),
  });
  const indexMs = yield* indexRecorded;
  // Only the queries' embedding counts from here on.
  MutableRef.set(embedNanos, 0n);
  const answered = yield* Effect.forEach(
    memorySearchSets,
    ({ name, queries }) =>
      Effect.map(askQueries({ projectId, keys, queries }), (asked) => ({ name, asked })),
    { concurrency: 1 },
  );
  const allAsked = answered.flatMap(({ asked }) => asked);
  return {
    name: stage.name,
    /** The vector channel is absent by design, so its degraded and unindexed signals are expected. */
    withoutEmbedder: stage.embedder === noEmbedder,
    indexMs,
    embedMsPerQuery: Number(MutableRef.get(embedNanos)) / 1e6 / allAsked.length,
    // What the last search reported.
    unindexed: Option.match(Arr.last(allAsked), {
      onNone: () => -1,
      onSome: ({ unindexed }) => unindexed,
    }),
    degraded: Arr.dedupe(allAsked.flatMap(({ degraded }) => degraded)),
    sets: answered.map(({ name, asked }) => ({ name, ...scoreAnswers(asked) })),
  };
});
type StageResult = Effect.Success<ReturnType<typeof runStageEffects>>;

/** Runs a stage in its own storage. Fails with the reason, however the stage failed. */
const evaluateStage = Effect.fn("memorySearch.stage")(function* (stage: Stage) {
  const fs = yield* FileSystem.FileSystem;
  // Not scoped: the node process may die before Effect finalizers would run; a stale temp root
  // only costs disk, while a leaked one inside the FS module could block the next run.
  const base = yield* fs.makeTempDirectory({ directory: tmpBase, prefix: storagePrefix });
  const embedNanos = MutableRef.make(0n);
  // The stage runs inside the layer's own scope: scoping the build alone would release the one
  // SQLite connection before the stage runs (eval/memory-search.ts owns its scope the same way).
  const result = yield* memoryAgentLayer(join(base, "storage"), {
    embedder: timedEmbedder(stage.embedder, embedNanos),
    searchTuning: { text: stage.text, morph: stage.morph },
    interpretAutomatically: false,
    summarizeAutomatically: false,
    redactStoredSecrets: false,
    importsHome: join(base, "conversation-imports"),
    watchConversationImports: false,
    secrets: SecretStore.memory,
    skillsHome: join(base, "home"),
    goalTaskWorktreesBase: join(base, "goal-board"),
  }).pipe(
    Layer.build,
    Effect.flatMap((servicesContext) =>
      Effect.provideContext(runStageEffects(stage, embedNanos), servicesContext),
    ),
    Effect.scoped,
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      // Tagged schema errors render empty `message`s; the tag and fields are the reason.
      const reason =
        error instanceof Error && error.message.length > 0
          ? error.message
          : `${error instanceof Error ? "" : String(error)}${Cause.pretty(cause)
              .split("\n")
              .filter((line) => line.trim().length > 0)
              .slice(-6)
              .join(" | ")}`;
      return Effect.fail(reason.slice(0, 400));
    }),
  );
  yield* fs.remove(base, { recursive: true, force: true });
  return result;
});

/** What the run prints for a stage that finished: each set's numbers, then its signals and misses. */
const stageLines = (result: StageResult): readonly string[] => {
  const expected = result.withoutEmbedder ? " (임베더 없음 스테이지라 예상)" : "";
  const misses = result.sets.flatMap((set) => Arr.take(set.misses, printedMisses));
  return [
    ...result.sets.map(
      (set) =>
        `  ${set.name.padEnd(9)}: top1 ${set.top1}/${set.total} top3 ${set.top3}/${set.total} top5 ${set.top5}/${set.total} MRR ${set.mrr} | index ${result.indexMs}ms, search ${set.msPerQuery.toFixed(1)}ms/query (max ${set.maxQueryMs}ms), embed ${result.embedMsPerQuery.toFixed(1)}ms/query`,
    ),
    `  unindexed ${result.unindexed}${expected} | degraded ${
      result.degraded.length > 0 ? `${result.degraded.join(",")}${expected}` : "없음"
    }`,
    ...(misses.length > 0
      ? [
          `  misses (세트마다 처음 ${printedMisses}개까지):`,
          ...misses.map((miss) => `    ✗ ${miss}`),
        ]
      : []),
  ];
};

const only = process.argv.slice(2).find((argument) => argument !== "--");
const results = await nodePlatform.runPromise(
  Effect.forEach(
    stages.filter((stage) => only === undefined || stage.name === only),
    (stage) =>
      // A failed stage is one failed stage, not a dead run.
      Effect.result(evaluateStage(stage)).pipe(
        Effect.tap((result) =>
          Console.log(
            [
              `\n== stage ${stage.name} — ${stage.detail} ==`,
              ...Result.match(result, {
                onFailure: (reason) => [`  failed: ${String(reason)}`],
                onSuccess: stageLines,
              }),
            ].join("\n"),
          ),
        ),
      ),
    { concurrency: 1 },
  ),
);
const finished = Arr.getSuccesses(results);

// Verdict: which stage explains what the numbers show. Every line names the comparison behind it.
/** The share of a set's queries a stage answered within its first three matches, if it finished. */
const top3 = (stageName: string, setName: string) =>
  Arr.findFirst(finished, ({ name }) => name === stageName).pipe(
    Option.flatMap(({ sets }) => Arr.findFirst(sets, ({ name }) => name === setName)),
    Option.map((set) => set.top3 / set.total),
  );
/** How far one stage's top3 is above another's, when both stages ran. */
const gap = (above: Option.Option<number>, below: Option.Option<number>) =>
  Option.zipWith(above, below, (high, low) => high - low);
/** The verdict lines one set's numbers support, in the order the stages compare. */
const setVerdict = (set: MemorySearchSet): readonly string[] => {
  const textChannel = top3("fts-only", set.name);
  const fakeChannel = top3("fake-embed", set.name);
  const realChannel = top3("real-embed", set.name);
  return Arr.getSomes([
    textChannel.pipe(
      Option.filter((channel) => channel < 0.25),
      Option.map(
        (channel) =>
          `- [${set.name}] trigram FTS 채널 자체가 거의 회수하지 못함 (top3 ${Math.round(channel * 100)}%): 세그먼트·FTS 인덱스·매치 구성을 의심`,
      ),
    ),
    gap(fakeChannel, textChannel).pipe(
      Option.map((textDelta) =>
        textDelta >= -0.05
          ? `- [${set.name}] 벡터 경로(가짜 임베더)는 FTS 대비 top3 ${Math.round(textDelta * 100)}%p — ${textDelta > 0.05 ? "정상 범위" : "기여가 작음"}`
          : `- [${set.name}] 가짜 해시 임베더가 FTS보다 top3 ${Math.round(-textDelta * 100)}%p 낮음 — 랩용 해시 벡터의 한계로 보며 제품 실패로 읽지 않음`,
      ),
    ),
    gap(realChannel, fakeChannel).pipe(
      Option.map((modelDelta) =>
        modelDelta >= 0
          ? `- [${set.name}] 실제 모델이 가짜 대비 top3 +${Math.round(modelDelta * 100)}%p — 임베딩 채널 정상`
          : `- [${set.name}] 실제 모델이 가짜 대비 top3 ${Math.round(modelDelta * 100)}%p — 모델 로딩·identity·청킹 문제를 의심`,
      ),
    ),
    top3("morph-only", set.name).pipe(
      Option.filter((morphChannel) => morphChannel < 0.1),
      Option.map(
        (morphChannel) =>
          `- [${set.name}] 형태소 채널 단독 top3 ${Math.round(morphChannel * 100)}% — 용어 추출이 이 코퍼스에서 거의 매치하지 않음`,
      ),
    ),
    gap(top3("full", set.name), realChannel).pipe(
      Option.map((morphDelta) =>
        morphDelta >= 0
          ? `- [${set.name}] 형태소 추가가 top3 +${Math.round(morphDelta * 100)}%p`
          : `- [${set.name}] 형태소 추가가 top3 ${Math.round(morphDelta * 100)}%p — 퓨전에서 형태소 용어가 방해할 수 있음`,
      ),
    ),
  ]);
};
const withEmbedder = finished.filter(({ withoutEmbedder }) => !withoutEmbedder);
const degradedStages = withEmbedder
  .filter(({ degraded }) => degraded.includes("vector"))
  .map(({ name }) => name);
const unindexedStages = withEmbedder
  .filter(({ unindexed }) => unindexed > 0)
  .map(({ name, unindexed }) => `${name}(${unindexed})`);
await nodePlatform.runPromise(
  Console.log(
    [
      ...(modelStages.length === 0
        ? [
            `\n== stage real-embed / full — skipped: 로컬 임베딩 모델 파일을 읽을 수 없음 (${join(home, "models", localModel.id)}) ==`,
          ]
        : []),
      "\n== verdict ==",
      ...memorySearchSets.flatMap(setVerdict),
      ...(degradedStages.length > 0
        ? [
            `- 임베더가 실행 중 실패한 단계: ${degradedStages.join(", ")} (degraded vector) — 모델 로딩/워커 실패`,
          ]
        : []),
      ...(unindexedStages.length > 0
        ? [
            `- 인덱싱이 끝까지 비우지 못한 단계: ${unindexedStages.join(", ")} — indexAll 드레인 실패 의심`,
          ]
        : []),
    ].join("\n"),
  ),
);
