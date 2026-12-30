import { Option } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { boardAgentOf, goalTaskAgentGeneration } from "./board-run.ts";

const run = "01a24773-7d2d-7268-bea1-93e36e3b903b";

describe("board agents", () => {
  test("the board's agents read as their role and Goal task; a chat's agent never does", () => {
    const read = (parentRunId: string, name: string | null) =>
      Option.getOrNull(boardAgentOf({ parentRunId, name }));
    expect(read(`board:goal-1:goal:merge:${run}`, `goal-merge-${run}`)).toEqual({
      goalInstanceId: "goal-1",
      goalTaskId: null,
      role: "goal_merge",
    });
    expect(
      read(`board:goal-1:goal-task-7:verify:${run}`, `goal-task-goal-task-7-verify-${run}`),
    ).toEqual({
      goalInstanceId: "goal-1",
      goalTaskId: "goal-task-7",
      role: "goal_task_verify",
    });
    // Verifiers saved before each check had an agent of its own.
    expect(read("board:goal-1:c1:verify:x", "goal-task-c1-verify")?.role).toBe("goal_task_verify");
    expect(read("board:goal-1:expected-result:O1:verify:x", "expected-result-O1-verify")).toEqual({
      goalInstanceId: "goal-1",
      goalTaskId: null,
      role: "expected_result_verify",
    });
    expect(read(`board:goal-1:goal:verify:${run}`, `goal-verify-${run}`)?.role).toBe("goal_verify");
    expect(read("board:goal-1:c1-g2:3", "goal-task-c1-g2-g4")?.goalTaskId).toBe("c1-g2");
    expect(read("chat-run", "goal-task-c1-g1")).toBeNull();
    expect(read("board:goal-1:c1:1", null)).toBeNull();
  });

  test("a Goal task's working agent names its conversation's generation; no other agent does", () => {
    expect(goalTaskAgentGeneration("goal-task-c1-g2-g4")).toEqual(Option.some(4));
    expect(goalTaskAgentGeneration("goal-task-c1-verify")).toEqual(Option.none());
    expect(goalTaskAgentGeneration(null)).toEqual(Option.none());
  });
});
