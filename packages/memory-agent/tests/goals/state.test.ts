import { Deferred, Effect, Fiber, Result, Schema, Struct } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { expect, vi } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { ChangeEvents } from "../../src/events/changes.ts";
import { evaluateGoalAction, GoalActionRequest, goalActions } from "../../src/goals/actions.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { Boards } from "../../src/goals/board.ts";
import { GoalTools } from "../../src/goals/tools.ts";
import { PlanDependencyIssue } from "../../src/goals/goal-task-dependencies.ts";
import { GoalState } from "../../src/goals/contracts.ts";
import { GoalStateStorageError, GoalStates } from "../../src/goals/goal-state.ts";
import type { JsonValue } from "../../src/json.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { callTool } from "../support/run-tools.ts";
import { sqlAll, sqlRun, sqlExec } from "../support/sql.ts";

import { storeGoalState } from "../support/goal-state.ts";
import { revisionStateSql } from "../../src/goals/state-rows.ts";

const goal = {
  statement: "Ship a durable planning workflow",
  expectedResults: [{ id: "O1", text: "A plan survives reloads" }],
  constraints: ["Keep prompts thin"],
  nonGoals: ["Automatic execution"],
  assumptions: ["A session owns one active workflow"],
  openQuestions: [],
  status: "active" as const,
};

