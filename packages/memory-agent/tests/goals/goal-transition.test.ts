import { Data, Effect, Match, Schema } from "effect";
import { BoardEdit } from "../../src/goals/board-edit-rules.ts";
import { assert, expect } from "vite-plus/test";
import { Boards } from "../../src/goals/board.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import type { JsonValue } from "../../src/json.ts";
import { goalExecutionBindings } from "../../src/goals/run-bindings.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalTools } from "../../src/goals/tools.ts";
import {
  NewGoalResolution,
  GoalStates,
  type GoalPhaseMove,
  type GoalState,
} from "../../src/goals/goal-state.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { callTool } from "../support/run-tools.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { storeGoalState } from "../support/goal-state.ts";
import { revisionStateSql } from "../../src/goals/state-rows.ts";

const goal = {
  statement: "first",
  expectedResults: [{ id: "O1", text: "first success" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const plan = {
  summary: "method",
  goalTasks: [],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

const transition = (previousGoalInstanceId: string | null) => ({
  action: "new_independent_goal" as const,
  previousGoalInstanceId,
  reason: "explicit independent task",
  goal: {
    ...goal,
    statement: "second",
    expectedResults: [{ id: "O1", text: "different success" }],
  },
});

/**
 * Completes the first Goal the way a board does once the verifier judged its expected result met.
 */
const closeGoal = Effect.fnUntraced(function* (session: string) {
  const goalStates = yield* GoalStates;
  yield* goalStates.move(session, "run");
  expect(
    yield* goalStates.completeFromExpectedResults(
      session,
      { goalVersion: 1, planVersion: 1, met: [{ expectedResultId: "O1", summary: "old proof" }] },
      BoardAuthor.cases.Run.make({ runId: "test" }),
    ),
  ).toBe(true);
});

/** Rows a session owns; run-keyed tables are reached through the session's run bindings. */
const sessionRows = {
  revisions: `SELECT r.*, ${revisionStateSql("r")} AS state FROM goal_state_revisions r
    WHERE r.session_id = ? ORDER BY r.id`,
  bindings: "SELECT * FROM goal_run_bindings WHERE session_id = ? ORDER BY rowid",
  events: `SELECT * FROM run_log_entries WHERE run_id IN
    (SELECT run_id FROM goal_run_bindings WHERE session_id = ?) ORDER BY cursor`,
  dispatches: `SELECT * FROM workflow_worker_dispatches WHERE run_id IN
    (SELECT run_id FROM goal_run_bindings WHERE session_id = ?) ORDER BY rowid`,
  goalInstances: "SELECT * FROM goal_instances WHERE session_id = ? ORDER BY rowid",
  requests: "SELECT * FROM new_goal_requests WHERE session_id = ? ORDER BY rowid",
} as const;

const rows = (table: keyof typeof sessionRows, session: string) =>
  sqlAll(sessionRows[table], session);

/** Everything a new Goal must leave as it was: earlier revisions and every bound run's record. */
const history = ["revisions", "bindings", "events", "dispatches"] as const;
const snapshot = (session: string) =>
  Effect.forEach(history, (table) => rows(table, session), { concurrency: 1 });
const expectHistoryKept = (session: string, before: Effect.Success<ReturnType<typeof snapshot>>) =>
  Effect.forEach(
    history,
    (table, index) =>
      Effect.map(rows(table, session), (actual) =>
        // A new Goal appends revisions; the ones before it stay untouched.
        expect(table === "revisions" ? actual.slice(0, before[index]?.length) : actual).toEqual(
          before[index],
        ),
      ),
    { discard: true, concurrency: 1 },
  );

const identity = (session: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ goal_instance_id: Schema.String }))(
      yield* sqlGet("SELECT goal_instance_id FROM goal_identities WHERE session_id = ?", session),
    ).pipe(Effect.map((row) => row.goal_instance_id));
  });

const latestRevision = (session: string) =>
  Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Finite }))(
      yield* sqlGet("SELECT max(id) AS id FROM goal_state_revisions WHERE session_id = ?", session),
    ).pipe(Effect.map((row) => row.id));
  });

const bindRun = Effect.fnUntraced(function* (session: string, runId: string) {
  yield* (yield* goalExecutionBindings).bind(session, runId, yield* latestRevision(session));
});

const startRun = (session: string, runId: string, status: string) =>
  sqlRun(
    "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, ?, 1)",
    runId,
    session,
    status,
  );

