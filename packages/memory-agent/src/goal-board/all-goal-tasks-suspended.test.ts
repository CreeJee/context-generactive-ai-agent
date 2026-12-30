import { describe, expect, it } from "vite-plus/test";
import { healthyRetry, SupervisedRetryHealth } from "../runtime/supervised-retry.ts";
import { BoardAuthor } from "../goals/goal-task.ts";
import {
  type BoardGoalTaskState,
  type AllGoalTasksSuspendedInput,
  areAllGoalTasksSuspended,
} from "./all-goal-tasks-suspended.ts";

const suspended = { by: BoardAuthor.cases.User.make({}), at: "2026-12-18T00:00:00Z" };
const approval = { requestedBy: BoardAuthor.cases.User.make({}), at: "2026-12-18T00:00:00Z" };

const goalTask = (id: string, extra: Partial<BoardGoalTaskState> = {}): BoardGoalTaskState => ({
  id,
  status: "ready",
  dependsOn: [],
  notBefore: null,
  ...extra,
});

const board = (extra: Partial<AllGoalTasksSuspendedInput> = {}): AllGoalTasksSuspendedInput => ({
  active: true,
  goalPaused: false,
  orchestration: healthyRetry,
  goalChange: null,
  openDecisions: 0,
  goalTasks: [goalTask("a", { suspended }), goalTask("d", { status: "done" })],
  ...extra,
});

describe("areAllGoalTasksSuspended", () => {
  it("is true for a suspended Goal task and for one behind a suspended unfinished Goal task", () => {
    expect(areAllGoalTasksSuspended(board())).toBe(true);
    expect(
      areAllGoalTasksSuspended(
        board({
          goalTasks: [
            goalTask("a", { suspended }),
            goalTask("b", { status: "backlog", dependsOn: ["a"] }),
            goalTask("c", { status: "backlog", dependsOn: ["b"] }),
          ],
        }),
      ),
    ).toBe(true);
  });

  it.each<[string, Partial<AllGoalTasksSuspendedInput>]>([
    ["paused Goal", { goalPaused: true }],
    [
      "stopped orchestration",
      { orchestration: SupervisedRetryHealth.cases.Exhausted.make({ error: "Boom" }) },
    ],
    ["open decision", { openDecisions: 1 }],
    [
      "in_progress Goal task",
      { goalTasks: [goalTask("a", { suspended }), goalTask("b", { status: "in_progress" })] },
    ],
    [
      "verify Goal task",
      { goalTasks: [goalTask("a", { suspended }), goalTask("b", { status: "verify" })] },
    ],
    ["notBefore Goal task", { goalTasks: [goalTask("a", { suspended, notBefore: 5 })] }],
    [
      "approval Goal task",
      { goalTasks: [goalTask("a", { suspended }), goalTask("b", { approval, dependsOn: ["a"] })] },
    ],
    [
      "blocked Goal task",
      { goalTasks: [goalTask("a", { suspended }), goalTask("b", { status: "blocked" })] },
    ],
    [
      "assignable not suspended Goal task",
      { goalTasks: [goalTask("a", { suspended }), goalTask("b")] },
    ],
    [
      "not suspended Goal task behind a done suspended Goal task",
      {
        goalTasks: [
          goalTask("a", { suspended, status: "done" }),
          goalTask("b", { dependsOn: ["a"] }),
        ],
      },
    ],
    ["no unfinished Goal task", { goalTasks: [goalTask("d", { status: "done" })] }],
  ])("is false for %s", (_name, extra) => {
    expect(areAllGoalTasksSuspended(board(extra))).toBe(false);
  });
});
