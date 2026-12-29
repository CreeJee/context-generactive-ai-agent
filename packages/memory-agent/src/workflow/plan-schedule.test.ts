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
import type { PlanStep } from "./workflow.ts";

const step = (
  id: string,
  dependsOn: readonly string[] = [],
  status: PlanStep["status"] = "ready",
): PlanStep => ({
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
        step("a", ["c"]),
        step("b", ["a", "b", "missing"]),
        step("c", ["b"]),
        step("d", ["a"]),
      ]),
    ).toEqual([
      PlanDependencyIssue.cases.SelfDependency.make({ stepId: "b" }),
      PlanDependencyIssue.cases.UnknownDependency.make({ stepId: "b", dependsOn: "missing" }),
      PlanDependencyIssue.cases.DependencyCycle.make({ cycle: ["a", "c", "b", "a"] }),
    ]);
  });

  it("accepts an acyclic Plan", () => {
    expect(planDependencyIssues([step("a"), step("b", ["a"]), step("c", ["a", "b"])])).toEqual([]);
  });
});

describe("planSchedule", () => {
  it("makes not-started steps ready only once every dependency is done", () => {
    expect(
      planSchedule([
        step("a", [], "done"),
        step("b", ["a"]),
        step("c", ["a", "b"]),
        step("d", [], "in_progress"),
      ]),
    ).toEqual(
      PlanSchedule.runnable({
        ready: ["b"],
        inProgress: ["d"],
        waiting: [{ stepId: "c", unmet: [{ id: "b", status: "pending" }] }],
      }),
    );
  });

  it("keeps independent steps runnable beside a blocked step", () => {
    expect(planSchedule([step("a", [], "blocked"), step("b", ["a"]), step("c")])).toEqual(
      PlanSchedule.runnable({
        ready: ["c"],
        inProgress: [],
        waiting: [{ stepId: "b", unmet: [{ id: "a", status: "blocked" }] }],
      }),
    );
  });

  it("stalls when every remaining step is blocked or waits on one", () => {
    expect(planSchedule([step("a", [], "blocked"), step("b", ["a"]), step("c", ["b"])])).toEqual(
      PlanSchedule.stalled({
        blocked: ["a"],
        waiting: [
          { stepId: "b", unmet: [{ id: "a", status: "blocked" }] },
          { stepId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
  });

  it("reads Plans saved before validation without breaking", () => {
    // Unknown and self dependencies carry no ordering; a saved cycle never becomes ready.
    expect(planSchedule([step("a", ["missing", "a"]), step("b", ["c"]), step("c", ["b"])])).toEqual(
      PlanSchedule.runnable({
        ready: ["a"],
        inProgress: [],
        waiting: [
          { stepId: "b", unmet: [{ id: "c", status: "pending" }] },
          { stepId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
    expect(planSchedule([step("a", [], "done")])).toEqual(PlanSchedule.finished());
  });
});

describe("cards that start early", () => {
  it("starts a waiting card once all it depends on is committed, unless a person holds it", () => {
    const early = (steps: readonly PlanStep[]) =>
      steps.filter(startsEarly(steps)).map((card) => card.id);
    const a = step("a", [], "verify");
    const b = step("b", ["a"], "backlog");
    expect(early([a, b, step("c", ["b"], "backlog")])).toEqual(["b"]);
    expect(early([step("a", [], "in_progress"), b])).toEqual([]);
    const hold = { by: BoardAuthor.cases.User.make({}), at: "2026-12-28T00:00:00.000Z" };
    expect(early([a, { ...b, hold }])).toEqual([]);
    expect(early([a, step("b", ["a"], "in_progress")])).toEqual([]);
  });

  it("keeps such a card waiting in verify until all it depends on is done", () => {
    const waiting = (steps: readonly PlanStep[]) =>
      steps.filter(waitsInVerify(steps)).map((card) => card.id);
    const b = step("b", ["a"], "verify");
    const c = step("c", ["b"], "verify");
    expect(waiting([step("a", [], "verify"), b, c])).toEqual(["b", "c"]);
    expect(waiting([step("a", [], "ready"), b, c])).toEqual(["b", "c"]);
    expect(waiting([step("a", [], "done"), b, c])).toEqual(["c"]);
    expect(waiting([step("a", [], "done"), step("b", ["a"], "in_progress")])).toEqual([]);
  });
});

describe("transitive dependency readiness", () => {
  it("tracks committed verify predecessors and blocks when an ancestor is rejected", () => {
    const a = step("a", [], "in_progress");
    const b = step("b", ["a"], "verify");
    const c = step("c", ["b"], "backlog");
    const steps = [a, b, c];
    expect(dependenciesCommitted(steps)(c)).toBe(false);
    expect(dependenciesDone(steps)(c)).toBe(false);
    expect(verifyDependencies(steps)(c)).toEqual(["b"]);

    const committedSteps = [step("a", [], "verify"), b, c];
    expect(dependenciesCommitted(committedSteps)(c)).toBe(true);
    expect(dependenciesDone(committedSteps)(c)).toBe(false);
    expect(verifyDependencies(committedSteps)(c)).toEqual(["a", "b"]);

    const doneSteps = [step("a", [], "done"), step("b", ["a"], "done"), c];
    expect(dependenciesCommitted(doneSteps)(c)).toBe(true);
    expect(dependenciesDone(doneSteps)(c)).toBe(true);
    expect(verifyDependencies(doneSteps)(c)).toEqual([]);
  });
});