const plan = {
  summary: "Persist and expose workflow artifacts",
  goalTasks: [
    {
      id: "store",
      title: "Store artifacts",
      description: "Persist versioned state outside the transcript",
      dependsOn: [],
      acceptanceCriteria: ["State survives a process restart"],
      ruleRefs: ["workflow.thin-context"],
      expectedResults: [],
    },
  ],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

/** A state's fields as they are stored, in the names released versions read. */
const storedState = Schema.encodeEffect(GoalState);
/** A state as a test stores it, in whatever shape a released version saved. */
const stateJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Goal and ready Plan recorded, and the Plan running. */
const executing = Effect.fnUntraced(function* (sessionId: string) {
  const goalStates = yield* GoalStates;
  yield* goalStates.writeGoal(sessionId, goal);
  yield* goalStates.writePlan(sessionId, plan);
  return yield* goalStates.move(sessionId, "run");
});

const plannerRun = BoardAuthor.cases.Run.make({ runId: "test" });

/** Moves the Goal task through the board to done, as Goal orchestration does. */
const finishGoalTask = Effect.fnUntraced(function* (sessionId: string, goalTaskId: string) {
  const goalStates = yield* GoalStates;
  yield* goalStates.transitionGoalTask(
    sessionId,
    { goalTaskId, from: "ready", to: "in_progress" },
    plannerRun,
  );
  yield* goalStates.transitionGoalTask(
    sessionId,
    { goalTaskId, from: "in_progress", to: "verify" },
    plannerRun,
  );
  return yield* goalStates.transitionGoalTask(
    sessionId,
    { goalTaskId, from: "verify", to: "done" },
    plannerRun,
  );
});

/** The session's run, still running as the owner records it; every tool of a test comes from it. */
const startRun = Effect.fnUntraced(function* (sessionId: string) {
  const runId = `${sessionId}:run`;
  yield* sqlRun(
    "INSERT OR IGNORE INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'running', 1)",
    runId,
    sessionId,
  );
  return runId;
});

/** The Goal tool `name` of `phase`, called as the model would from the session's run. */
const goalPhaseTool = Effect.fnUntraced(function* (
  sessionId: string,
  phase: GoalState["phase"],
  name: string,
) {
  const tools = (yield* GoalTools).toolsFor(sessionId, phase, yield* startRun(sessionId));
  return (input: JsonValue) => callTool(tools, name, input);
});

testAgent()("GoalStates", (it) => {
  it.effect("versions artifacts and runs a ready Plan", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.move(id, "goal");
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.move(id, "goal");
      yield* goalStates.writePlan(id, plan);
      const state = yield* goalStates.move(id, "run");
      expect(state.phase).toBe("running");
      expect(state.goal).toMatchObject({ version: 1, status: "active" });
      expect(state.plan).toMatchObject({ version: 1, goalVersion: 1, status: "executing" });
      expect(state.history.map((event) => event.kind)).toEqual([
        "phase_changed",
        "goal_updated",
        "phase_changed",
        "plan_updated",
        "phase_changed",
      ]);
    }),
  );

  it.effect("reads expected results saved without ids as O1, O2, … in order", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const saved = yield* storedState(yield* goalStates.get(id));
      yield* storeGoalState(
        id,
        yield* stateJson({
          ...saved,
          goal: { ...saved.goal, expectedResults: ["first", "second"] },
        }),
      );
      expect((yield* goalStates.get(id)).goal?.expectedResults).toEqual([
        { id: "O1", text: "first" },
        { id: "O2", text: "second" },
      ]);
    }),
  );

  it.effect("refuses a Goal that names two expected results with one id", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const writeGoal = yield* goalPhaseTool(id, "planning", "write_goal");
      const failure = yield* Effect.flip(
        writeGoal({
          ...goal,
          expectedResults: [
            { id: "O1", text: "one" },
            { id: "O1", text: "two" },
          ],
        }),
      );
      expect(failure.message).toContain("each expected result id is used once");
      expect((yield* (yield* GoalStates).get(id)).goal).toBeNull();
    }),
  );

  it.effect("rejects a Plan with invalid dependencies without saving it", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const failure = yield* Effect.flip(
        goalStates.writePlan(id, {
          ...plan,
          goalTasks: plan.goalTasks.map((goalTask) => ({ ...goalTask, dependsOn: ["missing"] })),
        }),
      );
      expect(failure).toMatchObject({
        issues: [
          PlanDependencyIssue.cases.UnknownDependency.make({
            goalTaskId: "store",
            dependsOn: "missing",
          }),
        ],
      });
      expect((yield* goalStates.get(id)).plan).toBeNull();
    }),
  );

  it.effect("refuses Plan Goal tasks that name expected results the Goal does not have", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const writePlan = yield* goalPhaseTool(id, "planning", "write_plan");
      const [store] = plan.goalTasks;
      expect(
        yield* writePlan({ ...plan, goalTasks: [{ ...store, expectedResults: ["O1", "O9"] }] }),
      ).toEqual({
        error: "plan_expected_results_rejected",
        issues: ["Goal task store names expected result O9, which the current Goal does not have"],
      });
      expect((yield* goalStates.get(id)).plan).toBeNull();

      yield* goalStates.writePlan(id, plan);
      const runId = yield* startRun(id);
      const added = { ...store, id: "expose", expectedResults: ["O2"] };
      const refused = yield* Effect.flip(
        goalStates.editPlan(
          id,
          { planVersion: 1, edits: [{ action: "add", goalTask: added }] },
          BoardAuthor.cases.Run.make({ runId }),
        ),
      );
      expect(refused).toMatchObject({
        _tag: "PlanExpectedResultsRejected",
        unknown: [{ goalTaskId: "expose", expectedResultId: "O2" }],
      });
      yield* goalStates.editPlan(
        id,
        {
          planVersion: 1,
          edits: [{ action: "add", goalTask: { ...added, expectedResults: ["O1"] } }],
        },
        BoardAuthor.cases.Run.make({ runId }),
      );

      // Once the Goal drops O1, its Goal tasks still take edits that do not name expected results.
      yield* goalStates.writeGoal(id, {
        ...goal,
        expectedResults: [{ id: "O2", text: "Replaced" }],
      });
      const edited = yield* goalStates.editPlan(
        id,
        {
          planVersion: 2,
          edits: [{ action: "edit", goalTaskId: "expose", patch: { title: "Show" } }],
        },
        BoardAuthor.cases.Run.make({ runId }),
      );
      expect(edited.plan?.goalTasks[1]).toMatchObject({
        id: "expose",
        title: "Show",
        expectedResults: ["O1"],
      });
    }),
  );

  it.effect("reads Goal tasks saved before Goal tasks named expected results as serving none", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const saved = yield* storedState(yield* goalStates.writePlan(id, plan));
      yield* storeGoalState(
        id,
        yield* stateJson({
          ...saved,
          plan: {
            ...saved.plan,
            goalTasks: saved.plan?.goalTasks.map((goalTask) =>
              Struct.omit(goalTask, ["expectedResults"]),
            ),
          },
        }),
      );
      expect((yield* goalStates.get(id)).plan?.goalTasks[0]?.expectedResults).toEqual([]);
    }),
  );

  it.effect("refuses to run until a Plan is ready", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const result = yield* Effect.result((yield* GoalStates).move(id, "run"));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({ reason: "plan_not_ready" });
    }),
  );

  it.effect("returns a running Plan to planning when the Plan is revised", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      yield* executing(id);
      const state = yield* (yield* GoalStates).writePlan(id, {
        ...plan,
        summary: "Revised execution scope",
      });
      expect(state.phase).toBe("planning");
      expect(state.plan).toMatchObject({
        version: 2,
        status: "ready",
        summary: "Revised execution scope",
        goalTasks: [{ status: "ready", evidence: [] }],
      });
      expect(state.history.slice(-2)).toMatchObject([
        { kind: "plan_replanned", detail: "plan v2 (ready)" },
        { kind: "phase_changed", detail: "running -> planning (plan revised)" },
      ]);
      expect(state.history.at(-1)?.sequence).toBe(state.history.at(-2)!.sequence + 1);
    }),
  );

  it.effect("keeps the progress of Goal tasks a replan leaves unchanged", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* executing(id);
      yield* finishGoalTask(id, "store");
      const [store] = plan.goalTasks;
      const expose = {
        ...store,
        id: "expose",
        title: "Expose artifacts",
        dependsOn: ["store"],
      };
      const kept = yield* goalStates.writePlan(id, { ...plan, goalTasks: [store, expose] });
      expect(kept.plan?.goalTasks).toMatchObject([
        { id: "store", status: "done" },
        { id: "expose", status: "ready" },
      ]);
      // Which expected results a Goal task serves is not its work: naming one keeps the Goal task's progress.
      const tagged = yield* goalStates.writePlan(id, {
        ...plan,
        goalTasks: [{ ...store, expectedResults: ["O1"] }, expose],
      });
      expect(tagged.plan?.goalTasks).toMatchObject([
        { id: "store", expectedResults: ["O1"], status: "done" },
        { id: "expose", status: "ready" },
      ]);
      // A Goal task whose fields change starts over.
      const changed = yield* goalStates.writePlan(id, {
        ...plan,
        goalTasks: [{ ...store, description: "Persist elsewhere" }, expose],
      });
      expect(changed.plan?.goalTasks).toMatchObject([
        { id: "store", status: "ready" },
        { id: "expose", status: "backlog" },
      ]);
    }),
  );

  it.effect("edits some Goal tasks through edit_plan as one next version", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* executing(id);
      yield* finishGoalTask(id, "store");
      const editPlan = yield* goalPhaseTool(id, "running", "edit_plan");
      const goalTask = {
        title: "Expose artifacts",
        description: "Show the Plan on the page",
        dependsOn: ["store"],
        acceptanceCriteria: ["The page shows the Plan"],
        ruleRefs: [],
        expectedResults: [],
      };
      expect(
        yield* editPlan({
          planVersion: 1,
          summary: "Persist and expose artifacts",
          edits: [
            { action: "add", goalTask: { ...goalTask, id: "expose" } },
            {
              action: "add",
              goalTask: { ...goalTask, id: "docs", dependsOn: ["expose"] },
              index: 0,
            },
            { action: "edit", goalTaskId: "expose", patch: { title: "Expose the Plan" } },
            {
              action: "patch_items",
              goalTaskId: "expose",
              list: "acceptanceCriteria",
              add: ["Tests verify the exposed view"],
              remove: ["The page shows the Plan"],
            },
            { action: "move", goalTaskId: "docs", index: 2 },
          ],
        }),
      ).toMatchObject({
        phase: "running",
        plan: {
          version: 2,
          goalTasks: [
            { id: "store", status: "done" },
            { id: "expose", title: "Expose the Plan", status: "ready" },
            { id: "docs", status: "backlog" },
          ],
        },
      });
      expect((yield* goalStates.get(id)).plan).toMatchObject({
        version: 2,
        summary: "Persist and expose artifacts",
        goalTasks: [
          { id: "store" },
          { id: "expose", acceptanceCriteria: ["Tests verify the exposed view"] },
          { id: "docs" },
        ],
      });
      // A refused edit saves none of the call's edits.
      expect(
        yield* editPlan({
          planVersion: 2,
          edits: [
            { action: "remove", goalTaskId: "docs" },
            { action: "edit", goalTaskId: "store", patch: { title: "Changed" } },
          ],
        }),
      ).toEqual({ error: "plan_edit_refused", reason: "goal_task_finished" });
      expect(
        yield* editPlan({ planVersion: 1, edits: [{ action: "remove", goalTaskId: "docs" }] }),
      ).toEqual({ error: "plan_edit_refused", reason: "plan_version_conflict" });
      expect((yield* goalStates.get(id)).plan).toMatchObject({
        version: 2,
        goalTasks: [{ id: "store" }, { id: "expose" }, { id: "docs" }],
      });
    }),
  );

  it.effect("edits parts of the Goal through edit_goal as one next version", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.move(id, "goal");
      yield* goalStates.writeGoal(id, goal);
      const editGoal = yield* goalPhaseTool(id, "planning", "edit_goal");
      expect(
        yield* editGoal({
          goalVersion: 1,
          edits: [
            {
              action: "add_expected_result",
              expectedResult: { id: "O2", text: "The page shows the Plan" },
            },
            {
              action: "edit_item",
              list: "constraints",
              text: "Keep prompts thin",
              newText: "No prompt over 2KB",
            },
            { action: "remove_item", list: "nonGoals", text: "Automatic execution" },
            {
              action: "add_question",
              question: { id: "q1", question: "Which page?", blocking: false },
            },
            { action: "edit_question", questionId: "q1", blocking: true },
          ],
        }),
      ).toMatchObject({ phase: "planning", goal: { version: 2, status: "active" } });
      expect((yield* goalStates.get(id)).goal).toMatchObject({
        version: 2,
        statement: goal.statement,
        expectedResults: [goal.expectedResults[0], { id: "O2", text: "The page shows the Plan" }],
        constraints: ["No prompt over 2KB"],
        nonGoals: [],
        assumptions: goal.assumptions,
        openQuestions: [{ id: "q1", question: "Which page?", blocking: true }],
      });
      // A refused edit saves none of the call's edits and names its position.
      expect(
        yield* editGoal({
          goalVersion: 2,
          edits: [
            { action: "set_statement", statement: "Changed" },
            { action: "remove_expected_result", expectedResultId: "O9" },
          ],
        }),
      ).toEqual({ error: "goal_edit_refused", reason: "expected_result_missing", edit: 1 });
      expect(
        yield* editGoal({ goalVersion: 1, edits: [{ action: "set_status", status: "draft" }] }),
      ).toEqual({ error: "goal_edit_refused", reason: "goal_version_conflict", edit: null });
      expect((yield* goalStates.get(id)).goal).toMatchObject({
        version: 2,
        statement: goal.statement,
      });
    }),
  );

  it.effect("keeps an older Plan visibly tied to its Goal version", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan);
      const state = yield* goalStates.writeGoal(id, { ...goal, statement: "Changed goal" });
      expect(state.goal?.version).toBe(2);
      expect(state.plan?.goalVersion).toBe(1);
      const execute = yield* Effect.result(goalStates.move(id, "run"));
      expect(Result.isFailure(execute)).toBe(true);
      if (Result.isFailure(execute))
        expect(execute.failure).toMatchObject({ reason: "plan_outdated" });
    }),
  );

  it.effect("does not lose versions under concurrent updates", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const count = 24;
      yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index + 1),
        (n) => goalStates.writeGoal(id, { ...goal, statement: `Concurrent goal ${n}` }),
        { concurrency: "unbounded" },
      );
      const state = yield* goalStates.get(id);
      expect(state.goal?.version).toBe(count);
      const goalEvents = state.history.filter((event) => event.kind === "goal_updated");
      expect(goalEvents.map((event) => event.sequence)).toEqual(
        Array.from({ length: count }, (_, index) => index + 1),
      );
    }),
  );

  it.effect("finishes a GoalStates call made inside an open transaction", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const sql = yield* SqlClient.SqlClient;
      const opened = yield* Deferred.make<void>();
      // Another caller for the same session, waiting for the one connection.
      const other = yield* opened.pipe(
        Deferred.await,
        Effect.andThen(goalStates.writeGoal(id, goal)),
        Effect.forkChild,
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Deferred.succeed(opened, undefined);
            yield* Effect.sleep("50 millis");
            yield* goalStates.writeGoal(id, goal);
          }),
        )
        .pipe(Effect.timeout("2 seconds"));
      yield* Fiber.join(other);
      expect((yield* goalStates.get(id)).goal?.version).toBe(2);
    }),
  );

  it.effect("records immutable full-state revisions and keeps one Goal identity", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const revisions = () =>
        sqlAll(
          `SELECT r.*, ${revisionStateSql("r")} AS state_json FROM goal_state_revisions r
           WHERE r.session_id = ? ORDER BY r.id`,
          id,
        );
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan);
      const original = yield* revisions();
      expect(original).toHaveLength(2);
      const goalId = original[0]?.goal_instance_id;
      expect(goalId).toEqual(expect.any(String));
      const previous = String(original[1]?.state_json);
      yield* goalStates.transitionGoalTask(
        id,
        { goalTaskId: "store", from: "ready", to: "in_progress" },
        plannerRun,
      );
      // A method-only Plan revision and a Goal revision both keep the Goal identity.
      yield* goalStates.writePlan(id, { ...plan, summary: "Another method" });
      yield* goalStates.writeGoal(id, {
        ...goal,
        expectedResults: [{ id: "O1", text: "New expected result" }],
      });
      yield* goalStates.writePlan(id, { ...plan, summary: "New method" });
      const rows = yield* revisions();
      expect(rows.map((row) => [row.goal_version, row.plan_version])).toEqual([
        [1, null],
        [1, 1],
        [1, 1],
        [1, 2],
        [2, 2],
        [2, 3],
      ]);
      expect(rows.every((row) => row.goal_instance_id === goalId)).toBe(true);
      expect(rows[1]?.state_json).toBe(previous);
      const decode = Schema.decodeEffect(Schema.fromJsonString(RevisionState));
      const latest = yield* decode(String(rows.at(-1)?.state_json));
      expect(latest.goal).toMatchObject({
        version: 2,
        expectedResults: [{ id: "O1", text: "New expected result" }],
        evidence: [],
      });
      expect(latest.plan).toMatchObject({ version: 3, goalVersion: 2 });
      const rewrite = yield* Effect.flip(
        sqlRun("UPDATE goal_state_revisions SET phase = 'plan' WHERE id = ?", rows[0].id),
      );
      expect(String(rewrite.reason.cause)).toContain("Goal state revisions are immutable");
      const reworded = yield* Effect.flip(
        sqlRun("UPDATE goal_history_events SET detail = '' WHERE session_id = ?", id),
      );
      expect(String(reworded.reason.cause)).toContain("goal history events are immutable");
    }),
  );

  it.effect("records pause, resume and stop as durable Goal lifecycle events", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.move(id, "goal");
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.controlGoal(id, "pause");
      const resumed = yield* goalStates.controlGoal(id, "resume");
      expect(resumed.goal?.status).toBe("active");
      yield* goalStates.controlGoal(id, "pause");
      yield* goalStates.controlGoal(id, "resume");
      const stopped = yield* goalStates.controlGoal(id, "stop");
      expect(stopped.goal?.status).toBe("failed");
      expect(stopped.history.slice(-5).map((event) => event.kind)).toEqual([
        "goal_paused",
        "goal_resumed",
        "goal_paused",
        "goal_resumed",
        "goal_stopped",
      ]);
    }),
  );

  it.effect("reconciles a running phase whose Plan no longer runs back to planning", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const current = yield* storedState(yield* executing(id));
      yield* storeGoalState(
        id,
        yield* stateJson({ ...current, plan: { ...current.plan, status: "ready" } }),
      );
      const state = yield* goalStates.reconcile(id);
      expect(state.phase).toBe("planning");
      expect(state.history.at(-1)?.detail).toBe("running -> planning (state reconciled)");
    }),
  );

  it.effect("reads a phase an older version saved as today's phase", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const current = yield* storedState(yield* executing(id));
      const stored = (phase: string) =>
        stateJson({ ...current, phase }).pipe(
          Effect.andThen((json) => storeGoalState(id, json)),
          Effect.andThen(goalStates.get(id)),
          Effect.map((state) => state.phase),
        );
      expect(yield* stored("goal")).toBe("planning");
      expect(yield* stored("plan")).toBe("planning");
      expect(yield* stored("shaping")).toBe("planning");
      expect(yield* stored("execute")).toBe("running");
      expect(yield* stored("verify")).toBe("running");
    }),
  );
});

