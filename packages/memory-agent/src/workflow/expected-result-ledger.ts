import { Array as Arr, Context, Effect, Layer, Order, Schema, Struct } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  type ExpectedResult,
  ExpectedResultId,
  ExpectedResultStatus,
  type PlanStep,
  StepWork,
} from "./contracts.ts";

export { ExpectedResultStatus } from "./contracts.ts";
import { WorkflowStorageError } from "./workflow.ts";

/**
 * One judgment of whether the Goal branch meets an expected result, made once every card serving it
 * was done. It holds while the expected result keeps `expectedResultText` and its cards keep the
 * work in `cards`.
 */
export const ExpectedResultVerdict = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  met: Schema.Boolean,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  cards: Schema.Array(StepWork),
  /** The Goal branch commit that was checked; null when no branch was checked out. */
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type ExpectedResultVerdict = typeof ExpectedResultVerdict.Type;

/** An expected result status as the model reads it: one plain word. */
export const expectedResultStatusWord = ExpectedResultStatus.match({
  Unplanned: () => "unplanned" as const,
  InProgress: () => "in_progress" as const,
  AwaitingVerification: () => "awaiting_verification" as const,
  Met: () => "met" as const,
  NotMet: () => "not_met" as const,
});

export const ExpectedResultStanding = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  status: ExpectedResultStatus,
});
export type ExpectedResultStanding = typeof ExpectedResultStanding.Type;

const byId = Order.mapInput(Order.String, (card: StepWork) => card.id);
const sameWork = Schema.toEquivalence(Schema.Array(StepWork));
const workOf = (cards: readonly StepWork[]) =>
  Arr.sort(
    cards.map(({ id, title, description, dependsOn, acceptanceCriteria, ruleRefs }) => ({
      id,
      title,
      description,
      dependsOn,
      acceptanceCriteria,
      ruleRefs,
    })),
    byId,
  );

/**
 * Which work an expected result's verdict judges: the steps that name it, or the whole finished
 * Plan.
 */
export type ExpectedResultServed = "named" | "whole_plan";

/**
 * The steps that serve an expected result: every step that names it. An expected result no step
 * names is served by the whole Plan once every step is done, and is judged on all of its work:
 * Plans saved before steps named their expected results name none, and a planner may miss one the
 * other cards reached.
 */
export const servingSteps = (input: {
  readonly steps: readonly PlanStep[];
  readonly expectedResultId: string;
}): { readonly served: ExpectedResultServed; readonly steps: readonly PlanStep[] } => {
  const naming = input.steps.filter((step) =>
    step.expectedResults.includes(input.expectedResultId),
  );
  const wholePlan =
    naming.length === 0 &&
    input.steps.length > 0 &&
    input.steps.every((step) => step.status === "done");
  return wholePlan
    ? { served: "whole_plan", steps: input.steps }
    : { served: "named", steps: naming };
};

/** The cards an expected result's verdict judges, by id. */
export const servingCards = (input: {
  readonly steps: readonly PlanStep[];
  readonly expectedResultId: string;
}) => workOf(servingSteps(input).steps);

/**
 * Each expected result of the Goal with its status, from the Plan's steps and each expected
 * result's latest verdict.
 */
export const expectedResultStandings = ({
  expectedResults,
  steps,
  latest,
}: {
  readonly expectedResults: readonly ExpectedResult[];
  readonly steps: readonly PlanStep[];
  readonly latest: readonly ExpectedResultVerdict[];
}): ReadonlyArray<ExpectedResultStanding> =>
  expectedResults.map(({ id, text }) => {
    const serving = servingSteps({ steps, expectedResultId: id }).steps;
    const pending = serving.filter((step) => step.status !== "done").map((step) => step.id);
    const verdict = latest.find((candidate) => candidate.expectedResultId === id);
    const holds =
      verdict !== undefined &&
      verdict.expectedResultText === text &&
      sameWork(workOf(verdict.cards), workOf(serving));
    const status: ExpectedResultStatus =
      serving.length === 0
        ? ExpectedResultStatus.cases.Unplanned.make({})
        : pending.length > 0
          ? ExpectedResultStatus.cases.InProgress.make({ pending })
          : !holds
            ? ExpectedResultStatus.cases.AwaitingVerification.make({ stale: verdict !== undefined })
            : verdict.met
              ? ExpectedResultStatus.cases.Met.make({ summary: verdict.summary })
              : ExpectedResultStatus.cases.NotMet.make({ summary: verdict.summary });
    return { expectedResultId: id, expectedResultText: text, status };
  });

const StoredVerdict = Schema.Struct({
  expectedResultId: ExpectedResultId,
  expectedResultText: Schema.String,
  met: Schema.BooleanFromBit,
  summary: Schema.String,
  evidence: Schema.fromJsonString(Schema.Array(Schema.String)),
  cards: Schema.fromJsonString(Schema.Array(StepWork)),
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});

/** The expected result verdicts of each Goal instance; a verdict is added, never changed. */
export class ExpectedResultLedger extends Context.Service<
  ExpectedResultLedger,
  {
    readonly record: (
      goalInstanceId: string,
      verdict: ExpectedResultVerdict,
    ) => Effect.Effect<void, WorkflowStorageError>;
    /** Each expected result's latest verdict. */
    readonly latest: (
      goalInstanceId: string,
    ) => Effect.Effect<ReadonlyArray<ExpectedResultVerdict>, WorkflowStorageError>;
  }
>()("memory-agent/workflow/expected-result-ledger/ExpectedResultLedger") {
  static readonly layer = Layer.effect(
    ExpectedResultLedger,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const insert = SqlSchema.void({
        Request: Schema.Struct({ goalInstanceId: Schema.String, verdict: StoredVerdict }),
        execute: ({ goalInstanceId, verdict }) =>
          sql`INSERT INTO workflow_expected_result_verdicts (goal_instance_id, expected_result_id, expected_result_text, met,
              summary, evidence_json, cards_json, goal_head, run_id, at)
            VALUES (${goalInstanceId}, ${verdict.expectedResultId}, ${verdict.expectedResultText}, ${verdict.met},
              ${verdict.summary}, ${verdict.evidence}, ${verdict.cards}, ${verdict.goalHead},
              ${verdict.runId}, ${verdict.at})`,
      });
      const latest = SqlSchema.findAll({
        Request: Schema.String,
        Result: StoredVerdict,
        execute: (goalInstanceId) =>
          sql`SELECT expected_result_id AS "expectedResultId", expected_result_text AS "expectedResultText", met,
              summary, evidence_json AS evidence, cards_json AS cards, goal_head AS "goalHead",
              run_id AS "runId", at
            FROM workflow_expected_result_verdicts verdict
            WHERE goal_instance_id = ${goalInstanceId}
              AND id = (SELECT max(id) FROM workflow_expected_result_verdicts latest
                WHERE latest.goal_instance_id = verdict.goal_instance_id
                  AND latest.expected_result_id = verdict.expected_result_id)
            ORDER BY expected_result_id`,
      });
      const stored = <C>(cause: C) => WorkflowStorageError.make({ cause });
      return {
        record: (goalInstanceId, verdict) =>
          insert({ goalInstanceId, verdict: Struct.evolve(verdict, { cards: workOf }) }).pipe(
            Effect.mapError(stored),
          ),
        latest: (goalInstanceId) => latest(goalInstanceId).pipe(Effect.mapError(stored)),
      };
    }),
  );
}
