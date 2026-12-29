import { Effect, Schema } from "effect";
import { expect } from "vite-plus/test";
import { Boards } from "../../src/workflow/board.ts";
import { migrateBoardChanges } from "../../src/workflow/board-changes-migration.ts";
import {
  BoardEdit,
  BoardEditRefused,
  BoardEditResult,
  UserChange,
} from "../../src/workflow/board-edit.ts";
import { BoardAuthor, type GoalTaskStatus } from "../../src/workflow/goal-task.ts";
import {
  PlanDependenciesRejected,
  PlanDependencyIssue,
} from "../../src/workflow/goal-task-dependencies.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { freshSession, testAgent, TestEnv } from "../support/test-env.ts";
import { storedWorkflowState, storeWorkflowState } from "../support/workflow-state.ts";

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
        ledger: [],
      });
      yield* storeWorkflowState(id, legacy);

      const view = yield* (yield* Boards).view(id);
      expect(view.goalTasks.map(({ goalTask }) => [goalTask.id, goalTask.status])).toEqual([
        ["a", "ready"],
        ["b", "backlog"],
        ["c", "done"],
        ["d", "ready"],
        ["e", "in_progress"],
        ["f", "blocked"],
      ]);
      expect(yield* storedWorkflowState(id)).toBe(legacy);
      expect(
        yield* sqlGet(
          "SELECT count(*) AS n FROM workflow_state_revisions WHERE session_id = ?",
          id,
        ),
      ).toEqual({ n: 1 });
    }),
  );

  it.effect("records who changed the board on each revision", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(id, goal);
      yield* workflows.writePlan(id, plan, plannerRun);
      yield* workflows.editBoard(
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
             FROM workflow_state_revisions WHERE session_id = ? ORDER BY id`,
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
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(id, goal);
      yield* workflows.writePlan(id, plan, plannerRun);
      yield* workflows.editBoard(
        id,
        BoardEdit.cases.EditGoalTask.make({
          planVersion: 1,
          goalTaskId: "a",
          patch: { title: "First" },
        }),
        user,
      );
      yield* workflows.writePlan(id, { ...plan, goalTasks: [goalTask("a")] }, plannerRun);
      const boards = yield* Boards;
      const recorded = yield* boards.view(id);
      expect(recorded.history.map((revision) => revision.goalTaskIds)).toEqual([
        ["a", "b"],
        ["a"],
        ["a", "b"],
      ]);

      yield* sqlRun("DELETE FROM workflow_board_changes");
      // The step runs before the one that gives this column its present name.
      const renameColumn = (from: string, to: string) =>
        sqlRun(`ALTER TABLE workflow_board_changes RENAME COLUMN ${from} TO ${to}`);
      yield* renameColumn("goal_task_ids_json", "card_ids_json");
      yield* migrateBoardChanges();
      yield* renameColumn("card_ids_json", "goal_task_ids_json");
      expect(yield* boards.view(id)).toEqual(recorded);
    }),
  );

  it.effect("stores a user change to an executing Goal task as a request", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(id, goal);
      yield* workflows.writePlan(id, plan);
      yield* workflows.move(id, "run");
      const executing = yield* workflows.transitionGoalTask(
        id,
        { goalTaskId: "a", from: "ready", to: "in_progress" },
        plannerRun,
      );

      const edit = yield* workflows.editBoard(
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
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(id, goal);
      yield* workflows.writePlan(id, plan, plannerRun);
      const move = (goalTaskId: string, from: GoalTaskStatus, to: GoalTaskStatus) =>
        workflows.transitionGoalTask(id, { goalTaskId, from, to }, plannerRun);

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

      yield* workflows.transitionGoalTask(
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
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(id, goal);
      const before = yield* workflows.writePlan(id, plan);

      const unknown = yield* Effect.flip(
        workflows.editBoard(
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
        workflows.editBoard(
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
        workflows.editBoard(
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
      expect((yield* workflows.get(id)).plan).toEqual(before.plan);
    }),
  );

  it.effect("closes a Plan without completing it and takes it off the project's boards", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;

      // A person closes an executing Plan: done Goal tasks stay, the rest are blocked and released.
      const executing = yield* freshSession;
      yield* workflows.writeGoal(executing, goal);
      yield* workflows.writePlan(executing, plan, plannerRun);
      yield* workflows.move(executing, "run");
      yield* Effect.forEach(
        [
          ["ready", "in_progress"],
          ["in_progress", "verify"],
          ["verify", "done"],
        ] as const,
        ([from, to]) =>
          workflows.transitionGoalTask(executing, { goalTaskId: "a", from, to }, plannerRun),
        { discard: true, concurrency: 1 },
      );
      yield* workflows.setGoalTaskSuspended(executing, { goalTaskId: "b", suspended: true }, user);
      const closed = yield* workflows.editBoard(
        executing,
        BoardEdit.cases.ClosePlan.make({ planVersion: 1 }),
        user,
      );
      expect(BoardEditResult.$is("Applied")(closed)).toBe(true);
      const state = yield* workflows.get(executing);
      expect(state.phase).toBe("planning");
      expect(state.plan).toMatchObject({ status: "closed", version: 1 });
      expect(
        state.plan?.goalTasks.map((goalTask) => [goalTask.id, goalTask.status, goalTask.suspended]),
      ).toEqual([
        ["a", "done", undefined],
        ["b", "blocked", undefined],
      ]);
      expect(state.ledger.slice(-2).map((event) => event.kind)).toEqual([
        "plan_closed",
        "phase_changed",
      ]);

      // The model closes a Plan still being prepared, giving its reason.
      const ready = yield* freshSession;
      yield* workflows.writeGoal(ready, goal);
      yield* workflows.writePlan(ready, plan, plannerRun);
      const byModel = yield* workflows.closePlan(ready, "done in another conversation", plannerRun);
      expect(byModel.plan?.status).toBe("closed");
      expect(byModel.ledger.at(-1)).toMatchObject({
        kind: "plan_closed",
        detail: "plan v1 closed: done in another conversation",
      });

      const boards = yield* (yield* Boards).list((yield* TestEnv).project.id);
      const ids = boards.map((board) => board.sessionId);
      expect(ids).not.toContain(executing);
      expect(ids).not.toContain(ready);
      const refused = [
        yield* Effect.flip(
          workflows.editBoard(executing, BoardEdit.cases.ClosePlan.make({ planVersion: 1 }), user),
        ),
        yield* Effect.flip(workflows.closePlan(ready, "again")),
      ];
      expect(refused).toEqual([
        BoardEditRefused.make({ reason: "plan_closed" }),
        BoardEditRefused.make({ reason: "plan_closed" }),
      ]);

      // A closed Plan can still be replanned.
      const replanned = yield* workflows.writePlan(ready, plan, plannerRun);
      expect(replanned.plan).toMatchObject({ status: "ready", version: 2 });
    }),
  );

  it.effect("lists the project's boards: unarchived conversations with a Plan", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const withPlan = yield* freshSession;
      yield* workflows.writeGoal(withPlan, goal);
      yield* workflows.writePlan(withPlan, plan, plannerRun);
      yield* workflows.transitionGoalTask(
        withPlan,
        { goalTaskId: "a", from: "ready", to: "in_progress" },
        plannerRun,
      );
      const withoutPlan = yield* freshSession;
      yield* workflows.writeGoal(withoutPlan, goal);
      const archived = yield* freshSession;
      yield* workflows.writeGoal(archived, goal);
      yield* workflows.writePlan(archived, plan, plannerRun);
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