const setRun = (runId: string, status: string) =>
  sqlRun("UPDATE chat_runs SET status = ? WHERE run_id = ?", status, runId);

/**
 * A fresh session in Goal with a ready Plan, whose completed run is bound to the first Goal and
 * left its journal, worker dispatch and owner receipt. Run IDs are global, so they carry the
 * session.
 */
const withHistory = Effect.fnUntraced(function* () {
  const { project } = yield* TestEnv;
  const goalStates = yield* GoalStates;
  const session = (yield* (yield* Sessions).create(project.id)).id;
  yield* goalStates.move(session, "goal");
  yield* goalStates.writeGoal(session, goal);
  yield* goalStates.writePlan(session, plan);
  const historical = `${session}:historical`;
  yield* bindRun(session, historical);
  yield* startRun(session, historical, "completed");
  yield* sqlRun(
    `INSERT INTO run_log_entries (run_id, event_json) VALUES (?, '{"bytes":"old\\r\\n"}')`,
    historical,
  );
  // The completed run closed its log just now, so a reopen within its time keeps the entries.
  yield* sqlRun(
    `INSERT INTO run_log_closures VALUES (?, CAST(unixepoch('subsec') * 1000 AS INTEGER))`,
    historical,
  );
  yield* sqlRun(
    "INSERT INTO workflow_worker_dispatches VALUES (?, 'old-generation', 'old')",
    historical,
  );
  return { goalStates, session, historical, old: yield* identity(session) };
});

/** `f`, plus the run that asks for the new Goal: bound to the latest revision and still running. */
const invokingRun = Effect.fnUntraced(function* (
  f: Effect.Success<ReturnType<typeof withHistory>>,
) {
  const invoking = `${f.session}:invoking`;
  yield* bindRun(f.session, invoking);
  yield* startRun(f.session, invoking, "running");
  const request = (runId = invoking) =>
    f.goalStates.requestNewGoal(f.session, runId, transition(f.old));
  const resolve = () => f.goalStates.resolveNewGoalRequest(f.session, invoking);
  return { ...f, invoking, request, resolve };
});

/** `withHistory`, plus the bound run that asks for the new Goal and is still running. */
const withInvokingRun = Effect.fnUntraced(function* () {
  return yield* invokingRun(yield* withHistory());
});

/** What a run's new Goal request does in a case: apply the new Goal, or refuse it for `reason`. */
type Expected = Data.TaggedEnum<{ applied: {}; refused: { readonly reason: string } }>;
const Expected = Data.taggedEnum<Expected>();

const applied = Expected.applied();
const refused = (reason: string) => Expected.refused({ reason });

/** Goal mode planning, the earlier run completed, and the current Goal named. */
const admissible = {
  to: "goal",
  phase: "planning",
  closed: false,
  historicalRun: "completed",
  previous: "current",
} as const;

const transitionCases: ReadonlyArray<{
  readonly name: string;
  /** Where the session moves before the request, unless its Goal was closed. */
  readonly to: GoalPhaseMove;
  readonly phase: GoalState["phase"];
  /** The verifier judged the first Goal's expected results met before the transition. */
  readonly closed: boolean;
  readonly historicalRun: "completed" | "running" | "failed" | "missing";
  readonly previous: "current" | "stale" | "none";
  readonly admission: Expected;
}> = [
  { ...admissible, name: "Goal mode with an existing Goal", admission: applied },
  {
    ...admissible,
    name: "completed Goal",
    phase: "completed",
    closed: true,
    admission: applied,
  },
  {
    ...admissible,
    name: "a running Plan",
    to: "run",
    phase: "running",
    admission: refused("phase_not_authorized"),
  },
  {
    ...admissible,
    name: "chat",
    to: "chat",
    phase: "chat",
    admission: refused("phase_not_authorized"),
  },
  {
    ...admissible,
    name: "running bound worker execution",
    historicalRun: "running",
    admission: refused("run_active"),
  },
  // A run that ended without completing no longer holds the new Goal back, whatever it did.
  ...(["failed", "missing"] as const).map((historicalRun) => ({
    ...admissible,
    name: `${historicalRun} bound worker execution`,
    historicalRun,
    admission: applied,
  })),
  {
    ...admissible,
    name: "completed Goal while its run is still active",
    phase: "completed",
    closed: true,
    historicalRun: "running",
    admission: refused("run_active"),
  },
  ...(["stale", "none"] as const).map((previous) => ({
    ...admissible,
    name: `${previous} previous Goal ID`,
    previous,
    admission: refused("goal_state_changed"),
  })),
];