testAgent()("GoalTools live refresh", (it) => {
  it.effect(
    "a running Plan synchronizes authorized Goal changes without running the stale Plan",
    () =>
      Effect.gen(function* () {
        const id = yield* freshSession;
        const goalStates = yield* GoalStates;
        yield* executing(id);
        const before = yield* goalStates.get(id);
        expect(before.phase).toBe("running");
        const identity = yield* goalStates.goalInstanceId(id);
        const writeGoal = yield* goalPhaseTool(id, "running", "write_goal");
        expect(yield* writeGoal({ ...goal, nonGoals: [] })).toMatchObject({
          phase: "planning",
          goal: { version: 2 },
          goalInstanceId: identity,
        });
        const revised = yield* goalStates.get(id);
        expect(revised.goal?.nonGoals).toEqual([]);
        expect(revised.plan).toEqual(before.plan);
        expect(revised.goal?.verification.status).toBe("not_run");
        expect(revised.history.at(-1)).toMatchObject({
          kind: "phase_changed",
          detail: "running -> planning (goal revised)",
        });
        yield* goalStates.writePlan(id, plan);
        expect((yield* goalStates.get(id)).plan?.goalVersion).toBe(2);
        expect((yield* goalStates.move(id, "run")).phase).toBe("running");
      }),
  );

  it.effect.each(["write_goal", "write_plan"])(
    "%s publishes run-state after persisting the artifact",
    (name) =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const id = yield* freshSession;
        const goalStates = yield* GoalStates;
        yield* executing(id);
        const events = yield* ChangeEvents;
        const beforeRevision = yield* events.revision;
        const persistedAtPublish: GoalState[] = [];
        const published: Array<Effect.Success<ReturnType<typeof publishSession>>> = [];
        const publishSession = events.publishSession;
        const publish = vi.spyOn(events, "publishSession").mockImplementation((sessionId, topic) =>
          goalStates.get(sessionId).pipe(
            Effect.orDie,
            Effect.tap((state) => Effect.sync(() => persistedAtPublish.push(state))),
            Effect.andThen(publishSession(sessionId, topic)),
            Effect.tap((event) => Effect.sync(() => published.push(event))),
          ),
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => publish.mockRestore()));
        let toolPhase: "planning" | "running" = "running";
        if (name === "write_goal") toolPhase = "planning";
        const tool = yield* goalPhaseTool(id, toolPhase, name);
        const input =
          name === "write_goal"
            ? { ...goal, statement: "Revised goal" }
            : { ...plan, summary: "Revised plan" };
        const result = yield* tool(input);
        const state = yield* goalStates.get(id);
        expect(publish).toHaveBeenCalledExactlyOnceWith(id, "run-state");
        expect(published).toEqual([
          {
            scope: "session",
            projectId: project.id,
            sessionId: id,
            topic: "run-state",
            revision: beforeRevision + 1,
          },
        ]);
        expect(persistedAtPublish).toEqual([state]);
        expect(result).toMatchObject({ phase: state.phase });
        expect(state.goal?.version).toBe(name === "write_goal" ? 2 : 1);
        expect(state.plan?.version).toBe(name === "write_plan" ? 2 : 1);
        if (name === "write_goal") expect(state.goal?.statement).toBe("Revised goal");
        if (name === "write_plan") expect(state.plan?.summary).toBe("Revised plan");
      }),
  );
});

