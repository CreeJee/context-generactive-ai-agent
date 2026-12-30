/**
 * Measures the vector index's 4-bit quantization loss on a copy of a real storage folder.
 *
 *   node --no-warnings eval/quantization-loss.ts <storage copy> [--entries 2000] [--queries 40]
 *     [--json <file>]
 *
 * Re-embeds sampled memory entry texts with the model file that made the copy's vectors, adds those
 * vectors to a fresh 4-bit index (the same quantization the production index stores), and compares,
 * per query, the exact inner-product ranking with the 4-bit ranking over the same vectors. Numbers
 * only: the engine keeps its quantization; this records what it costs,
 * it does not change it. Query vectors come from the copy's relevance set when it exists, else
 * from the project's newest user texts. Nothing it reads is printed but counts and scores.
 */
import { Array as Arr } from "effect";
import * as Num from "effect/Number";
import { DatabaseSync } from "node:sqlite";
import { NodeFileSystem } from "@effect/platform-node";
import {
  Console,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Option,
  Schema,
} from "effect";
import { loadTurbovec } from "../../turbovec/index.js";
import { runNativeEffect } from "../src/runtime/native-effect.ts";
import { StorageFolder } from "../src/settings/storage-folder.ts";
import { Embedder } from "../src/memory/embedding/embedder.ts";
import { identityMode } from "./copy-storage.ts";
import { path } from "../src/runtime/synchronous-path.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv.splice(at, 2)[1];
};
const memoryEntryCount = Number(flag("--entries") ?? "2000");
const queryCount = Number(flag("--queries") ?? "40");
const jsonOut = flag("--json");
const storage = argv[0];
if (storage === undefined) {
  await Effect.runPromise(
    Console.error(
      "usage: quantization-loss.ts <storage copy> [--entries 2000] [--queries 40] [--json <file>]",
    ),
  );
  process.exit(2);
}

const db = new DatabaseSync(path.join(storage, "agent.db"), { readOnly: true });
const top = (
  await Effect.runPromise(
    Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ embedder: Schema.String, n: Schema.Finite })),
    )(
      db
        .prepare(
          "SELECT embedder, count(*) AS n FROM memory_entry_vectors GROUP BY embedder ORDER BY n DESC LIMIT 1",
        )
        .all(),
    ),
  )
)[0];
if (top === undefined) throw new Error("no vectors in the copy");
// The mode whose file made the copy's vectors, the one whose identity they carry: the engine
// re-embeds with the same weights, so the exact ranking is over production's own vectors.
const mode = Option.getOrThrowWith(
  identityMode(top.embedder),
  () => new Error(`the copy's vectors are not the local model's (${top.embedder})`),
);
const project = (
  await Effect.runPromise(
    Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ project_id: Schema.String })))(
      db
        .prepare(
          "SELECT project_id, count(*) AS n FROM memory_entries GROUP BY project_id ORDER BY n DESC LIMIT 1",
        )
        .all(),
    ),
  )
)[0].project_id;
const texts = (
  await Effect.runPromise(
    Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ text: Schema.String })))(
      db
        .prepare(
          // substr keeps a whole-memory entry sample within the model's token window: the production indexer
          // would chunk longer texts, and a truncated re-embedding would not be its ground truth.
          "SELECT substr(text, 1, 4000) AS text FROM memory_entries WHERE project_id = ? AND length(trim(text)) > 0 ORDER BY seq DESC LIMIT ?",
        )
        .all(project, memoryEntryCount),
    ),
  )
).map((row) => row.text);

const QueryItem = Schema.Struct({
  group: Schema.Literals(["find", "recall"]),
  query: Schema.String,
});
// The project's newest user texts, which stand in for queries the relevance set does not have.
const userTexts = (
  await Effect.runPromise(
    Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ text: Schema.String })))(
      db
        .prepare(
          "SELECT text FROM memory_entries WHERE project_id = ? AND kind = 'user' AND length(trim(text)) > 0 ORDER BY seq DESC LIMIT ?",
        )
        .all(project, queryCount),
    ),
  )
).map((row) => row.text);
db.close();

/** The relevance set's queries, or none when this copy has no set (or a line of it is not one). */
const relevanceQueries = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(QueryItem));
  const lines = (yield* fs.readFileString(path.join(storage, "relevance.jsonl")))
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return (yield* Effect.forEach(lines, (line) => decodeItem(line), { concurrency: 1 })).map(
    (item) => item.query,
  );
}).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

interface QueryRow {
  readonly overlap5: number;
  readonly overlap12: number;
  readonly top1Same: boolean;
  readonly exactTop1QuantRank: number;
  readonly deltaMean: number;
  readonly deltaMax: number;
  readonly searchMs: number;
  readonly exactMs: number;
}
const rows: QueryRow[] = [];

