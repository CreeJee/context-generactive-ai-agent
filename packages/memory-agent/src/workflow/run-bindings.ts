import { Context, DateTime, Effect, HashMap, Layer, Option, Ref, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { GoalExecutionAdmissionRefused } from "./goal-execution-contracts.ts";

const refuse = (reason: GoalExecutionAdmissionRefused["reason"]) =>
  Effect.fail(GoalExecutionAdmissionRefused.make({ reason }));

/**
 * The runs this process admitted whose start has not ended, run id to session id. A start leaves
 * when it ends without a run, or when its run's output ends.
 */
export class StartingRuns extends Context.Service<
  StartingRuns,
  {
    readonly enter: (sessionId: string, runId: string) => Effect.Effect<void>;
    /** Does nothing when the run is not in the set. */
    readonly leave: (runId: string) => Effect.Effect<void>;
    readonly has: (runId: string) => Effect.Effect<boolean>;
  }
>()("memory-agent/workflow/run-bindings/StartingRuns") {
  static readonly layer = HashMap.empty<string, string>().pipe(
    Ref.make,
    Effect.map((starting) =>
      StartingRuns.of({
        enter: (sessionId, runId) => Ref.update(starting, HashMap.set(runId, sessionId)),
        leave: (runId) => Ref.update(starting, HashMap.remove(runId)),
        has: (runId) => Effect.map(Ref.get(starting), HashMap.has(runId)),
      }),
    ),
    Layer.effect(StartingRuns),
  );
}

/** A central-owner-only durable claim; it cannot authorize a worker or a tool on its own. */
export const workflowRunBindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const startingRuns = yield* StartingRuns;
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
  const running = (sessionId: string, resumeRunId: string) => sql<{ readonly run_id: string }>`
    SELECT b.run_id FROM workflow_run_bindings b
    LEFT JOIN chat_runs r ON r.run_id = b.run_id
    WHERE b.session_id = ${sessionId} AND b.run_id <> ${resumeRunId} AND r.status = 'running'
    LIMIT 1`;
  const withoutRun = (sessionId: string, resumeRunId: string) => sql<{ readonly run_id: string }>`
    SELECT b.run_id FROM workflow_run_bindings b
    LEFT JOIN chat_runs r ON r.run_id = b.run_id
    WHERE b.session_id = ${sessionId} AND b.run_id <> ${resumeRunId} AND r.run_id IS NULL`;
  /**
   * Another run of the session is starting or running: a run still going, or a binding with no run
   * yet whose start is in this process's starting set. The resumed run is not "another". A binding
   * whose start ended without a run, in this process or an earlier one, never starts, so it does
   * not hold the session.
   */
  const inProgress = Effect.fnUntraced(function* (sessionId: string, resumeRunId: string) {
    const [held] = yield* running(sessionId, resumeRunId);
    if (held !== undefined) return Option.some(held.run_id);
    const starting = yield* Effect.findFirst(yield* withoutRun(sessionId, resumeRunId), (row) =>
      startingRuns.has(row.run_id),
    );
    return Option.map(starting, (row) => row.run_id);
  });

  /**
   * Binds the run to the session's Goal as it is at `expectedRevisionId` and enters it in the
   * starting set, or fails with why it may not start. `onEntered` is set to what takes it out.
   */
  const bind = (
    sessionId: string,
    runId: string,
    expectedRevisionId: number,
    resumeRunId = "",
    onEntered?: Ref.Ref<Effect.Effect<void>>,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const goal = yield* identity(sessionId);
        if (Option.isNone(goal)) return yield* refuse("legacy_unbound");
        const state = Option.getOrUndefined(yield* latest(sessionId));
        if (
          state === undefined ||
          state.id !== expectedRevisionId ||
          state.goal_instance_id !== goal.value.goal_instance_id ||
          state.goal_version === null
        )
          return yield* refuse("workflow_changed");
        if ((yield* claimed(runId)).length > 0) return yield* refuse("run_id_conflict");
        if ((yield* awaitingApproval(sessionId, resumeRunId)).length > 0)
          return yield* refuse("approval_pending");
        if (Option.isSome(yield* inProgress(sessionId, resumeRunId)))
          return yield* refuse("run_in_progress");
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO workflow_run_bindings
            (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
          VALUES (${runId}, ${sessionId}, ${goal.value.goal_instance_id}, ${state.goal_version},
            ${state.plan_version}, ${state.id}, ${at})`;
        // The start that put the run in the set is the one that takes it out.
        if (onEntered !== undefined) yield* Ref.set(onEntered, startingRuns.leave(runId));
        yield* startingRuns.enter(sessionId, runId);
      }),
    );
  return {
    bind,
    /** The run of the session that holds it, other than `resumeRunId`; see `inProgress`. */
    inProgress: (sessionId: string, resumeRunId = "") => inProgress(sessionId, resumeRunId),
  };
});
