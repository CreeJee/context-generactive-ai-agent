// Native transport/filesystem/SQLite boundaries; the worker is the sole index and lease owner.
import { NodeCrypto, NodePath } from "@effect/platform-node";
import { sha256 } from "../../runtime/synchronous-crypto.ts";
import {
  Array as EffectArray,
  Cause,
  Effect,
  HashMap,
  Iterable,
  Layer,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, type SqlError } from "effect/sql";
import { StorageFolder } from "../../settings/storage-folder.ts";
import { failureAnnotations, failureTags } from "../../runtime/logged-failures.ts";
import { runtimeWorker } from "../../runtime/resources.ts";
import { NativeOwner } from "../native-search/client.ts";
import { NativePublication } from "../native-search/publication.ts";
import type { NativeCoverageInput, NativeReadInput } from "../native-search/read-protocol.ts";
import {
  type LexicalDocument,
  NativeOwnerFailed,
  OwnerCommand,
  OwnerReply,
} from "../native-search/worker-protocol.ts";
import { chunkVectorIdFloor } from "./chunks.ts";
import { Embedder } from "./embedder.ts";
import {
  VectorIndex,
  VectorIndexError,
  type VectorHit,
  type VectorIndexApi,
} from "./vector-index.ts";

const Seq = Schema.Struct({ seq: Schema.Finite });
/**
 * What the lexical index holds and how it splits text: its schema, the trigram and Lindera
 * analysis. A different layout is a different folder, rebuilt from every memory entry.
 */
export const lexicalLayout = "tantivy-0.27/ngram3+lindera-ko-dic-kiwi-rules/v1";
/** SQLite binds at most 32,766 variables per statement; id lists are split well below that. */
const idsPerStatement = 1000;

const failure =
  (operation: VectorIndexError["operation"]) =>
  <C>(cause: C) =>
    VectorIndexError.make({ operation, cause });

const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));
const isVectorIndexError = Schema.is(VectorIndexError);
const isNativeOwnerFailed = Schema.is(NativeOwnerFailed);

/** The index operation that failed, and the native owner's reason when it gave one. */
const indexDetails = (error: { readonly _tag: string }) =>
  Option.liftPredicate(error, isVectorIndexError).pipe(
    Option.match({
      onNone: () => ({}),
      onSome: ({ operation, cause }) => ({
        operation,
        ...Option.match(Option.liftPredicate(cause, isNativeOwnerFailed), {
          onNone: () => ({}),
          onSome: ({ reason }) => ({ reason }),
        }),
      }),
    }),
  );

/**
 * The failure that stopped the index, by tag, cause chain, operation and native reason only:
 * causes can hold SQL or paths. A failure without a tag (a defect, an interruption) is named by
 * the cause's tags.
 */
const stoppedBy = <E>(cause: Cause.Cause<E>) =>
  EffectArray.findFirst(cause.reasons, Cause.isFailReason).pipe(
    Option.map((reason) => reason.error),
    Option.filter(isTagged),
    Option.match({
      onSome: (error) => ({ ...failureAnnotations(error), ...indexDetails(error) }),
      onNone: () => ({ error: failureTags(cause) }),
    }),
  );

/**
 * The native owner of the active embedder's index: a worker reading the application's database
 * file, keeping vectors and the lexical index under the storage folder.
 */
const nativeOwnerLayer = Layer.effectContext(
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const storage = yield* StorageFolder;
    const sql = yield* SqlClient.SqlClient;
    const embedder = yield* Embedder;
    const crypto = yield* SecureRandom.SecureRandom;
    const databasePath = yield* sql`PRAGMA database_list`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ file: Schema.String }))),
      ),
      Effect.mapBoth({
        onSuccess: (rows) => rows[0]?.file ?? "",
        onFailure: failure("open"),
      }),
    );
    const worker = yield* runtimeWorker("native-search-worker").pipe(
      Effect.mapError(failure("open")),
    );
    yield* Effect.when(
      Effect.fail(
        VectorIndexError.make({
          operation: "open",
          cause: NativeOwnerFailed.make({ reason: "native-incompatible" }),
        }),
      ),
      Effect.succeed(databasePath.length === 0),
    );
    const owner = NativeOwner.layer(
      {
        kind: "setup",
        epoch: yield* crypto.uuidV4(),
        dimensions: embedder.dimensions,
        bits: 4,
        cacheDirectory: paths.join(storage.path, "vectors", sha256(embedder.identity).slice(0, 16)),
        databasePath,
        lexicalDirectory: paths.join(storage.path, "lexical", sha256(lexicalLayout).slice(0, 16)),
        recover: true,
      },
      worker,
    );
    // Built here so a failed open is a VectorIndexError (`open`), which startup explains.
    return yield* Layer.build(owner).pipe(Effect.mapError(failure("open")));
  }),
);

const makeNativeVectorIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const embedder = yield* Embedder;
  const crypto = yield* SecureRandom.SecureRandom;
  const owner = yield* NativeOwner;
  const publication = yield* NativePublication;
  const io = <A>(operation: VectorIndexError["operation"], work: () => A) =>
    Effect.try({ try: work, catch: failure(operation) });
  /** Decodes a `SELECT … AS seq` result at this SQLite boundary. */
  const seqsOf = (rows: Effect.Effect<ReadonlyArray<object>, SqlError.SqlError>) =>
    rows.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Seq))),
      Effect.map((found) => found.map(({ seq }) => seq)),
    );
  /** Runs `query` over `ids` in bounded statements, in order, inside the caller's transaction. */
  const inBatches = <A, E>(
    ids: readonly number[],
    query: (batch: readonly number[]) => Effect.Effect<readonly A[], E>,
  ) =>
    Effect.forEach(Iterable.chunksOf(ids, idsPerStatement), query, { concurrency: 1 }).pipe(
      Effect.map((batches) => batches.flat()),
    );
  const command = (input: OwnerCommand, operation: VectorIndexError["operation"]) =>
    owner.execute(input).pipe(Effect.mapError(failure(operation)));
  /** The owner's epoch and a fresh request id for one command. */
  const identity = Effect.map(crypto.uuidV4(), (requestId) => ({
    epoch: owner.epoch,
    requestId,
  }));
  const save = identity.pipe(
    Effect.flatMap((id) => command(OwnerCommand.cases.save.make(id), "save")),
    Effect.asVoid,
  );
  const ChunkMapping = Schema.Array(
    Schema.Struct({ vector_id: Schema.Finite, memory_entry_seq: Schema.Finite }),
  );
  /** Chunk mappings of these memory entries (`memory_entry_seq IN …`) or of these chunk ids (`vector_id IN …`). */
  const mappings = (column: "memory_entry_seq" | "vector_id", ids: readonly number[]) =>
    inBatches(ids, (batch) =>
      sql`SELECT vector_id, memory_entry_seq FROM memory_entry_vector_chunks
        WHERE embedder = ${embedder.identity} AND ${sql(column)} IN ${sql.in(batch)}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ChunkMapping)),
      ),
    );
  const chunksOfEntries = (seqs: readonly number[]) => mappings("memory_entry_seq", seqs);
  const deleteChunks = (vectorIds: readonly number[]) =>
    inBatches(
      vectorIds,
      (batch) => sql`DELETE FROM memory_entry_vector_chunks WHERE vector_id IN ${sql.in(batch)}`,
    );
  const ackChunkRemovals = (vectorIds: readonly number[]) =>
    inBatches(
      vectorIds,
      (batch) =>
        sql`DELETE FROM memory_chunk_vector_removals
        WHERE embedder = ${embedder.identity} AND vector_id IN ${sql.in(batch)}`,
    );

  /**
   * Native ids to distinct memory entries, best rank first, from one mapping read. A chunk id whose mapping
   * a purge or redaction deleted after the native search is dropped: it is not a memory entry seq.
   */
  const memoryEntryHits = (ids: readonly string[], scores: readonly number[]) =>
    Effect.gen(function* () {
      const chunkIds = EffectArray.filterMap(ids, (text) => {
        const id = Number(text);
        return id >= chunkVectorIdFloor ? Result.succeed(id) : Result.failVoid;
      });
      const parents = yield* mappings("vector_id", chunkIds);
      const parentOf = HashMap.fromIterable(
        Iterable.map(parents, (row) => [row.vector_id, row.memory_entry_seq] as const),
      );
      return EffectArray.dedupeWith(
        ids.flatMap((id, rank): VectorHit[] => {
          const native = Number(id);
          const seq =
            native < chunkVectorIdFloor ? Option.some(native) : HashMap.get(parentOf, native);
          return Option.toArray(Option.map(seq, (found) => ({ seq: found, score: scores[rank] })));
        }),
        (left, right) => left.seq === right.seq,
      );
    });

  // The owner runs one command at a time, so per-id commands only add round trips and let other
  // commands interleave between them. Like add, a batch is a single owner step.
  const removeIds = (ids: readonly number[]) =>
    ids.length === 0
      ? Effect.void
      : identity.pipe(
          Effect.flatMap((id) =>
            command(OwnerCommand.cases.remove.make({ ...id, ids: ids.map(String) }), "remove"),
          ),
          Effect.asVoid,
        );
  const remove = Effect.fnUntraced(function* (seqs: readonly number[]) {
    // Read every memory entry's chunk ids in one transaction before the native await, not one memory entry
    // per await: a purge between reads would otherwise leave a partial snapshot.
    const chunkIds = yield* sql.withTransaction(chunksOfEntries(seqs)).pipe(
      Effect.mapBoth({
        onSuccess: (chunks) => chunks.map((chunk) => chunk.vector_id),
        onFailure: failure("remove"),
      }),
    );
    yield* removeIds([...seqs, ...chunkIds]);
  });
  const flush = Effect.gen(function* () {
    // Snapshot both journals and live mappings in one transaction. Other agents can invalidate
    // memory entries while native remove/save awaits; acknowledge only these exact IDs.
    const [pending, removedChunks] = yield* sql
      .withTransaction(
        Effect.all(
          [
            seqsOf(sql`SELECT memory_entry_seq AS seq FROM memory_vector_removals
            WHERE embedder = ${embedder.identity} ORDER BY memory_entry_seq`),
            seqsOf(sql`
            SELECT vector_id AS seq FROM memory_chunk_vector_removals
            WHERE embedder = ${embedder.identity}
            UNION SELECT c.vector_id AS seq FROM memory_entry_vector_chunks c
            JOIN memory_vector_removals r ON r.memory_entry_seq = c.memory_entry_seq AND r.embedder = c.embedder
            WHERE c.embedder = ${embedder.identity}`),
          ],
          { concurrency: 1 },
        ),
      )
      .pipe(Effect.mapError(failure("remove")));
    if (pending.length === 0 && removedChunks.length === 0) return;
    yield* removeIds([...removedChunks, ...pending]);
    yield* save;
    yield* sql
      .withTransaction(
        Effect.all(
          [
            inBatches(
              pending,
              (batch) => sql`DELETE FROM memory_entry_vectors
              WHERE embedder = ${embedder.identity} AND memory_entry_seq IN ${sql.in(batch)}`,
            ),
            inBatches(
              pending,
              (batch) => sql`DELETE FROM memory_vector_removals
              WHERE embedder = ${embedder.identity} AND memory_entry_seq IN ${sql.in(batch)}`,
            ),
            ackChunkRemovals(removedChunks),
          ],
          { concurrency: 1 },
        ),
      )
      .pipe(Effect.mapError(failure("remove")));
  });
  yield* Effect.when(flush, Effect.succeed(!owner.initialNeedsReset));
  const reserved = yield* seqsOf(sql`
    SELECT c.vector_id AS seq FROM memory_entry_vector_chunks c
    LEFT JOIN memory_entry_vectors v ON v.memory_entry_seq = c.memory_entry_seq AND v.embedder = c.embedder
    WHERE c.embedder = ${embedder.identity} AND v.memory_entry_seq IS NULL`).pipe(
    Effect.mapError(failure("open")),
  );
  yield* Effect.when(
    Effect.gen(function* () {
      yield* Effect.when(
        Effect.andThen(removeIds(reserved), save),
        Effect.succeed(!owner.initialNeedsReset),
      );
      // Deleting a mapping journals its id for removal. These ids are already gone natively (or
      // the reset below drops everything), so the journal entry is acknowledged in the same step.
      yield* sql
        .withTransaction(
          Effect.all([deleteChunks(reserved), ackChunkRemovals(reserved)], { concurrency: 1 }),
        )
        .pipe(Effect.mapError(failure("open")));
    }),
    Effect.succeed(reserved.length > 0),
  );
  const indexed = yield* sql`SELECT count(*) AS count FROM memory_entry_vectors v
    LEFT JOIN memory_entry_vector_chunks c ON c.memory_entry_seq = v.memory_entry_seq AND c.embedder = v.embedder
    WHERE v.embedder = ${embedder.identity}`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.Finite })])),
    ),
    Effect.mapBoth({
      onSuccess: ([{ count }]) => count,
      onFailure: failure("open"),
    }),
  );
  if (!owner.initialNeedsReset && owner.size() > indexed) {
    const unrecorded = yield* seqsOf(sql`SELECT n.seq FROM memory_entries n
      LEFT JOIN memory_entry_vectors v ON v.memory_entry_seq = n.seq AND v.embedder = ${embedder.identity}
      WHERE v.memory_entry_seq IS NULL`).pipe(Effect.mapError(failure("open")));
    yield* remove(unrecorded);
    yield* Effect.when(save, Effect.succeed(owner.size() === indexed));
  }
  if (owner.initialNeedsReset || owner.size() !== indexed) {
    yield* command(OwnerCommand.cases.reset.make(yield* identity), "open");
    yield* sql
      .withTransaction(
        Effect.all(
          [
            sql`DELETE FROM memory_entry_vectors WHERE embedder = ${embedder.identity}`,
            sql`DELETE FROM memory_vector_removals WHERE embedder = ${embedder.identity}`,
            sql`DELETE FROM memory_chunk_vector_removals WHERE embedder = ${embedder.identity}`,
          ],
          { concurrency: 1 },
        ),
      )
      .pipe(Effect.mapError(failure("open")));
  }
  // The lexical index is rebuilt from every memory entry when its build is not the one the journal leads
  // to: a new or replaced folder, or a journal written for another build. The index is emptied
  // and named first, so a stop before the journal is rewritten only rebuilds again.
  const recordedLexical = yield* sql`SELECT instance FROM lexical_index`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ instance: Schema.String }))),
    ),
    Effect.mapBoth({
      onSuccess: (rows) => rows[0]?.instance ?? null,
      onFailure: failure("open"),
    }),
  );
  const rebuildLexical = Effect.gen(function* () {
    const instance = yield* crypto.uuidV7();
    yield* command(
      OwnerCommand.cases["lexical-reset"].make({ ...(yield* identity), instance }),
      "open",
    );
    yield* sql
      .withTransaction(
        Effect.all(
          [
            sql`DELETE FROM lexical_changes`,
            sql`INSERT INTO lexical_changes (memory_entry_seq) SELECT seq FROM memory_entries ORDER BY seq DESC`,
            sql`INSERT INTO lexical_index (one, instance) VALUES (1, ${instance})
            ON CONFLICT (one) DO UPDATE SET instance = excluded.instance`,
          ],
          { concurrency: 1 },
        ),
      )
      .pipe(Effect.mapError(failure("open")));
  });
  yield* Effect.when(
    rebuildLexical,
    Effect.succeed(
      owner.initialLexical.pipe(
        Option.exists(({ instance }) => instance === null || instance !== recordedLexical),
      ),
    ),
  );
  const add = Effect.fnUntraced(function* (
    seqs: readonly number[],
    vectors: readonly Float32Array[],
  ) {
    const batch = yield* io("add", () => {
      const result = new Float32Array(vectors.length * embedder.dimensions);
      vectors.forEach((vector, row) => result.set(vector, row * embedder.dimensions));
      return result;
    });
    yield* command(
      OwnerCommand.cases.add.make({
        ...(yield* identity),
        vectors: new Float32Array(batch),
        ids: seqs.map(String),
      }),
      "add",
    );
  });
  const publicationError = <C>(cause: C) => VectorIndexError.make({ operation: "search", cause });
  /**
   * Runs one update under the publication gate. A failed update stops the gate, and every later
   * read and update fails with `stopped` until the owner is opened again, so the failure that
   * stopped it is logged here, once.
   */
  const mutate = <A, E, R>(mutation: Effect.Effect<A, E, R>) =>
    publication.withMutation(
      Effect.tapCause(mutation, (cause) =>
        Effect.logWarning("Vector index stopped after a failed update", stoppedBy(cause)),
      ),
      publicationError,
    );
  const api: VectorIndexApi = {
    size: () => owner.size(),
    applyLexical: (documents: readonly LexicalDocument[], removed: readonly number[]) =>
      identity.pipe(
        Effect.flatMap((id) =>
          command(
            OwnerCommand.cases["lexical-apply"].make({ ...id, documents, removed }),
            "lexical",
          ),
        ),
        Effect.asVoid,
      ),
    flushRemovals: mutate(flush),
    add,
    remove,
    save,
    publish: (prepare) =>
      mutate(
        Effect.gen(function* () {
          const { seqs, vectors, commit } = yield* prepare;
          yield* Effect.when(
            add(seqs, vectors).pipe(Effect.andThen(save)),
            Effect.succeed(seqs.length > 0),
          );
          return yield* commit;
        }),
      ),
    search: Effect.fnUntraced(function* (
      query: Float32Array,
      k: number,
      allowedSeqs?: readonly number[],
    ) {
      if (owner.size() === 0) return [];
      // A memory entry with chunks is allowed through its chunk ids; a one-vector memory entry through its seq.
      const allowedIds =
        allowedSeqs === undefined
          ? undefined
          : yield* sql.withTransaction(chunksOfEntries(allowedSeqs)).pipe(
              Effect.mapBoth({
                onSuccess: (chunks) => {
                  const childrenOf = EffectArray.groupBy(chunks, (chunk) =>
                    String(chunk.memory_entry_seq),
                  );
                  return allowedSeqs.flatMap(
                    (seq) =>
                      childrenOf[String(seq)]?.map((chunk) => String(chunk.vector_id)) ?? [
                        String(seq),
                      ],
                  );
                },
                onFailure: failure("search"),
              }),
            );
      const maximum = allowedIds?.length ?? owner.size();
      // Chunks of one memory entry collapse into one hit, so `take` native hits can be fewer than `k`
      // memory entries. Each round's size depends on the previous round's result: rounds are sequential.
      const widen = (take: number): Effect.Effect<VectorHit[], VectorIndexError> =>
        Effect.gen(function* () {
          const reply = yield* command(
            OwnerCommand.cases["vector-search"].make({
              ...(yield* identity),
              query: new Float32Array(query),
              k: take,
              allowedIds,
            }),
            "search",
          );
          if (!OwnerReply.guards["vector-hits"](reply)) return yield* publicationError(reply);
          const hits = yield* memoryEntryHits(reply.ids, reply.scores).pipe(
            Effect.mapError(failure("search")),
          );
          return hits.length >= k || take === maximum || reply.ids.length < take
            ? hits.slice(0, k)
            : yield* widen(Math.min(take * 2, maximum));
        });
      const first = Math.min(k, maximum);
      return first > 0 ? yield* widen(first) : [];
    }),
    backend: {
      kind: "native",
      read: Effect.fnUntraced(function* (input: NativeReadInput) {
        yield* NativeOwnerFailed.make({ reason: "invalid-input" }).pipe(
          publicationError,
          Effect.fail,
          Effect.when(Effect.succeed(input.embedder !== embedder.identity)),
        );
        const id = yield* identity;
        const { publication: current, result } = yield* publication
          .read(owner.execute(OwnerCommand.cases["memory-search"].make({ ...id, input })))
          .pipe(Effect.mapError(publicationError));
        if (!OwnerReply.guards["memory-result"](result)) return yield* publicationError(result);
        return { publication: current, result: result.result };
      }),
      // A hint for the model, not a read of the published index: no publication gate.
      coverage: Effect.fnUntraced(function* (input: NativeCoverageInput) {
        const reply = yield* command(
          OwnerCommand.cases["memory-coverage"].make({ ...(yield* identity), input }),
          "search",
        );
        if (!OwnerReply.guards["coverage-result"](reply)) return yield* publicationError(reply);
        return reply.coverage;
      }),
    },
  };
  return api;
});

/**
 * The sole application vector backend: VectorIndex over the native owner of the active embedder's
 * index and that owner's publication gate, all released with the application's Scope.
 */
export const nativeVectorIndexLayer = Layer.effect(VectorIndex, makeNativeVectorIndex).pipe(
  Layer.provide(NativePublication.layer.pipe(Layer.provideMerge(nativeOwnerLayer))),
  Layer.provide(Layer.merge(NodeCrypto.layer, NodePath.layer)),
);
