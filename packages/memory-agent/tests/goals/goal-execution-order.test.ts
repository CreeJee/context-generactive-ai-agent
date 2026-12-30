import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { BoardEdits } from "../../src/goal-board/board-edits.ts";
import { GoalExecutionOrder } from "../../src/goal-board/goal-execution-order.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Boards } from "../../src/goals/board.ts";
import { BoardIntent } from "../../src/goals/board-edit-rules.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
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
      const goalStates = yield* GoalStates;
      const boards = yield* Boards;
      const order = yield* GoalExecutionOrder;
      const sessions = yield* Sessions;
      const boardEdits = yield* BoardEdits;
      const first = yield* freshSession;
      const second = yield* freshSession;
      const projectId = (yield* sessions.get(first)).projectId;
      yield* goalStates.writeGoal(first, goal);
      yield* goalStates.writePlan(first, plan(["a", "b"]), plannerRun);
      yield* goalStates.writeGoal(second, goal);
      yield* goalStates.writePlan(second, plan(["x"]), plannerRun);
      const positions = Effect.map(boards.list(projectId), (rows) =>
        Object.fromEntries(rows.map((row) => [row.sessionId, row.position])),
      );

      // Nobody placed anything: both Goals are listed (made in the same instant, in either order).
      expect([...(yield* order.goals(projectId))].toSorted()).toEqual([first, second].toSorted());

      // A person puts one on top; the order survives its own reread and the boards show it.
      expect(yield* order.moveGoal(projectId, second, first)).toEqual([second, first]);
      expect(yield* order.goals(projectId)).toEqual([second, first]);
      expect(yield* positions).toEqual({ [first]: 1, [second]: 0 });
      expect(yield* order.moveGoal(projectId, second, null)).toEqual([first, second]);
      expect(yield* positions).toEqual({ [first]: 0, [second]: 1 });

      // Goal tasks are ordered inside their own Plan only: another Plan's Goal task is no place.
      const refused = yield* boardEdits
        .applyIntent(first, BoardIntent.cases.Reorder.make({ goalTaskId: "a", at: "x" }), user)
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ _tag: "BoardIntentRefused", reason: "goal_task_missing" });
    }),
  );
});
