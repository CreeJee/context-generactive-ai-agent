import {
  Array as Arr,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Number as Num,
  Option,
  Order,
  Ref,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Embedder } from "../memory/embedding/embedder.ts";
import {
  VectorIndex,
  type VectorHit,
  type VectorIndexApi,
  VectorIndexError,
} from "../memory/embedding/vector-index.ts";
import { embeddedKindFilter, meaningfulEntryFilter } from "../memory/maintenance-rules.ts";
import {
  type LexicalDocument,
  NativeOwnerFailed,
} from "../memory/native-search/worker-protocol.ts";
import type {
  NativeCoverageInput,
  NativeReadInput,
} from "../memory/native-search/read-protocol.ts";
import type { StorageFolder } from "../settings/storage-folder.ts";

const idsPerStatement = 1000;

const MemoryEntryRow = Schema.Struct({
  seq: Schema.Int,
  id: Schema.String,
  project_id: Schema.String,
  text: Schema.String,
});

const SeqRow = Schema.Struct({ seq: Schema.Finite });
const CountRow = Schema.Struct({ count: Schema.Finite });

const dot = (left: Float32Array, right: Float32Array) =>
  Arr.reduce(
    Arr.makeBy(Math.min(left.length, right.length), (index) => index),
    0,
    (sum, index) => sum + (left[index] ?? 0) * (right[index] ?? 0),
  );

const byScoreDesc: Order.Order<VectorHit> = Order.mapInput(
  Order.flip(Num.Order),
  (hit: VectorHit) => hit.score,
);

const termsOf = (text: string) =>
  HashSet.fromIterable(
    Iterable.filter(text.toLowerCase().split(/[^a-z0-9가-힣_]+/u), (term) => term.length > 0),
  );

const matchesTerms = (text: string, terms: readonly string[]) => {
  const lower = text.toLowerCase();
  return terms.some((term) => term.length > 0 && lower.includes(term.toLowerCase()));
};

const matchesMorph = (text: string, query: string) => {
  const needle = termsOf(query);
  if (HashSet.size(needle) === 0) return false;
  const hay = termsOf(text);
  const words = Arr.fromIterable(hay);
  return Arr.fromIterable(needle).some(
    (term) => HashSet.has(hay, term) || words.some((word) => word.includes(term)),
  );
};

const indexFailed =
  (operation: VectorIndexError["operation"]) =>
  <C>(cause: C) =>
    VectorIndexError.make({ operation, cause });

const idOfSeq = (bySeq: HashMap.HashMap<number, typeof MemoryEntryRow.Type>, seq: number) =>
  HashMap.get(bySeq, seq).pipe(
    Option.map((row) => row.id),
    Option.toArray,
  );

const makeInMemoryVectorIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const embedder = yield* Embedder;
  const vectors = yield* Ref.make(HashMap.empty<number, Float32Array>());
  const lexical = yield* Ref.make(HashMap.empty<number, LexicalDocument>());
  const generation = yield* Ref.make(0);
  const bump = Ref.update(generation, Num.increment);

  const decodeSeqs = Schema.decodeUnknownEffect(Schema.Array(SeqRow));
  const decodeCount = Schema.decodeUnknownEffect(CountRow);
  const selectEntries = SqlSchema.findAll({
    Request: Schema.Void,
    Result: MemoryEntryRow,
    execute: () => sql`SELECT seq, id, project_id, text FROM memory_entries ORDER BY seq`,
  });
  const countQuery = (query: string, params: readonly string[]) =>
    sql.unsafe(query, params).pipe(
      Effect.flatMap((rows) => decodeCount(rows[0])),
      Effect.mapBoth({
        onFailure: indexFailed("search"),
        onSuccess: (row) => row.count,
      }),
    );
  const seqsOf = <Row, E>(query: Effect.Effect<ReadonlyArray<Row>, E>) =>
    query.pipe(
      Effect.flatMap(decodeSeqs),
      Effect.map((rows) => rows.map((row) => row.seq)),
    );
  const inBatches = <A, E>(
    ids: readonly number[],
    run: (batch: readonly number[]) => Effect.Effect<A, E>,
  ) =>
    Effect.forEach(Iterable.chunksOf(ids, idsPerStatement), run, {
      concurrency: 1,
      discard: true,
    });

  const searchVectors = (
    current: HashMap.HashMap<number, Float32Array>,
    query: Float32Array,
    k: number,
    allowed?: HashSet.HashSet<number>,
  ): VectorHit[] => {
    if (k <= 0) return [];
    const hits = Arr.fromIterable(HashMap.entries(current)).flatMap(([seq, vector]) =>
      allowed !== undefined && !HashSet.has(allowed, seq)
        ? []
        : [{ seq, score: dot(query, vector) }],
    );
    return Arr.sort(hits, byScoreDesc).slice(0, k);
  };

  const add = (seqs: readonly number[], items: readonly Float32Array[]) =>
    Ref.update(vectors, (current) =>
      Arr.reduce(
        Arr.makeBy(Math.min(seqs.length, items.length), (index) => index),
        current,
        (next, index) => {
          const seq = seqs[index];
          const vector = items[index];
          return seq !== undefined && vector !== undefined ? HashMap.set(next, seq, vector) : next;
        },
      ),
    ).pipe(Effect.andThen(bump));

  const remove = (seqs: readonly number[]) =>
    Ref.update(vectors, (current) =>
      Arr.reduce(seqs, current, (next, seq) => HashMap.remove(next, seq)),
    ).pipe(Effect.andThen(bump));

  const applyLexical = (documents: readonly LexicalDocument[], removed: readonly number[]) =>
    Ref.update(lexical, (current) => {
      const pruned = Arr.reduce(removed, current, (next, seq) => HashMap.remove(next, seq));
      return Arr.reduce(documents, pruned, (next, document) =>
        HashMap.set(next, document.seq, document),
      );
    }).pipe(Effect.andThen(bump));

  const flushRemovals = Effect.gen(function* () {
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
      .pipe(Effect.mapError(indexFailed("remove")));
    if (pending.length === 0 && removedChunks.length === 0) return;
    yield* remove([...removedChunks, ...pending]);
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
            inBatches(
              removedChunks,
              (batch) => sql`DELETE FROM memory_chunk_vector_removals
                WHERE embedder = ${embedder.identity} AND vector_id IN ${sql.in(batch)}`,
            ),
          ],
          { concurrency: 1 },
        ),
      )
      .pipe(Effect.mapError(indexFailed("remove")));
  });

  yield* flushRemovals;

  const read = Effect.fnUntraced(function* (input: NativeReadInput) {
    yield* Effect.when(
      Effect.fail(
        VectorIndexError.make({
          operation: "search",
          cause: NativeOwnerFailed.make({ reason: "invalid-input" }),
        }),
      ),
      Effect.succeed(input.embedder !== embedder.identity),
    );
    const allowedProjects = HashSet.fromIterable(input.allowedProjects);
    const rows = yield* selectEntries().pipe(Effect.mapError(indexFailed("search")));
    const bySeq = HashMap.fromIterable(Iterable.map(rows, (row) => [row.seq, row] as const));
    const allowedRows = rows.filter(
      (row) =>
        HashSet.has(allowedProjects, row.project_id) &&
        (input.beforeSeq === undefined || row.seq < input.beforeSeq),
    );
    const allowedSeqs = HashSet.fromIterable(Iterable.map(allowedRows, (row) => row.seq));
    const currentVectors = yield* Ref.get(vectors);
    const currentLexical = yield* Ref.get(lexical);
    const currentGeneration = yield* Ref.get(generation);

    const vectorHits =
      input.query !== undefined && input.vectorK > 0
        ? searchVectors(currentVectors, input.query, input.vectorK, allowedSeqs)
        : [];
    const vectorIds = vectorHits.flatMap((hit) => idOfSeq(bySeq, hit.seq));

    const docs = Arr.fromIterable(HashMap.values(currentLexical)).filter((doc) =>
      HashSet.has(allowedSeqs, doc.seq),
    );
    const textIds = input.textEnabled
      ? docs
          .filter(
            (doc) =>
              matchesTerms(doc.text, input.trigramTerms) ||
              matchesTerms(doc.text, input.shortTerms),
          )
          .slice(0, input.textK)
          .flatMap((doc) => idOfSeq(bySeq, doc.seq))
      : [];
    const morphIds = input.morphEnabled
      ? docs
          .filter((doc) => matchesMorph(doc.text, input.morphQuery))
          .slice(0, input.morphK)
          .flatMap((doc) => idOfSeq(bySeq, doc.seq))
      : [];

    return {
      publication: { epoch: "in-memory", generation: currentGeneration },
      result: {
        kind: "success" as const,
        vectorIds,
        vectorSeqs: vectorHits.map((hit) => String(hit.seq)),
        vectorScores: vectorHits.map((hit) => hit.score),
        vectorUnavailable: false,
        textUnavailable: false,
        textIds,
        morphIds,
        candidateCount: allowedRows.length,
        sqliteExecutions: 1,
        candidateMs: 0,
        vectorMs: 0,
        textMs: 0,
        morphMs: 0,
        mappingMs: 0,
        queueMs: 0,
        trigramMs: 0,
        shortTermMs: 0,
        shortTermMaxMs: 0,
        shortTermsDone: input.shortTerms.length,
        failedStage: null,
        inputLogicalBytes: 0,
        outputLogicalBytes: 0,
      },
    };
  });

  const api: VectorIndexApi = {
    size: () => HashMap.size(Ref.getUnsafe(vectors)),
    applyLexical,
    flushRemovals,
    add,
    remove,
    search: (query, k, allowedSeqs) =>
      Ref.get(vectors).pipe(
        Effect.map((current) =>
          searchVectors(
            current,
            query,
            k,
            allowedSeqs === undefined ? undefined : HashSet.fromIterable(allowedSeqs),
          ),
        ),
      ),
    save: Effect.void,
    publish: (prepare) =>
      Effect.gen(function* () {
        const prepared = yield* prepare;
        yield* add(prepared.seqs, prepared.vectors);
        return yield* prepared.commit;
      }),
    backend: {
      kind: "native",
      read,
      coverage: Effect.fnUntraced(function* (input: NativeCoverageInput) {
        const [unindexed, lexicalPending, uninterpreted] = yield* Effect.all(
          [
            countQuery(
              `SELECT count(*) AS count FROM memory_entries memory_entry
               LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ?
               WHERE memory_entry_vector.memory_entry_seq IS NULL AND ${meaningfulEntryFilter} AND ${embeddedKindFilter}`,
              [input.embedder],
            ),
            countQuery("SELECT count(*) AS count FROM lexical_changes", []),
            input.allowedProjects.length === 0
              ? Effect.succeed(0)
              : countQuery(
                  `SELECT count(*) AS count FROM interpret_jobs interpret_job CROSS JOIN memory_entries memory_entry ON memory_entry.id = interpret_job.memory_entry_id
                   WHERE interpret_job.status != 'done' AND ${meaningfulEntryFilter}
                     AND memory_entry.project_id IN (${input.allowedProjects.map(() => "?").join(", ")})`,
                  input.allowedProjects,
                ),
          ],
          { concurrency: 1 },
        );
        return { unindexed, lexicalPending, uninterpreted };
      }),
    },
  };
  return api;
});

/**
 * Pure in-memory VectorIndex for tests that do not exercise the native worker or turbovec addon.
 */
export const inMemoryVectorIndexLayer: Layer.Layer<
  VectorIndex,
  VectorIndexError,
  SqlClient.SqlClient | Embedder | StorageFolder
> = Layer.effect(VectorIndex, makeInMemoryVectorIndex);