testAgent()("server workflow action policy", (it) => {
  it.effect(
    "advertised decisions match serialized persisted mutations across lifecycle states",
    () =>
      Effect.gen(function* () {
        const id = yield* freshSession;
        const goalStates = yield* GoalStates;
        yield* goalStates.writeGoal(id, goal);
        const state = yield* goalStates.writePlan(id, plan);
        const states: GoalState[] = [
          { ...state, goal: null, plan: null },
          { ...state, plan: null },
          ...(["draft", "active", "paused", "completed", "failed"] as const).map((status) => ({
            ...state,
            goal: { ...state.goal!, status },
          })),
          ...(["draft", "ready", "executing", "completed", "blocked"] as const).map((status) => ({
            ...state,
            plan: { ...state.plan!, status },
          })),
          { ...state, goal: { ...state.goal!, version: 2 } },
          { ...state, phase: "planning", plan: { ...state.plan!, status: "executing" } },
          { ...state, phase: "running", plan: { ...state.plan!, status: "executing" } },
        ];
        // The history goes on from the stored one, as a saved state's does.
        const reset = (current: GoalState) =>
          Effect.flatMap(goalStates.get(id), ({ history }) => {
            const stored = { ...current, history };
            return storedState(stored).pipe(
              Effect.flatMap(stateJson),
              Effect.flatMap((json) => storeGoalState(id, json)),
              Effect.as(stored),
            );
          });
        // Each advertised decision must match what the server does with the same persisted state.
        const matches = Effect.fnUntraced(function* <A, E>(
          current: GoalState,
          decision: ReturnType<typeof goalActions>["moves"]["chat"],
          attempt: Effect.Effect<A, E>,
        ) {
          const stored = yield* reset(current);
          const result = yield* Effect.result(attempt);
          expect(Result.isSuccess(result)).toBe(decision.allowed);
          if (!decision.allowed && Result.isFailure(result))
            expect(result.failure).toMatchObject({ reason: decision.reason });
          if (!decision.allowed) expect(yield* goalStates.get(id)).toEqual(stored);
        });
        yield* Effect.forEach(
          states,
          Effect.fnUntraced(function* (current) {
            const advertised = goalActions(current);
            yield* Effect.forEach(
              ["chat", "goal", "run"] as const,
              (move) => matches(current, advertised.moves[move], goalStates.move(id, move)),
              { discard: true, concurrency: 1 },
            );
            yield* Effect.forEach(
              ["pause", "resume", "stop"] as const,
              (action) =>
                matches(current, advertised.controls[action], goalStates.controlGoal(id, action)),
              { discard: true, concurrency: 1 },
            );
          }),
          { discard: true, concurrency: 1 },
        );
      }),
  );

  it.effect("keeps Plan + executing resumable without resetting progress", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* executing(id);
      const state = yield* goalStates.move(id, "goal");
      expect(goalActions(state).moves.run).toEqual({ allowed: true, intent: "continue" });
      expect((yield* goalStates.move(id, "run")).plan).toEqual(state.plan);
    }),
  );

  it.effect("running denies navigation and resume but preserves pause/stop cancellation", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const state = yield* goalStates.writePlan(id, plan);
      const actions = goalActions(state, { running: true });
      Object.values(actions.moves).forEach((decision) =>
        expect(decision).toEqual({ allowed: false, reason: "run_in_progress" }),
      );
      expect(actions.controls.resume).toEqual({ allowed: false, reason: "run_in_progress" });
      expect(actions.controls.pause.allowed).toBe(true);
      expect(actions.controls.stop.allowed).toBe(true);
      expect(evaluateGoalAction(state, GoalActionRequest.move({ move: "run" }), {}).allowed).toBe(
        true,
      );
    }),
  );

  it.effect("GET exposes the same policy", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      const agent = yield* AgentChat;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan);
      const snapshot = yield* agent.status(id);
      expect(snapshot.actions).toEqual(
        goalActions(snapshot.goalState, { running: snapshot.running !== null }),
      );
      const { approval } = yield* (yield* Boards).view(id);
      expect(yield* Effect.flip(agent.moveGoalPhase(id, "run"))).toMatchObject({
        error: "plan_outdated",
      });
      const changed = yield* Effect.result(agent.moveGoalPhase(id, "run", undefined, approval));
      expect(Result.isSuccess(changed)).toBe(snapshot.actions.moves.run.allowed);
    }),
  );
});

// A failing snapshot trigger stays on this database, so the test owns its agent.
testAgent()("GoalStates snapshot failure", (it) => {
  it.effect("rolls back a new Goal identity and current state if its evidence snapshot fails", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      yield* sqlExec(`
        CREATE TRIGGER reject_workflow_revision BEFORE INSERT ON goal_state_revisions
        BEGIN SELECT RAISE(ABORT, 'snapshot unavailable'); END;
      `);
      const failure = yield* Effect.flip((yield* GoalStates).writeGoal(id, goal));
      expect(failure).toBeInstanceOf(GoalStateStorageError);
      expect(failure).toMatchObject({ cause: expect.any(SqlError.SqlError) });
      expect(yield* sqlAll("SELECT * FROM goal_identities WHERE session_id = ?", id)).toEqual([]);
      expect(yield* sqlAll("SELECT * FROM session_goal_states WHERE session_id = ?", id)).toEqual(
        [],
      );
    }),
  );
});

const RevisionState = Schema.Struct({
  goal: Schema.Struct({
    version: Schema.Finite,
    expectedResults: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
    evidence: Schema.Array(Schema.String),
  }),
  plan: Schema.Struct({ version: Schema.Finite, goalVersion: Schema.Finite }),
});
