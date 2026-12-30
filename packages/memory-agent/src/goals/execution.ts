import { Clock, Context, Effect, Layer, Option, Schema, Struct } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { type GoalBlocker, GoalExecutionState } from "./contracts.ts";
import type { GoalState } from "./goal-state.ts";

export { GoalBlocker, GoalExecutionState } from "./contracts.ts";

const { cases } = GoalExecutionState;
const isRunning = GoalExecutionState.isAnyOf(["running"]);
const isRetrying = GoalExecutionState.isAnyOf(["retrying"]);
/** A run that ended with its Plan left to continue. */
const isPending = GoalExecutionState.isAnyOf(["ready", "retrying"]);
const isReconciled = (state: GoalExecutionState) =>
  state._tag === "stopped" && state.reason === "state_reconciled";
const executionKeys = Struct.keys(Struct.omit(cases.running.to.fields, ["_tag"]));

export class GoalExecutionStateFailed extends Schema.TaggedError<
  GoalExecutionStateFailed,
  { readonly brand: unique symbol }
>()("GoalExecutionStateFailed", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {}

/** A blocked execution's evidence, as `goal_blocker_evidence` keeps it in order. */
const Evidence = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeEvidence = Schema.encodeEffect(Evidence);
const ExecutionRow = Schema.Struct({
  state: Schema.String,
  run_id: Schema.NullOr(Schema.String),
  goal_version: Schema.NullOr(Schema.Finite),
  plan_version: Schema.NullOr(Schema.Finite),
  retry_at: Schema.NullOr(Schema.Finite),
  reason: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  evidence: Evidence,
});
/** A stored execution as its case: a field of another case is not read. */
const stateOf = (row: typeof ExecutionRow.Type) =>
  Schema.decodeUnknownEffect(Schema.toType(GoalExecutionState))({
    _tag: row.state,
    runId: row.run_id,
    goalVersion: row.goal_version,
    planVersion: row.plan_version,
    retryAt: row.retry_at,
    reason: row.reason,
    detail: row.detail,
    evidence: row.evidence,
  });

/** The columns a case fills; the table's CHECKs keep the others empty. */
const noColumns = {
  run_id: null,
  goal_version: null,
  plan_version: null,
  retry_at: null,
  reason: null,
  detail: null,
};
/** The fields every case of a continuing execution has. */
type Execution = Omit<typeof cases.running.Type, "_tag">;
const executionColumns = (state: Execution) => ({
  ...noColumns,
  run_id: state.runId,
  goal_version: state.goalVersion,
  plan_version: state.planVersion,
});
const rowOf = (state: GoalExecutionState) =>
  GoalExecutionState.match(state, {
    idle: () => ({ columns: noColumns, evidence: [] }),
    running: (running) => ({ columns: executionColumns(running), evidence: [] }),
    ready: (ready) => ({ columns: executionColumns(ready), evidence: [] }),
    retrying: (retrying) => ({
      columns: { ...executionColumns(retrying), retry_at: retrying.retryAt },
      evidence: [],
    }),
    blocked: (blocked) => ({
      columns: {
        ...noColumns,
        run_id: blocked.runId,
        reason: blocked.reason,
        detail: blocked.detail,
      },
      evidence: blocked.evidence,
    }),
    stopped: (stopped) => ({ columns: { ...noColumns, reason: stopped.reason }, evidence: [] }),
  });

const executable = (state: GoalState) =>
  state.phase === "running" &&
  state.goal?.status === "active" &&
  state.plan?.status === "executing" &&
  state.plan.goalVersion === state.goal.version;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failed =
    (operation: "read" | "write") =>
    <C>(cause: C) =>
      GoalExecutionStateFailed.make({ operation, cause });
  /** Reads run as one statement sequence; writes read and replace the state in one transaction. */
  const reading = <A, E>(effect: Effect.Effect<A, E>) => Effect.mapError(effect, failed("read"));
  const writing = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.mapError(sql.withTransaction(effect), failed("write"));
  const select = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ExecutionRow,
    execute: (sessionId) => sql`SELECT e.state, e.run_id, e.goal_version, e.plan_version,
        e.retry_at, e.reason, e.detail,
        (SELECT json_group_array(x.value ORDER BY x.position) FROM goal_blocker_evidence x
          WHERE x.session_id = e.session_id) AS evidence
      FROM goal_executions e WHERE e.session_id = ${sessionId}`,
  });
  const sessionsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ session_id: Schema.String }),
    execute: (kind) => sql`SELECT session_id FROM goal_executions WHERE state = ${kind}`,
  });
  const retryingRuns = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ sessionId: Schema.String, runId: Schema.String }),
    execute: () => sql`SELECT session_id AS "sessionId", run_id AS "runId"
      FROM goal_executions WHERE state = 'retrying' AND run_id IS NOT NULL`,
  });
  const progressed = SqlSchema.findOne({
    Request: Schema.Struct({
      sessionId: Schema.String,
      goalInstanceId: Schema.NullOr(Schema.String),
      since: Schema.Finite,
    }),
    Result: Schema.Struct({ value: Schema.Int }),
    execute: ({ sessionId, goalInstanceId, since }) => sql`SELECT EXISTS (
        SELECT 1 FROM chat_runs r
        WHERE r.started_at >= ${since} AND r.saved_steps > 0
          AND (r.thread_id = ${sessionId}
            OR r.run_id IN (SELECT c.run_id FROM goal_task_runs c
              WHERE c.goal_instance_id = ${goalInstanceId}))
      ) AS value`,
  });
  const read = (sessionId: string) =>
    select(sessionId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed<GoalExecutionState>(cases.idle.make({})),
          onSome: stateOf,
        }),
      ),
    );
  /** Replaces the session's execution and its evidence; callers run it inside `writing`. */
  const save = Effect.fnUntraced(function* (sessionId: string, state: GoalExecutionState) {
    const { columns, evidence } = rowOf(state);
    yield* sql`INSERT INTO goal_executions
        (session_id, state, run_id, goal_version, plan_version, retry_at, reason, detail)
      VALUES (${sessionId}, ${state._tag}, ${columns.run_id}, ${columns.goal_version},
        ${columns.plan_version}, ${columns.retry_at}, ${columns.reason}, ${columns.detail})
      ON CONFLICT (session_id) DO UPDATE SET state = excluded.state, run_id = excluded.run_id,
        goal_version = excluded.goal_version, plan_version = excluded.plan_version,
        retry_at = excluded.retry_at, reason = excluded.reason, detail = excluded.detail`;
    yield* sql`DELETE FROM goal_blocker_evidence WHERE session_id = ${sessionId}`;
    const encoded = yield* encodeEvidence(evidence);
    yield* sql`INSERT INTO goal_blocker_evidence (session_id, position, value)
      SELECT ${sessionId}, key, value FROM json_each(${encoded})`;
    return state;
  });
  const sessionsIn = (kind: keyof typeof cases) =>
    sessionsOf(kind).pipe(Effect.map((rows) => rows.map((row) => row.session_id)));
  return {
    get: Effect.fn("GoalExecutionStates.get")((sessionId: string) => reading(read(sessionId))),
    readySessions: Effect.fn("GoalExecutionStates.readySessions")(() =>
      reading(sessionsIn("ready")),
    ),

    /** Sessions whose restarted run continues, with that run. */
    retryingSessions: Effect.fn("GoalExecutionStates.retryingSessions")(() =>
      reading(retryingRuns()),
    ),

    /**
     * Continuation of a running Goal whose run the previous process left unfinished: it continues
     * now. Calls cut without a result reach the next run as a notice, so a run with unknown effects
     * continues too.
     */
    afterRestart: Effect.fn("GoalExecutionStates.afterRestart")(function* (
      sessionId: string,
      runId: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      return yield* writing(
        Effect.gen(function* () {
          const previous = yield* read(sessionId);
          if (!isRunning(previous) || previous.runId !== runId) return previous;
          return yield* save(
            sessionId,
            cases.retrying.make({
              ...Struct.pick(previous, executionKeys),
              retryAt: now,
            }),
          );
        }),
      );
    }),

    /**
     * A Goal an earlier start left retrying, seen by the next start. It went on while it got
     * somewhere: a run of the conversation, or a Goal task agent run of its Goal instance, that started
     * at or after `retryAt` saved a step. Then it stays retrying from this start, so the start after
     * looks only at what comes after it; otherwise it stops.
     * `goalInstanceId` is the conversation's Goal instance now.
     */
    restartedAgain: Effect.fn("GoalExecutionStates.restartedAgain")(function* (
      sessionId: string,
      goalInstanceId: string | null,
    ) {
      const now = yield* Clock.currentTimeMillis;
      return yield* writing(
        Effect.gen(function* () {
          const previous = yield* read(sessionId);
          if (!isRetrying(previous)) return previous;
          const { value } = yield* progressed({
            sessionId,
            goalInstanceId,
            since: previous.retryAt,
          });
          return yield* save(
            sessionId,
            value > 0
              ? cases.retrying.make({ ...Struct.pick(previous, executionKeys), retryAt: now })
              : cases.stopped.make({ reason: "run_failed" }),
          );
        }),
      );
    }),

    /** Stops the automatic runs of a session the startup check repaired. */
    stopReconciled: Effect.fn("GoalExecutionStates.stopReconciled")((sessionId: string) =>
      writing(save(sessionId, cases.stopped.make({ reason: "state_reconciled" }))),
    ),

    start: Effect.fn("GoalExecutionStates.start")(
      (sessionId: string, runId: string, state: GoalState, hasUserStatement: boolean) =>
        writing(
          Effect.gen(function* () {
            const previous = yield* read(sessionId);
            // A user statement is what the repair notice asks for, also in a Goal that does not run.
            if (!executable(state) || state.goal === null || state.plan === null) {
              yield* Effect.when(
                save(sessionId, cases.idle.make({})),
                Effect.succeed(hasUserStatement && isReconciled(previous)),
              );
              return;
            }
            if (isRunning(previous) && previous.runId === runId) return;
            yield* save(
              sessionId,
              cases.running.make({
                runId,
                goalVersion: state.goal.version,
                planVersion: state.plan.version,
              }),
            );
          }),
        ),
    ),

    /**
     * A run that ended cleanly leaves its executing Plan to the board, `ready` until the board takes
     * it. A Goal or Plan the run changed, or one that no longer runs, ends the continuation.
     */
    finish: Effect.fn("GoalExecutionStates.finish")(
      (sessionId: string, runId: string, state: GoalState) =>
        writing(
          Effect.gen(function* () {
            const previous = yield* read(sessionId);
            if (!isRunning(previous) || previous.runId !== runId) return;
            yield* save(
              sessionId,
              executable(state) &&
                state.goal?.version === previous.goalVersion &&
                state.plan?.version === previous.planVersion
                ? cases.ready.make(Struct.pick(previous, executionKeys))
                : cases.stopped.make({
                    reason: state.goal?.status === "completed" ? "completed" : "goal_state_changed",
                  }),
            );
          }),
        ),
    ),

    /**
     * A Plan the user just approved whose board did not take it: the session shows why until the
     * user acts, whatever ran before. `runId` is the session's last run.
     */
    blockApproval: Effect.fn("GoalExecutionStates.blockApproval")(
      (sessionId: string, runId: string, blocker: GoalBlocker) =>
        writing(save(sessionId, cases.blocked.make({ runId, ...blocker }))),
    ),

    blockPending: Effect.fn("GoalExecutionStates.blockPending")(
      (sessionId: string, runId: string, blocker: GoalBlocker) =>
        writing(
          Effect.gen(function* () {
            const current = yield* read(sessionId);
            if (!isPending(current) || current.runId !== runId) return;
            yield* save(sessionId, cases.blocked.make({ runId, ...blocker }));
          }),
        ),
    ),

    stop: Effect.fn("GoalExecutionStates.stop")(
      (sessionId: string, reason: "user" | "run_failed" = "user", runId?: string) =>
        writing(
          Effect.gen(function* () {
            const current = yield* read(sessionId);
            if (runId !== undefined && (!isRunning(current) || current.runId !== runId)) return;
            yield* save(sessionId, cases.stopped.make({ reason }));
          }),
        ),
    ),
  };
});

/** Durable continuation intent; model text ending a run does not complete a Plan. */
export class GoalExecutionStates extends Context.Service<
  GoalExecutionStates,
  Effect.Success<typeof make>
>()("memory-agent/goals/execution/GoalExecutionStates") {
  static readonly layer = Layer.effect(GoalExecutionStates, make);
}
