import { Data, DateTime, Effect, Option, Schema } from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { readOnlyToolNames } from "../tools/effects.ts";

export type RunBinding = {
  readonly runId: string;
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly goalVersion: number;
  readonly planVersion: number | null;
  readonly workflowRevisionId: number;
};

export type Admission = Data.TaggedEnum<{
  bound: { readonly binding: RunBinding };
  refused: {
    readonly reason:
      | "legacy_unbound"
      | "workflow_changed"
      | "run_id_conflict"
      | "approval_pending"
      | "run_in_progress";
  };
}>;
export const Admission = Data.taggedEnum<Admission>();

/**
 * An owner operation that may have run a tool. Middleware hooks and routed persistence are owner
 * bookkeeping and repeat nothing outside; an operation a released version recorded without a kind
 * counts as a tool.
 */
export const toolOperationSql = (operation: string) => `(${operation}.side_effect = 1
  AND coalesce(${operation}.operation, '') NOT IN ('middleware', 'routedPersistence'))`;

// Built-in names are fixed constants, never request input.
const readOnlyToolsSql = [...readOnlyToolNames].map((name) => `'${name}'`).join(", ");

/**
 * A bound run that ended without completing, after which a later run cannot repeat anything it did
 * without knowing it. Every tool it ran succeeded, and each one that may change something has its
 * result in the session's recorded history, which the later run reads; a read-only tool cannot be
 * repeated harmfully even when the run stopped before recording it. Authorizing a tool runs
 * nothing. That run may continue the Plan as a new turn; nothing is replayed. A tool still pending
 * or uncertain, a recorded-less effectful tool, or an operation that names no known tool step keeps
 * the session fenced. `+eo.tool_call_id` drops the column's affinity so the lookup uses the
 * `nodes_tool_result_call` expression index instead of reading every node of the session.
 */
export const endedWithKnownEffectsSql = (
  run: string,
) => `(coalesce(${run}.status IN ('failed', 'aborted'), 0)
  AND NOT EXISTS (SELECT 1 FROM owner_rpc_operations eo
    WHERE eo.run_id = ${run}.run_id AND ${toolOperationSql("eo")} AND (eo.status <> 'succeeded'
      OR coalesce(eo.operation, '') NOT IN ('tool', 'toolAuthorize')
      OR eo.operation = 'tool' AND coalesce(eo.tool_name, '') NOT IN (${readOnlyToolsSql})
        AND NOT EXISTS (SELECT 1 FROM nodes n
          WHERE n.session_id = ${run}.thread_id AND n.kind = 'tool_result'
            AND json_extract(n.detail, '$.toolCallId') = +eo.tool_call_id))))`;

/** A central-owner-only durable claim; it cannot authorize a worker or a tool on its own. */
export const workflowRunBindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Bindings made from now on are this process's own.
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const identity = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ goal_instance_id: Schema.String }),
    execute: (sessionId) =>
      sql`SELECT goal_instance_id FROM workflow_goal_identities WHERE session_id = ${sessionId}`,
  });
  const latest = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.Finite,
      goal_instance_id: Schema.NullOr(Schema.String),
      goal_version: Schema.NullOr(Schema.Finite),
      plan_version: Schema.NullOr(Schema.Finite),
    }),
    execute: (sessionId) => sql`
      SELECT id, goal_instance_id, goal_version, plan_version
      FROM workflow_state_revisions WHERE session_id = ${sessionId} ORDER BY id DESC LIMIT 1`,
  });
  const claimed = (runId: string) => sql`
    SELECT 1 AS found FROM workflow_run_bindings WHERE run_id = ${runId}
    UNION ALL SELECT 1 FROM chat_runs WHERE run_id = ${runId} LIMIT 1`;
  // Another bound run of the session still waits on an approval; the resumed run is not "another".
  const awaitingApproval = (sessionId: string, resumeRunId: string) => sql`
    SELECT b.run_id FROM workflow_run_bindings b
    JOIN chat_runs r ON r.run_id = b.run_id
    WHERE b.session_id = ${sessionId} AND r.status = 'interrupted' AND r.run_id <> ${resumeRunId}
      AND EXISTS (SELECT 1 FROM chat_interrupts i WHERE i.run_id = r.run_id AND i.status = 'pending')
    LIMIT 1`;
  /**
   * Another run of the session is starting or running: a binding this process made that has no
   * run yet, or a run still going. The resumed run is not "another". A binding an earlier process
   * left without a run never started and never will, so it does not hold the session.
   */
  const inProgress = (sessionId: string, resumeRunId: string) => sql<{ readonly run_id: string }>`
    SELECT b.run_id FROM workflow_run_bindings b
    LEFT JOIN chat_runs r ON r.run_id = b.run_id
    WHERE b.session_id = ${sessionId} AND b.run_id <> ${resumeRunId}
      AND (r.status = 'running' OR (r.run_id IS NULL AND b.created_at >= ${startedAt}))
    LIMIT 1`;

  const bind = (
    sessionId: string,
    runId: string,
    expectedRevisionId: number,
    resumeRunId?: string,
    mode: "commit" | "preview" = "commit",
  ) =>
    sql.withTransaction(
      Effect.gen(function* (): Effect.fn.Return<Admission, SqlError.SqlError | Schema.SchemaError> {
        const goal = yield* identity(sessionId);
        if (Option.isNone(goal)) return Admission.refused({ reason: "legacy_unbound" });
        const state = Option.getOrUndefined(yield* latest(sessionId));
        if (
          state === undefined ||
          state.id !== expectedRevisionId ||
          state.goal_instance_id !== goal.value.goal_instance_id ||
          state.goal_version === null
        )
          return Admission.refused({ reason: "workflow_changed" });
        if ((yield* claimed(runId)).length > 0)
          return Admission.refused({ reason: "run_id_conflict" });
        if ((yield* awaitingApproval(sessionId, resumeRunId ?? "")).length > 0)
          return Admission.refused({ reason: "approval_pending" });
        if ((yield* inProgress(sessionId, resumeRunId ?? "")).length > 0)
          return Admission.refused({ reason: "run_in_progress" });
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.when(
          sql`
            INSERT INTO workflow_run_bindings
              (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
            VALUES (${runId}, ${sessionId}, ${goal.value.goal_instance_id}, ${state.goal_version},
              ${state.plan_version}, ${state.id}, ${at})`,
          Effect.succeed(mode === "commit"),
        );
        return Admission.bound({
          binding: {
            runId,
            sessionId,
            goalInstanceId: goal.value.goal_instance_id,
            goalVersion: state.goal_version,
            planVersion: state.plan_version,
            workflowRevisionId: state.id,
          },
        });
      }),
    );
  return {
    bind,
    /** The run of the session that holds it, other than `resumeRunId`; see `inProgress`. */
    inProgress: (sessionId: string, resumeRunId = "") =>
      Effect.map(inProgress(sessionId, resumeRunId), (rows) =>
        Option.fromNullishOr(rows[0]?.run_id),
      ),
    preview: (sessionId: string, runId: string, revisionId: number) =>
      bind(sessionId, runId, revisionId, undefined, "preview"),
  };
});
