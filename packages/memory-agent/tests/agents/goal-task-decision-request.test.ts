import { Effect, MutableHashMap, Option } from "effect";
import type { ScriptedInvocation } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import {
  GoalTaskAgent,
  GoalTaskAgentResult,
  GoalTaskVerifier,
} from "../../src/goal-board/goal-task-agent.ts";
import { GoalTaskDecisionRequestReason } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import { goalTask } from "../../src/testing/goal-board.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, freshProject, heldDefaultResponse } from "./agent-env.ts";

/** Steps asked of each run, and the tool names each was offered, keyed by its Goal task text. */
const steps = MutableHashMap.empty<string, ReadonlyArray<ReadonlyArray<string>>>();
const keyOf = (invocation: ScriptedInvocation) =>
  invocation.history
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n")
    .includes("Goal task y1")
    ? Option.some(invocation.system.join("\n").includes("You verify") ? "verify" : "goalTask")
    : Option.none();

const responder = (invocation: ScriptedInvocation) =>
  Option.match(keyOf(invocation), {
    onNone: () => heldDefaultResponse(invocation),
    onSome: (key) => {
      const before = Option.getOrElse(MutableHashMap.get(steps, key), () => []);
      MutableHashMap.set(steps, key, [...before, invocation.toolNames]);
      return Effect.succeed(
        key === "goalTask" && before.length === 0
          ? {
              toolCalls: [
                {
                  id: "call-yield",
                  name: "request_goal_task_decision",
                  arguments: '{"reason":"MissingPrerequisite","note":"needs the schema first"}',
                },
              ],
            }
          : { text: "done" },
      );
    },
  });

testAgent({ testProvider: { responder } })("request_goal_task_decision", (it) => {
  it.effect("a Goal task agent that requests a decision stops completed with its reason", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const planGoalTask = { ...goalTask("y1"), status: "ready" as const, evidence: [] };
      const worktree = { toolRoot: project.root, deniedRoots: [] };
      const result = yield* (yield* current(GoalTaskAgent)).run({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        goalTask: planGoalTask,
        attemptNo: 1,
        worktree,

        previousRun: Option.none(),
        notes: [],
        generation: 1,
        register: () => Effect.void,
      });
      expect(result).toEqual(
        GoalTaskAgentResult.DecisionRequested({
          reason: GoalTaskDecisionRequestReason.cases.MissingPrerequisite.make({
            note: "needs the schema first",
          }),
        }),
      );
      // The step that called request_goal_task_decision was the run's last.
      const goalTaskSteps = Option.getOrElse(MutableHashMap.get(steps, "goalTask"), () => []);
      expect(goalTaskSteps).toHaveLength(1);
      expect(goalTaskSteps[0]).toContain("request_goal_task_decision");

      const agents = yield* current(
        Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none())),
      );
      expect(agents.find(({ name }) => name === "goal-task-y1-g1")?.status).toBe("completed");

      yield* (yield* current(GoalTaskVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        goalTask: planGoalTask,
        worktree,
        report: "done",
      });
      const verifySteps = Option.getOrElse(MutableHashMap.get(steps, "verify"), () => []);
      expect(verifySteps.length).toBeGreaterThan(0);
      expect(verifySteps.flat()).not.toContain("request_goal_task_decision");
      expect(verifySteps.flat()).toContain("record_verification_result");
    }),
  );
});
