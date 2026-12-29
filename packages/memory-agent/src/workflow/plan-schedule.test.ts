import { describe, expect, it } from "@effect/vitest";
import {
  dependenciesCommitted,
  dependenciesDone,
  PlanDependencyIssue,
  planDependencyIssues,
  PlanSchedule,
  planSchedule,
  startsEarly,
  verifyDependencies,
  waitsInVerify,
} from "./plan-schedule.ts";
import { BoardAuthor } from "./card.ts";
import type { Card } from "./workflow.ts";

const card = (
  id: string,
  dependsOn: readonly string[] = [],
  status: Card["status"] = "ready",
): Card => ({
  id,
  title: id,
  description: id,
  dependsOn,
  acceptanceCriteria: [],
  ruleRefs: [],
  expectedResults: [],
  status,
  evidence: [],
});

describe("planDependencyIssues", () => {
  it("reports unknown, self and cyclic dependencies", () => {
    expect(
      planDependencyIssues([
        card("a", ["c"]),
        card("b", ["a", "b", "missing"]),
        card("c", ["b"]),
        card("d", ["a"]),
      ]),
    ).toEqual([
      PlanDependencyIssue.cases.SelfDependency.make({ cardId: "b" }),
      PlanDependencyIssue.cases.UnknownDependency.make({ cardId: "b", dependsOn: "missing" }),
      PlanDependencyIssue.cases.DependencyCycle.make({ cycle: ["a", "c", "b", "a"] }),
    ]);
  });

  it("accepts an acyclic Plan", () => {
    expect(planDependencyIssues([card("a"), card("b", ["a"]), card("c", ["a", "b"])])).toEqual([]);
  });
});

describe("planSchedule", () => {
  it("makes not-started cards ready only once every dependency is done", () => {
    expect(
      planSchedule([
        card("a", [], "done"),
        card("b", ["a"]),
        card("c", ["a", "b"]),
        card("d", [], "in_progress"),
      ]),
    ).toEqual(
      PlanSchedule.runnable({
        ready: ["b"],
        inProgress: ["d"],
        waiting: [{ cardId: "c", unmet: [{ id: "b", status: "pending" }] }],
      }),
    );
  });

  it("keeps independent cards runnable beside a blocked card", () => {
    expect(planSchedule([card("a", [], "blocked"), card("b", ["a"]), card("c")])).toEqual(
      PlanSchedule.runnable({
        ready: ["c"],
        inProgress: [],
        waiting: [{ cardId: "b", unmet: [{ id: "a", status: "blocked" }] }],
      }),
    );
  });

  it("stalls when every remaining card is blocked or waits on one", () => {
    expect(planSchedule([card("a", [], "blocked"), card("b", ["a"]), card("c", ["b"])])).toEqual(
      PlanSchedule.stalled({
        blocked: ["a"],
        waiting: [
          { cardId: "b", unmet: [{ id: "a", status: "blocked" }] },
          { cardId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
  });

  it("reads Plans saved before validation without breaking", () => {
    // Unknown and self dependencies carry no ordering; a saved cycle never becomes ready.
    expect(planSchedule([card("a", ["missing", "a"]), card("b", ["c"]), card("c", ["b"])])).toEqual(
      PlanSchedule.runnable({
        ready: ["a"],
        inProgress: [],
        waiting: [
          { cardId: "b", unmet: [{ id: "c", status: "pending" }] },
          { cardId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
    expect(planSchedule([card("a", [], "done")])).toEqual(PlanSchedule.finished());
  });
});

describe("cards that start early", () => {
  it("starts a waiting card once all it depends on is committed, unless a person holds it", () => {
    const early = (cards: readonly Card[]) =>
      cards.filter(startsEarly(cards)).map((card) => card.id);
    const a = card("a", [], "verify");
    const b = card("b", ["a"], "backlog");
    expect(early([a, b, card("c", ["b"], "backlog")])).toEqual(["b"]);
    expect(early([card("a", [], "in_progress"), b])).toEqual([]);
    const hold = { by: BoardAuthor.cases.User.make({}), at: "2026-12-28T00:00:00.000Z" };
    expect(early([a, { ...b, hold }])).toEqual([]);
    expect(early([a, card("b", ["a"], "in_progress")])).toEqual([]);
  });

  it("keeps such a card waiting in verify until all it depends on is done", () => {
    const waiting = (cards: readonly Card[]) =>
      cards.filter(waitsInVerify(cards)).map((card) => card.id);
    const b = card("b", ["a"], "verify");
    const c = card("c", ["b"], "verify");
    expect(waiting([card("a", [], "verify"), b, c])).toEqual(["b", "c"]);
    expect(waiting([card("a", [], "ready"), b, c])).toEqual(["b", "c"]);
    expect(waiting([card("a", [], "done"), b, c])).toEqual(["c"]);
    expect(waiting([card("a", [], "done"), card("b", ["a"], "in_progress")])).toEqual([]);
  });
});

describe("transitive dependency readiness", () => {
  it("tracks committed verify predecessors and blocks when an ancestor is rejected", () => {
    const a = card("a", [], "in_progress");
    const b = card("b", ["a"], "verify");
    const c = card("c", ["b"], "backlog");
    const cards = [a, b, c];
    expect(dependenciesCommitted(cards)(c)).toBe(false);
    expect(dependenciesDone(cards)(c)).toBe(false);
    expect(verifyDependencies(cards)(c)).toEqual(["b"]);

    const committedSteps = [card("a", [], "verify"), b, c];
    expect(dependenciesCommitted(committedSteps)(c)).toBe(true);
    expect(dependenciesDone(committedSteps)(c)).toBe(false);
    expect(verifyDependencies(committedSteps)(c)).toEqual(["a", "b"]);

    const doneCards = [card("a", [], "done"), card("b", ["a"], "done"), c];
    expect(dependenciesCommitted(doneCards)(c)).toBe(true);
    expect(dependenciesDone(doneCards)(c)).toBe(true);
    expect(verifyDependencies(doneCards)(c)).toEqual([]);
  });
});
