/**
 * Memory entry lookups on the `SqlClient` in scope: the copy's database, opened read-only by the set's own
 * steps or by the engine's services when a step searches.
 */
import { Array as Arr, Effect, HashMap, Iterable, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

export const MemoryEntryRecord = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  text: Schema.String,
  created_at: Schema.String,
});
export type MemoryEntryRecord = typeof MemoryEntryRecord.Type;

/** Ids per statement, well under SQLite's bound on statement parameters. */
const idsPerStatement = 500;
const chunks = (ids: ReadonlyArray<string>) => Iterable.chunksOf(Arr.dedupe(ids), idsPerStatement);

/** The seq of each id that names a memory entry; seqs grow in the order memory entries were stored. */
export const memoryEntrySeqs = Effect.fn("searchSet.memoryEntrySeqs")(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const select = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ id: Schema.String, seq: Schema.Finite }),
    execute: (chunk) => sql`SELECT id, seq FROM memory_entries WHERE id IN ${sql.in(chunk)}`,
  });
  const rows = (yield* Effect.forEach(chunks(ids), select, { concurrency: 1 })).flat();
  return HashMap.fromIterable(Iterable.map(rows, ({ id, seq }) => [id, seq] as const));
});

/** The memory entries the ids name, in the order of the ids; ids naming no memory entry are left out. */
export const memoryEntryRecords = Effect.fn("searchSet.memoryEntryRecords")(function* (
  ids: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const select = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: MemoryEntryRecord,
    execute: (chunk) =>
      sql`SELECT id, kind, text, created_at FROM memory_entries WHERE id IN ${sql.in(chunk)}`,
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
 * The last user statements before `beforeSeq` in the session of the memory entry stored at that seq (a
 * recorded call, or the first memory entry of the run a statement started), oldest first; none when no memory entry has that seq.
 */
export const statementsBefore = Effect.fn("searchSet.statementsBefore")(function* (
  beforeSeq: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Finite,
    Result: Schema.Struct({ text: Schema.String }),
    execute: (seq) => sql`
      SELECT text FROM memory_entries WHERE kind = 'user' AND seq < ${seq}
        AND session_id = (SELECT session_id FROM memory_entries WHERE seq = ${seq})
      ORDER BY seq DESC LIMIT ${recentUserStatements}`,
  })(beforeSeq);
  return rows.map((row) => row.text).toReversed();
});
