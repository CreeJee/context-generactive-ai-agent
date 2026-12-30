import { Context, Data, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { ChangeEvents } from "../../events/changes.ts";
import { embeddedKindFilter, meaningfulEntryFilter } from "../maintenance-rules.ts";
import type { ChunkSpan } from "./chunks.ts";
import { LexicalDocument } from "../native-search/worker-protocol.ts";
import { Embedder } from "./embedder.ts";
import { VectorIndex } from "./vector-index.ts";

export class IndexingError extends Schema.TaggedError<
  IndexingError,
  { readonly brand: unique symbol }
>()("IndexingError", {
  reason: Schema.Literals(["read-failed", "revalidation-failed", "mapping-commit-failed"]),
  cause: Schema.optional(Schema.Defect()),
}) {}

const Pending = Schema.Struct({ seq: Schema.Finite, text: Schema.String });
type Pending = typeof Pending.Type;

/**
 * About how much text one lexical batch sends, in UTF-8 bytes. The worker analyzes it while reads
 * wait behind it, at a few MB a second, and the batch must answer within the owner's reply time.
 */
const lexicalBatchBytes = 1 << 20;
const LexicalBatch = Schema.Struct({
  lastChangeId: Schema.Finite,
  changeCount: Schema.Finite,
  documents: Schema.fromJsonString(Schema.Array(LexicalDocument)),
  removed: Schema.fromJsonString(Schema.Array(Schema.Finite)),
});

/** How one batch is cut before embedding: whole memory entries, or the embedder's chunk windows. */
type Segmentation = Data.TaggedEnum<{
  whole: {};
  chunked: { readonly spans: readonly (readonly ChunkSpan[])[] };
}>;
const Segmentation = Data.taggedEnum<Segmentation>();

/** What the publication commit does with one memory entry, decided in the commit's own transaction. */
type MemoryEntryIndexResult = Data.TaggedEnum<{
  indexed: { readonly seq: number };
  "stale-chunks": { readonly vectorIds: readonly number[] };
  "stale-whole": { readonly seq: number };
}>;
const MemoryEntryIndexResult = Data.taggedEnum<MemoryEntryIndexResult>();

const failed =
  (reason: IndexingError["reason"]) =>
  <C>(cause: C) =>
    IndexingError.make({ reason, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* ChangeEvents;
  const embedder = yield* Embedder;
  const vectors = yield* VectorIndex;

  const unindexed = sql.literal(
    `memory_entry_vector.memory_entry_seq IS NULL AND ${meaningfulEntryFilter} AND ${embeddedKindFilter}`,
  );
  // Newest by the time the statement was made, not by the order rows landed here. A migrated
  // transcript arrives with high seqs and old times; without this it would be indexed ahead of the
  // conversation just held, and a backlog of thousands would push today's words to the back.
  const selectPending = SqlSchema.findAll({
    Request: Schema.Finite,
    Result: Pending,
    execute: (limit) => sql`
      SELECT memory_entry.seq, memory_entry.text FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ${embedder.identity}
      WHERE ${unindexed}
      ORDER BY memory_entry.created_at DESC, memory_entry.seq DESC LIMIT ${limit}`,
  });
  const selectFresh = SqlSchema.findAll({
    Request: Schema.Array(Schema.Finite),
    Result: Pending,
    execute: (seqs) => sql`
      SELECT memory_entry.seq, memory_entry.text FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ${embedder.identity}
      WHERE ${unindexed} AND memory_entry.seq IN ${sql.in(seqs)}`,
  });
  const selectUnindexed = SqlSchema.findOneOption({
    Request: Schema.Finite,
    Result: Pending,
    execute: (seq) => sql`
      SELECT memory_entry.seq, memory_entry.text FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ${embedder.identity}
      WHERE memory_entry.seq = ${seq} AND ${unindexed}`,
  });
  const countPending = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: () => sql`
      SELECT count(*) AS count FROM memory_entries memory_entry
      LEFT JOIN memory_entry_vectors memory_entry_vector ON memory_entry_vector.memory_entry_seq = memory_entry.seq AND memory_entry_vector.embedder = ${embedder.identity}
      WHERE ${unindexed}`,
  });
  const reserveChunk = SqlSchema.findOne({
    Request: Schema.Struct({
      seq: Schema.Finite,
      ordinal: Schema.Finite,
      start: Schema.Finite,
      end: Schema.Finite,
    }),
    Result: Schema.Struct({ vector_id: Schema.Finite }),
    execute: (chunk) => sql`
      INSERT INTO memory_entry_vector_chunks(memory_entry_seq,embedder,ordinal,start_offset,end_offset)
      VALUES (${chunk.seq},${embedder.identity},${chunk.ordinal},${chunk.start},${chunk.end})
      RETURNING vector_id`,
  });
  // Two batches reading the same journal rows would apply them twice, the second after newer ones.
  const oneLexicalBatchAtATime = yield* Semaphore.make(1);
  // The longest prefix of the journal within lexicalBatchBytes, and never less than one change. Each
  // change counts its memory entry's size, so a memory entry journaled twice counts twice; a memory entry that is gone
  // counts nothing. octet_length reads a column's size from its record header, not its text.
  const selectLexicalBatch = SqlSchema.findOneOption({
    Request: Schema.Finite,
    Result: LexicalBatch,
    execute: (limit) => sql`
      WITH journal AS (
        SELECT change.id, change.memory_entry_seq,
          row_number() OVER (ORDER BY change.id) AS position,
          sum(coalesce(octet_length(memory_entry.text), 0)) OVER (ORDER BY change.id) AS running_bytes
        FROM (SELECT id, memory_entry_seq FROM lexical_changes ORDER BY id LIMIT ${limit}) change
LEFT JOIN memory_entries memory_entry ON memory_entry.seq = change.memory_entry_seq),
      applied AS (
SELECT id, memory_entry_seq FROM journal
WHERE position = 1 OR running_bytes <= ${lexicalBatchBytes}),
      applied_entry AS (
SELECT applied.memory_entry_seq, min(applied.id) AS first_change_id,
  EXISTS (SELECT 1 FROM memory_entries memory_entry
    WHERE memory_entry.seq = applied.memory_entry_seq AND ${sql.literal(meaningfulEntryFilter)}) AS searchable
        FROM applied GROUP BY applied.memory_entry_seq)
      SELECT max(applied.id) AS "lastChangeId", count(*) AS "changeCount",
        (SELECT json_group_array(json_object(
'seq', memory_entry.seq, 'project', memory_entry.project_id, 'text', memory_entry.text) ORDER BY memory_entry.seq)
          FROM applied_entry JOIN memory_entries memory_entry ON memory_entry.seq = applied_entry.memory_entry_seq
          WHERE applied_entry.searchable) AS documents,
        (SELECT json_group_array(applied_entry.memory_entry_seq ORDER BY applied_entry.first_change_id)
          FROM applied_entry WHERE NOT applied_entry.searchable) AS removed
      FROM applied
      HAVING count(*) > 0`,
  });
  // Runs end concurrently; two batches picking the same pending memory entries would index them twice.
  const oneBatchAtATime = yield* Semaphore.make(1);

  /**
   * Re-reads one memory entry inside the commit transaction. Only a memory entry still unindexed with the text
   * that was embedded is published; anything else drops the native ids it was given.
   */
  const resultOf = (
    memoryEntry: Pending,
    segmentation: Segmentation,
    vectorIds: readonly number[],
  ) =>
    selectUnindexed(memoryEntry.seq).pipe(
      Effect.map((current): MemoryEntryIndexResult =>
        Option.exists(current, ({ text }) => text === memoryEntry.text)
          ? MemoryEntryIndexResult.indexed({ seq: memoryEntry.seq })
          : Segmentation.$match(segmentation, {
              whole: () => MemoryEntryIndexResult["stale-whole"]({ seq: memoryEntry.seq }),
              chunked: () => MemoryEntryIndexResult["stale-chunks"]({ vectorIds }),
            }),
      ),
    );

  /** Writes one result inside the caller's transaction. */
  const writeResult = MemoryEntryIndexResult.$match({
    indexed: (result) =>
      sql`INSERT INTO memory_entry_vectors VALUES (${result.seq}, ${embedder.identity})`,
    // The deletion trigger preserves removal IDs even if a purge already cascaded these rows.
    // Uncommitted chunks never enter the search allowlist.
    "stale-chunks": (result) =>
      sql`DELETE FROM memory_entry_vector_chunks WHERE vector_id IN ${sql.in(result.vectorIds)}`,
    "stale-whole": (result) =>
      sql`INSERT OR IGNORE INTO memory_vector_removals
          VALUES (${result.seq}, ${embedder.identity})`,
  });

  /** Embeds one batch of not-yet-indexed memory entries. Returns how many were indexed. */
  const indexBatch = (limit: number) =>
    Effect.gen(function* () {
      const pending = yield* selectPending(limit).pipe(Effect.mapError(failed("read-failed")));
      if (pending.length === 0) return 0;
      // Chunking and embedding are both requests to the one model worker, which serves a single
      // request at a time, and embedding needs the spans: the steps are sequential by data.
      const segmentation: Segmentation =
        embedder.chunks === undefined
          ? Segmentation.whole()
          : Segmentation.chunked({
              spans: yield* embedder.chunks(pending.map((memoryEntry) => memoryEntry.text)),
            });
      const inputs = pending.flatMap((memoryEntry, row) =>
        Segmentation.$match(segmentation, {
          whole: () => [{ memoryEntry, ordinal: 0, start: 0, end: memoryEntry.text.length }],
          chunked: ({ spans }) =>
            spans[row].map((span, ordinal) => ({ memoryEntry, ordinal, ...span })),
        }),
      );
      const embedded = yield* embedder.embed(
        inputs.map(({ memoryEntry, start, end }) => memoryEntry.text.slice(start, end)),
        "document",
      );
      // Embedding is an asynchronous external boundary. Revalidation enters the short publication
      // permit with add/save/commit, so a concurrent invalidation cannot create an obsolete mapping.
      const published = yield* vectors.publish(
        Effect.gen(function* () {
          const fresh = yield* selectFresh(pending.map((memoryEntry) => memoryEntry.seq)).pipe(
            Effect.mapError(failed("revalidation-failed")),
          );
          const accepted = inputs.flatMap(({ memoryEntry, ordinal, start, end }, row) =>
            fresh.some(
              (current) => current.seq === memoryEntry.seq && current.text === memoryEntry.text,
            )
              ? [{ memoryEntry, vector: embedded[row], ordinal, start, end }]
              : [],
          );
          const acceptedEntries = pending.filter((memoryEntry) =>
            accepted.some((chunk) => chunk.memoryEntry.seq === memoryEntry.seq),
          );
          // Reserve mappings inside the publication gate, before saving vectors. Only memory_entry_vectors
          // marks a fully committed memory entry. Startup removes reserved chunks without that marker.
          // One connection runs a transaction's statements in order, so the inserts are sequential
          // and each RETURNING id lines up with its chunk.
          const ids = yield* Effect.suspend(() =>
            Segmentation.$match(segmentation, {
              whole: () => Effect.succeed(accepted.map((chunk) => chunk.memoryEntry.seq)),
              chunked: () =>
                sql.withTransaction(
                  Effect.forEach(
                    accepted,
                    (chunk) =>
                      reserveChunk({ seq: chunk.memoryEntry.seq, ...chunk }).pipe(
                        Effect.map(({ vector_id }) => vector_id),
                      ),
                    { concurrency: 1 },
                  ),
                ),
            }),
          ).pipe(Effect.mapError(failed("mapping-commit-failed")));
          const idsOf = (memoryEntry: Pending) =>
            accepted.flatMap((chunk, row) =>
              chunk.memoryEntry.seq === memoryEntry.seq ? [ids[row]] : [],
            );
          return {
            seqs: ids,
            vectors: accepted.map((chunk) => chunk.vector),
            // Native add/save yielded to other agents. A purge or redaction can have
            // removed/changed the source since prepare, without taking this publication gate.
            // Each memory entry's re-read and its write share this transaction.
            commit: sql
              .withTransaction(
                Effect.forEach(
                  acceptedEntries,
                  (memoryEntry) =>
                    resultOf(memoryEntry, segmentation, idsOf(memoryEntry)).pipe(
                      Effect.tap(writeResult),
                    ),
                  { concurrency: 1 },
                ),
              )
              .pipe(
                Effect.mapBoth({
                  onSuccess: (results) =>
                    results.reduce(
                      (committed, result) =>
                        MemoryEntryIndexResult.$is("indexed")(result) ? committed + 1 : committed,
                      0,
                    ),
                  onFailure: failed("mapping-commit-failed"),
                }),
              ),
          };
        }),
      );
      if (published > 0) {
        yield* events.publishGlobal("embedding");
        yield* events.publishGlobal("conversation-imports");
      }
      return published;
    }).pipe(oneBatchAtATime.withPermits(1));

  /**
   * Applies the oldest journaled memory entry changes to the lexical index: at most `limit` of them, cut
   * at about {@link lexicalBatchBytes} of text. A memory entry that is gone, blank or suppressed leaves the
   * index. The applied rows are deleted by id, so a change journaled meanwhile stays for the next
   * batch.
   */
  const lexicalBatch = (limit: number) =>
    Effect.gen(function* () {
      const batch = yield* selectLexicalBatch(limit).pipe(Effect.mapError(failed("read-failed")));
      if (Option.isNone(batch)) return 0;
      const { lastChangeId, changeCount, documents, removed } = batch.value;
      yield* vectors.applyLexical(documents, removed);
      yield* sql`DELETE FROM lexical_changes WHERE id <= ${lastChangeId}`.pipe(
        Effect.mapError(failed("mapping-commit-failed")),
      );
      return changeCount;
    }).pipe(oneLexicalBatchAtATime.withPermits(1));

  /** Runs `work` in batches until nothing is pending or `budget` memory entries have been done. */
  const drain = <E>(
    work: (limit: number) => Effect.Effect<number, E>,
    budget: number,
    batchSize: number,
  ) => {
    const from = (total: number): Effect.Effect<number, E> =>
      total >= budget
        ? Effect.succeed(total)
        : Effect.flatMap(work(Math.min(batchSize, budget - total)), (done) =>
            done === 0 ? Effect.succeed(total) : from(total + done),
          );
    return from(0);
  };

  return {
    /**
     * Statements this embedder has not embedded yet; vectors of other embedders do not count, and
     * tool calls and results are never embedded.
     */
    pending: countPending().pipe(
      Effect.mapBoth({
        onSuccess: ({ count }) => count,
        onFailure: failed("read-failed"),
      }),
    ),
    indexBatch,
    /** Indexes until nothing is pending. */
    indexAll: (batchSize = 64) => drain(indexBatch, Number.POSITIVE_INFINITY, batchSize),

    /**
     * Indexes at most `budget` memory entries. A run's own memory entries are the newest, so they are always in the
     * first batches; the rest of a migrated backlog waits for the fibre that drains it.
     */
    indexUpTo: (budget: number, batchSize = 64) => drain(indexBatch, budget, batchSize),
    /** Applies journaled memory entry changes to the lexical index until none is left. */
    lexicalAll: (batchSize = 512) => drain(lexicalBatch, Number.POSITIVE_INFINITY, batchSize),
    /** Applies at most `budget` journaled changes; the rest wait for the fibre that drains them. */
    lexicalUpTo: (budget: number, batchSize = 512) => drain(lexicalBatch, budget, batchSize),

    /**
     * Runs `work` while no batch is embedding. For changing a memory entry's text: a batch picks a memory entry,
     * embeds its text and records the result, and a change in the middle of that would leave the
     * index holding the text as it was. The lexical index needs no such guard: the change is
     * journaled after the batch's rows and applied again.
     */
    exclusive: <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(oneBatchAtATime.withPermits(1)),
  };
});

/** Keeps the vector index in step with the memory entries table. */
export class Indexer extends Context.Service<Indexer, Effect.Success<typeof make>>()(
  "memory-agent/memory/embedding/indexer",
) {
  static readonly layer = Layer.effect(Indexer, make);
}
