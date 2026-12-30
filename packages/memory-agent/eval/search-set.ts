/**
 * The memory search evaluation set: needs from recorded searches and from past rounds, pooled
 * results of several search systems, and grades from a model judge. It replaces "the memory entries the
 * model opened" as the only relevance signal, which rewarded returning what the search returned
 * then. Everything that holds memory text stays in <copy>/search-set; this prints counts and scores.
 *
 *   node --no-warnings eval/search-set.ts <command> <copy> …   (--help lists the commands)
 *
 * <copy> is a copy of a storage folder (agent.db, vectors/, models/), such as
 * node_modules/.vp-tmp/cga-bench, which git ignores. The usual order: recorded,
 * rounds, pool, judge, then score; a new search system writes a run, judge grades what only it
 * returned, and score compares it with the others. `rerank` reorders other runs' top ids with a
 * local reranker model as another run. `user-statements` adds needs in the shape of a run's own lookup query,
 * and `rerank-inputs` runs the engine's reranker over the engine's candidates with its input made in several
 * ways, a run each.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { SubscriptionAccountProvider } from "../src/providers/contracts.ts";
import { searchTuning, type SearchTuning } from "../src/memory/search.ts";
import { copyDatabase, copyLayer } from "./copy-storage.ts";
import { agreement, judgeCheck, judgePools } from "./search-set/judge.ts";
import { EvalModel } from "./search-set/model.ts";
import { searchRuns } from "./search-set/pool.ts";
import { buildRecorded } from "./search-set/recorded.ts";
import { RerankDevice, RerankDtype, rerankRun } from "./search-set/rerank.ts";
import { rerankInputs } from "./search-set/rerank-inputs.ts";
import { writeRounds } from "./search-set/rounds.ts";
import { scoreRuns } from "./search-set/score.ts";
import { writeUserStatements } from "./search-set/user-statements.ts";

const copy = Argument.Directory("copy", { mustExist: true }).pipe(
  Argument.withDescription("a copy of a storage folder: agent.db, vectors/, models/"),
);
const model = Flag.String("model").pipe(
  Flag.withDescription("another model, by id: of the selected provider, or of --provider"),
  Flag.optional,
);
const provider = Flag.Literals("provider", SubscriptionAccountProvider.literals).pipe(
  Flag.withDescription(
    "a subscription provider other than the selected one, set up in the engine; name its model with --model",
  ),
  Flag.optional,
);
const concurrency = Flag.Int("concurrency").pipe(
  Flag.withDescription("model calls at once"),
  Flag.withDefault(2),
);
const TuningOverride = Schema.Struct({
  vectorCut: Schema.optional(Schema.Finite),
  vectorWeight: Schema.optional(Schema.Finite),
  textWeight: Schema.optional(Schema.Finite),
  morphWeight: Schema.optional(Schema.Finite),
  exactTextWeight: Schema.optional(Schema.Finite),
  otherProjectMerge: Schema.optional(Schema.Literals(["alternate", "append"])),
});
/** The engine's tuning with the fields the flag names replaced. */
const tuning = Flag.String("tuning").pipe(
  Flag.withDescription("JSON of search tuning fields to replace"),
  Flag.withSchema(Schema.fromJsonString(TuningOverride)),
  Flag.map((override): SearchTuning => ({
    ...searchTuning,
    ...Object.fromEntries(Object.entries(override).filter(([, value]) => value !== undefined)),
  })),
  Flag.optional,
);

/** The model, for the steps that ask it, beside the copy's database read-only. */
const withModel = (
  storage: string,
  provider: Option.Option<SubscriptionAccountProvider>,
  model: Option.Option<string>,
) => Layer.merge(copyDatabase(storage), EvalModel.layer({ storage, provider, model }));

const recorded = Command.make("recorded", { copy }, ({ copy }) => buildRecorded(copy)).pipe(
  Command.withDescription("needs and items from recorded find_memory calls"),
  Command.provide(({ copy }) => copyDatabase(copy)),
);

const rounds = Command.make(
  "rounds",
  {
    copy,
    provider,
    model,
    concurrency,
    count: Flag.Int("count").pipe(
      Flag.withDescription("rounds in all, counting those already written or skipped"),
      Flag.withDefault(160),
    ),
  },
  ({ copy, count, concurrency }) => writeRounds({ storage: copy, count, concurrency }),
).pipe(
  Command.withDescription("needs the model writes from past rounds, drawn across age and language"),
  Command.provide(({ copy, provider, model }) => withModel(copy, provider, model)),
);

const pool = Command.make("pool", { copy }, ({ copy }) =>
  searchRuns({ storage: copy, engine: Option.some("engine"), channels: true, rerank: false }),
).pipe(
  Command.withDescription("the engine search and the native read's vector, text and morph lists"),
  Command.provide(({ copy }) =>
    copyLayer({ storage: copy, tuning: Option.none(), reranker: false }),
  ),
);

const engineRun = Command.make(
  "engine-run",
  {
    copy,
    tuning,
    name: Flag.String("name").pipe(Flag.withDescription("the run's name")),
    rerank: Flag.Boolean("rerank").pipe(
      Flag.withDescription("reorder the matches with the local reranker, as find_memory does"),
    ),
  },
  ({ copy, name, rerank }) =>
    searchRuns({ storage: copy, engine: Option.some(name), channels: false, rerank }),
).pipe(
  Command.withDescription("the engine search alone, with a tuning override, as another run"),
  Command.provide(({ copy, tuning, rerank }) =>
    copyLayer({ storage: copy, tuning, reranker: rerank }),
  ),
);

