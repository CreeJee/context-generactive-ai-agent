// What a search has not covered yet, counted by the native search worker apart from its reads.
import type { DatabaseSync } from "node:sqlite";
import { Cause, Effect, Schema } from "effect";
import { embeddedKindFilter, meaningfulNodeFilter } from "../quality.ts";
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
        `SELECT count(*) AS count FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ?
      WHERE node_vector.node_seq IS NULL AND ${meaningfulNodeFilter} AND ${embeddedKindFilter}`,
        embedder,
      ),
      lexicalPending: count("SELECT count(*) AS count FROM lexical_changes"),
      uninterpreted:
        allowedProjects.length === 0
          ? Effect.succeed(0)
          : count(
              `SELECT count(*) AS count FROM interpret_jobs interpret_job CROSS JOIN nodes node ON node.id = interpret_job.node_id
            WHERE interpret_job.status != 'done' AND ${meaningfulNodeFilter}
              AND node.project_id IN (${allowedProjects.map(() => "?").join(", ")})`,
              ...allowedProjects,
            ),
    },
    { concurrency: 1 },
  );
});