/** The session's start_new_goal, called as the model would from the run `runId`. */
const goalTool = Effect.fnUntraced(function* (session: string, runId: string) {
  const tools = (yield* GoalTools).toolsFor(session, "planning", runId);
  return (input: JsonValue) => callTool(tools, "start_new_goal", input);
});

testAgent()("explicit new Goal transition", (it) => {
  it.effect("runs only the Goal, Plan and spec that were shown together", () =>
    Effect.gen(function* () {
      const { goalStates, session, old } = yield* withHistory();
      const projectId = (yield* TestEnv).project.id;
      const boards = yield* Boards;
      const wiki = yield* Wiki;
      const change = (summary: string) =>
        wiki.overlay.saveDomainPage(projectId, old, { slug: "refund", title: "Refunds", summary });
      yield* change("One day before");
      const shown = (yield* boards.view(session)).approval;
      assert.isDefined(shown);
      yield* change("Two days before");
      const latest = (yield* boards.view(session)).approval;
      assert.isDefined(latest);
      for (const approval of [
        null,
        shown,
        { ...latest, goalInstanceId: "another" },
        { ...latest, planVersion: 99 },
      ]) {
        expect(
          yield* Effect.flip(goalStates.move(session, "run", undefined, approval)),
        ).toMatchObject({ reason: "plan_outdated" });
      }
      expect((yield* goalStates.get(session)).plan?.status).toBe("ready");
      expect(yield* wiki.readGoalHistory({ projectId, goalInstanceId: old })).toHaveLength(0);
      expect((yield* goalStates.move(session, "run", undefined, latest)).phase).toBe("running");
      expect(yield* wiki.readGoalHistory({ projectId, goalInstanceId: old })).toHaveLength(1);
    }),
  );

  it.effect.each(transitionCases)("a run's new Goal request from $name", (c) =>
    Effect.gen(function* () {
      const history = yield* withHistory();
      const { goalStates, session, historical, old } = history;
      yield* c.closed ? closeGoal(session) : goalStates.move(session, c.to);
      expect((yield* goalStates.get(session)).phase).toBe(c.phase);
      const { invoking, resolve } = yield* invokingRun(history);
      yield* Match.value(c.historicalRun).pipe(
        Match.when("completed", () => Effect.void),
        Match.whenOr("running", "failed", (status) => setRun(historical, status)),
        Match.when("missing", () => sqlRun("DELETE FROM chat_runs WHERE run_id = ?", historical)),
        Match.exhaustive,
      );
      const previous = Match.value(c.previous).pipe(
        Match.when("current", () => old),
        Match.when("stale", () => "stale"),
        Match.when("none", () => null),
        Match.exhaustive,
      );
      const request = goalStates.requestNewGoal(session, invoking, transition(previous));
      const before = yield* rows("revisions", session);
      yield* Expected.$match(c.admission, {
        applied: () =>
          Effect.gen(function* () {
            expect(yield* request).toEqual({ status: "accepted", runId: invoking });
            yield* setRun(invoking, "completed");
            expect(NewGoalResolution.$is("applied")(yield* resolve())).toBe(true);
            expect(yield* goalStates.get(session)).toMatchObject({
              goal: { version: 1 },
              plan: null,
            });
            expect(yield* identity(session)).not.toBe(old);
          }),
        refused: ({ reason }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(request);
            expect(error).toMatchObject({ reason });
            // A refusal over runs names the one that holds the new Goal back.
            expect(error._tag === "NewGoalTransitionRefused" ? error.runIds : null).toEqual(
              reason === "run_active" ? [historical] : undefined,
            );
            expect(yield* identity(session)).toBe(old);
            expect(yield* rows("revisions", session)).toEqual(before);
          }),
      });
    }),
  );

  it.effect("owner tool is exposed at potential source phases and checks latest state", () =>
    Effect.gen(function* () {
      const f = yield* withInvokingRun();
      const tools = yield* GoalTools;
      const exposed = (phase: GoalState["phase"]) =>
        tools
          .toolsFor(f.session, phase, f.invoking)
          .some(({ tool }) => tool.name === "start_new_goal");
      (["chat", "running"] as const).forEach((phase) => expect(exposed(phase)).toBe(false));
      (["planning", "completed"] as const).forEach((phase) => expect(exposed(phase)).toBe(true));
      const call = yield* goalTool(f.session, f.invoking);
      // The owner checks the session at call time: a run started since then refuses it.
      const other = `${f.session}:other`;
      yield* startRun(f.session, other, "running");
      expect(yield* call(transition(f.old))).toEqual({
        error: "new_goal_transition_refused",
        reason: "run_active",
        runIds: [other],
      });
      yield* setRun(other, "completed");
      expect(yield* call(transition(f.old))).toMatchObject({
        status: "accepted",
        runId: f.invoking,
        applied: false,
      });
      expect(yield* identity(f.session)).toBe(f.old);
    }),
  );

  // A chat run that failed before the Goal bound any run once held every later new Goal back: it
  // has no binding, so neither its known effects nor the user's acknowledgement could close it.
  // A run waiting on the user's answer still holds it back.
  it.effect.each([
    { status: "failed", expected: applied },
    { status: "aborted", expected: applied },
    { status: "interrupted", expected: refused("run_active") },
  ] as const)("an unbound $status run", ({ status, expected }) =>
    Effect.gen(function* () {
      const f = yield* withInvokingRun();
      const unbound = `${f.session}:unbound`;
      yield* startRun(f.session, unbound, status);
      yield* Effect.when(
        sqlRun(
          `INSERT INTO chat_interrupts (interrupt_id, run_id, thread_id, status, requested_at, payload)
            VALUES (?, ?, ?, 'pending', 1, '{}')`,
          `${unbound}:approval`,
          unbound,
          f.session,
        ),
        Effect.succeed(status === "interrupted"),
      );
      yield* Expected.$match(expected, {
        applied: () =>
          Effect.map(f.request(), (result) =>
            expect(result).toEqual({ status: "accepted", runId: f.invoking }),
          ),
        refused: ({ reason }) =>
          Effect.map(Effect.flip(f.request()), (error) =>
            expect(error).toMatchObject({ reason, runIds: [unbound] }),
          ),
      });
    }),
  );

  // A failed or cancelled Goal task agent once held every later new Goal back, since nothing a user
  // could do closed its task further.
  it.effect.each([
    ...(["completed", "failed", "cancelled", "archived"] as const).map((status) => ({
      status,
      holds: false,
    })),
    ...(
      ["queued", "running", "waiting", "blocked", "interrupted", "resumable", "resuming"] as const
    ).map((status) => ({ status, holds: true })),
  ])("a $status task of the session holds the new Goal back: $holds", ({ status, holds }) =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const f = yield* withInvokingRun();
      const task = `${f.session}:task`;
      yield* sqlRun(
        `INSERT INTO agent_delegations (id, project_id, origin_session_id, parent_run_id,
          parent_tool_call_id, agent_name, status, title, request, created_at, updated_at)
          VALUES (?, ?, ?, 'board:Goal task', 'call', 'Goal task', ?, 'Goal task', 'Goal task', 1, 1)`,
        task,
        project.id,
        f.session,
        status,
      );
      const call = yield* goalTool(f.session, f.invoking);
      expect(yield* call(transition(f.old))).toMatchObject(
        holds
          ? {
              error: "new_goal_transition_refused",
              reason: "execution_outstanding",
              delegationIds: [task],
            }
          : { status: "accepted", runId: f.invoking },
      );
    }),
  );

  it.effect("legacy historical Goal and revisions remain unbound after explicit new Goal", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const goalStates = yield* GoalStates;
      const session = (yield* (yield* Sessions).create(project.id)).id;
      // Represent a real legacy artifact directly, without assigning any historical ID.
      yield* storeGoalState(
        session,
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          phase: "goal",
          goal: {
            ...goal,
            version: 4,
            evidence: ["legacy"],
            verification: {
              status: "passed",
              summary: "old",
              evidence: ["legacy"],
              recoveryPhase: null,
              updatedAt: null,
            },
            updatedAt: "old",
          },
          plan: null,
          history: [],
        }),
      );
      // A legacy Goal binds no run, so the run asking for the new Goal is unbound.
      const invoking = `${session}:invoking`;
      yield* startRun(session, invoking, "running");
      expect(yield* goalStates.requestNewGoal(session, invoking, transition(null))).toEqual({
        status: "accepted",
        runId: invoking,
      });
      const before = yield* rows("revisions", session);
      yield* setRun(invoking, "completed");
      expect(
        NewGoalResolution.$is("applied")(
          yield* goalStates.resolveNewGoalRequest(session, invoking),
        ),
      ).toBe(true);
      expect(yield* goalStates.get(session)).toMatchObject({ goal: { version: 1, evidence: [] } });
      expect((yield* rows("revisions", session)).slice(0, before.length)).toEqual(before);
      expect(yield* rows("goalInstances", session)).toHaveLength(1);
    }),
  );
});

