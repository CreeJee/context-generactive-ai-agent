/**
 * The read-only storage assembly for the standalone memory CLI.
 *
 * It provides the memory-read services the CLI commands need over a storage folder opened
 * read-only: `Projects`, `MemoryNodes`, `MemoryEdgeSearch`, `StatementInterpretations` and `MemorySearch` with the reranker
 * disabled. It differs from `memoryAgentLayer` (`../layers.ts`): no migration, no writer lease and
 * no lexical writer — the native index, the lexical index and the SQLite read session are opened in
 * this process read-only, so a running engine is never locked out. It reads the vectors of the mode
 * the engine embeds with (`embeddingModeFor` over the folder's settings), the mode `memory import`
 * embeds with too. The vector channel degrades (the `FindResult.degraded` contract) when that
 * mode's model file is missing; the text and morph channels degrade when the lexical index cannot
 * be opened.
 */
import { DatabaseSync } from "node:sqlite";
import { Cause, Duration, Effect, FileSystem, Layer, Option, Schema, Scope } from "effect";
import { nodePlatformLayer } from "../runtime/node-platform.ts";
import { SecureRandom } from "effect/crypto";
import { Database, DatabaseSchemaRejected, assertDatabaseSchema } from "../db/database.ts";
import { EngineDataDirectory } from "../settings/storage-folder.ts";
import { Projects } from "../projects/projects.ts";
import { StatementInterpretations } from "../memory/interpretations.ts";
import { MemoryNodes } from "../memory/nodes.ts";
import { MemoryEdgeSearch } from "../memory/edge-search.ts";
import { MemorySearch, searchTuning, type SearchTuning } from "../memory/search.ts";
import {
  Embedder,
  EmbeddingError,
  EmbedderRuntime,
  embedderIdentity,
  embeddingModeFor,
} from "../memory/embedding/embedder.ts";
import type { EmbeddingMode } from "../memory/embedding/contracts.ts";
import { localModel, modelFile } from "../memory/embedding/models.ts";
import { Settings } from "../settings/global.ts";
import { Reranker } from "../memory/rerank/reranker.ts";
import {
  VectorIndex,
  VectorIndexError,
  type VectorIndexApi,
} from "../memory/embedding/vector-index.ts";
import { lexicalLayout } from "../memory/embedding/native-vector-index.ts";
import { readCoverage } from "../memory/native-search/coverage.ts";
import { initializeNodeSqlite } from "../runtime/node-sqlite-bridge.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { path } from "../runtime/synchronous-path.ts";
import { sha256 } from "../runtime/synchronous-crypto.ts";

/**
 * A native index file that cannot be opened is absent as far as the CLI is concerned: the channel
 * it feeds degrades instead of failing the read.
 */
const openedOrNull = <A>(open: () => A): A | null => {
  try {
    return open();
  } catch {
    return null;
  }
};

/** The failed open of a read-only assembly: the folder is missing or its files are unusable. */
export class StorageOpenFailed extends Schema.TaggedError<
  StorageOpenFailed,
  { readonly brand: unique symbol }