const rerank = Command.make(
  "rerank",
  {
    copy,
    name: Flag.String("name").pipe(Flag.withDescription("the run's name")),
    model: Flag.String("model").pipe(
      Flag.withDescription("the reranker's Hugging Face model id, with ONNX weights"),
    ),
    candidates: Argument.String("run").pipe(
      Argument.withDescription("runs whose top ids are reranked"),
      Argument.variadic({ min: 1 }),
    ),
    depth: Flag.Int("depth").pipe(
      Flag.withDescription("ids taken from each candidate run"),
      Flag.withDefault(10),
    ),
    maxTokens: Flag.Int("max-tokens").pipe(
      Flag.withDescription("tokens of one query and memory entry text pair"),
      Flag.withDefault(256),
    ),
    dtype: Flag.Literals("dtype", RerankDtype.literals).pipe(Flag.withDefault("fp32")),
    device: Flag.Literals("device", RerankDevice.literals).pipe(Flag.withDefault("webgpu")),
  },
  ({ copy, ...options }) => rerankRun({ storage: copy, ...options }),
).pipe(
  Command.withDescription("a local reranker's order of other runs' top ids, as a run"),
  Command.provide(({ copy }) => copyDatabase(copy)),
);

const userStatements = Command.make(
  "user-statements",
  {
    copy,
    any: Flag.Int("any").pipe(
      Flag.withDescription("statements drawn from all of them, counting those already written"),
      Flag.withDefault(150),
    ),
    long: Flag.Int("long").pipe(
      Flag.withDescription(
        "statements drawn from those whose query is longer than the reranker reads, counting those already written",
      ),
      Flag.withDefault(150),
    ),
  },
  ({ copy, any, long }) => writeUserStatements({ storage: copy, any, long }),
).pipe(
  Command.withDescription("recall needs with a run's own lookup query, as `latest-first` items"),
  Command.provide(({ copy }) => copyDatabase(copy)),
);

const inputs = Command.make(
  "rerank-inputs",
  {
    copy,
    name: Flag.String("name").pipe(Flag.withDescription("the runs' name prefix")),
    depth: Flag.Int("depth").pipe(
      Flag.withDescription("ids taken from each of the vector, morph and text runs"),
      Flag.withDefault(10),
    ),
  },
  ({ copy, name, depth }) => rerankInputs({ storage: copy, name, depth }),
).pipe(
  Command.withDescription(
    "the engine's reranker over the engine's candidates, its input made in several ways, a run each",
  ),
  Command.provide(({ copy }) => copyDatabase(copy)),
);

const judge = Command.make(
  "judge",
  {
    copy,
    provider,
    model,
    concurrency,
    runs: Argument.String("run").pipe(
      Argument.withDescription("runs to pool; none pools every run"),
      Argument.variadic(),
    ),
    depth: Flag.Int("depth").pipe(
      Flag.withDescription("ids pooled per item and run"),
      Flag.withDefault(20),
    ),
  },
  ({ copy, runs, depth, concurrency }) => judgePools({ storage: copy, runs, depth, concurrency }),
).pipe(
  Command.withDescription("grades the pooled pairs not graded yet"),
  Command.provide(({ copy, provider, model }) => withModel(copy, provider, model)),
);

const check = Command.make(
  "judge-check",
  {
    copy,
    provider,
    model,
    concurrency,
    share: Flag.Finite("share").pipe(
      Flag.withDescription("the share of needs to grade again, 0 to 1"),
      Flag.withDefault(0.1),
    ),
  },
  ({ copy, share, concurrency }) => judgeCheck({ storage: copy, share, concurrency }),
).pipe(
  Command.withDescription("a second model grades a share of the graded pairs"),
  Command.provide(({ copy, provider, model }) => withModel(copy, provider, model)),
);

const agree = Command.make(
  "agreement",
  {
    copy,
    model: Flag.String("model").pipe(
      Flag.withDescription("the second model as its grades name it: provider/model"),
    ),
  },
  ({ copy, model }) => agreement({ storage: copy, model }),
).pipe(Command.withDescription("how the second model's grades agree with the main judge's"));

const score = Command.make(
  "score",
  {
    copy,
    runs: Argument.String("run").pipe(
      Argument.withDescription("runs to score; the first is the baseline"),
      Argument.variadic({ min: 1 }),
    ),
    complete: Flag.Boolean("complete").pipe(
      Flag.withDescription("only items whose top 10 every run has graded"),
    ),
  },
  ({ copy, runs, complete }) => scoreRuns({ storage: copy, runs, complete }),
).pipe(Command.withDescription("the runs' scores, by slice"));

const searchSet = Command.make("search-set").pipe(
  Command.withDescription("the memory search evaluation set"),
  Command.withSubcommands([
    recorded,
    rounds,
    userStatements,
    pool,
    engineRun,
    rerank,
    inputs,
    judge,
    check,
    agree,
    score,
  ]),
);

Command.run(searchSet, { version: "1.0.0" }).pipe(
  // The script's entry point: the one place its platform services are provided.
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
