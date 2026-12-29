import { Effect } from "effect";
import { expect } from "vite-plus/test";
import type { PlanStep } from "../../src/workflow/contracts.ts";
import {
  ExpectedResultLedger,
  expectedResultStandings,
  ExpectedResultStatus,
  servingCards,
  type ExpectedResultVerdict,
} from "../../src/workflow/expected-result-ledger.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const card = (
  id: string,
  expectedResults: readonly string[],
  status: PlanStep["status"],
): PlanStep => ({
  id,
  title: `Card ${id}`,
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
  steps: readonly PlanStep[],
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
  cards: servingCards({ steps, expectedResultId }),
  goalHead: "abc123",
  runId: null,
  at: "2026-11-09T00:00:00.000Z",
});

testAgent()("ExpectedResultLedger", (it) => {
  it.effect(
    "an expected result stands by its cards until a verdict holds for its text and card work",
    () =>
      Effect.sync(() => {
        const steps = [card("a", ["O1"], "done"), card("b", ["O1", "O2"], "done")];
        const judged = [verdict(steps, "O1", true), verdict(steps, "O2", false)];
        expect(expectedResultStandings({ expectedResults, steps, latest: judged })).toEqual([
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
            // No card names it and every card is done: it is judged on the whole Plan's work.
            status: ExpectedResultStatus.cases.AwaitingVerification.make({ stale: false }),
          },
        ]);
        expect(
          expectedResultStandings({
            expectedResults,
            steps,
            latest: [...judged, verdict(steps, "O3", true)],
          })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));

        // A new card for O2 holds it in progress; once done, the old verdict judged other cards.
        const added = [...steps, card("c", ["O2"], "ready")];
        expect(
          expectedResultStandings({ expectedResults, steps: added, latest: judged })[1]?.status,
        ).toEqual(ExpectedResultStatus.cases.InProgress.make({ pending: ["c"] }));
        // While a card is left, an expected result no card names waits for the planner to give it
        // cards.
        expect(
          expectedResultStandings({ expectedResults, steps: added, latest: judged })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Unplanned.make({}));
        const finished = [...steps, card("c", ["O2"], "done")];
        expect(
          expectedResultStandings({ expectedResults, steps: finished, latest: judged })[1]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));

        // Reworded expected result text, or a card whose work changed, needs a new verdict.
        const reworded = [{ ...expectedResults[0], text: "Notes are saved twice" }];
        expect(
          expectedResultStandings({ expectedResults: reworded, steps, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        const rewritten = [{ ...steps[0], description: "Saved elsewhere" }, steps[1]];
        expect(
          expectedResultStandings({ expectedResults, steps: rewritten, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        // Serving another expected result as well is not a change of a card's work.
        const retagged = [{ ...steps[0], expectedResults: ["O1", "O3"] }, steps[1]];
        expect(
          expectedResultStandings({ expectedResults, steps: retagged, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));
      }),
  );

  it.effect("keeps every verdict and reads each expected result's latest", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.updateGoal(sessionId, {
        statement: "Keep notes",
        expectedResults,
        constraints: [],
        nonGoals: [],
        assumptions: [],
        openQuestions: [],
        status: "active",
      });
      const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
      if (goalInstanceId === null) return yield* Effect.die("Expected Goal identity");
      const ledger = yield* ExpectedResultLedger;
      const steps = [card("a", ["O1"], "done"), card("b", ["O2"], "done")];

      yield* ledger.record(goalInstanceId, verdict(steps, "O1", false));
      yield* ledger.record(goalInstanceId, verdict(steps, "O2", true));
      yield* ledger.record(goalInstanceId, verdict(steps, "O1", true));

      expect(yield* ledger.latest(goalInstanceId)).toEqual([
        verdict(steps, "O1", true),
        verdict(steps, "O2", true),
      ]);
      expect(yield* ledger.latest("other-goal")).toEqual([]);
    }),
  );
});
