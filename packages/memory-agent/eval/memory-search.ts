import { runNativeEffect } from "../src/runtime/native-effect.ts";
import { isTruthy } from "../src/truthy.ts";
// Memory search evaluation with the real embedding model and the lexical index, on two sets: Korean
// decisions (memory-search-samples.ts) and what coding sessions leave behind (memory-search-technical.ts).
// The model must already be under ~/.context-generactive-agent/models (the engine downloads it).
//   vp run eval:memory-search                     all configurations, both sets
//   vp run eval:memory-search "trigram + morph"   one configuration
//   --models-root <dir>                    read the models from <dir>/models instead (a copy)
import { NodeServices } from "@effect/platform-node";
import { Console, Context, Effect, FileSystem, Layer, Schema } from "effect";
import { nodePlatform } from "../src/runtime/node-platform.ts";
import { path } from "../src/runtime/synchronous-path.ts";
const { join } = path;
import { SecretStore } from "../src/secrets/store.ts";
import { EngineDataDirectory, defaultStorageFolder } from "../src/settings/storage-folder.ts";
import { memoryAgentLayer } from "../src/layers.ts";
import { Embedder } from "../src/memory/embedding/embedder.ts";
import { localModel, modelFile } from "../src/memory/embedding/models.ts";
import { searchTuning, type SearchTuning } from "../src/memory/search.ts";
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

const modelsRootAt = process.argv.indexOf("--models-root");
const modelsRoot = modelsRootAt === -1 ? undefined : process.argv.splice(modelsRootAt, 2)[1];
const tuningAt = process.argv.indexOf("--tuning");
const TuningOverride = Schema.Struct({
  vectorCut: Schema.optional(Schema.Finite),
  vectorWeight: Schema.optional(Schema.Finite),
  textWeight: Schema.optional(Schema.Finite),
  morphWeight: Schema.optional(Schema.Finite),
  exactTextWeight: Schema.optional(Schema.Finite),
  otherProjectMerge: Schema.optional(Schema.Literals(["alternate", "append"])),
});
// The evaluation's tuning override exists only when --tuning was given
// (exactOptionalPropertyTypes), so the value is built whole from the engine defaults.
const tuning: SearchTuning | undefined =
  tuningAt === -1
    ? undefined
    : {
        ...searchTuning,
        ...Object.fromEntries(
          Object.entries(
            await Effect.runPromise(
              Schema.decodeEffect(Schema.fromJsonString(TuningOverride))(
                process.argv.splice(tuningAt, 2)[1] ?? "{}",
              ),
            ),
          ).filter(([, value]) => value !== undefined),
        ),
      };
const home = modelsRoot ?? (await Effect.runPromise(defaultStorageFolder));
const embeddingModel = join(home, "models", localModel.id, modelFile("cpu"));
const modelFound = await nodePlatform.runPromise(
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(embeddingModel)),
);
if (!modelFound) throw new Error(`model missing: ${embeddingModel}`);

const sharedModels = EngineDataDirectory.layer(home);
const embedder = Embedder.localFile("gpu").pipe(Layer.provide(sharedModels));
const quantized = Embedder.localFile("cpu").pipe(Layer.provide(sharedModels));

interface Configuration {
  readonly name: string;
  readonly embedder: Layer.Layer<Embedder>;
  /** Trigram and short substring ranking; "trigram" in the name. */
  readonly text: boolean;
  /** Morph term ranking; "morph" in the name. */
  readonly morph: boolean;
}

const configurations: readonly Configuration[] = [
  { name: "vector + trigram", embedder, text: true, morph: false },
  { name: "vector + trigram + morph", embedder, text: true, morph: true },
  { name: "vector", embedder, text: false, morph: false },
  { name: "vector + morph", embedder, text: false, morph: true },
  { name: "vector(cpu file) + trigram", embedder: quantized, text: true, morph: false },
  { name: "vector(cpu file) + trigram + morph", embedder: quantized, text: true, morph: true },
  { name: "vector(cpu file) + morph", embedder: quantized, text: false, morph: true },
  { name: "trigram", embedder: noEmbedder, text: true, morph: false },
  { name: "trigram + morph", embedder: noEmbedder, text: true, morph: true },
  { name: "morph", embedder: noEmbedder, text: false, morph: true },
];

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const evaluate = Effect.fn("eval.evaluate")(function* (
  configuration: Configuration,
  set: MemorySearchSet,
) {
  const platform = yield* Layer.build(NodeServices.layer);
  const fs = Context.get(platform, FileSystem.FileSystem);
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "memory-agent-search-scores-" }),
  );
  const projectRoot = join(base, "project");
  yield* fs.makeDirectory(projectRoot);
  const servicesContext = yield* Layer.build(
    memoryAgentLayer(join(base, "storage"), {
      embedder: configuration.embedder,
      interpretAutomatically: false,
      secrets: SecretStore.memory,
      skillsHome: join(base, "home"),
      searchTuning: { ...tuning, text: configuration.text, morph: configuration.morph },
    }),
  );
  return yield* Effect.provideContext(
    Effect.gen(function* () {
      const { id: projectId } = yield* (yield* Projects).add(projectRoot);
      const keys = yield* recordSessions({ projectId, sessions: set.sessions });
      const indexMs = yield* indexRecorded;
      const asked = yield* askQueries({ projectId, keys, queries: set.queries });
      return { indexMs, ...scoreAnswers(asked) };
    }),
    servicesContext,
  );
}, Effect.scoped);

/** Every configuration on both sets, or only the configuration `only` names. */
const printScores = (only: string | undefined) =>
  Effect.forEach(
    memorySearchSets.flatMap((set) =>
      configurations
        .filter((configuration) => !isTruthy(only) || configuration.name === only)
        .map((configuration) => ({ set, configuration })),
    ),
    ({ set, configuration }) =>
      Effect.flatMap(
        evaluate(configuration, set),
        ({ total, top1, top3, top5, mrr, indexMs, msPerQuery, misses }) =>
          Console.log(
            [
              `## ${set.name} · ${configuration.name}: top1 ${top1}/${total}, top3 ${top3}/${total}, top5 ${top5}/${total}, MRR ${mrr} (index ${indexMs} ms, ${Math.round(msPerQuery)} ms/query)`,
              ...misses.map((miss) => `  - ${miss}`),
            ].join("\n"),
          ),
      ),
    { discard: true, concurrency: 1 },
  );

// The configuration name is the first argument that is not a flag or a flag's value.
const arguments_ = process.argv.slice(2);
const only = arguments_.find(
  (argument, index) =>
    !argument.startsWith("--") &&
    arguments_[index - 1] !== "--models-root" &&
    arguments_[index - 1] !== "--tuning",
);
await runNativeEffect(printScores(only));
