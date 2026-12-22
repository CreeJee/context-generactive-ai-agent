/**
 * What the import has done so far, read without writing anything.
 *
 * `memory import` needs the storage lock; this does not, so it answers while the app is running.
 * The counts come from the import cursors the pass keeps, the transcripts are counted by walking
 * the other agents' folders, and the backlog is the same pending-node query the indexer runs.
 */
import { Array as EffectArray, Effect, FileSystem, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { embedderIdentity } from "../memory/embedding/embedder.ts";
import { storageEmbeddingMode } from "./read-only-storage.ts";
import { embeddedKindFilter, meaningfulNodeFilter } from "../memory/quality.ts";
import { importSources } from "../imports/sources.ts";
import { readSourceTotals } from "../imports/source-totals.ts";
import { ImportSourceName } from "../imports/items.ts";
import { homeDirectory } from "../runtime/host-system.ts";

/** Failures are listed, not counted only, so the caller can see which transcripts did not land. */
const listedFailures = 20;

export const importStatus = Effect.fnUntraced(function* (options: {
  readonly storage: string;
  readonly importsHome?: string | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const home = options.importsHome ?? (yield* homeDirectory);

  const skippedFolders = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      cwd: Schema.String,
      reason: Schema.String,
      transcripts: Schema.Finite,
    }),
    execute: () => sql`
      SELECT cwd, skipped AS reason, count(*) AS transcripts FROM import_cursors
      WHERE skipped IS NOT NULL AND cwd IS NOT NULL
      GROUP BY cwd, skipped ORDER BY transcripts DESC, cwd`,
  });
  const failedTranscripts = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ source: ImportSourceName, path: Schema.String, reason: Schema.String }),
    execute: () => sql`
      SELECT source, path, failure AS reason FROM import_cursors
      WHERE failure IS NOT NULL ORDER BY source, path LIMIT ${listedFailures}`,
  });
  // The same backlog the indexer reports, for the identity the app and `memory import` embed with.
  const pending = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: (identity) => sql`
      SELECT count(*) AS count FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${identity}
      WHERE node_vector.node_seq IS NULL AND ${sql.literal(meaningfulNodeFilter)}
        AND ${sql.literal(embeddedKindFilter)}`,
  });
  const totals = yield* readSourceTotals(sql)(importSources.map((source) => source.name));
  const sources = yield* Effect.forEach(
    EffectArray.zip(importSources, totals),
    ([source, counted]) => {
      const root = source.root(home);
      return Effect.map(source.transcripts(root), (found) => ({
        name: source.name,
        root,
        transcripts: found.length,
        migrated: counted.migrated,
        nodes: counted.nodes,
        failed: counted.failed,
      }));
    },
    { concurrency: 1 },
  ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const mode = yield* storageEmbeddingMode(options.storage);
  const backlog = yield* pending(embedderIdentity(mode));
  return {
    storage: options.storage,
    home,
    sources,
    unplaced: yield* skippedFolders(),
    failures: yield* failedTranscripts(),
    unindexed: backlog?.count ?? 0,
  };
});
