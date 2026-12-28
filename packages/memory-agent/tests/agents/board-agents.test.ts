import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { CardAgent, CardVerifier, GoalVerifier } from "../../src/kanban/card-agent.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import { card, goalInput } from "../../src/testing/kanban.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, delegate, freshProject, heldDefaultResponse } from "./agent-env.ts";

testAgent({ testProvider: { responder: heldDefaultResponse } })("board agents", (it) => {
  it.effect("a session's agents tell the board's card agents from the chat's", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const step = { ...card("c1"), status: "ready" as const, evidence: [] };
      const worktree = { toolRoot: project.root, deniedRoots: [] };
      yield* (yield* current(CardAgent)).run({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        card: step,
        attemptNo: 1,
        worktree,
        continuation: false,
        previousRun: Option.none(),
        notes: [],
        generation: 1,
        register: () => Effect.void,
      });
      yield* (yield* current(CardVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        card: step,
        worktree,
        report: "done",
      });
      yield* delegate(sessionId, 'call run_subagent {"task":"list what matters"}');

      const agents = yield* current(
        Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none())),
      );
      expect(agents.map(({ name, board }) => ({ name, board }))).toEqual([
        { name: "card-c1-g1", board: { goalInstanceId: "goal-1", cardId: "c1", role: "card" } },
        {
          name: expect.stringMatching(/^card-c1-verify-/u),
          board: { goalInstanceId: "goal-1", cardId: "c1", role: "card_verify" },
        },
        { name: null, board: null },
      ]);
    }),
  );

  it.effect("the status list leaves out tasks and answers and names the current Goal's cards", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const workflows = yield* current(Workflows);
      yield* workflows.updateGoal(sessionId, goalInput);
      yield* workflows.updatePlan(sessionId, {
        summary: "Cards",
        steps: [card("c1"), card("c2")],
        risks: [],
        openQuestions: [],
        status: "ready",
      });
      const goalInstanceId = (yield* workflows.goalInstanceId(sessionId))!;
      const { goal } = yield* workflows.get(sessionId);
      const worktree = { toolRoot: project.root, deniedRoots: [] };
      const runCard = (cardId: string, goalOf: string) =>
        Effect.flatMap(current(CardAgent), (agents) =>
          agents.run({
            sessionId,
            projectId: project.id,
            goalInstanceId: goalOf,
            card: { ...card(cardId), status: "ready", evidence: [] },
            attemptNo: 1,
            worktree,
            continuation: false,
            previousRun: Option.none(),
            notes: [],
            generation: 1,
            register: () => Effect.void,
          }),
        );
      yield* runCard("c1", goalInstanceId);
      // The Plan has a `c2` too, but this agent worked on an earlier Goal's card of that id.
      yield* runCard("c2", "earlier-goal");
      yield* (yield* current(GoalVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId,
        goal: goal!,
        cards: [],
        checkout: worktree,
      });
      yield* delegate(sessionId, 'call run_subagent {"task":"list what matters"}');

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
          name: "card-c1-g1",
          status: "completed",
          board: { goalInstanceId, cardId: "c1", role: "card", cardTitle: "Card c1" },
        },
        {
          ...shown,
          name: "card-c2-g1",
          status: "completed",
          board: {
            goalInstanceId: "earlier-goal",
            cardId: "c2",
            role: "card",
            cardTitle: null,
          },
        },
        {
          ...shown,
          name: expect.stringMatching(/^goal-verify-/u),
          status: "completed",
          board: { goalInstanceId, cardId: null, role: "goal_verify", cardTitle: null },
        },
        { ...shown, name: null, status: "completed", board: null },
      ]);

      // Only the named agents, in the list's order; an id the session lacks is left out.
      const [cardAgent, , , chatAgent] = all;
      const named = yield* chat.subagentStatuses(sessionId, [
        chatAgent.id,
        "no-such-agent",
        cardAgent.id,
      ]);
      expect(named).toEqual([cardAgent, chatAgent]);

      expect(yield* Effect.flip(chat.subagentStatuses("no-such-session", undefined))).toEqual({
        error: "session_not_found",
      });
    }),
  );
});
