import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { Boards } from "../../src/goals/board.ts";
import { migrateBoardChanges } from "../../src/goals/board-changes-migration.ts";
import {
  BoardEdit,
  BoardEditRefused,
  BoardEditResult,
  UserChange,
} from "../../src/goals/board-edit-rules.ts";
import { BoardAuthor, type GoalTaskStatus } from "../../src/goals/goal-task.ts";
import {
  PlanDependenciesRejected,
  PlanDependencyIssue,
} from "../../src/goals/goal-task-dependencies.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { freshSession, testAgent, TestEnv } from "../support/test-env.ts";
import { storedGoalState, storeGoalState } from "../support/goal-state.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Goal tasks can be edited" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const goalTask = (id: string, dependsOn: readonly string[] = []) => ({
  id,
  title: `Goal task ${id}`,
  description: id,
  dependsOn,
  acceptanceCriteria: [],
  ruleRefs: [],
  expectedResults: [],
});

const plan = {
  summary: "Board",
  goalTasks: [goalTask("a"), goalTask("b", ["a"])],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

const plannerRun = BoardAuthor.cases.Run.make({ runId: "run-1" });
const user = BoardAuthor.cases.User.make({});

testAgent()("Goal board", (it) => {
  it.effect("reads Plans saved before Goal boards without rewriting them", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const legacy = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        phase: "execute",
        goal: { ...goal, version: 1, updatedAt: "2026-01-01T00:00:00.000Z" },
        plan: {
          version: 1,
          goalVersion: 1,
          summary: "Legacy",
          goalTasks: [
            { ...goalTask("a"), status: "pending" },
            { ...goalTask("b", ["a"]), status: "pending" },
            { ...goalTask("c"), status: "completed", evidence: ["done"] },
            { ...goalTask("d", ["c"]), status: "pending" },
            { ...goalTask("e"), status: "in_progress" },
            { ...goalTask("f"), status: "blocked" },
          ],
          risks: [],
          openQuestions: [],
          status: "executing",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        history: [],
      });
      yield* storeGoalState(id, legacy);

      const view = yield* (yield* Boards).view(id);
      expect(view.goalTasks.map(({ goalTask }) => [goalTask.id, goalTask.status])).toEqual([
        ["a", "ready"],
        ["b", "backlog"],
        ["c", "done"],
        ["d", "ready"],
        ["e", "in_progress"],
        ["f", "blocked"],
      ]);
      expect(yield* storedGoalState(id)).toBe(legacy);
      expect(
        yield* sqlGet("SELECT count(*) AS n FROM goal_state_revisions WHERE session_id = ?", id),
      ).toEqual({ n: 1 });
    }),
  );

  it.effect("records who changed the board on each revision", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan, plannerRun);
      yield* goalStates.editBoard(
        id,
        BoardEdit.cases.EditGoalTask.make({
          planVersion: 1,
          goalTaskId: "b",
          patch: { title: "Renamed", risk: "high" },
        }),
        user,
      );

      expect(
        yield* sqlAll(
          `SELECT json_extract(author_json, '$.type') AS tag, json_extract(author_json, '$.runId') AS run
             FROM goal_state_revisions WHERE session_id = ? ORDER BY id`,
          id,
        ),
      ).toEqual([
        { tag: null, run: null },
        { tag: "Run", run: "run-1" },
        { tag: "User", run: null },
      ]);
      const view = yield* (yield* Boards).view(id);
      // Goal tasks name expected results by id; the board carries the Goal's text for them, and where
      // each stands: no Goal task here serves O1 yet.
      expect(view.expectedResults).toEqual(
        goal.expectedResults.map((expectedResult) => ({
          ...expectedResult,
          status: { _tag: "Unplanned" },
        })),
      );
      expect(view.history.map((revision) => [revision.author, revision.goalTaskIds])).toEqual([
        [user, ["b"]],
        [plannerRun, ["a", "b"]],
      ]);
      expect(
        view.goalTasks.map(({ goalTask, lastChange }) => [goalTask.title, lastChange?.author]),
      ).toEqual([
        ["Goal task a", plannerRun],
        ["Renamed", user],
      ]);
    }),
  );

  it.effect("works out the board changes of revisions stored before they were recorded", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan, plannerRun);
      yield* goalStates.editBoard(
        id,
        BoardEdit.cases.EditGoalTask.make({
          planVersion: 1,
          goalTaskId: "a",
          patch: { title: "First" },
        }),
        user,
      );
      yield* goalStates.writePlan(id, { ...plan, goalTasks: [goalTask("a")] }, plannerRun);
      const boards = yield* Boards;
      const recorded = yield* boards.view(id);
      expect(recorded.history.map((revision) => revision.goalTaskIds)).toEqual([
        ["a", "b"],
        ["a"],
        ["a", "b"],
      ]);

      yield* sqlRun("DELETE FROM goal_board_changes");
      // The step runs before the one that gives these tables and this column their present names.
      const alter = (statement: string) => sqlRun(`ALTER TABLE ${statement}`);
      yield* alter("goal_board_changes RENAME COLUMN goal_task_ids_json TO card_ids_json");
      yield* alter("goal_board_changes RENAME TO workflow_board_changes");
      yield* alter("goal_state_revisions RENAME TO workflow_state_revisions");
      yield* migrateBoardChanges();
      yield* alter("workflow_state_revisions RENAME TO goal_state_revisions");
      yield* alter("workflow_board_changes RENAME TO goal_board_changes");
      yield* alter("goal_board_changes RENAME COLUMN card_ids_json TO goal_task_ids_json");
      expect(yield* boards.view(id)).toEqual(recorded);
    }),
  );

  it.effect("stores a user change to an executing Goal task as a request", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan);
      yield* goalStates.move(id, "run");
      const executing = yield* goalStates.transitionGoalTask(
        id,
        { goalTaskId: "a", from: "ready", to: "in_progress" },
        plannerRun,
      );

      const edit = yield* goalStates.editBoard(
        id,
        BoardEdit.cases.EditGoalTask.make({
          planVersion: 1,
          goalTaskId: "a",
          patch: { title: "Changed" },
        }),
        user,
      );
      expect(BoardEditResult.$is("Requested")(edit)).toBe(true);
      const view = yield* (yield* Boards).view(id);
      expect(view.plan?.version).toBe(1);
      expect(view.goalTasks[0]?.goalTask).toEqual(executing.plan?.goalTasks[0]);
      expect(view.pendingChanges).toMatchObject([
        {
          goalTaskId: "a",
          status: "pending",
          change: UserChange.cases.Edit.make({ patch: { title: "Changed" } }),
        },
      ]);
    }),
  );

  it.effect("moves Goal task status with its author and refuses a stale or invalid move", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      yield* goalStates.writePlan(id, plan, plannerRun);
      const move = (goalTaskId: string, from: GoalTaskStatus, to: GoalTaskStatus) =>
        goalStates.transitionGoalTask(id, { goalTaskId, from, to }, plannerRun);

      yield* move("a", "ready", "in_progress");
      yield* move("a", "in_progress", "verify");
      const done = yield* move("a", "verify", "done");
      // b's dependency finished, so it is ready now; the Plan version is unchanged.
      expect(done.plan?.goalTasks.map((goalTask) => [goalTask.id, goalTask.status])).toEqual([
        ["a", "done"],
        ["b", "ready"],
      ]);
      expect(done.plan?.version).toBe(1);

      const refused = yield* Effect.forEach(
        [
          move("b", "backlog", "ready"),
          move("a", "done", "ready"),
          move("missing", "ready", "blocked"),
        ],
        Effect.flip,
        { concurrency: 1 },
      );
      expect(refused).toEqual(
        (
          ["goal_task_status_changed", "goal_task_transition_invalid", "goal_task_missing"] as const
        ).map((reason) => BoardEditRefused.make({ reason })),
      );

      yield* goalStates.transitionGoalTask(
        id,
        { goalTaskId: "b", from: "ready", to: "developer_decision" },
        user,
      );
      const view = yield* (yield* Boards).view(id);
      expect(
        view.goalTasks.map(({ goalTask, lastChange }) => [goalTask.status, lastChange?.author]),
      ).toEqual([
        ["done", plannerRun],
        ["developer_decision", user],
      ]);
    }),
  );

  it.effect("refuses board changes that break dependsOn without saving them", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const before = yield* goalStates.writePlan(id, plan);

      const unknown = yield* Effect.flip(
        goalStates.editBoard(
          id,
          BoardEdit.cases.EditGoalTask.make({
            planVersion: 1,
            goalTaskId: "a",
            patch: { dependsOn: ["missing"] },
          }),
          user,
        ),
      );
      const cycle = yield* Effect.flip(
        goalStates.editBoard(
          id,
          BoardEdit.cases.EditGoalTask.make({
            planVersion: 1,
            goalTaskId: "a",
            patch: { dependsOn: ["b"] },
          }),
          user,
        ),
      );
      const dependedOn = yield* Effect.flip(
        goalStates.editBoard(
          id,
          BoardEdit.cases.CancelGoalTask.make({ planVersion: 1, goalTaskId: "a" }),
          user,
        ),
      );
      const issue = PlanDependencyIssue.cases;
      expect([unknown, cycle, dependedOn]).toEqual([
        PlanDependenciesRejected.make({
          issues: [issue.UnknownDependency.make({ goalTaskId: "a", dependsOn: "missing" })],
        }),
        PlanDependenciesRejected.make({
          issues: [issue.DependencyCycle.make({ cycle: ["a", "b", "a"] })],
        }),
        PlanDependenciesRejected.make({
          issues: [issue.UnknownDependency.make({ goalTaskId: "b", dependsOn: "a" })],
        }),
      ]);
      expect((yield* goalStates.get(id)).plan).toEqual(before.plan);
    }),
  );

  it.effect("closes a Plan without completing it and takes it off the project's boards", () =>
    Effect.gen(function* () {
      const goalStates = yield* GoalStates;

      // A person closes an executing Plan: done Goal tasks stay, the rest are blocked and released.
      const executing = yield* freshSession;
      yield* goalStates.writeGoal(executing, goal);
      yield* goalStates.writePlan(executing, plan, plannerRun);
      yield* goalStates.move(executing, "run");
      yield* Effect.forEach(
        [
          ["ready", "in_progress"],
          ["in_progress", "verify"],
          ["verify", "done"],
        ] as const,
        ([from, to]) =>
          goalStates.transitionGoalTask(executing, { goalTaskId: "a", from, to }, plannerRun),
        { discard: true, concurrency: 1 },
      );
      yield* goalStates.setGoalTaskSuspended(executing, { goalTaskId: "b", suspended: true }, user);
      const closed = yield* goalStates.editBoard(
        executing,
        BoardEdit.cases.ClosePlan.make({ planVersion: 1 }),
        user,
      );
      expect(BoardEditResult.$is("Applied")(closed)).toBe(true);
      const state = yield* goalStates.get(executing);
      expect(state.phase).toBe("planning");
      expect(state.plan).toMatchObject({ status: "closed", version: 1 });
      expect(
        state.plan?.goalTasks.map((goalTask) => [goalTask.id, goalTask.status, goalTask.suspended]),
      ).toEqual([
        ["a", "done", undefined],
        ["b", "blocked", undefined],
      ]);
      expect(state.history.slice(-2).map((event) => event.kind)).toEqual([
        "plan_closed",
        "phase_changed",
      ]);

      // The model closes a Plan still being prepared, giving its reason.
      const ready = yield* freshSession;
      yield* goalStates.writeGoal(ready, goal);
      yield* goalStates.writePlan(ready, plan, plannerRun);
      const byModel = yield* goalStates.closePlan(
        ready,
        "done in another conversation",
        plannerRun,
      );
      expect(byModel.plan?.status).toBe("closed");
      expect(byModel.history.at(-1)).toMatchObject({
        kind: "plan_closed",
        detail: "plan v1 closed: done in another conversation",
      });

      const boards = yield* (yield* Boards).list((yield* TestEnv).project.id);
      const ids = boards.map((board) => board.sessionId);
      expect(ids).not.toContain(executing);
      expect(ids).not.toContain(ready);
      const refused = [
        yield* Effect.flip(
          goalStates.editBoard(executing, BoardEdit.cases.ClosePlan.make({ planVersion: 1 }), user),
        ),
        yield* Effect.flip(goalStates.closePlan(ready, "again")),
      ];
      expect(refused).toEqual([
        BoardEditRefused.make({ reason: "plan_closed" }),
        BoardEditRefused.make({ reason: "plan_closed" }),
      ]);

      // A closed Plan can still be replanned.
      const replanned = yield* goalStates.writePlan(ready, plan, plannerRun);
      expect(replanned.plan).toMatchObject({ status: "ready", version: 2 });
    }),
  );

  it.effect("lists the project's boards: unarchived conversations with a Plan", () =>
    Effect.gen(function* () {
      const goalStates = yield* GoalStates;
      const withPlan = yield* freshSession;
      yield* goalStates.writeGoal(withPlan, goal);
      yield* goalStates.writePlan(withPlan, plan, plannerRun);
      yield* goalStates.transitionGoalTask(
        withPlan,
        { goalTaskId: "a", from: "ready", to: "in_progress" },
        plannerRun,
      );
      const withoutPlan = yield* freshSession;
      yield* goalStates.writeGoal(withoutPlan, goal);
      const archived = yield* freshSession;
      yield* goalStates.writeGoal(archived, goal);
      yield* goalStates.writePlan(archived, plan, plannerRun);
      yield* sqlRun(
        "UPDATE sessions SET archived_at = ? WHERE id = ?",
        "2026-01-01T00:00:00.000Z",
        archived,
      );

      const boards = yield* (yield* Boards).list((yield* TestEnv).project.id);
      const ids = boards.map((board) => board.sessionId);
      expect(ids).toContain(withPlan);
      expect(ids).not.toContain(withoutPlan);
      expect(ids).not.toContain(archived);
      expect(boards.find((board) => board.sessionId === withPlan)).toMatchObject({
        plan: { version: 1, status: "ready", summary: "Board" },
        counts: { backlog: 1, ready: 0, in_progress: 1, verify: 0, done: 0, blocked: 0 },
        boardRunning: false,
      });
    }),
  );
});
