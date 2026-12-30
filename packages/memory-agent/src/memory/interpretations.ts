import { Array as EffectArray, DateTime, Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { changeAuthoritySql } from "./corrections.ts";
import { meaningfulEntryFilter } from "./maintenance-rules.ts";
import { memoryLinkWeights } from "./links.ts";
import { memoryEntryJsonSql } from "./entries.ts";
import { MemoryEntry } from "./entries.ts";

const InterpretedKind = Schema.Literals(["about", "corrects", "retracts", "related"]);
type InterpretedKind = typeof InterpretedKind.Type;

/** A conclusion of llm-interpret about one statement. */
export const Interpretation = Schema.Struct({
  memoryEntryId: Schema.String,
  kind: InterpretedKind,
  targetId: Schema.String,
  /** applied: also an llm memory link. unconfirmed: the target was unclear; a question, not a fact. */
  status: Schema.Literals(["applied", "unconfirmed"]),
  reason: Schema.String,
  model: Schema.String,
  createdAt: Schema.String,
});
export type Interpretation = typeof Interpretation.Type;

/** An unconfirmed correction or retraction, with the statement that may make it. */
export const PendingChange = Schema.Struct({
  source: Schema.fromJsonString(MemoryEntry),
  targetId: Schema.String,
  relation: Schema.Literals(["corrects", "retracts"]),
  reason: Schema.String,
});
export type PendingChange = typeof PendingChange.Type;

const Row = Schema.Struct({
  memory_entry_id: Schema.String,
  kind: InterpretedKind,
  target_id: Schema.String,
  status: Schema.Literals(["applied", "unconfirmed"]),
  reason: Schema.String,
  model: Schema.String,
  created_at: Schema.String,
});
const toInterpretation = (row: typeof Row.Type): Interpretation => ({
  memoryEntryId: row.memory_entry_id,
  kind: row.kind,
  targetId: row.target_id,
  status: row.status,
  reason: row.reason,
  model: row.model,
  createdAt: row.created_at,
});

/** Interpretations could not be read or written; the cause stays with the error. */
export class InterpretationStoreFailed extends Schema.TaggedError<
  InterpretationStoreFailed,
  { readonly brand: unique symbol }
>()("InterpretationStoreFailed", { cause: Schema.Defect() }) {}
const mapStoreFailure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, (cause) => InterpretationStoreFailed.make({ cause }));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const validEndpoints = SqlSchema.findOne({
    Request: Schema.Struct({ memoryEntryId: Schema.String, targetId: Schema.String }),
    Result: Schema.Struct({ count: Schema.Finite }),
    execute: ({
      memoryEntryId,
      targetId,
    }) => sql`SELECT count(*) AS count FROM memory_entries memory_entry
      WHERE memory_entry.id IN (${memoryEntryId}, ${targetId}) AND ${sql.literal(meaningfulEntryFilter)}`,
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
      SELECT ${sql.literal(memoryEntryJsonSql("source_entry"))} AS source,
        interpretation.target_id AS "targetId", interpretation.kind AS relation,
        interpretation.reason
      FROM interpretations interpretation
      JOIN memory_entries source_entry ON source_entry.id = interpretation.memory_entry_id
      JOIN memory_entries target_entry ON target_entry.id = interpretation.target_id
      WHERE interpretation.status = 'unconfirmed'
        AND interpretation.kind IN ('corrects', 'retracts')
        AND interpretation.target_id IN ${sql.in(targetIds)}
        AND ${sql.literal(changeAuthoritySql("source_entry", "target_entry"))}
      ORDER BY interpretation.id`,
  });

  return {
    /**
     * Records a conclusion. An applied one also becomes an llm memory link from the statement to its target,
     * so link searches and traces follow it; an unconfirmed one stays a question.
     */
    record: (interpretation: Omit<Interpretation, "createdAt">) =>
      mapStoreFailure(
        Effect.when(
          Effect.gen(function* () {
            const createdAt = DateTime.formatIso(yield* DateTime.now);
            yield* sql`INSERT INTO interpretations ${sql.insert({
              memory_entry_id: interpretation.memoryEntryId,
              kind: interpretation.kind,
              target_id: interpretation.targetId,
              status: interpretation.status,
              reason: interpretation.reason,
              model: interpretation.model,
              created_at: createdAt,
            })}`;
            yield* Effect.when(
              sql`INSERT INTO memory_links VALUES (${interpretation.memoryEntryId}, ${interpretation.targetId},
                ${interpretation.kind}, 'llm', ${memoryLinkWeights[interpretation.kind]}, ${createdAt})
                ON CONFLICT DO NOTHING`,
              Effect.succeed(interpretation.status === "applied"),
            );
          }),
          Effect.map(validEndpoints(interpretation), ({ count }) => count === 2),
        ).pipe(Effect.asVoid, sql.withTransaction),
      ),

    /** Conclusions whose target is one of these memory entries, oldest first. */
    targeting: (targetIds: readonly string[], status: Interpretation["status"]) =>
      targetIds.length === 0
        ? Effect.succeed(EffectArray.empty<Interpretation>())
        : mapStoreFailure(
            Effect.map(targetingRows({ targetIds, status }), (rows) => rows.map(toInterpretation)),
          ),

    /**
     * Unconfirmed corrections and retractions of these memory entries whose statement has authority over
     * its target, oldest first.
     */
    pendingChanges: (targetIds: readonly string[]) =>
      targetIds.length === 0
        ? Effect.succeed(EffectArray.empty<PendingChange>())
        : mapStoreFailure(pendingChangeRows(targetIds)),
  };
});

/** Why llm-interpret linked statements, and the corrections it could not attribute for sure. */
export class Interpretations extends Context.Service<
  Interpretations,
  Effect.Success<typeof make>
>()("memory-agent/memory/interpretations") {
  static readonly layer = Layer.effect(Interpretations, make);
}
