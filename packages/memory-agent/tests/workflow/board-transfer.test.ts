import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { BoardActions } from "../../src/goal-board/board-actions.ts";
import { BoardIntent } from "../../src/workflow/board-edit.ts";
import { BoardAuthor } from "../../src/workflow/goal-task.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Goal tasks can move between boards" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const goalTask = (
  id: string,
  dependsOn: readonly string[] = [],
  risk?: "low" | "medium" | "high",
) => {
  const goalTask = {
    id,
    title: `Goal task ${id}`,
    description: id,
    dependsOn,
    acceptanceCriteria: [`${id} done`],
    ruleRefs: [],
    expectedResults: [],
  };
  return risk === undefined ? goalTask : { ...goalTask, risk };
};

const plan = (ids: ReadonlyArray<ReturnType<typeof goalTask>>) => ({
  summary: "Board",
  goalTasks: ids,
  risks: [],
  openQuestions: [],
  status: "ready" as const,
});

const plannerRun = BoardAuthor.cases.Run.make({ runId: "run-1" });
const user = BoardAuthor.cases.User.make({});

testAgent()("Goal task transfer between boards", (it) => {
  it.effect("moves a Goal task to another conversation's Plan without its dependencies", () =>
    Effect.gen(function* () {
      const workflows = yield* Workflows;
      const actions = yield* BoardActions;
      const from = yield* freshSession;
      const to = yield* freshSession;
      yield* workflows.writeGoal(from, goal);
      yield* workflows.writePlan(
        from,
        plan([goalTask("a"), goalTask("b", ["a"], "high")]),
        plannerRun,
      );
      yield* workflows.writeGoal(to, goal);
      yield* workflows.writePlan(to, plan([goalTask("x"), goalTask("y")]), plannerRun);

      const refused = (intent: BoardIntent) =>
        actions.applyIntent(from, intent, user).pipe(
          Effect.as(null),
          Effect.catchTags({
            BoardActionRefused: (error) => Effect.succeed(error.reason),
            BoardEditRefused: (error) => Effect.succeed(error.reason),
          }),
        );
      // b waits for a, so a cannot leave; a Plan cannot receive its own Goal task.
      expect(
        yield* refused(
          BoardIntent.cases.Transfer.make({ goalTaskId: "a", toSessionId: to, at: null }),
        ),
      ).toBe("goal_task_has_dependents");
      expect(
        yield* refused(
          BoardIntent.cases.Transfer.make({ goalTaskId: "b", toSessionId: from, at: null }),
        ),
      ).toBe("transfer_target_invalid");

      yield* actions.applyIntent(
        from,
        BoardIntent.cases.Transfer.make({ goalTaskId: "b", toSessionId: to, at: "y" }),
        user,
      );
      const left = (yield* workflows.get(from)).plan?.goalTasks ?? [];
      expect(left.map((goalTask) => goalTask.id)).toEqual(["a"]);
      const arrived = (yield* workflows.get(to)).plan?.goalTasks ?? [];
      expect(arrived.map((goalTask) => goalTask.title)).toEqual([
        "Goal task x",
        "Goal task b",
        "Goal task y",
      ]);
      const moved = arrived[1];
      // The Goal task gets the target Plan's own id, keeps its contract and starts unblocked.
      expect(moved?.id).not.toBe("b");
      expect(moved?.dependsOn).toEqual([]);
      expect(moved?.risk).toBe("high");
      expect(moved?.acceptanceCriteria).toEqual(["b done"]);
      expect(moved?.status).toBe("ready");
    }),
  );
});
