import { Effect } from "effect";
import { expect } from "vite-plus/test";
import type { Card } from "../../src/workflow/contracts.ts";
import {
  ExpectedResultLedger,
  expectedResultStandings,
  ExpectedResultStatus,
  servingCardWork,
  type ExpectedResultVerdict,
} from "../../src/workflow/expected-result-ledger.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { freshSession, testAgent } from "../support/test-env.ts";

const card = (id: string, expectedResults: readonly string[], status: Card["status"]): Card => ({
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
  cards: readonly Card[],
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
  cards: servingCardWork({ cards, expectedResultId }),
  goalHead: "abc123",
  runId: null,
  at: "2026-11-09T00:00:00.000Z",
});

testAgent()("ExpectedResultLedger", (it) => {
  it.effect(
    "an expected result stands by its cards until a verdict holds for its text and card work",
    () =>
      Effect.sync(() => {
        const cards = [card("a", ["O1"], "done"), card("b", ["O1", "O2"], "done")];
        const judged = [verdict(cards, "O1", true), verdict(cards, "O2", false)];
        expect(expectedResultStandings({ expectedResults, cards, latest: judged })).toEqual([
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
            cards,
            latest: [...judged, verdict(cards, "O3", true)],
          })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));

        // A new card for O2 holds it in progress; once done, the old verdict judged other cards.
        const added = [...cards, card("c", ["O2"], "ready")];
        expect(
          expectedResultStandings({ expectedResults, cards: added, latest: judged })[1]?.status,
        ).toEqual(ExpectedResultStatus.cases.InProgress.make({ pending: ["c"] }));
        // While a card is left, an expected result no card names waits for the planner to give it
        // cards.
        expect(
          expectedResultStandings({ expectedResults, cards: added, latest: judged })[2]?.status,
        ).toEqual(ExpectedResultStatus.cases.Unplanned.make({}));
        const finished = [...cards, card("c", ["O2"], "done")];
        expect(
          expectedResultStandings({ expectedResults, cards: finished, latest: judged })[1]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));

        // Reworded expected result text, or a card whose work changed, needs a new verdict.
        const reworded = [{ ...expectedResults[0], text: "Notes are saved twice" }];
        expect(
          expectedResultStandings({ expectedResults: reworded, cards, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        const rewritten = [{ ...cards[0], description: "Saved elsewhere" }, cards[1]];
        expect(
          expectedResultStandings({ expectedResults, cards: rewritten, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.AwaitingVerification.make({ stale: true }));
        // Serving another expected result as well is not a change of a card's work.
        const retagged = [{ ...cards[0], expectedResults: ["O1", "O3"] }, cards[1]];
        expect(
          expectedResultStandings({ expectedResults, cards: retagged, latest: judged })[0]?.status,
        ).toEqual(ExpectedResultStatus.cases.Met.make({ summary: "checked" }));
      }),
  );

  it.effect("keeps every verdict and reads each expected result's latest", () =>
    Effect.gen(function* () {
      const sessionId = yield* freshSession;
      const workflows = yield* Workflows;
      yield* workflows.writeGoal(sessionId, {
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
      const cards = [card("a", ["O1"], "done"), card("b", ["O2"], "done")];

      yield* ledger.record(goalInstanceId, verdict(cards, "O1", false));
      yield* ledger.record(goalInstanceId, verdict(cards, "O2", true));
      yield* ledger.record(goalInstanceId, verdict(cards, "O1", true));

      expect(yield* ledger.latest(goalInstanceId)).toEqual([
        verdict(cards, "O1", true),
        verdict(cards, "O2", true),
      ]);
      expect(yield* ledger.latest("other-goal")).toEqual([]);
    }),
  );
});
