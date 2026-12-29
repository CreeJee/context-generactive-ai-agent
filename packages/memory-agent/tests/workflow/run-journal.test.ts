import { DateTime, Effect, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";
import { GoalExecutionAdmissionRefused } from "../../src/workflow/goal-execution-contracts.ts";
import { StartingRuns, workflowRunBindings } from "../../src/workflow/run-bindings.ts";
import { sqliteRunLog } from "../../src/workflow/durable-stream.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";

const goal = {
  statement: "Preserve an active Goal",
  expectedResults: [{ id: "O1", text: "Safe evidence" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

/** A fresh session with an active Goal. */
const withGoal = Effect.fnUntraced(function* (expectedResults = goal.expectedResults) {
  const session = yield* freshSession;
  yield* (yield* Workflows).updateGoal(session, { ...goal, expectedResults });
  return session;
});

const latestRevision = (session: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Finite }))(
      yield* sqlGet(
        "SELECT max(id) AS id FROM workflow_state_revisions WHERE session_id = ?",
        session,
      ),
    ).pipe(Effect.map((row) => row.id));
  });

const goalInstance = (session: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ goal_instance_id: Schema.String }))(
      yield* sqlGet(
        "SELECT goal_instance_id FROM workflow_goal_identities WHERE session_id = ?",
        session,
      ),
    ).pipe(Effect.map((row) => row.goal_instance_id));
  });

/** Bind a run to the session's latest revision. */
const bindLatest = Effect.fnUntraced(function* (session: string, runId: string) {
  return yield* (yield* workflowRunBindings).bind(session, runId, yield* latestRevision(session));
});

const finishRun = (session: string, runId: string, status: string) =>
  sqlRun(
    "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, ?, ?)",
    runId,
    session,
    status,
    DateTime.toEpochMillis(DateTime.nowUnsafe()),
  );

const refused = (reason: GoalExecutionAdmissionRefused["reason"]) =>
  GoalExecutionAdmissionRefused.make({ reason });

const boundRevision = (runId: string) =>
  sqlGet(
    "SELECT goal_instance_id, goal_version, plan_version FROM workflow_run_bindings WHERE run_id = ?",
    runId,
  );

