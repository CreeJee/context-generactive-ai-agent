import { Array as EffectArray, DateTime, Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { changeAuthoritySql } from "./corrections.ts";
import { meaningfulEntryFilter } from "./maintenance-rules.ts";
import { memoryEdgeWeights } from "./edges.ts";
import { memoryNodeJsonSql } from "./nodes.ts";
import { MemoryNode } from "./nodes.ts";

const InterpretedKind = Schema.Literals(["about", "corrects", "retracts", "related"]);
type InterpretedKind = typeof InterpretedKind.Type;

/** A conclusion of llm-interpret about one statement. */
export const StatementInterpretation = Schema.Struct({
  memoryNodeId: Schema.String,
  kind: InterpretedKind,
  targetId: Schema.String,
  /** applied: also an llm memory edge. unconfirmed: the target was unclear; a question, not a fact. */
  status: Schema.Literals(["applied", "unconfirmed"]),
  reason: Schema.String,
  model: Schema.String,
  createdAt: Schema.String,
});
export type StatementInterpretation = typeof StatementInterpretation.Type;

/** An unconfirmed correction or retraction, with the statement that may make it. */
export const PendingChange = Schema.Struct({
  source: Schema.fromJsonString(MemoryNode),
  targetId: Schema.String,
  relation: Schema.Literals(["corrects", "retracts"]),
  reason: Schema.String,
});
export type PendingChange = typeof PendingChange.Type;

const Row = Schema.Struct({
  memory_node_id: Schema.String,
  kind: InterpretedKind,
  target_id: Schema.String,
  status: Schema.Literals(["applied", "unconfirmed"]),
  reason: Schema.String,
  model: Schema.String,
  created_at: Schema.String,
});
const toInterpretation = (row: typeof Row.Type): StatementInterpretation => ({
  memoryNodeId: row.memory_node_id,
  kind: row.kind,
  targetId: row.target_id,
  status: row.status,
  reason: row.reason,
  model: row.model,
  createdAt: row.created_at,
});

/** StatementInterpretations could not be read or written; the cause stays with the error. */
export class InterpretationStoreFailed extends Schema.TaggedError<
  InterpretationStoreFailed,
  { readonly brand: unique symbol }
>()("InterpretationStoreFailed", { cause: Schema.Defect() }) {}
const mapStoreFailure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, (cause) => InterpretationStoreFailed.make({ cause }));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const validEndpoints = SqlSchema.findOne({
    Request: Schema.Struct({ memoryNodeId: Schema.String, targetId: Schema.String }),
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: ({
      memoryNodeId,
      targetId,
    }) => sql`SELECT count(*) AS count FROM memory_nodes memory_node
      WHERE memory_node.id IN (${memoryNodeId}, ${targetId}) AND ${sql.literal(meaningfulEntryFilter)}`,
  });
  const targetingRows = SqlSchema.findAll({
    Request: Schema.Struct({
      targetIds: Schema.Array(Schema.String),
      status: Schema.Literals(["applied", "unconfirmed"]),
    }),
    Result: Row,
    execute: ({ targetIds, status }) => sql`SELECT * FROM interpretations
      WHERE status = ${status} AND target_id IN ${sql.in(targetIds)} ORDER BY id`,
  });
  const pendingChangeRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: PendingChange,
    execute: (targetIds) => sql`
      SELECT ${sql.literal(memoryNodeJsonSql("source_entry"))} AS source,
        interpretation.target_id AS "targetId", interpretation.kind AS relation,
        interpretation.reason
      FROM interpretations interpretation
      JOIN memory_nodes source_entry ON source_entry.id = interpretation.memory_node_id
      JOIN memory_nodes target_entry ON target_entry.id = interpretation.target_id
      WHERE interpretation.status = 'unconfirmed'
        AND interpretation.kind IN ('corrects', 'retracts')
        AND interpretation.target_id IN ${sql.in(targetIds)}
        AND ${sql.literal(changeAuthoritySql("source_entry", "target_entry"))}
      ORDER BY interpretation.id`,
  });

  return {
    /**
     * Records a conclusion. An applied one also becomes an llm memory edge from the statement to its target,
     * so link searches and traces follow it; an unconfirmed one stays a question.
     */
    record: (interpretation: Omit<StatementInterpretation, "createdAt">) =>
      mapStoreFailure(
        Effect.when(
          Effect.gen(function* () {
            const createdAt = DateTime.formatIso(yield* DateTime.now);
            yield* sql`INSERT INTO interpretations ${sql.insert({
              memory_node_id: interpretation.memoryNodeId,
              kind: interpretation.kind,
              target_id: interpretation.targetId,
              status: interpretation.status,
              reason: interpretation.reason,
              model: interpretation.model,
              created_at: createdAt,
            })}`;
            yield* Effect.when(
              sql`INSERT INTO memory_edges VALUES (${interpretation.memoryNodeId}, ${interpretation.targetId},
                ${interpretation.kind}, 'llm', ${memoryEdgeWeights[interpretation.kind]}, ${createdAt})
                ON CONFLICT DO NOTHING`,
              Effect.succeed(interpretation.status === "applied"),
            );
          }),
          Effect.map(validEndpoints(interpretation), ({ count }) => count === 2),
        ).pipe(Effect.asVoid, sql.withTransaction),
      ),

    /** Conclusions whose target is one of these memory nodes, oldest first. */
    targeting: (targetIds: readonly string[], status: StatementInterpretation["status"]) =>
      targetIds.length === 0
        ? Effect.succeed(EffectArray.empty<StatementInterpretation>())
        : mapStoreFailure(
            Effect.map(targetingRows({ targetIds, status }), (rows) => rows.map(toInterpretation)),
          ),

    /**
     * Unconfirmed corrections and retractions of these memory nodes whose statement has authority over
     * its target, oldest first.
     */
    pendingChanges: (targetIds: readonly string[]) =>
      targetIds.length === 0
        ? Effect.succeed(EffectArray.empty<PendingChange>())
        : mapStoreFailure(pendingChangeRows(targetIds)),
  };
});

/** Why llm-interpret linked statements, and the corrections it could not attribute for sure. */
export class StatementInterpretations extends Context.Service<
  StatementInterpretations,
  Effect.Success<typeof make>
>()("memory-agent/memory/interpretations/StatementInterpretations") {
  static readonly layer = Layer.effect(StatementInterpretations, make);
}
