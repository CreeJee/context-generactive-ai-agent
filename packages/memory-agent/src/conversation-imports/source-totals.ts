import { Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * What the import cursors say of each named source: transcripts read, the memory entries they wrote and
 * the ones that failed. One row per source, in the order the sources are given.
 */
export const readSourceTotals = (sql: SqlClient.SqlClient) =>
  SqlSchema.findAll({
    Request: Schema.fromJsonString(Schema.Array(Schema.String)),
    Result: Schema.Struct({
      migrated: Schema.Finite,
      memoryEntries: Schema.Finite,
      failed: Schema.Finite,
    }),
    execute: (sources) => sql`
      SELECT coalesce(totals.migrated, 0) AS migrated, coalesce(totals.memory_entries, 0) AS "memoryEntries",
        coalesce(totals.failed, 0) AS failed
      FROM json_each(${sources}) import_source
      LEFT JOIN (
        SELECT source,
          sum(skipped IS NULL AND failure IS NULL) AS migrated,
          sum(CASE WHEN skipped IS NULL AND failure IS NULL THEN imported END) AS memory_entries,
          sum(failure IS NOT NULL) AS failed
        FROM import_cursors GROUP BY source) totals ON totals.source = import_source.value
      ORDER BY import_source.key`,
  });
