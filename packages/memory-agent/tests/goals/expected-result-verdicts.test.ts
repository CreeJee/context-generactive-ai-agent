import { Effect } from "effect";
import { expect } from "vite-plus/test";
import type { GoalTask } from "../../src/goals/contracts.ts";
import {
  ExpectedResultVerdicts,
  expectedResultStandings,
  ExpectedResultStatus,
  servingGoalTaskWork,
  type ExpectedResultVerdict,
} from "../../src/goals/expected-result-verdicts.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const goalTask = (
  id: string,
  expectedResults: readonly string[],
  status: GoalTask["status"],
): GoalTask => ({
  id,
  title: `Goal task ${id}`,
  description: "",
  dependsOn: [],
  acceptanceCriteria: [`${id} works`],
  ruleRefs: [],
  expectedResults,
  status,
  evidence: [],
});

const expectedResults = [
  { id: "O1", text: "Notes are saved" },
  { id: "O2", text: "Notes are listed" },
  { id: "O3", text: "Notes are searchable" },
];

const verdict = (
  goalTasks: readonly GoalTask[],
  expectedResultId: string,
  met: boolean,
): ExpectedResultVerdict => ({
  expectedResultId,
  expectedResultText: expectedResults.find(
    (expectedResult) => expectedResult.id === expectedResultId,
  )!.text,
  met,
  summary: met ? "checked" : "missing",
  evidence: ["test run"],
  goalTasks: servingGoalTaskWork({ goalTasks, expectedResultId }),
  goalHead: "abc123",
  runId: null,
  at: "2026-11-09T00:00:00.000Z",
});

testAgent()("ExpectedResultVerdicts", (it) => {
  it.effect(
    "an expected result stands by its Goal tasks until a verdict holds for its text and Goal task work",
    () =>
      Effect.sync(() => {
        const goalTasks = [goalTask("a", ["O1"], "done"), goalTask("b", ["O1", "O2"], "done")];
        const judged = [verdict(goalTasks, "O1", true), verdict(goalTasks, "O2", false)];
        expect(expectedResultStandings({ expectedResults, goalTasks, latest: judged })).toEqual([
          {
            expectedResultId: "O1",
            expectedResultText: "Notes are saved",
            status: ExpectedResultStatus.cases.Met.make({ summary: "checked" }),
          },
          {
            expectedResultId: "O2",
            expectedResultText: "Notes are listed",
            status: ExpectedResultStatus.cases.NotMet.make({ summary: "missing" }),
          },
          {
            expectedResultId: "O3",
            expectedResultText: "Notes are searchable",
            // No Goal task names it and every Goal task is done: it is judged on the whole Plan's work.
            status: ExpectedResultStatus.cases.AwaitingVerification.make({ stale: false }),
          },
        ]);
        expect(
          expectedResultStandings({
            expectedResults,
            goalTasks,
            latest: [...judged, verdict(goalTasks, "O3", true)],
          })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));

        // A new Goal task for O2 holds it in progress; once done, the old verdict judged other Goal tasks.
        const added = [...goalTasks, goalTask("c", ["O2"], "ready")];
        expect(
          expectedResultStandings({ expectedResults, goalTasks: added, latest: judged })[1]?.status,
        ).toEqual(ExpectedResultStatus.cases.InProgress.make({ pending: ["c"] }));
        // While a Goal task is left, an expected result no Goal task names waits for the planner to give it
        // Goal tasks.
        expect(
          expectedResultStandings({ expectedResults, goalTasks: added, latest: judged })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Unplanned.make({}));
        const finished = [...goalTasks, goalTask("c", ["O2"], "done")];
        expect(
          expectedResultStandings({ expectedResults, goalTasks: finished, latest: judged })[1]
            ?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));

        // Reworded expected result text, or a Goal task whose work changed, needs a new verdict.
        const reworded = [{ ...expectedResults[0], text: "Notes are saved twice" }];
        expect(
          expectedResultStandings({ expectedResults: reworded, goalTasks, latest: judged })[0]
            ?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        const rewritten = [{ ...goalTasks[0], description: "Saved elsewhere" }, goalTasks[1]];
        expect(
          expectedResultStandings({ expectedResults, goalTasks: rewritten, latest: judged })[0]
            ?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        // Serving another expected result as well is not a change of a Goal task's work.
        const retagged = [{ ...goalTasks[0], expectedResults: ["O1", "O3"] }, goalTasks[1]];
        expect(
          expectedResultStandings({ expectedResults, goalTasks: retagged, latest: judged })[0]
            ?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));
      }),
  );

  it.effect("keeps every verdict and reads each expected result's latest", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(sessionId, {
        statement: "Keep notes",
        expectedResults,
        constraints: [],
        nonGoals: [],
        assumptions: [],
        openQuestions: [],
        status: "active",
      });
      const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
      if (goalInstanceId === null) return yield* Effect.die("Expected Goal identity");
      const expectedResultVerdicts = yield* ExpectedResultVerdicts;
      const goalTasks = [goalTask("a", ["O1"], "done"), goalTask("b", ["O2"], "done")];

      yield* expectedResultVerdicts.record(goalInstanceId, verdict(goalTasks, "O1", false));
      yield* expectedResultVerdicts.record(goalInstanceId, verdict(goalTasks, "O2", true));
      yield* expectedResultVerdicts.record(goalInstanceId, verdict(goalTasks, "O1", true));

      expect(yield* expectedResultVerdicts.latest(goalInstanceId)).toEqual([
        verdict(goalTasks, "O1", true),
        verdict(goalTasks, "O2", true),
      ]);
      expect(yield* expectedResultVerdicts.latest("other-goal")).toEqual([]);
    }),
  );
});
