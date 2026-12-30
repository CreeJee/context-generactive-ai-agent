/**
 * Memory node lookups on the `SqlClient` in scope: the copy's database, opened read-only by the set's own
 * steps or by the engine's services when a step searches.
 */
import { Array as Arr, Effect, HashMap, Iterable, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

export const MemoryNodeRecord = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  text: Schema.String,
  created_at: Schema.String,
});
export type MemoryNodeRecord = typeof MemoryNodeRecord.Type;

/** Ids per statement, well under SQLite's bound on statement parameters. */
const idsPerStatement = 500;
const chunks = (ids: ReadonlyArray<string>) => Iterable.chunksOf(Arr.dedupe(ids), idsPerStatement);

/** The seq of each id that names a memory node; seqs grow in the order memory nodes were stored. */
export const memoryNodeSeqs = Effect.fn("searchSet.memoryNodeSeqs")(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const select = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ id: Schema.String, seq: Schema.Finite }),
    execute: (chunk) => sql`SELECT id, seq FROM memory_nodes WHERE id IN ${sql.in(chunk)}`,
  });
  const rows = (yield* Effect.forEach(chunks(ids), select, { concurrency: 1 })).flat();
  return HashMap.fromIterable(Iterable.map(rows, ({ id, seq }) => [id, seq] as const));
});

/** The memory nodes the ids name, in the order of the ids; ids naming no memory node are left out. */
export const memoryNodeRecords = Effect.fn("searchSet.memoryNodeRecords")(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const select = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: MemoryNodeRecord,
    execute: (chunk) =>
      sql`SELECT id, kind, text, created_at FROM memory_nodes WHERE id IN ${sql.in(chunk)}`,
  });
  const byId = HashMap.fromIterable(
    Iterable.map(
      (yield* Effect.forEach(chunks(ids), select, { concurrency: 1 })).flat(),
      (row) => [row.id, row] as const,
    ),
  );
  return Arr.getSomes(ids.map((id) => HashMap.get(byId, id)));
});

/** Statements per lookup, as a run's lookup and the search for related memories read them. */
const recentUserStatements = 3;

/**
 * The last user statements before `beforeSeq` in the session of the memory node stored at that seq (a
 * recorded call, or the first memory node of the run a statement started), oldest first; none when no memory node has that seq.
 */
export const statementsBefore = Effect.fn("searchSet.statementsBefore")(function* (
  beforeSeq: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Finite,
    Result: Schema.Struct({ text: Schema.String }),
    execute: (seq) => sql`
      SELECT text FROM memory_nodes WHERE kind = 'user' AND seq < ${seq}
        AND session_id = (SELECT session_id FROM memory_nodes WHERE seq = ${seq})
      ORDER BY seq DESC LIMIT ${recentUserStatements}`,
  })(beforeSeq);
  return rows.map((row) => row.text).toReversed();
});
