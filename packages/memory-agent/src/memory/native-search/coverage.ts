// What a search has not covered yet, counted by the native search worker apart from its reads.
import type { DatabaseSync } from "node:sqlite";
import { Cause, Effect, Schema } from "effect";
import { embeddedKindFilter, meaningfulEntryFilter } from "../maintenance-rules.ts";
import type { NativeCoverage, NativeCoverageInput } from "./read-protocol.ts";

const decodeCount = Schema.decodeUnknownEffect(Schema.Struct({ count: Schema.Finite }));

/**
 * Counts on the worker's own read-only connection. They are hints for the model, so they need not
 * come from a read's snapshot. Fails when the database cannot be read.
 */
export const readCoverage = Effect.fn("readCoverage")(function* (
  db: DatabaseSync,
  { embedder, allowedProjects }: NativeCoverageInput,
): Effect.fn.Return<NativeCoverage, Cause.UnknownError | Schema.SchemaError> {
  const count = (sql: string, ...params: readonly string[]) =>
    Effect.try({
      try: () => db.prepare(sql).get(...params),
      catch: (cause) => new Cause.UnknownError(cause),
    }).pipe(
      Effect.flatMap(decodeCount),
      Effect.map((row) => row.count),
    );
  return yield* Effect.all(
    {
      unindexed: count(
        `SELECT count(*) AS count FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ?
      WHERE memory_entry_vector.memory_entry_seq IS NULL AND ${meaningfulEntryFilter} AND ${embeddedKindFilter}`,
        embedder,
      ),
      lexicalPending: count("SELECT count(*) AS count FROM lexical_changes"),
      uninterpreted:
        allowedProjects.length === 0
          ? Effect.succeed(0)
          : count(
              `SELECT count(*) AS count FROM interpret_jobs interpret_job CROSS JOIN memory_entries memory_entry ON memory_entry.id = interpret_job.memory_entry_id
            WHERE interpret_job.status != 'done' AND ${meaningfulEntryFilter}
              AND memory_entry.project_id IN (${allowedProjects.map(() => "?").join(", ")})`,
              ...allowedProjects,
            ),
    },
    { concurrency: 1 },
  );
});