>()("StorageOpenFailed", {
  storage: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The settings field that picks the embedding mode, decoded alone from `config.json`. */
const EmbeddingSettings = Schema.fromJsonString(
  Schema.Struct({ embeddingDevice: Settings.fields.embeddingDevice }),
);

/**
 * The mode the engine embeds a storage folder with: `embeddingModeFor` over the folder's
 * `config.json`, a missing file being the defaults. The file is only read: `GlobalSettings.read`
 * would write an older file back.
 */
export const storageEmbeddingMode = Effect.fnUntraced(function* (storage: string) {
  const fs = yield* FileSystem.FileSystem;
  const json = yield* fs
    .readFileString(path.join(storage, "config.json"))
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
  return embeddingModeFor(yield* Schema.decodeEffect(EmbeddingSettings)(json));
});

/** The local embedding model's file for `mode` under a storage folder, read without a service. */
const localEmbeddingModelFile = (storage: string, mode: EmbeddingMode) =>
  path.join(storage, "models", localModel.id, modelFile(mode));

/** The vectors cache folder the engine built for the embedder's identity. */
const vectorsDirectory = (storage: string, identity: string) =>
  path.join(storage, "vectors", sha256(identity).slice(0, 16));

/** The lexical index folder the engine built for this lexical layout. */
const lexicalDirectory = (storage: string) =>
  path.join(storage, "lexical", sha256(lexicalLayout).slice(0, 16));

/**
 * The CLI's read-only services over one storage folder, without migrating it.
 *
 * The database opens with `readOnly` and `query_only`, and a schema check fails closed on a
 * schema this build cannot read. The native vector index and SQLite read session are opened in
 * this process without the writer lease (the running engine keeps writing), the lexical index is
 * opened only when it can be, and the vector channel degrades when the model file is missing.
 * `MemorySearch` keeps the engine's measured tuning with the reranker off.
 */
/**
 * One-shot CLI invocations cold-load the local ONNX model on CPU (~3–8 s for the 517 MB fp16
 * file), exceeding the warm server's 2 s query embedding budget.
 */
export const cliQueryEmbedWait = Duration.seconds(15);

/**
 * The CLI's read-only assembly over one storage folder.
 *
 * One options object keeps the call site a single argument, so there is no data-last form to
 * pipe: the layer is built once per command invocation.
 */
export function readOnlyMemoryLayer(options: {
  readonly storage: string;
  readonly tuning?: Partial<SearchTuning>;
  readonly embedder?: Layer.Layer<Embedder>;
}) {
  const storage = options.storage;
  const tuning: Partial<SearchTuning> = {
    ...searchTuning,
    ...options.tuning,
    queryEmbedWait: options.tuning?.queryEmbedWait ?? cliQueryEmbedWait,
  };
  return Layer.unwrap(
    Effect.gen(function* () {
      // A missing model degrades the vector channel instead of failing every read.
      const fs = yield* FileSystem.FileSystem;
      const mode = yield* storageEmbeddingMode(storage).pipe(
        Effect.mapError((cause) => StorageOpenFailed.make({ storage, cause })),
      );
      const modelFound = yield* fs.exists(localEmbeddingModelFile(storage, mode));
      const sqlite = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const opened = new DatabaseSync(path.join(storage, "agent.db"), { readOnly: true });
            opened.exec("PRAGMA query_only = ON");
            return opened;
          },
          catch: (cause) => StorageOpenFailed.make({ storage, cause }),
        }),
        (opened) => Effect.sync(() => opened.close()),
      );
      yield* Effect.try({
        try: () => assertDatabaseSchema(sqlite),
        catch: (cause) =>
          Schema.is(DatabaseSchemaRejected)(cause)
            ? cause
            : StorageOpenFailed.make({ storage, cause }),
      });
      const database = Database.over(Effect.succeed(sqlite));
      // Platform first (crypto/random/filesystem/path, no Terminal: the CLI never reads stdin),
      // then the read services over the read-only database, then MemorySearch with its degraded
      // embedder and in-process native reader.
      const foundation = Layer.mergeAll(nodePlatformLayer, EngineDataDirectory.layer(storage));
      const readServices = Layer.mergeAll(
        Projects.layer,
        MemoryNodes.layer,
        MemoryEdgeSearch.layer,
        StatementInterpretations.layer,
      ).pipe(Layer.provide(database), Layer.provide(foundation));
      const resolvedEmbedder = options.embedder ?? embedderLayer(storage, mode, modelFound);
      const vectorIndex = readOnlyVectorIndex(sqlite, storage).pipe(
        Layer.provide(resolvedEmbedder),
      );
      const search = MemorySearch.tuned(tuning).pipe(
        Layer.provide(Reranker.none),
        Layer.provide(resolvedEmbedder),
        Layer.provide(vectorIndex),
        Layer.provide(readServices),
        Layer.provide(database),
        Layer.provide(foundation),
      );
      // Every layer below is already closed over its own dependencies, so the parallel merge has
      // nothing left to satisfy between its members.
      // `database` is merged out as well: `import-status` reads the import cursors straight from
      // the read-only connection, with no lock and no writer.
      return Layer.mergeAll(foundation, database, readServices, Reranker.none, search);
    }),
  );
}

/**
 * The embedder of `mode` when its model file is there, run on the CPU (the engine's gpu mode falls
 * back to the same file there, with the same vectors); a degraded embedder that cannot embed when
 * it is not. Both carry the mode's identity, so the coverage counts what the engine has not embedded.
 */
const embedderLayer = (storage: string, mode: EmbeddingMode, modelFound: boolean) =>
  modelFound
    ? Embedder.localFile(mode, { allowDownloads: false }).pipe(
        Layer.provide(EngineDataDirectory.layer(storage)),
      )
    : Layer.succeed(Embedder, {
        identity: embedderIdentity(mode),
        dimensions: localModel.dimensions,
        embed: () => Effect.fail(EmbeddingError.make({ cause: "disabled" })),
        runtime: () => EmbedderRuntime.other(),
      });

/**
 * Reads the engine's vector cache and lexical index in this process, without the writer lease.
 * `VectorIndex.load` + `attachOwners` never writes, `LexicalIndex.openReadOnly` takes no writer
 * lock, and `MemoryReadSession` opens its own read-only connection; the engine's owner keeps its
 * lease and its writer lock. Handles open lazily on the first `backend.read` and close when the
 * layer Scope ends.
 */