testAgent()("deferred new Goal request", (it) => {
  it.effect.each(["failed", "aborted", "missing", "interrupted"] as const)(
    "%s invoking run never applies accepted new Goal",
    (status) =>
      Effect.gen(function* () {
        const f = yield* withInvokingRun();
        expect(yield* f.request()).toMatchObject({ status: "accepted" });
        const before = yield* rows("revisions", f.session);
        yield* Match.value(status).pipe(
          Match.when("missing", () => sqlRun("DELETE FROM chat_runs WHERE run_id = ?", f.invoking)),
          Match.whenOr("failed", "aborted", "interrupted", (next) => setRun(f.invoking, next)),
          Match.exhaustive,
        );
        const result = yield* f.resolve();
        expect(result).toEqual(
          status === "interrupted"
            ? NewGoalResolution.accepted()
            : NewGoalResolution.rejected({ reason: "run_end_uncertain" }),
        );
        expect(yield* f.resolve()).toEqual(result);
        expect(yield* identity(f.session)).toBe(f.old);
        expect(yield* rows("revisions", f.session)).toEqual(before);
      }),
  );

  it.effect("stale ID, competing request and active foreign run cannot be admitted", () =>
    Effect.gen(function* () {
      const f = yield* withInvokingRun();
      const before = yield* rows("revisions", f.session);
      yield* Effect.forEach(
        ["stale", null],
        (stale) =>
          Effect.map(
            Effect.flip(
              f.goalStates.requestNewGoal(f.session, f.invoking, {
                ...transition(f.old),
                previousGoalInstanceId: stale,
              }),
            ),
            (refused) => expect(refused).toMatchObject({ reason: "goal_state_changed" }),
          ),
        { discard: true, concurrency: 1 },
      );
      expect(yield* rows("requests", f.session)).toEqual([]);
      const other = `${f.session}:other`;
      yield* startRun(f.session, other, "running");
      expect(yield* Effect.flip(f.request())).toMatchObject({ reason: "run_active" });
      yield* setRun(other, "completed");
      expect(yield* f.request()).toMatchObject({ status: "accepted" });
      expect(yield* Effect.flip(f.request(other))).toMatchObject({
        reason: "run_end_uncertain",
      });
      const competing = `${f.session}:competing`;
      yield* startRun(f.session, competing, "running");
      expect(yield* Effect.flip(f.request(competing))).toMatchObject({
        reason: "transition_pending",
      });
      expect(yield* rows("requests", f.session)).toHaveLength(1);
      expect(yield* identity(f.session)).toBe(f.old);
      expect(yield* rows("revisions", f.session)).toEqual(before);
    }),
  );
});

