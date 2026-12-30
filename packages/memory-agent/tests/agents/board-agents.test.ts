import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import {
  GoalTaskAgent,
  GoalTaskVerifier,
  GoalVerifier,
} from "../../src/goal-board/goal-task-agent.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import { goalTask, goalInput } from "../../src/testing/goal-board.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, delegate, freshProject, heldDefaultResponse } from "./agent-env.ts";

testAgent({ testProvider: { responder: heldDefaultResponse } })("board agents", (it) => {
  it.effect("a session's agents tell the board's Goal task agents from the chat's", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const planGoalTask = { ...goalTask("c1"), status: "ready" as const, evidence: [] };
      const worktree = { toolRoot: project.root, deniedRoots: [] };
      yield* (yield* current(GoalTaskAgent)).run({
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
      yield* (yield* current(GoalTaskVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        goalTask: planGoalTask,
        worktree,
        report: "done",
      });
      yield* delegate(sessionId, 'call run_subagent {"request":"list what matters"}');

      const agents = yield* current(
        Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none())),
      );
      expect(agents.map(({ name, board }) => ({ name, board }))).toEqual([
        {
          name: "goal-task-c1-g1",
          board: { goalInstanceId: "goal-1", goalTaskId: "c1", role: "goal_task" },
        },
        {
          name: expect.stringMatching(/^goal-task-c1-verify-/u),
          board: { goalInstanceId: "goal-1", goalTaskId: "c1", role: "goal_task_verify" },
        },
        { name: null, board: null },
      ]);
    }),
  );

  it.effect(
    "the status list leaves out tasks and answers and names the current Goal's Goal tasks",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const { project, sessionId } = yield* freshProject();
        const goalStates = yield* current(GoalStates);
        yield* goalStates.writeGoal(sessionId, goalInput);
        yield* goalStates.writePlan(sessionId, {
          summary: "Goal tasks",
          goalTasks: [goalTask("c1"), goalTask("c2")],
          risks: [],
          openQuestions: [],
          status: "ready",
        });
        const goalInstanceId = (yield* goalStates.goalInstanceId(sessionId))!;
        const { goal } = yield* goalStates.get(sessionId);
        const worktree = { toolRoot: project.root, deniedRoots: [] };
        const runGoalTask = (goalTaskId: string, goalOf: string) =>
          Effect.flatMap(current(GoalTaskAgent), (agents) =>
            agents.run({
              sessionId,
              projectId: project.id,
              goalInstanceId: goalOf,
              goalTask: { ...goalTask(goalTaskId), status: "ready", evidence: [] },
              attemptNo: 1,
              worktree,

              previousRun: Option.none(),
              notes: [],
              generation: 1,
              register: () => Effect.void,
            }),
          );
        yield* runGoalTask("c1", goalInstanceId);
        // The Plan has a `c2` too, but this agent worked on an earlier Goal's Goal task of that id.
        yield* runGoalTask("c2", "earlier-goal");
        yield* (yield* current(GoalVerifier)).verify({
          sessionId,
          projectId: project.id,
          goalInstanceId,
          goal: goal!,
          goalTasks: [],
          worktree: worktree,
        });
        yield* delegate(sessionId, 'call run_subagent {"request":"list what matters"}');

        const chat = yield* current(AgentChat);
        const all = yield* chat.subagentStatuses(sessionId, undefined);
        const shown = {
          id: expect.any(String),
          error: null,
          createdAt: expect.any(Number),
          updatedAt: expect.any(Number),
        };
        // `toEqual` fails on any other field, such as a task or an answer.
        expect(all).toEqual([
          {
            ...shown,
            name: "goal-task-c1-g1",
            status: "completed",
            board: {
              goalInstanceId,
              goalTaskId: "c1",
              role: "goal_task",
              goalTaskTitle: "Goal task c1",
            },
          },
          {
            ...shown,
            name: "goal-task-c2-g1",
            status: "completed",
            board: {
              goalInstanceId: "earlier-goal",
              goalTaskId: "c2",
              role: "goal_task",
              goalTaskTitle: null,
            },
          },
          {
            ...shown,
            name: expect.stringMatching(/^goal-verify-/u),
            status: "completed",
            board: { goalInstanceId, goalTaskId: null, role: "goal_verify", goalTaskTitle: null },
          },
          { ...shown, name: null, status: "completed", board: null },
        ]);

        // Only the named agents, in the list's order; an id the session lacks is left out.
        const [goalTaskAgent, , , chatAgent] = all;
        const named = yield* chat.subagentStatuses(sessionId, [
          chatAgent.id,
          "no-such-agent",
          goalTaskAgent.id,
        ]);
        expect(named).toEqual([goalTaskAgent, chatAgent]);

        expect(yield* Effect.flip(chat.subagentStatuses("no-such-session", undefined))).toEqual({
          error: "session_not_found",
        });
      }),
  );
});
