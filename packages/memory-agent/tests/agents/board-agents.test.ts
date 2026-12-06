import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import { CardAgent, CardVerifier } from "../../src/kanban/card-agent.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import { card } from "../../src/testing/kanban.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, delegate, freshProject, heldDefaultTurn } from "./agent-env.ts";

testAgent({ testProvider: { responder: heldDefaultTurn } })("board agents", (it) => {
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

      const agents = yield* current(Effect.flatMap(Subagents, (all) => all.list(sessionId)));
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
});
