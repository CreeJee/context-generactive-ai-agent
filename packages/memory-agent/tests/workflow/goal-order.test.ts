import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { BoardActions } from "../../src/goal-board/board-actions.ts";
import { GoalOrder } from "../../src/goal-board/goal-order.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Boards } from "../../src/workflow/board.ts";
import { BoardIntent } from "../../src/workflow/board-edit.ts";
import { BoardAuthor } from "../../src/workflow/goal-task.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Goals are ordered in the project" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const goalTask = (id: string) => ({
  id,
  title: `Goal task ${id}`,
  description: id,
  dependsOn: [],
  acceptanceCriteria: [`${id} done`],
  ruleRefs: [],
  expectedResults: [],
});

const plan = (ids: readonly string[]) => ({
  summary: "Board",
  goalTasks: ids.map(goalTask),
  risks: [],
  openQuestions: [],
  status: "ready" as const,
});

const plannerRun = BoardAuthor.cases.Run.make({ runId: "run-1" });
const user = BoardAuthor.cases.User.make({});

testAgent()("priority tree of a project's Goals", (it) => {
  it.effect("orders Goals as a person places them, and the boards show each Goal's place", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const boards = yield* Boards;
      const order = yield* GoalOrder;
      const sessions = yield* Sessions;
      const actions = yield* BoardActions;
      const first = yield* freshSession;
      const second = yield* freshSession;
      const projectId = (yield* sessions.get(first)).projectId;
      yield* workflows.writeGoal(first, goal);
      yield* workflows.writePlan(first, plan(["a", "b"]), plannerRun);
      yield* workflows.writeGoal(second, goal);
      yield* workflows.writePlan(second, plan(["x"]), plannerRun);
      const ranks = Effect.map(boards.list(projectId), (rows) =>
        Object.fromEntries(rows.map((row) => [row.sessionId, row.rank])),
      );

      // Nobody placed anything: both Goals are listed (made in the same instant, in either order).
      expect([...(yield* order.goals(projectId))].toSorted()).toEqual([first, second].toSorted());

      // A person puts one on top; the order survives its own reread and the boards show it.
      expect(yield* order.moveGoal(projectId, second, first)).toEqual([second, first]);
      expect(yield* order.goals(projectId)).toEqual([second, first]);
      expect(yield* ranks).toEqual({ [first]: 1, [second]: 0 });
      expect(yield* order.moveGoal(projectId, second, null)).toEqual([first, second]);
      expect(yield* ranks).toEqual({ [first]: 0, [second]: 1 });

      // Goal tasks are ordered inside their own Plan only: another Plan's Goal task is no place.
      const refused = yield* actions
        .applyIntent(first, BoardIntent.cases.Reorder.make({ goalTaskId: "a", at: "x" }), user)
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ _tag: "BoardActionRefused", reason: "goal_task_missing" });
    }),
  );
});
