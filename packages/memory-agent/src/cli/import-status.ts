/**
 * What the import has done so far, read without writing anything.
 *
 * `memory import` needs the storage lock; this does not, so it answers while the engine is running.
 * The counts come from the import cursors the pass keeps, the transcripts are counted by walking
 * the other agents' folders, and the backlog is the same pending-memory node query the indexer runs.
 */
import { Array as EffectArray, Effect, FileSystem, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { embedderIdentity } from "../memory/embedding/embedder.ts";
import { storageEmbeddingMode } from "./read-only-storage.ts";
import { embeddedKindFilter, meaningfulEntryFilter } from "../memory/maintenance-rules.ts";
import { conversationImportSources } from "../conversation-imports/sources.ts";
import { readSourceTotals } from "../conversation-imports/source-totals.ts";
import { ConversationImportSourceName } from "../conversation-imports/items.ts";
import { homeDirectory } from "../runtime/host-system.ts";

/** Failures are listed, not counted only, so the caller can see which transcripts did not land. */
const listedFailures = 20;

export const conversationImportStatus = Effect.fnUntraced(function* (options: {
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
    Result: Schema.Struct({
      source: ConversationImportSourceName,
      path: Schema.String,
      reason: Schema.String,
    }),
    execute: () => sql`
      SELECT source, path, failure AS reason FROM import_cursors
      WHERE failure IS NOT NULL ORDER BY source, path LIMIT ${listedFailures}`,
  });
  // The same backlog the indexer reports, for the identity the engine and `memory import` embed with.
  const pending = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: (identity) => sql`
      SELECT count(*) AS count FROM memory_nodes memory_node
      LEFT JOIN memory_node_vectors memory_node_vector ON memory_node_vector.memory_node_seq = memory_node.seq AND memory_node_vector.embedder = ${identity}
      WHERE memory_node_vector.memory_node_seq IS NULL AND ${sql.literal(meaningfulEntryFilter)}
        AND ${sql.literal(embeddedKindFilter)}`,
  });
  const totals = yield* readSourceTotals(sql)(
    conversationImportSources.map((source) => source.name),
  );
  const sources = yield* Effect.forEach(
    EffectArray.zip(conversationImportSources, totals),
    ([source, counted]) => {
      const root = source.root(home);
      return Effect.map(source.transcripts(root), (found) => ({
        name: source.name,
        root,
        transcripts: found.length,
        migrated: counted.migrated,
        memoryNodes: counted.memoryNodes,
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