const readOnlyVectorIndex = (sqlite: DatabaseSync, storage: string) =>
  Layer.effect(
    VectorIndex,
    Effect.gen(function* () {
      const layerScope = yield* Effect.scope;
      const embedder = yield* Embedder;
      const owner = SecureRandom.uuidV4Unsafe();
      const lexicalMissing = (
        hasLexical: boolean,
        input: { readonly textEnabled: boolean; readonly morphEnabled: boolean },
      ) => !hasLexical && (input.textEnabled || input.morphEnabled);
      const openHandles = yield* Effect.cached(
        Effect.gen(function* () {
          const addon = yield* requireRuntime("turbovec");
          const opened = yield* Effect.try({
            try: () => {
              const binding = addon.loadTurbovec();
              initializeNodeSqlite(addon.addonPath);
              return binding;
            },
            catch: (cause) => new Cause.UnknownError(cause),
          });
          const session = yield* Effect.acquireRelease(
            Effect.try({
              try: () => new opened.MemoryReadSession(path.join(storage, "agent.db")),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            (readSession) => Effect.sync(() => readSession.close()),
          );
          const lexical = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Option.fromNullishOr(
                openedOrNull(() => opened.LexicalIndex.openReadOnly(lexicalDirectory(storage))),
              ),
            ),
            (openedLexical) =>
              Effect.sync(() => {
                if (Option.isSome(openedLexical)) openedLexical.value.close();
              }),
          );
          const index = yield* Effect.acquireRelease(
            Effect.try({
              try: () => {
                const loaded = openedOrNull(() =>
                  opened.VectorIndex.load(
                    path.join(vectorsDirectory(storage, embedder.identity), "index.tvim"),
                  ),
                );
                if (loaded !== null) {
                  if (
                    loaded.size() === 0 ||
                    openedOrNull(() => loaded.attachOwners(session)) !== null
                  ) {
                    return loaded;
                  }
                  loaded.close();
                }
                return new opened.VectorIndex(localModel.dimensions, 4);
              },
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            (vectorIndex) => Effect.sync(() => vectorIndex.close()),
          );
          return { opened, session, lexical, index } as const;
        }).pipe(
          Scope.provide(layerScope),
          Effect.mapError((cause) => VectorIndexError.make({ operation: "search", cause })),
        ),
      );
      return {
        backend: {
          kind: "native",
          read: (input) =>
            Effect.gen(function* () {
              const { opened, session, lexical, index } = yield* openHandles;
              // The native read refuses a text or morph channel without a lexical index, so a
              // CLI that could not open one asks for the vector channel alone.
              const asked = Option.isSome(lexical)
                ? input
                : { ...input, textEnabled: false, morphEnabled: false };
              const requestId = SecureRandom.uuidV4Unsafe();
              const result = yield* Effect.acquireUseRelease(
                Effect.try({
                  try: () =>
                    new opened.SearchControl(
                      SecureRandom.uuidV4Unsafe(),
                      owner,
                      "read-only",
                      requestId,
                      input.remainingMs,
                    ),
                  catch: (cause) => VectorIndexError.make({ operation: "search", cause }),
                }),
                (control) =>
                  Effect.try({
                    try: () =>
                      session.search(
                        index,
                        Option.getOrNull(lexical),
                        asked,
                        control.token(),
                        owner,
                        "read-only",
                        requestId,
                      ),
                    catch: (cause) => VectorIndexError.make({ operation: "search", cause }),
                  }),
                (control) => Effect.sync(() => control.close()),
              );
              return {
                publication: { epoch: "read-only", generation: 0 },
                result:
                  result.kind === "success"
                    ? {
                        ...result,
                        textUnavailable:
                          result.textUnavailable || lexicalMissing(Option.isSome(lexical), input),
                      }
                    : result,
              } as const;
            }),
          coverage: (input) =>
            readCoverage(sqlite, input).pipe(
              Effect.mapError((cause) => VectorIndexError.make({ operation: "search", cause })),
            ),
        },
        // Write paths the read-only CLI never calls; a call would be a defect, not a write.
        size: () => 0,
        applyLexical: () =>
          Effect.fail(VectorIndexError.make({ operation: "lexical", cause: "read-only" })),
        flushRemovals: Effect.fail(
          VectorIndexError.make({ operation: "save", cause: "read-only" }),
        ),
        add: () => Effect.fail(VectorIndexError.make({ operation: "add", cause: "read-only" })),
        remove: () =>
          Effect.fail(VectorIndexError.make({ operation: "remove", cause: "read-only" })),
        save: Effect.fail(VectorIndexError.make({ operation: "save", cause: "read-only" })),
        search: () =>
          Effect.fail(VectorIndexError.make({ operation: "search", cause: "read-only" })),
        // SAFETY: `publish` belongs to the writing side of the index, which this read-only
        // assembly never reaches; its overloads cannot be expressed as a failing stub, so the
        // failure stands in for a call that would itself be a defect.
        publish: (() =>
          Effect.fail(VectorIndexError.make({ operation: "save", cause: "read-only" }))) as never,
      } satisfies VectorIndexApi;
    }),
  );
