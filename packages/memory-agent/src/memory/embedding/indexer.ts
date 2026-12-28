import { Context, Data, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AppEvents } from "../../events/app-events.ts";
import { embeddedKindFilter, meaningfulNodeFilter } from "../quality.ts";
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

/** How one batch is cut before embedding: whole nodes, or the embedder's chunk windows. */
type Segmentation = Data.TaggedEnum<{
  whole: {};
  chunked: { readonly spans: readonly (readonly ChunkSpan[])[] };
}>;
const Segmentation = Data.taggedEnum<Segmentation>();

/** What the publication commit does with one node, decided in the commit's own transaction. */
type NodeOutcome = Data.TaggedEnum<{
  indexed: { readonly seq: number };
  "stale-chunks": { readonly vectorIds: readonly number[] };
  "stale-whole": { readonly seq: number };
}>;
const NodeOutcome = Data.taggedEnum<NodeOutcome>();

const failed =
  (reason: IndexingError["reason"]) =>
  <C>(cause: C) =>
    IndexingError.make({ reason, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* AppEvents;
  const embedder = yield* Embedder;
  const vectors = yield* VectorIndex;

  const unindexed = sql.literal(
    `node_vector.node_seq IS NULL AND ${meaningfulNodeFilter} AND ${embeddedKindFilter}`,
  );
  // Newest by the time the statement was made, not by the order rows landed here. A migrated
  // transcript arrives with high seqs and old times; without this it would be indexed ahead of the
  // conversation just held, and a backlog of thousands would push today's words to the back.
  const selectPending = SqlSchema.findAll({
    Request: Schema.Finite,
    Result: Pending,
    execute: (limit) => sql`
      SELECT node.seq, node.text FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${embedder.identity}
      WHERE ${unindexed}
      ORDER BY node.created_at DESC, node.seq DESC LIMIT ${limit}`,
  });
  const selectFresh = SqlSchema.findAll({
    Request: Schema.Array(Schema.Finite),
    Result: Pending,
    execute: (seqs) => sql`
      SELECT node.seq, node.text FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${embedder.identity}
      WHERE ${unindexed} AND node.seq IN ${sql.in(seqs)}`,
  });
  const selectUnindexed = SqlSchema.findOneOption({
    Request: Schema.Finite,
    Result: Pending,
    execute: (seq) => sql`
      SELECT node.seq, node.text FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${embedder.identity}
      WHERE node.seq = ${seq} AND ${unindexed}`,
  });
  const countPending = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: () => sql`
      SELECT count(*) AS count FROM nodes node
      LEFT JOIN node_vectors node_vector ON node_vector.node_seq = node.seq AND node_vector.embedder = ${embedder.identity}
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
      INSERT INTO node_vector_chunks(node_seq,embedder,ordinal,start_offset,end_offset)
      VALUES (${chunk.seq},${embedder.identity},${chunk.ordinal},${chunk.start},${chunk.end})
      RETURNING vector_id`,
  });
  // Two batches reading the same journal rows would apply them twice, the second after newer ones.
  const oneLexicalBatchAtATime = yield* Semaphore.make(1);
  // The longest prefix of the journal within lexicalBatchBytes, and never less than one change. Each
  // change counts its node's size, so a node journaled twice counts twice; a node that is gone
  // counts nothing. octet_length reads a column's size from its record header, not its text.
  const selectLexicalBatch = SqlSchema.findOneOption({
    Request: Schema.Finite,
    Result: LexicalBatch,
    execute: (limit) => sql`
      WITH journal AS (
        SELECT change.id, change.node_seq,
          row_number() OVER (ORDER BY change.id) AS position,
          sum(coalesce(octet_length(node.text), 0)) OVER (ORDER BY change.id) AS running_bytes
        FROM (SELECT id, node_seq FROM lexical_changes ORDER BY id LIMIT ${limit}) change
        LEFT JOIN nodes node ON node.seq = change.node_seq),
      applied AS (
        SELECT id, node_seq FROM journal
        WHERE position = 1 OR running_bytes <= ${lexicalBatchBytes}),
      applied_node AS (
        SELECT applied.node_seq, min(applied.id) AS first_change_id,
          EXISTS (SELECT 1 FROM nodes node
            WHERE node.seq = applied.node_seq AND ${sql.literal(meaningfulNodeFilter)}) AS searchable
        FROM applied GROUP BY applied.node_seq)
      SELECT max(applied.id) AS "lastChangeId", count(*) AS "changeCount",
        (SELECT json_group_array(json_object(
            'seq', node.seq, 'project', node.project_id, 'text', node.text) ORDER BY node.seq)
          FROM applied_node JOIN nodes node ON node.seq = applied_node.node_seq
          WHERE applied_node.searchable) AS documents,
        (SELECT json_group_array(applied_node.node_seq ORDER BY applied_node.first_change_id)
          FROM applied_node WHERE NOT applied_node.searchable) AS removed
      FROM applied
      HAVING count(*) > 0`,
  });
  // Runs end concurrently; two batches picking the same pending nodes would index them twice.
  const oneBatchAtATime = yield* Semaphore.make(1);

  /**
   * Re-reads one node inside the commit transaction. Only a node still unindexed with the text
   * that was embedded is published; anything else drops the native ids it was given.
   */
  const outcomeOf = (node: Pending, segmentation: Segmentation, vectorIds: readonly number[]) =>
    selectUnindexed(node.seq).pipe(
      Effect.map((current): NodeOutcome =>
        Option.exists(current, ({ text }) => text === node.text)
          ? NodeOutcome.indexed({ seq: node.seq })
          : Segmentation.$match(segmentation, {
              whole: () => NodeOutcome["stale-whole"]({ seq: node.seq }),
              chunked: () => NodeOutcome["stale-chunks"]({ vectorIds }),
            }),
      ),
    );

  /** Writes one outcome inside the caller's transaction. */
  const writeOutcome = NodeOutcome.$match({
    indexed: (outcome) =>
      sql`INSERT INTO node_vectors VALUES (${outcome.seq}, ${embedder.identity})`,
    // The deletion trigger preserves removal IDs even if a purge already cascaded these rows.
    // Uncommitted chunks never enter the search allowlist.
    "stale-chunks": (outcome) =>
      sql`DELETE FROM node_vector_chunks WHERE vector_id IN ${sql.in(outcome.vectorIds)}`,
    "stale-whole": (outcome) =>
      sql`INSERT OR IGNORE INTO memory_graph_vector_removals
          VALUES (${outcome.seq}, ${embedder.identity})`,
  });

  /** Embeds one batch of not-yet-indexed nodes. Returns how many were indexed. */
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
              spans: yield* embedder.chunks(pending.map((node) => node.text)),
            });
      const inputs = pending.flatMap((node, row) =>
        Segmentation.$match(segmentation, {
          whole: () => [{ node, ordinal: 0, start: 0, end: node.text.length }],
          chunked: ({ spans }) => spans[row].map((span, ordinal) => ({ node, ordinal, ...span })),
        }),
      );
      const embedded = yield* embedder.embed(
        inputs.map(({ node, start, end }) => node.text.slice(start, end)),
        "document",
      );
      // Embedding is an asynchronous external boundary. Revalidation enters the short publication
      // permit with add/save/commit, so a concurrent invalidation cannot create an obsolete mapping.
      const published = yield* vectors.publish(
        Effect.gen(function* () {
          const fresh = yield* selectFresh(pending.map((node) => node.seq)).pipe(
            Effect.mapError(failed("revalidation-failed")),
          );
          const accepted = inputs.flatMap(({ node, ordinal, start, end }, row) =>
            fresh.some((current) => current.seq === node.seq && current.text === node.text)
              ? [{ node, vector: embedded[row], ordinal, start, end }]
              : [],
          );
          const acceptedNodes = pending.filter((node) =>
            accepted.some((chunk) => chunk.node.seq === node.seq),
          );
          // Reserve mappings inside the publication gate, before saving vectors. Only node_vectors
          // marks a fully committed node. Startup removes reserved chunks without that marker.
          // One connection runs a transaction's statements in order, so the inserts are sequential
          // and each RETURNING id lines up with its chunk.
          const ids = yield* Effect.suspend(() =>
            Segmentation.$match(segmentation, {
              whole: () => Effect.succeed(accepted.map((chunk) => chunk.node.seq)),
              chunked: () =>
                sql.withTransaction(
                  Effect.forEach(
                    accepted,
                    (chunk) =>
                      reserveChunk({ seq: chunk.node.seq, ...chunk }).pipe(
                        Effect.map(({ vector_id }) => vector_id),
                      ),
                    { concurrency: 1 },
                  ),
                ),
            }),
          ).pipe(Effect.mapError(failed("mapping-commit-failed")));
          const idsOf = (node: Pending) =>
            accepted.flatMap((chunk, row) => (chunk.node.seq === node.seq ? [ids[row]] : []));
          return {
            seqs: ids,
            vectors: accepted.map((chunk) => chunk.vector),
            // Native add/save yielded to other agents. A purge or redaction can have
            // removed/changed the source since prepare, without taking this publication gate.
            // Each node's re-read and its write share this transaction.
            commit: sql
              .withTransaction(
                Effect.forEach(
                  acceptedNodes,
                  (node) =>
                    outcomeOf(node, segmentation, idsOf(node)).pipe(Effect.tap(writeOutcome)),
                  { concurrency: 1 },
                ),
              )
              .pipe(
                Effect.mapBoth({
                  onSuccess: (outcomes) =>
                    outcomes.reduce(
                      (committed, outcome) =>
                        NodeOutcome.$is("indexed")(outcome) ? committed + 1 : committed,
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
        yield* events.publishGlobal("imports");
      }
      return published;
    }).pipe(oneBatchAtATime.withPermits(1));

  /**
   * Applies the oldest journaled node changes to the lexical index: at most `limit` of them, cut
   * at about {@link lexicalBatchBytes} of text. A node that is gone, blank or suppressed leaves the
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

  /** Runs `work` in batches until nothing is pending or `budget` nodes have been done. */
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
     * Indexes at most `budget` nodes. A run's own nodes are the newest, so they are always in the
     * first batches; the rest of a migrated backlog waits for the fibre that drains it.
     */
    indexUpTo: (budget: number, batchSize = 64) => drain(indexBatch, budget, batchSize),
    lexicalBatch,
    /** Applies journaled node changes to the lexical index until none is left. */
    lexicalAll: (batchSize = 512) => drain(lexicalBatch, Number.POSITIVE_INFINITY, batchSize),
    /** Applies at most `budget` journaled changes; the rest wait for the fibre that drains them. */
    lexicalUpTo: (budget: number, batchSize = 512) => drain(lexicalBatch, budget, batchSize),

    /**
     * Runs `work` while no batch is embedding. For changing a node's text: a batch picks a node,
     * embeds its text and records the result, and a change in the middle of that would leave the
     * index holding the text as it was. The lexical index needs no such guard: the change is
     * journaled after the batch's rows and applied again.
     */
    exclusive: <A, E, R>(work: Effect.Effect<A, E, R>) => work.pipe(oneBatchAtATime.withPermits(1)),
  };
});

/** Keeps the vector index in step with the nodes table. */
export class Indexer extends Context.Service<Indexer, Effect.Success<typeof make>>()(
  "memory-agent/memory/embedding/indexer",
) {
  static readonly layer = Layer.effect(Indexer, make);
}
