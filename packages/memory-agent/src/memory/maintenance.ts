import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { ChangeEvents } from "../events/changes.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { Indexer } from "./embedding/indexer.ts";
import { VectorIndex } from "./embedding/vector-index.ts";
import {
  meaningfulEntryFilter,
  memoryRepairVersion,
  nonBlankTextSql,
  removedMemoSql,
  suppressedMemoryToolSql,
} from "./maintenance-rules.ts";
import { createSupersededReads } from "./superseded-reads.ts";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";

export class MemoryRepairFailed extends Schema.TaggedError<
  MemoryRepairFailed,
  { readonly brand: unique symbol }
>()("MemoryRepairFailed", { cause: Schema.Defect() }) {}

const batchSize = 64;
const Progress = Schema.Struct({
  through_seq: Schema.Finite,
  after_seq: Schema.Finite,
  status: Schema.Literals(["pending", "running", "completed", "failed"]),
  scanned: Schema.Finite,
  repaired_links: Schema.Finite,
  suppressed_links: Schema.Finite,
  retired_topics: Schema.Finite,
  error: Schema.NullOr(Schema.String),
});
const Position = Schema.Struct({ seq: Schema.Finite, id: Schema.String });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const indexer = yield* Indexer;
  const vectors = yield* VectorIndex;
  const events = yield* ChangeEvents;
  const scope = yield* Effect.scope;
  const permit = yield* Semaphore.make(1);
  const started = yield* Ref.make(false);
  const version = memoryRepairVersion;
  const meaningful = sql.literal(meaningfulEntryFilter);
  const nonBlankTarget = sql.literal(nonBlankTextSql("target.text"));
  const memoryToolEcho = sql.literal(suppressedMemoryToolSql("memory_entry.detail"));
  const removedMemo = sql.literal(removedMemoSql("memory_entry.detail"));
  const repaired = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (cause) => MemoryRepairFailed.make({ cause }));

  const saved = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Progress,
    execute: () => sql`SELECT * FROM memory_maintenance WHERE version = ${version}`,
  });
  const progress = Effect.map(
    saved(),
    Option.getOrElse(() => ({
      through_seq: 0,
      after_seq: 0,
      status: "pending" as const,
      scanned: 0,
      repaired_links: 0,
      suppressed_links: 0,
      retired_topics: 0,
      error: null,
    })),
  );
  const setStatus = (status: "running" | "completed" | "failed", error: string | null = null) =>
    sql`UPDATE memory_maintenance SET status = ${status}, error = ${error}
      WHERE version = ${version}`;

  const memoryEntriesAfter = SqlSchema.findAll({
    Request: Schema.Struct({ after: Schema.Finite, through: Schema.Finite }),
    Result: Position,
    execute: ({ after, through }) => sql`SELECT seq, id FROM memory_entries
      WHERE seq > ${after} AND seq <= ${through} ORDER BY seq LIMIT ${batchSize}`,
  });
  const emptyEntry = (id: string) =>
    Effect.map(
      sql`SELECT 1 FROM memory_entries memory_entry WHERE memory_entry.id = ${id} AND NOT (${meaningful})`,
      (rows) => rows.length > 0,
    );
  // Stores older than the rule recorded their reads without it.
  const supersedeEarlierReads = yield* createSupersededReads;

  /** One memory entry's repairs, in the batch's transaction. */
  const repairEntry = Effect.fnUntraced(function* (id: string) {
    // Remember only topics affected by empty-source links, not every orphan topic.
    yield* Effect.when(
      sql`
        INSERT INTO memory_topic_candidates (memory_entry_seq)
        SELECT t.seq FROM memory_links e JOIN memory_entries t ON t.id = e.to_id
        WHERE e.from_id = ${id} AND e.origin = 'llm' AND e.kind = 'about' AND t.kind = 'topic'
        ON CONFLICT DO NOTHING`,
      emptyEntry(id),
    );
    yield* sql`
      INSERT INTO memory_link_repairs
        (version, from_id, to_id, kind, origin, weight, created_at, action, replacement_added)
      SELECT ${version}, e.from_id, e.to_id, e.kind, e.origin, e.weight, e.created_at,
        CASE WHEN e.kind = 'returns' THEN 'reverse' ELSE 'suppress' END,
        CASE WHEN e.kind = 'returns' THEN NOT EXISTS (
          SELECT 1 FROM memory_links canonical WHERE canonical.from_id = e.to_id
          AND canonical.to_id = e.from_id AND canonical.kind = e.kind) ELSE 0 END
      FROM memory_links e JOIN memory_entries memory_entry ON memory_entry.id = e.from_id JOIN memory_entries target ON target.id = e.to_id
      WHERE memory_entry.id = ${id} AND (
        (e.kind = 'returns' AND e.origin = 'structure' AND memory_entry.kind = 'tool_result'
          AND target.kind = 'tool_call' AND memory_entry.project_id = target.project_id
          AND memory_entry.session_id = target.session_id)
        OR (e.origin = 'llm' AND (NOT (${meaningful}) OR NOT (${nonBlankTarget})))
      ) ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_interpretation_repairs (version, interpretation_id, previous_status)
      SELECT ${version}, i.id, i.status FROM interpretations i
      JOIN memory_link_repairs r ON r.version = ${version} AND r.from_id = i.memory_entry_id
        AND r.to_id = i.target_id AND r.kind = i.kind AND r.action = 'suppress'
      WHERE i.memory_entry_id = ${id} AND i.status = 'applied' ON CONFLICT DO NOTHING`;
    yield* sql`
      UPDATE interpretations SET status = 'unconfirmed' WHERE memory_entry_id = ${id} AND id IN (
        SELECT interpretation_id FROM memory_interpretation_repairs WHERE version = ${version})`;
    yield* sql`
      INSERT INTO memory_links (from_id, to_id, kind, origin, weight, created_at)
      SELECT to_id, from_id, kind, origin, weight, created_at FROM memory_link_repairs
      WHERE version = ${version} AND from_id = ${id} AND action = 'reverse' ON CONFLICT DO NOTHING`;
    yield* sql`
      DELETE FROM memory_links WHERE from_id = ${id} AND EXISTS (
        SELECT 1 FROM memory_link_repairs r WHERE r.version = ${version}
        AND r.from_id = memory_links.from_id AND r.to_id = memory_links.to_id AND r.kind = memory_links.kind)`;
    yield* sql`
      DELETE FROM interpret_jobs WHERE memory_entry_id = ${id} AND EXISTS (
        SELECT 1 FROM memory_entries memory_entry WHERE memory_entry.id = interpret_jobs.memory_entry_id AND NOT (${meaningful}))`;
    yield* supersedeEarlierReads(id);
    yield* sql`
      INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
      SELECT memory_entry.seq, ${version}, 'memory_tool_echo' FROM memory_entries memory_entry
      WHERE memory_entry.id = ${id} AND memory_entry.kind IN ('tool_call', 'tool_result') AND ${memoryToolEcho}
      ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
      SELECT memory_entry.seq, ${version}, 'removed_memo' FROM memory_entries memory_entry
      WHERE memory_entry.id = ${id} AND memory_entry.kind = 'note' AND ${removedMemo}
      ON CONFLICT DO NOTHING`;
  });

  // Version 1 also suppressed every cross-session correction it could not tie to the same
  // decision. Those with a meaningful source and target were suppressed for that reason alone.
  const demotedAcrossSessions = sql.literal(`
    FROM memory_link_repairs r
    JOIN memory_entries memory_entry ON memory_entry.id = r.from_id JOIN memory_entries target ON target.id = r.to_id
    WHERE r.version = 1 AND r.action = 'suppress' AND r.kind IN ('corrects', 'retracts')
      AND memory_entry.session_id IS NOT target.session_id
      AND ${meaningfulEntryFilter} AND ${nonBlankTextSql("target.text")}`);
  /** Undoes version 1's cross-session demotions. Running it again finds nothing left to undo. */
  const restoreCrossSession = indexer.exclusive(
    repaired(
      Effect.gen(function* () {
        yield* sql`
          UPDATE interpretations SET status = 'applied' WHERE status = 'unconfirmed' AND id IN (
            SELECT ir.interpretation_id FROM memory_interpretation_repairs ir
            JOIN interpretations i ON i.id = ir.interpretation_id
            WHERE ir.version = 1 AND EXISTS (SELECT 1 ${demotedAcrossSessions}
              AND r.from_id = i.memory_entry_id AND r.to_id = i.target_id AND r.kind = i.kind))`;
        yield* sql`
          INSERT INTO memory_links (from_id, to_id, kind, origin, weight, created_at)
          SELECT r.from_id, r.to_id, r.kind, r.origin, r.weight, r.created_at ${demotedAcrossSessions}
          ON CONFLICT DO NOTHING`;
        yield* sql`
          DELETE FROM memory_interpretation_repairs WHERE version = 1 AND interpretation_id IN (
            SELECT i.id FROM interpretations i WHERE EXISTS (SELECT 1 ${demotedAcrossSessions}
              AND r.from_id = i.memory_entry_id AND r.to_id = i.target_id AND r.kind = i.kind))`;
        yield* sql`
          DELETE FROM memory_link_repairs
          WHERE rowid IN (SELECT r.rowid ${demotedAcrossSessions})`;
      }).pipe(sql.withTransaction),
    ),
  );

  // Drive from the small work queue, including when it is empty, instead of scanning all memory entries.
  const topics = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Position,
    execute: () => sql`
      SELECT memory_entry.seq, memory_entry.id FROM memory_topic_candidates c CROSS JOIN memory_entries memory_entry ON memory_entry.seq = c.memory_entry_seq
      ORDER BY c.memory_entry_seq LIMIT ${batchSize}`,
  });
  const retireTopic = Effect.fnUntraced(function* (seq: number) {
    yield* sql`
      INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
      SELECT memory_entry.seq, ${version}, 'empty_statement_topic' FROM memory_entries memory_entry WHERE memory_entry.seq = ${seq}
        AND memory_entry.kind = 'topic'
        AND json_extract(memory_entry.detail, '$.memoryCandidateId') IS NULL
        AND json_extract(memory_entry.detail, '$.authorizedByUserEntryId') IS NULL
        AND NOT EXISTS (SELECT 1 FROM memory_entry_refs r WHERE r.memory_entry_id = memory_entry.id)
        AND NOT EXISTS (SELECT 1 FROM memory_links e WHERE e.from_id = memory_entry.id OR e.to_id = memory_entry.id)
      ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_vector_removals (memory_entry_seq, embedder)
      SELECT memory_entry_vector.memory_entry_seq, memory_entry_vector.embedder FROM memory_entry_vectors memory_entry_vector
      JOIN suppressed_memory_entries suppressed_entry ON suppressed_entry.memory_entry_seq = memory_entry_vector.memory_entry_seq
      WHERE memory_entry_vector.memory_entry_seq = ${seq} ON CONFLICT DO NOTHING`;
    yield* sql`DELETE FROM memory_topic_candidates WHERE memory_entry_seq = ${seq}`;
  });
  const update = (afterSeq: number, scanned: number) => sql`
    UPDATE memory_maintenance SET after_seq = ${afterSeq}, scanned = scanned + ${scanned},
      repaired_links = (SELECT count(*) FROM memory_link_repairs
        WHERE version = ${version} AND action = 'reverse'),
      suppressed_links = (SELECT count(*) FROM memory_link_repairs
WHERE version = ${version} AND action = 'suppress'),
      retired_topics = (SELECT count(*) FROM suppressed_memory_entries
WHERE version = ${version} AND reason = 'empty_statement_topic')
    WHERE version = ${version}`;

  const batch = Effect.gen(function* () {
    const current = yield* repaired(progress);
    const rows = yield* repaired(
      memoryEntriesAfter({ after: current.after_seq, through: current.through_seq }),
    );
    const candidates = yield* repaired(topics());
    if (rows.length === 0 && candidates.length === 0) return false;
    yield* indexer.exclusive(
      Effect.gen(function* () {
        yield* repaired(
          Effect.gen(function* () {
            yield* Effect.forEach(rows, (memoryEntry) => repairEntry(memoryEntry.id), {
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
    ).pipe(Effect.catch(logFailure("Memory link maintenance status not saved")));
    yield* events.publishGlobal("embedding");
  });

  const run = Effect.gen(function* () {
    yield* restoreCrossSession;
    yield* repaired(sql`INSERT INTO memory_maintenance (version, through_seq, status)
      SELECT ${version}, coalesce(max(seq), 0), 'pending' FROM memory_entries WHERE true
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
      Effect.andThen(failed, logFailure("Memory link maintenance failed")(error)),
    ),
    Effect.tapDefect(() =>
      Effect.andThen(
        failed,
        Effect.logWarning("Memory link maintenance failed", { error: "Defect" }),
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
        repairedLinks: current.repaired_links,
        suppressedLinks: current.suppressed_links,
        retiredTopics: current.retired_topics,
        error: current.error,
      })),
    ),
  };
});

/**
 * Automatic, local repairs of links older versions wrote wrongly. They only fix what has no use,
 * so every store runs them; original memory entries are never deleted or rewritten.
 */
export class MemoryMaintenance extends Context.Service<
  MemoryMaintenance,
  Effect.Success<typeof make>
>()("memory-agent/memory/maintenance/MemoryMaintenance") {
  static readonly layer = Layer.effect(MemoryMaintenance, make);
}
