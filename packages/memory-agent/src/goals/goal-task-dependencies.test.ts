import { describe, expect, it } from "@effect/vitest";
import {
  dependenciesCommitted,
  dependenciesDone,
  PlanDependencyIssue,
  planDependencyIssues,
  GoalTaskDependencyState,
  goalTaskDependencyState,
  startsEarly,
  verifyDependencies,
  waitsInVerify,
} from "./goal-task-dependencies.ts";
import { BoardAuthor } from "./goal-task.ts";
import type { GoalTask } from "./goal-state.ts";

const goalTask = (
  id: string,
  dependsOn: readonly string[] = [],
  status: GoalTask["status"] = "ready",
): GoalTask => ({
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
        goalTask("a", ["c"]),
        goalTask("b", ["a", "b", "missing"]),
        goalTask("c", ["b"]),
        goalTask("d", ["a"]),
      ]),
    ).toEqual([
      PlanDependencyIssue.cases.SelfDependency.make({ goalTaskId: "b" }),
      PlanDependencyIssue.cases.UnknownDependency.make({ goalTaskId: "b", dependsOn: "missing" }),
      PlanDependencyIssue.cases.DependencyCycle.make({ cycle: ["a", "c", "b", "a"] }),
    ]);
  });

  it("accepts an acyclic Plan", () => {
    expect(
      planDependencyIssues([goalTask("a"), goalTask("b", ["a"]), goalTask("c", ["a", "b"])]),
    ).toEqual([]);
  });
});

describe("goalTaskDependencyState", () => {
  it("makes not-started Goal tasks ready only once every dependency is done", () => {
    expect(
      goalTaskDependencyState([
        goalTask("a", [], "done"),
        goalTask("b", ["a"]),
        goalTask("c", ["a", "b"]),
        goalTask("d", [], "in_progress"),
      ]),
    ).toEqual(
      GoalTaskDependencyState.runnable({
        ready: ["b"],
        inProgress: ["d"],
        waiting: [{ goalTaskId: "c", unmet: [{ id: "b", status: "pending" }] }],
      }),
    );
  });

  it("keeps independent Goal tasks runnable beside a blocked Goal task", () => {
    expect(
      goalTaskDependencyState([goalTask("a", [], "blocked"), goalTask("b", ["a"]), goalTask("c")]),
    ).toEqual(
      GoalTaskDependencyState.runnable({
        ready: ["c"],
        inProgress: [],
        waiting: [{ goalTaskId: "b", unmet: [{ id: "a", status: "blocked" }] }],
      }),
    );
  });

  it("stalls when every remaining Goal task is blocked or waits on one", () => {
    expect(
      goalTaskDependencyState([
        goalTask("a", [], "blocked"),
        goalTask("b", ["a"]),
        goalTask("c", ["b"]),
      ]),
    ).toEqual(
      GoalTaskDependencyState.stalled({
        blocked: ["a"],
        waiting: [
          { goalTaskId: "b", unmet: [{ id: "a", status: "blocked" }] },
          { goalTaskId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
  });

  it("reads Plans saved before validation without breaking", () => {
    // Unknown and self dependencies carry no ordering; a saved cycle never becomes ready.
    expect(
      goalTaskDependencyState([
        goalTask("a", ["missing", "a"]),
        goalTask("b", ["c"]),
        goalTask("c", ["b"]),
      ]),
    ).toEqual(
      GoalTaskDependencyState.runnable({
        ready: ["a"],
        inProgress: [],
        waiting: [
          { goalTaskId: "b", unmet: [{ id: "c", status: "pending" }] },
          { goalTaskId: "c", unmet: [{ id: "b", status: "pending" }] },
        ],
      }),
    );
    expect(goalTaskDependencyState([goalTask("a", [], "done")])).toEqual(
      GoalTaskDependencyState.finished(),
    );
  });
});

describe("Goal tasks that start early", () => {
  it("starts a waiting Goal task once all it depends on is committed, unless a person suspended it", () => {
    const early = (goalTasks: readonly GoalTask[]) =>
      goalTasks.filter(startsEarly(goalTasks)).map((goalTask) => goalTask.id);
    const a = goalTask("a", [], "verify");
    const b = goalTask("b", ["a"], "backlog");
    expect(early([a, b, goalTask("c", ["b"], "backlog")])).toEqual(["b"]);
    expect(early([goalTask("a", [], "in_progress"), b])).toEqual([]);
    const suspended = { by: BoardAuthor.cases.User.make({}), at: "2026-12-28T00:00:00.000Z" };
    expect(early([a, { ...b, suspended }])).toEqual([]);
    expect(early([a, goalTask("b", ["a"], "in_progress")])).toEqual([]);
  });

  it("keeps such a Goal task waiting in verify until all it depends on is done", () => {
    const waiting = (goalTasks: readonly GoalTask[]) =>
      goalTasks.filter(waitsInVerify(goalTasks)).map((goalTask) => goalTask.id);
    const b = goalTask("b", ["a"], "verify");
    const c = goalTask("c", ["b"], "verify");
    expect(waiting([goalTask("a", [], "verify"), b, c])).toEqual(["b", "c"]);
    expect(waiting([goalTask("a", [], "ready"), b, c])).toEqual(["b", "c"]);
    expect(waiting([goalTask("a", [], "done"), b, c])).toEqual(["c"]);
    expect(waiting([goalTask("a", [], "done"), goalTask("b", ["a"], "in_progress")])).toEqual([]);
  });
});

describe("transitive dependency readiness", () => {
  it("tracks committed verify predecessors and blocks when an ancestor is rejected", () => {
    const a = goalTask("a", [], "in_progress");
    const b = goalTask("b", ["a"], "verify");
    const c = goalTask("c", ["b"], "backlog");
    const goalTasks = [a, b, c];
    expect(dependenciesCommitted(goalTasks)(c)).toBe(false);
    expect(dependenciesDone(goalTasks)(c)).toBe(false);
    expect(verifyDependencies(goalTasks)(c)).toEqual(["b"]);

    const committedSteps = [goalTask("a", [], "verify"), b, c];
    expect(dependenciesCommitted(committedSteps)(c)).toBe(true);
    expect(dependenciesDone(committedSteps)(c)).toBe(false);
    expect(verifyDependencies(committedSteps)(c)).toEqual(["a", "b"]);

    const doneGoalTasks = [goalTask("a", [], "done"), goalTask("b", ["a"], "done"), c];
    expect(dependenciesCommitted(doneGoalTasks)(c)).toBe(true);
    expect(dependenciesDone(doneGoalTasks)(c)).toBe(true);
    expect(verifyDependencies(doneGoalTasks)(c)).toEqual([]);
  });
});