// Reopening replaces the agent, so these tests read every service through `env.use`.
testAgent()("new Goal transition across reopening", (it) => {
  it.effect(
    "explicit new identity preserves prior revisions, bindings and evidence through reopen",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const history = yield* env.use(withHistory());
        const { goalStates, session, old } = history;
        yield* env.use(closeGoal(session));
        const { invoking, request, resolve } = yield* env.use(invokingRun(history));
        const before = yield* snapshot(session);
        yield* request();
        yield* setRun(invoking, "completed");
        yield* resolve();
        const newId = yield* identity(session);
        expect(newId).not.toBe(old);
        expect(yield* goalStates.get(session)).toMatchObject({
          phase: "planning",
          plan: null,
          goal: { version: 1, evidence: [], verification: { status: "not_run", evidence: [] } },
        });
        yield* expectHistoryKept(session, before);
        expect(yield* rows("goalInstances", session)).toHaveLength(2);
        yield* goalStates.writePlan(session, plan);
        expect(yield* identity(session)).toBe(newId);
        expect((yield* goalStates.get(session)).goal?.version).toBe(1);
        yield* goalStates.writeGoal(session, {
          ...goal,
          expectedResults: [{ id: "O1", text: "revised second purpose" }],
        });
        expect(yield* identity(session)).toBe(newId);
        expect((yield* goalStates.get(session)).goal?.version).toBe(2);
        yield* env.reopen;
        expect(yield* identity(session)).toBe(newId);
        expect(
          yield* sqlGet(
            "SELECT goal_instance_id FROM goal_run_bindings WHERE run_id = ?",
            `${session}:historical`,
          ),
        ).toEqual({ goal_instance_id: old });
        const revisionsOf = (goalInstanceId: string) =>
          sqlAll("SELECT id FROM goal_state_revisions WHERE goal_instance_id = ?", goalInstanceId);
        // The first revision, recorded before any Goal existed, belongs to neither identity.
        expect(yield* revisionsOf(old)).toHaveLength(before[0].length - 1);
        expect(yield* revisionsOf(newId)).toHaveLength(3);
        expect(yield* sqlAll("PRAGMA foreign_key_check")).toEqual([]);
      }),
  );

  it.effect(
    "accepted request leaves identity, state, revision and history untouched until its completed run resolves it; applies once",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const f = yield* env.use(withInvokingRun());
        const before = yield* snapshot(f.session);
        const state = yield* f.goalStates.get(f.session);
        expect(yield* f.request()).toEqual({ status: "accepted", runId: f.invoking });
        expect(yield* f.request()).toEqual({ status: "accepted", runId: f.invoking });
        expect(yield* f.resolve()).toEqual(NewGoalResolution.accepted());
        expect(yield* identity(f.session)).toBe(f.old);
        expect(yield* f.goalStates.get(f.session)).toEqual(state);
        const source = yield* latestRevision(f.session);
        expect(yield* rows("revisions", f.session)).toEqual(before[0]);
        expect(yield* rows("requests", f.session)).toMatchObject([
          { status: "accepted", source_revision_id: source },
        ]);
        yield* setRun(f.invoking, "completed");
        const applied = yield* f.resolve();
        const newId = yield* identity(f.session);
        expect(newId).not.toBe(f.old);
        expect(applied).toEqual(NewGoalResolution.applied({ goalInstanceId: newId }));
        expect(yield* f.resolve()).toEqual(applied);
        expect(yield* rows("goalInstances", f.session)).toHaveLength(2);
        yield* expectHistoryKept(f.session, before);
        expect(yield* f.goalStates.get(f.session)).toMatchObject({
          phase: "planning",
          goal: { statement: "second", version: 1 },
          plan: null,
        });
        yield* env.reopen;
        const goalStates = yield* env.use(GoalStates);
        expect(yield* goalStates.resolveNewGoalRequest(f.session, f.invoking)).toEqual(applied);
        expect(yield* identity(f.session)).toBe(newId);
        expect(yield* sqlAll("PRAGMA foreign_key_check")).toEqual([]);
      }),
  );

  it.effect("revision race rejects accepted request; persisted rejection survives reopen", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const f = yield* env.use(withInvokingRun());
      yield* f.request();
      yield* f.goalStates.writePlan(f.session, { ...plan, summary: "concurrent revision" });
      const before = yield* rows("revisions", f.session);
      yield* setRun(f.invoking, "completed");
      expect(yield* f.resolve()).toEqual(
        NewGoalResolution.rejected({ reason: "goal_state_changed" }),
      );
      expect(yield* identity(f.session)).toBe(f.old);
      expect(yield* rows("revisions", f.session)).toEqual(before);
      yield* env.reopen;
      const goalStates = yield* env.use(GoalStates);
      expect(yield* goalStates.resolveNewGoalRequest(f.session, f.invoking)).toEqual(
        NewGoalResolution.rejected({ reason: "goal_state_changed" }),
      );
    }),
  );

  it.effect("a request an earlier version rejected for an uncertain effect still reads", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const f = yield* env.use(withInvokingRun());
      yield* f.request();
      yield* sqlRun(
        `UPDATE new_goal_requests SET status = 'rejected', reason = 'owner_effect_uncertain'
          WHERE run_id = ?`,
        f.invoking,
      );
      expect(yield* f.resolve()).toEqual(
        NewGoalResolution.rejected({ reason: "owner_effect_uncertain" }),
      );
    }),
  );

  it.effect(
    "restart recovers an unfinished run without silently applying its accepted intent",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const f = yield* env.use(withInvokingRun());
        yield* f.request();
        const before = yield* rows("revisions", f.session);
        yield* env.reopen;
        const goalStates = yield* env.use(GoalStates);
        // Startup resolves orphaned running chat runs; it cannot infer a successful result.
        expect(
          yield* sqlGet("SELECT status FROM chat_runs WHERE run_id = ?", f.invoking),
        ).not.toEqual({ status: "completed" });
        // The startup check resolves it before any run asks again.
        expect(yield* rows("requests", f.session)).toMatchObject([
          { status: "rejected", reason: "run_end_uncertain" },
        ]);
        const result = yield* goalStates.resolveNewGoalRequest(f.session, f.invoking);
        expect(result).toEqual(NewGoalResolution.rejected({ reason: "run_end_uncertain" }));
        expect(yield* goalStates.resolveNewGoalRequest(f.session, f.invoking)).toEqual(result);
        expect(yield* identity(f.session)).toBe(f.old);
        expect(yield* rows("goalInstances", f.session)).toHaveLength(1);
        expect(yield* rows("revisions", f.session)).toEqual(before);
        // The resolved request no longer holds the session: the next run may ask again.
        const next = `${f.session}:next`;
        yield* env.use(bindRun(f.session, next));
        yield* startRun(f.session, next, "running");
        expect(yield* goalStates.requestNewGoal(f.session, next, transition(f.old))).toEqual({
          status: "accepted",
          runId: next,
        });
      }),
  );

  it.effect("a Goal edit keeps the phase while the Goal tasks are sorted again", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { goalStates, session, old } = yield* env.use(withHistory());
      yield* goalStates.move(session, "run");
      yield* sqlRun(
        `INSERT INTO goal_boards (goal_instance_id, project_root, mode, goal_version, status,
           created_at, updated_at)
         VALUES (?, ?, 'sequential', 1, 'active', 1, 1)`,
        old,
        env.project.root,
      );
      const edited = yield* goalStates.writeGoal(session, { ...goal, statement: "revised" });
      expect(edited.phase).toBe("running");
      expect(yield* goalStates.display(session, edited)).toBe("goal_task_reclassifying");
      // A status read while the board sorts the Goal tasks keeps the run going.
      expect((yield* goalStates.reconcile(session)).phase).toBe("running");
      const sorted = yield* goalStates.goalTasksReclassified(
        session,
        edited.goal?.version ?? 0,
        BoardAuthor.cases.Run.make({ runId: "goal-orchestration" }),
      );
      expect(sorted.phase).toBe("running");
      expect(sorted.plan?.goalVersion).toBe(edited.goal?.version);
      expect(yield* goalStates.display(session, sorted)).toBeNull();
      expect(yield* goalStates.reconcile(session)).toEqual(sorted);
    }),
  );

  it.effect.each(["closePlan", "board close", "new Goal"] as const)(
    "%s discards the ended Goal's wiki Overlay",
    (path) =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        yield* env.use(overlayDiscarded(env.project.id, path));
      }),
  );
});

/** Opens the first Goal's Overlay, ends that Goal by `path`, and checks the Overlay. */
const overlayDiscarded = (projectId: string, path: "closePlan" | "board close" | "new Goal") =>
  Effect.gen(function* () {
    const f = yield* withInvokingRun();
    yield* sqlRun(
      `INSERT INTO wiki_overlays (project_id, goal_instance_id, status, base_revision_at_open,
         opened_at) VALUES (?, ?, 'draft', 0, 'now')`,
      projectId,
      f.old,
    );
    const user = BoardAuthor.cases.User.make({});
    yield* Match.value(path).pipe(
      Match.when("closePlan", () => f.goalStates.closePlan(f.session, "dropped", user)),
      Match.when("board close", () =>
        f.goalStates.editBoard(f.session, BoardEdit.cases.ClosePlan.make({ planVersion: 1 }), user),
      ),
      Match.when("new Goal", () =>
        Effect.gen(function* () {
          yield* f.request();
          yield* setRun(f.invoking, "completed");
          expect(NewGoalResolution.$is("applied")(yield* f.resolve())).toBe(true);
        }),
      ),
      Match.exhaustive,
    );
    expect(
      yield* sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = ?", f.old),
    ).toEqual({ status: "discarded" });
  });
