import { Effect, MutableHashMap, Option } from "effect";
import type { ScriptedInvocation } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import { CardAgent, CardAgentOutcome, CardVerifier } from "../../src/kanban/card-agent.ts";
import { CardYieldReason } from "../../src/kanban/failures.ts";
import { Subagents } from "../../src/subagents/subagents.ts";
import { card } from "../../src/testing/kanban.ts";
import { selectTestModel } from "../support/provider.ts";
import { testAgent } from "../support/test-env.ts";
import { current, freshProject, heldDefaultResponse } from "./agent-env.ts";

/** Steps asked of each run, and the tool names each was offered, keyed by its card text. */
const steps = MutableHashMap.empty<string, ReadonlyArray<ReadonlyArray<string>>>();
const keyOf = (invocation: ScriptedInvocation) =>
  invocation.history
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n")
    .includes("Card y1")
    ? Option.some(invocation.system.join("\n").includes("You verify") ? "verify" : "card")
    : Option.none();

const responder = (invocation: ScriptedInvocation) =>
  Option.match(keyOf(invocation), {
    onNone: () => heldDefaultResponse(invocation),
    onSome: (key) => {
      const before = Option.getOrElse(MutableHashMap.get(steps, key), () => []);
      MutableHashMap.set(steps, key, [...before, invocation.toolNames]);
      return Effect.succeed(
        key === "card" && before.length === 0
          ? {
              toolCalls: [
                {
                  id: "call-yield",
                  name: "yield_card",
                  arguments: '{"reason":"MissingPrerequisite","note":"needs the schema first"}',
                },
              ],
            }
          : { text: "done" },
      );
    },
  });

testAgent({ testProvider: { responder } })("yield_card", (it) => {
  it.effect("a card agent that yields stops completed with its reason", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const { project, sessionId } = yield* freshProject();
      const step = { ...card("y1"), status: "ready" as const, evidence: [] };
      const worktree = { toolRoot: project.root, deniedRoots: [] };
      const outcome = yield* (yield* current(CardAgent)).run({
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
      expect(outcome).toEqual(
        CardAgentOutcome.Yielded({
          reason: CardYieldReason.cases.MissingPrerequisite.make({
            note: "needs the schema first",
          }),
        }),
      );
      // The step that called yield_card was the run's last.
      const cardSteps = Option.getOrElse(MutableHashMap.get(steps, "card"), () => []);
      expect(cardSteps).toHaveLength(1);
      expect(cardSteps[0]).toContain("yield_card");

      const agents = yield* current(
        Effect.flatMap(Subagents, (all) => all.statuses(sessionId, Option.none())),
      );
      expect(agents.find(({ name }) => name === "card-y1-g1")?.status).toBe("completed");

      yield* (yield* current(CardVerifier)).verify({
        sessionId,
        projectId: project.id,
        goalInstanceId: "goal-1",
        card: step,
        worktree,
        report: "done",
      });
      const verifySteps = Option.getOrElse(MutableHashMap.get(steps, "verify"), () => []);
      expect(verifySteps.length).toBeGreaterThan(0);
      expect(verifySteps.flat()).not.toContain("yield_card");
      expect(verifySteps.flat()).toContain("record_card_verdict");
    }),
  );
});