const program = Effect.gen(function* () {
  const embedder = yield* Embedder;
  const fs = yield* FileSystem.FileSystem;
  if (embedder.identity !== top.embedder)
    return yield* Effect.die(
      `embedder ${embedder.identity} does not match the copy (${top.embedder})`,
    );
  const queries = [...(yield* relevanceQueries), ...userTexts].slice(0, queryCount);
  const vectors = yield* embedder.embed(texts, "document");
  const queryVectors = yield* embedder.embed(queries, "query");
  // The production quantization, applied to the same vectors the exact ranking uses.
  const { VectorIndex } = loadTurbovec();
  const index = new VectorIndex(embedder.dimensions, 4);
  const flat = new Float32Array(vectors.length * embedder.dimensions);
  vectors.forEach((vector, position) => flat.set(vector, position * embedder.dimensions));
  const ids = vectors.map((_, position) => String(position));
  index.add(flat, ids);
  const dot = (a: Float32Array, b: Float32Array) =>
    a.reduce((sum, value, i) => sum + value * b[i], 0);
  yield* Effect.forEach(
    queries,
    (query, queryIndex) =>
      Effect.sync(() => {
        const q = queryVectors[queryIndex];
        const exactStarted = performance.now();
        const exact = vectors
          .map((vector, position) => ({ position, score: dot(q, vector) }))
          .toSorted((a, b) => b.score - a.score);
        const exactMs = performance.now() - exactStarted;
        const searchStarted = performance.now();
        const hits = index.search(q, Math.min(12, vectors.length));
        const searchMs = performance.now() - searchStarted;
        const quantOrder = hits.ids.map((id) => Number(id));
        const quantSet = HashSet.fromIterable(quantOrder);
        const overlap = (limit: number) => {
          const head = HashSet.fromIterable(
            Iterable.map(Iterable.take(exact, limit), (entry) => entry.position),
          );
          return (
            HashSet.size(HashSet.intersection(head, quantSet)) / Math.min(limit, vectors.length)
          );
        };
        const exactTop1 = exact[0].position;
        const quantRank = quantOrder.indexOf(exactTop1);
        const exactScore = HashMap.fromIterable(
          Iterable.map(exact, (entry) => [entry.position, entry.score] as const),
        );
        const deltas = quantOrder.map((position, rank) =>
          Math.abs(
            hits.scores[rank] - Option.getOrElse(HashMap.get(exactScore, position), () => 0),
          ),
        );
        rows.push({
          overlap5: overlap(5),
          overlap12: overlap(12),
          top1Same: quantOrder[0] === exactTop1,
          exactTop1QuantRank: quantRank < 0 ? -1 : quantRank + 1,
          deltaMean: Option.getOrElse(Num.divide(Num.sumAll(deltas), deltas.length), () => 0),
          deltaMax: Arr.reduce(deltas, 0, (best, value) => Math.max(best, value)),
          searchMs,
          exactMs,
        });
      }),
    { discard: true, concurrency: 1 },
  );
  const mean = (values: readonly number[]) =>
    Option.getOrElse(Num.divide(Num.sumAll(values), values.length), () => 0);
  const quantRankValues = rows
    .filter((row) => row.exactTop1QuantRank > 0)
    .map((row) => row.exactTop1QuantRank);
  yield* Console.log(
    [
      `memory entries ${vectors.length} (project ${project.slice(0, 8)}…), queries ${rows.length}, ${top.embedder} -> ${mode}, fresh index bits 4`,
      `| 4-bit vs exact | overlap@5 ${mean(rows.map((row) => row.overlap5)).toFixed(3)} | overlap@12 ${mean(rows.map((row) => row.overlap12)).toFixed(3)} | top1 same ${(mean(rows.map((row) => (row.top1Same ? 1 : 0))) * 100).toFixed(1)}% | exact-top1 quant rank mean ${(quantRankValues.length === 0 ? 0 : mean(quantRankValues)).toFixed(2)} (lost ${rows.length - quantRankValues.length}) | Δscore mean ${mean(rows.map((row) => row.deltaMean)).toExponential(2)} max ${Math.max(0, ...rows.map((row) => row.deltaMax)).toExponential(2)} | 4-bit ${mean(rows.map((row) => row.searchMs)).toFixed(2)} ms | exact ${mean(rows.map((row) => row.exactMs)).toFixed(2)} ms |`,
    ].join("\n"),
  );
  if (jsonOut !== undefined)
    yield* fs.writeFileString(jsonOut, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  index.close();
}).pipe(
  // The script's entry point: the one place its services are provided.
  // @effect-diagnostics-next-line strictEffectProvide:off
  Effect.provide(
    Layer.merge(
      Embedder.localFile(mode).pipe(Layer.provide(StorageFolder.layer(storage))),
      NodeFileSystem.layer,
    ),
  ),
);

await runNativeEffect(program);
