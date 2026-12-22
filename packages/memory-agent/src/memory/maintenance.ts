import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AppEvents } from "../events/app-events.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { Indexer } from "./embedding/indexer.ts";
import { VectorIndex } from "./embedding/vector-index.ts";
import {
  meaningfulNodeFilter,
  memoryGraphRepairVersion,
  nonBlankTextSql,
  removedMemoSql,
  suppressedMemoryToolSql,
} from "./quality.ts";
import { createSupersededReads } from "./superseded-reads.ts";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";

export class MemoryGraphRepairFailed extends Schema.TaggedError<
  MemoryGraphRepairFailed,
  { readonly brand: unique symbol }
>()("MemoryGraphRepairFailed", { cause: Schema.Defect() }) {}

const batchSize = 64;
const Progress = Schema.Struct({
  through_seq: Schema.Finite,
  after_seq: Schema.Finite,
  status: Schema.Literals(["pending", "running", "completed", "failed"]),
  scanned: Schema.Finite,
  repaired_edges: Schema.Finite,
  suppressed_edges: Schema.Finite,
  retired_topics: Schema.Finite,
  error: Schema.NullOr(Schema.String),
});
const Position = Schema.Struct({ seq: Schema.Finite, id: Schema.String });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const indexer = yield* Indexer;
  const vectors = yield* VectorIndex;
  const events = yield* AppEvents;
  const scope = yield* Effect.scope;
  const permit = yield* Semaphore.make(1);
  const started = yield* Ref.make(false);
  const version = memoryGraphRepairVersion;
  const meaningful = sql.literal(meaningfulNodeFilter);
  const nonBlankTarget = sql.literal(nonBlankTextSql("target.text"));
  const memoryToolEcho = sql.literal(suppressedMemoryToolSql("node.detail"));
  const removedMemo = sql.literal(removedMemoSql("node.detail"));
  const repaired = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (cause) => MemoryGraphRepairFailed.make({ cause }));

  const saved = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Progress,
    execute: () => sql`SELECT * FROM memory_graph_maintenance WHERE version = ${version}`,
  });
  const progress = Effect.map(
    saved(),
    Option.getOrElse(() => ({
      through_seq: 0,
      after_seq: 0,
      status: "pending" as const,
      scanned: 0,
      repaired_edges: 0,
      suppressed_edges: 0,
      retired_topics: 0,
      error: null,
    })),
  );
  const setStatus = (status: "running" | "completed" | "failed", error: string | null = null) =>
    sql`UPDATE memory_graph_maintenance SET status = ${status}, error = ${error}
      WHERE version = ${version}`;

  const nodesAfter = SqlSchema.findAll({
    Request: Schema.Struct({ after: Schema.Finite, through: Schema.Finite }),
    Result: Position,
    execute: ({ after, through }) => sql`SELECT seq, id FROM nodes
      WHERE seq > ${after} AND seq <= ${through} ORDER BY seq LIMIT ${batchSize}`,
  });
  const emptyNode = (id: string) =>
    Effect.map(
      sql`SELECT 1 FROM nodes node WHERE node.id = ${id} AND NOT (${meaningful})`,
      (rows) => rows.length > 0,
    );
  // Stores older than the rule recorded their reads without it.
  const supersedeEarlierReads = yield* createSupersededReads;

  /** One node's repairs, in the batch's transaction. */
  const repairNode = Effect.fnUntraced(function* (id: string) {
    // Remember only topics affected by empty-source links, not every orphan topic.
    yield* Effect.when(
      sql`
        INSERT INTO memory_graph_topic_candidates (node_seq)
        SELECT t.seq FROM edges e JOIN nodes t ON t.id = e.to_id
        WHERE e.from_id = ${id} AND e.origin = 'llm' AND e.kind = 'about' AND t.kind = 'topic'
        ON CONFLICT DO NOTHING`,
      emptyNode(id),
    );
    yield* sql`
      INSERT INTO memory_graph_edge_repairs
        (version, from_id, to_id, kind, origin, weight, created_at, action, replacement_added)
      SELECT ${version}, e.from_id, e.to_id, e.kind, e.origin, e.weight, e.created_at,
        CASE WHEN e.kind = 'returns' THEN 'reverse' ELSE 'suppress' END,
        CASE WHEN e.kind = 'returns' THEN NOT EXISTS (
          SELECT 1 FROM edges canonical WHERE canonical.from_id = e.to_id
          AND canonical.to_id = e.from_id AND canonical.kind = e.kind) ELSE 0 END
      FROM edges e JOIN nodes node ON node.id = e.from_id JOIN nodes target ON target.id = e.to_id
      WHERE node.id = ${id} AND (
        (e.kind = 'returns' AND e.origin = 'structure' AND node.kind = 'tool_result'
          AND target.kind = 'tool_call' AND node.project_id = target.project_id
          AND node.session_id = target.session_id)
        OR (e.origin = 'llm' AND (NOT (${meaningful}) OR NOT (${nonBlankTarget})))
      ) ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_graph_interpretation_repairs (version, interpretation_id, previous_status)
      SELECT ${version}, i.id, i.status FROM interpretations i
      JOIN memory_graph_edge_repairs r ON r.version = ${version} AND r.from_id = i.node_id
        AND r.to_id = i.target_id AND r.kind = i.kind AND r.action = 'suppress'
      WHERE i.node_id = ${id} AND i.status = 'applied' ON CONFLICT DO NOTHING`;
    yield* sql`
      UPDATE interpretations SET status = 'unconfirmed' WHERE node_id = ${id} AND id IN (
        SELECT interpretation_id FROM memory_graph_interpretation_repairs WHERE version = ${version})`;
    yield* sql`
      INSERT INTO edges (from_id, to_id, kind, origin, weight, created_at)
      SELECT to_id, from_id, kind, origin, weight, created_at FROM memory_graph_edge_repairs
      WHERE version = ${version} AND from_id = ${id} AND action = 'reverse' ON CONFLICT DO NOTHING`;
    yield* sql`
      DELETE FROM edges WHERE from_id = ${id} AND EXISTS (
        SELECT 1 FROM memory_graph_edge_repairs r WHERE r.version = ${version}
        AND r.from_id = edges.from_id AND r.to_id = edges.to_id AND r.kind = edges.kind)`;
    yield* sql`
      DELETE FROM interpret_jobs WHERE node_id = ${id} AND EXISTS (
        SELECT 1 FROM nodes node WHERE node.id = interpret_jobs.node_id AND NOT (${meaningful}))`;
    yield* supersedeEarlierReads(id);
    yield* sql`
      INSERT INTO memory_graph_suppressed_nodes (node_seq, version, reason)
      SELECT node.seq, ${version}, 'memory_tool_echo' FROM nodes node
      WHERE node.id = ${id} AND node.kind IN ('tool_call', 'tool_result') AND ${memoryToolEcho}
      ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_graph_suppressed_nodes (node_seq, version, reason)
      SELECT node.seq, ${version}, 'removed_memo' FROM nodes node
      WHERE node.id = ${id} AND node.kind = 'note' AND ${removedMemo}
      ON CONFLICT DO NOTHING`;
  });

  // Version 1 also suppressed every cross-session correction it could not tie to the same
  // decision. Those with a meaningful source and target were suppressed for that reason alone.
  const demotedAcrossSessions = sql.literal(`
    FROM memory_graph_edge_repairs r
    JOIN nodes node ON node.id = r.from_id JOIN nodes target ON target.id = r.to_id
    WHERE r.version = 1 AND r.action = 'suppress' AND r.kind IN ('corrects', 'retracts')
      AND node.session_id IS NOT target.session_id
      AND ${meaningfulNodeFilter} AND ${nonBlankTextSql("target.text")}`);
  /** Undoes version 1's cross-session demotions. Running it again finds nothing left to undo. */
  const restoreCrossSession = indexer.exclusive(
    repaired(
      Effect.gen(function* () {
        yield* sql`
          UPDATE interpretations SET status = 'applied' WHERE status = 'unconfirmed' AND id IN (
            SELECT ir.interpretation_id FROM memory_graph_interpretation_repairs ir
            JOIN interpretations i ON i.id = ir.interpretation_id
            WHERE ir.version = 1 AND EXISTS (SELECT 1 ${demotedAcrossSessions}
              AND r.from_id = i.node_id AND r.to_id = i.target_id AND r.kind = i.kind))`;
        yield* sql`
          INSERT INTO edges (from_id, to_id, kind, origin, weight, created_at)
          SELECT r.from_id, r.to_id, r.kind, r.origin, r.weight, r.created_at ${demotedAcrossSessions}
          ON CONFLICT DO NOTHING`;
        yield* sql`
          DELETE FROM memory_graph_interpretation_repairs WHERE version = 1 AND interpretation_id IN (
            SELECT i.id FROM interpretations i WHERE EXISTS (SELECT 1 ${demotedAcrossSessions}
              AND r.from_id = i.node_id AND r.to_id = i.target_id AND r.kind = i.kind))`;
        yield* sql`
          DELETE FROM memory_graph_edge_repairs
          WHERE rowid IN (SELECT r.rowid ${demotedAcrossSessions})`;
      }).pipe(sql.withTransaction),
    ),
  );

  // Drive from the small work queue, including when it is empty, instead of scanning all nodes.
  const topics = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Position,
    execute: () => sql`
      SELECT node.seq, node.id FROM memory_graph_topic_candidates c CROSS JOIN nodes node ON node.seq = c.node_seq
      ORDER BY c.node_seq LIMIT ${batchSize}`,
  });
  const retireTopic = Effect.fnUntraced(function* (seq: number) {
    yield* sql`
      INSERT INTO memory_graph_suppressed_nodes (node_seq, version, reason)
      SELECT node.seq, ${version}, 'empty_statement_topic' FROM nodes node WHERE node.seq = ${seq}
        AND node.kind = 'topic'
        AND json_extract(node.detail, '$.memoryCandidateId') IS NULL
        AND json_extract(node.detail, '$.authorizedByUserNodeId') IS NULL
        AND NOT EXISTS (SELECT 1 FROM node_refs r WHERE r.node_id = node.id)
        AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.from_id = node.id OR e.to_id = node.id)
      ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_graph_vector_removals (node_seq, embedder)
      SELECT node_vector.node_seq, node_vector.embedder FROM node_vectors node_vector
      JOIN memory_graph_suppressed_nodes suppressed_node ON suppressed_node.node_seq = node_vector.node_seq
      WHERE node_vector.node_seq = ${seq} ON CONFLICT DO NOTHING`;
    yield* sql`DELETE FROM memory_graph_topic_candidates WHERE node_seq = ${seq}`;
  });
  const update = (afterSeq: number, scanned: number) => sql`
    UPDATE memory_graph_maintenance SET after_seq = ${afterSeq}, scanned = scanned + ${scanned},
      repaired_edges = (SELECT count(*) FROM memory_graph_edge_repairs
        WHERE version = ${version} AND action = 'reverse'),
      suppressed_edges = (SELECT count(*) FROM memory_graph_edge_repairs
        WHERE version = ${version} AND action = 'suppress'),
      retired_topics = (SELECT count(*) FROM memory_graph_suppressed_nodes
        WHERE version = ${version} AND reason = 'empty_statement_topic')
    WHERE version = ${version}`;

  const batch = Effect.gen(function* () {
    const current = yield* repaired(progress);
    const rows = yield* repaired(
      nodesAfter({ after: current.after_seq, through: current.through_seq }),
    );
    const candidates = yield* repaired(topics());
    if (rows.length === 0 && candidates.length === 0) return false;
    yield* indexer.exclusive(
      Effect.gen(function* () {
        yield* repaired(
          Effect.gen(function* () {
            yield* Effect.forEach(rows, (node) => repairNode(node.id), {
              discard: true,
              concurrency: 1,
            });
            yield* Effect.forEach(candidates, (topic) => retireTopic(topic.seq), {
              discard: true,
              concurrency: 1,
            });
            yield* update(rows.at(-1)?.seq ?? current.after_seq, rows.length);
          }).pipe(sql.withTransaction),
        );
        // SQLite holds durable removal intent before the file changes. Failed saves remain queued.
        yield* vectors.flushRemovals;
      }),
    );
    yield* events.publishGlobal("embedding");
    return true;
  });

  const failed = Effect.gen(function* () {
    yield* setStatus(
      "failed",
      i18n._(msg`그래프 정리를 완료하지 못했습니다. 다음 시작 시 다시 시도합니다.`),
    ).pipe(Effect.catch(logFailure("Memory graph maintenance status not saved")));
    yield* events.publishGlobal("embedding");
  });

  const run = Effect.gen(function* () {
    yield* restoreCrossSession;
    yield* repaired(sql`INSERT INTO memory_graph_maintenance (version, through_seq, status)
      SELECT ${version}, coalesce(max(seq), 0), 'pending' FROM nodes WHERE true
      ON CONFLICT DO NOTHING`);
    if ((yield* repaired(progress)).status === "completed") return;
    yield* repaired(setStatus("running"));
    yield* events.publishGlobal("embedding");
    yield* indexer.exclusive(vectors.flushRemovals);
    yield* batch.pipe(Effect.tap(Effect.yieldNow), Effect.repeat({ while: (more) => more }));
    yield* repaired(indexer.lexicalAll());
    yield* repaired(setStatus("completed"));
    yield* events.publishGlobal("embedding");
  }).pipe(
    // The next start retries a failed or broken run. Logs carry the tag only: causes hold SQL.
    // A defect stays in the run's exit after the status is saved.
    Effect.catch((error) =>
      Effect.andThen(failed, logFailure("Memory graph maintenance failed")(error)),
    ),
    Effect.tapDefect(() =>
      Effect.andThen(
        failed,
        Effect.logWarning("Memory graph maintenance failed", { error: "Defect" }),
      ),
    ),
    permit.withPermits(1),
  );

  const start = Effect.forkIn(run.pipe(Effect.ensuring(Ref.set(started, false))), scope).pipe(
    Effect.when(Effect.map(Ref.getAndSet(started, true), (was) => !was)),
    Effect.asVoid,
  );
  yield* start;
  return {
    run,
    start,
    overview: repaired(
      Effect.map(progress, (current) => ({
        version,
        status: current.status,
        scanned: current.scanned,
        repairedEdges: current.repaired_edges,
        suppressedEdges: current.suppressed_edges,
        retiredTopics: current.retired_topics,
        error: current.error,
      })),
    ),
  };
});

/**
 * Automatic, local repairs of links older versions wrote wrongly. They only fix what has no use,
 * so every store runs them; original nodes are never deleted or rewritten.
 */
export class MemoryGraphMaintenance extends Context.Service<
  MemoryGraphMaintenance,
  Effect.Success<typeof make>
>()("memory-agent/memory/maintenance/MemoryGraphMaintenance") {
  static readonly layer = Layer.effect(MemoryGraphMaintenance, make);
}