testAgent()("workflow run bindings", (it) => {
  it.effect(
    "the owner binds a new run to an immutable Goal/Plan revision, not a caller-provided Goal",
    () =>
      Effect.gen(function* () {
        const session = yield* freshSession;
        const owner = yield* workflowRunBindings;
        expect(yield* Effect.flip(owner.bind(session, `${session}:legacy`, 0))).toEqual(
          refused("legacy_unbound"),
        );
        yield* (yield* Workflows).updateGoal(session, goal);
        const first = `${session}:first`;
        const second = `${session}:second`;
        const revision = yield* latestRevision(session);
        const firstRevision = {
          goal_instance_id: yield* goalInstance(session),
          goal_version: 1,
          plan_version: null,
        };
        yield* owner.bind(session, first, revision);
        expect(yield* boundRevision(first)).toEqual(firstRevision);
        expect(yield* Effect.flip(owner.bind(session, first, revision))).toEqual(
          refused("run_id_conflict"),
        );
        yield* finishRun(session, first, "completed");
        yield* (yield* Workflows).updateGoal(session, {
          ...goal,
          expectedResults: [{ id: "O1", text: "New expected result" }],
        });
        expect(yield* Effect.flip(owner.bind(session, second, revision))).toEqual(
          refused("workflow_changed"),
        );
        yield* bindLatest(session, second);
        expect(yield* boundRevision(second)).toEqual({ ...firstRevision, goal_version: 2 });
        expect(yield* boundRevision(first)).toEqual(firstRevision);
      }),
  );

  it.effect("a run waiting on an approval holds back every other run but its own resume", () =>
    Effect.gen(function* () {
      const session = yield* withGoal();
      const waiting = `${session}:waiting`;
      yield* bindLatest(session, waiting);
      yield* finishRun(session, waiting, "interrupted");
      yield* sqlRun(
        `INSERT INTO chat_interrupts (interrupt_id, run_id, thread_id, status, requested_at, payload)
          VALUES (?, ?, ?, 'pending', 0, '{}')`,
        `${waiting}:approval`,
        waiting,
        session,
      );
      const bindings = yield* workflowRunBindings;
      const revision = yield* latestRevision(session);
      const next = `${session}:next`;
      expect(yield* Effect.flip(bindings.bind(session, next, revision))).toEqual(
        refused("approval_pending"),
      );
      yield* bindings.bind(session, next, revision, waiting);
    }),
  );

  it.effect("a run this process bound holds back another start until its run ends", () =>
    Effect.gen(function* () {
      const session = yield* withGoal();
      const bindings = yield* workflowRunBindings;
      const revision = yield* latestRevision(session);
      const first = `${session}:first`;
      const second = `${session}:second`;
      // The first start is bound but its run has not begun yet.
      yield* bindings.bind(session, first, revision);
      expect(yield* Effect.flip(bindings.bind(session, second, revision))).toEqual(
        refused("run_in_progress"),
      );
      yield* finishRun(session, first, "running");
      expect(yield* Effect.flip(bindings.bind(session, second, revision))).toEqual(
        refused("run_in_progress"),
      );
      yield* sqlRun("UPDATE chat_runs SET status = 'failed' WHERE run_id = ?", first);
      yield* bindings.bind(session, second, revision);
    }),
  );

  it.effect("a start that ended before its run began does not hold the session", () =>
    Effect.gen(function* () {
      const session = yield* withGoal();
      const bindings = yield* workflowRunBindings;
      const revision = yield* latestRevision(session);
      const first = `${session}:first`;
      const second = `${session}:second`;
      yield* bindings.bind(session, first, revision);
      expect(yield* Effect.flip(bindings.bind(session, second, revision))).toEqual(
        refused("run_in_progress"),
      );
      // The first start ended without a run, and its finalizer took it out of the set.
      yield* (yield* StartingRuns).leave(first);
      yield* bindings.bind(session, second, revision);
      expect(
        yield* sqlGet("SELECT count(*) AS n FROM workflow_run_bindings WHERE run_id = ?", first),
      ).toEqual({ n: 1 });
    }),
  );

  it.effect("a binding an earlier process left without a run does not hold the session", () =>
    Effect.gen(function* () {
      const session = yield* withGoal();
      const revision = yield* latestRevision(session);
      const bindings = yield* workflowRunBindings;
      // An earlier process bound this run and stopped before the run began.
      yield* sqlRun(
        `INSERT INTO workflow_run_bindings
          (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
          SELECT ?, session_id, goal_instance_id, goal_version, plan_version, id, '2000-01-01T00:00:00.000Z'
          FROM workflow_state_revisions WHERE id = ?`,
        `${session}:left`,
        revision,
      );
      const next = `${session}:next`;
      yield* bindings.bind(session, next, revision);
      expect(yield* boundRevision(next)).toBeDefined();
    }),
  );

  it.effect(
    "another session can neither adopt a run ID nor be assembled into a forged binding",
    () =>
      Effect.gen(function* () {
        const session = yield* withGoal();
        const other = yield* withGoal();
        const goalInstanceId = yield* goalInstance(session);
        const revision = yield* latestRevision(session);
        expect(yield* goalInstance(other)).not.toBe(goalInstanceId);
        const shared = `${session}:shared`;
        yield* bindLatest(session, shared);
        expect(yield* Effect.flip(bindLatest(other, shared))).toEqual(refused("run_id_conflict"));
        expect(
          String(
            (yield* Effect.flip(
              sqlRun("UPDATE workflow_run_bindings SET goal_version = 3 WHERE run_id = ?", shared),
            )).reason.cause,
          ),
        ).toContain("run binding is immutable");
        expect(
          String(
            (yield* Effect.flip(
              sqlRun(
                `
              INSERT INTO workflow_run_bindings
                (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
              VALUES (?, ?, ?, 1, NULL, ?, ?)
            `,
                `${session}:forged`,
                other,
                goalInstanceId,
                revision,
                DateTime.formatIso(DateTime.nowUnsafe()),
              ),
            )).reason.cause,
          ),
        ).toContain("run binding session mismatch");
      }),
  );
});

// Reopening replaces the agent, so the log reads services through `env.use`.
testAgent()("workflow run log across a restart", (it) => {
  it.effect("a restart ends the log of a bound run it cut, still read to its partial end", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const session = yield* withGoal([{ id: "O1", text: "Replay output" }]);
      const run = `${session}:cut`;
      yield* bindLatest(session, run);
      const started = { type: "RUN_STARTED", runId: run, threadId: session, timestamp: 1 } as const;
      const logOf = env.use(sqliteRunLog({ sessionId: session, runId: run }));
      yield* (yield* logOf).append(started);
      yield* env.reopen;
      const reopened = yield* logOf;
      const partial = yield* Stream.runCollect(reopened.read("-1"));
      expect(partial.map(({ event }) => event)).toEqual([started]);
      expect(yield* Effect.flip(reopened.append(started))).toMatchObject({ reason: "closed" });
    }),
  );
});
