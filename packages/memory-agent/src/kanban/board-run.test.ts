import { Option } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { boardAgentOf, cardAgentGeneration } from "./board-run.ts";

const run = "01a24773-7d2d-7268-bea1-93e36e3b903b";

describe("board agents", () => {
  test("the board's agents read as their role and card; a chat's agent never does", () => {
    const read = (runId: string, name: string | null) =>
      Option.getOrNull(boardAgentOf({ runId, name }));
    expect(read(`kanban:goal-1:goal:merge:${run}`, `goal-merge-${run}`)).toEqual({
      goalInstanceId: "goal-1",
      cardId: null,
      role: "goal_merge",
    });
    expect(read(`kanban:goal-1:card-7:verify:${run}`, `card-card-7-verify-${run}`)).toEqual({
      goalInstanceId: "goal-1",
      cardId: "card-7",
      role: "card_verify",
    });
    // Verifiers saved before each check had an agent of its own.
    expect(read("kanban:goal-1:c1:verify:x", "card-c1-verify")?.role).toBe("card_verify");
    expect(read("kanban:goal-1:expected-result:O1:verify:x", "expected-result-O1-verify")).toEqual({
      goalInstanceId: "goal-1",
      cardId: null,
      role: "expected_result_verify",
    });
    expect(read(`kanban:goal-1:goal:verify:${run}`, `goal-verify-${run}`)?.role).toBe(
      "goal_verify",
    );
    expect(read("kanban:goal-1:c1-g2:3", "card-c1-g2-g4")?.cardId).toBe("c1-g2");
    expect(read("chat-run", "card-c1-g1")).toBeNull();
    expect(read("kanban:goal-1:c1:1", null)).toBeNull();
  });

  test("a card's working agent names its conversation's generation; no other agent does", () => {
    expect(cardAgentGeneration("card-c1-g2-g4")).toEqual(Option.some(4));
    expect(cardAgentGeneration("card-c1-verify")).toEqual(Option.none());
    expect(cardAgentGeneration(null)).toEqual(Option.none());
  });
});
