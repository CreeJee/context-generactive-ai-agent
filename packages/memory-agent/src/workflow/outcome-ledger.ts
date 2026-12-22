import { Array as Arr, Context, Effect, Layer, Order, Schema, Struct } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  type GoalOutcome,
  OutcomeId,
  OutcomeStatus,
  type PlanStep,
  StepWork,
} from "./contracts.ts";

export { OutcomeStatus } from "./contracts.ts";
import { WorkflowStorageError } from "./workflow.ts";

/**
 * One judgment of whether the Goal branch meets an outcome, made once every card serving the
 * outcome was done. It holds while the outcome keeps `outcomeText` and its cards keep the work in
 * `cards`.
 */
export const OutcomeVerdict = Schema.Struct({
  outcomeId: OutcomeId,
  outcomeText: Schema.String,
  met: Schema.Boolean,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  cards: Schema.Array(StepWork),
  /** The Goal branch commit that was checked; null when no branch was checked out. */
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type OutcomeVerdict = typeof OutcomeVerdict.Type;

/** An outcome status as the model reads it: one plain word. */
export const outcomeStatusWord = OutcomeStatus.match({
  Unplanned: () => "unplanned" as const,
  InProgress: () => "in_progress" as const,
  AwaitingCheck: () => "awaiting_check" as const,
  Met: () => "met" as const,
  NotMet: () => "not_met" as const,
});

export const OutcomeStanding = Schema.Struct({
  outcomeId: OutcomeId,
  outcomeText: Schema.String,
  status: OutcomeStatus,
});
export type OutcomeStanding = typeof OutcomeStanding.Type;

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

/** Which work an outcome's verdict judges: the steps that name it, or the whole finished Plan. */
export type OutcomeServed = "named" | "whole_plan";

/**
 * The steps that serve an outcome: every step that names it. An outcome no step names is served
 * by the whole Plan once every step is done, and is judged on all of its work: Plans saved before
 * steps named their outcomes name none, and a planner may miss one the other cards reached.
 */
export const servingSteps = (input: {
  readonly steps: readonly PlanStep[];
  readonly outcomeId: string;
}): { readonly served: OutcomeServed; readonly steps: readonly PlanStep[] } => {
  const naming = input.steps.filter((step) => step.outcomes.includes(input.outcomeId));
  const wholePlan =
    naming.length === 0 &&
    input.steps.length > 0 &&
    input.steps.every((step) => step.status === "done");
  return wholePlan
    ? { served: "whole_plan", steps: input.steps }
    : { served: "named", steps: naming };
};

/** The cards an outcome's verdict judges, by id. */
export const servingCards = (input: {
  readonly steps: readonly PlanStep[];
  readonly outcomeId: string;
}) => workOf(servingSteps(input).steps);

/** Each outcome of the Goal with its status, from the Plan's steps and each outcome's latest verdict. */
export const outcomeStandings = ({
  outcomes,
  steps,
  latest,
}: {
  readonly outcomes: readonly GoalOutcome[];
  readonly steps: readonly PlanStep[];
  readonly latest: readonly OutcomeVerdict[];
}): ReadonlyArray<OutcomeStanding> =>
  outcomes.map(({ id, text }) => {
    const serving = servingSteps({ steps, outcomeId: id }).steps;
    const pending = serving.filter((step) => step.status !== "done").map((step) => step.id);
    const verdict = latest.find((candidate) => candidate.outcomeId === id);
    const holds =
      verdict !== undefined &&
      verdict.outcomeText === text &&
      sameWork(workOf(verdict.cards), workOf(serving));
    const status: OutcomeStatus =
      serving.length === 0
        ? OutcomeStatus.cases.Unplanned.make({})
        : pending.length > 0
          ? OutcomeStatus.cases.InProgress.make({ pending })
          : !holds
            ? OutcomeStatus.cases.AwaitingCheck.make({ stale: verdict !== undefined })
            : verdict.met
              ? OutcomeStatus.cases.Met.make({ summary: verdict.summary })
              : OutcomeStatus.cases.NotMet.make({ summary: verdict.summary });
    return { outcomeId: id, outcomeText: text, status };
  });

const StoredVerdict = Schema.Struct({
  outcomeId: OutcomeId,
  outcomeText: Schema.String,
  met: Schema.BooleanFromBit,
  summary: Schema.String,
  evidence: Schema.fromJsonString(Schema.Array(Schema.String)),
  cards: Schema.fromJsonString(Schema.Array(StepWork)),
  goalHead: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  at: Schema.String,
});

/** The outcome verdicts of each Goal instance; a verdict is added, never changed. */
export class OutcomeLedger extends Context.Service<
  OutcomeLedger,
  {
    readonly record: (
      goalInstanceId: string,
      verdict: OutcomeVerdict,
    ) => Effect.Effect<void, WorkflowStorageError>;
    /** Each outcome's latest verdict. */
    readonly latest: (
      goalInstanceId: string,
    ) => Effect.Effect<ReadonlyArray<OutcomeVerdict>, WorkflowStorageError>;
  }
>()("memory-agent/workflow/outcome-ledger/OutcomeLedger") {
  static readonly layer = Layer.effect(
    OutcomeLedger,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const insert = SqlSchema.void({
        Request: Schema.Struct({ goalInstanceId: Schema.String, verdict: StoredVerdict }),
        execute: ({ goalInstanceId, verdict }) =>
          sql`INSERT INTO workflow_outcome_verdicts (goal_instance_id, outcome_id, outcome_text, met,
              summary, evidence_json, cards_json, goal_head, run_id, at)
            VALUES (${goalInstanceId}, ${verdict.outcomeId}, ${verdict.outcomeText}, ${verdict.met},
              ${verdict.summary}, ${verdict.evidence}, ${verdict.cards}, ${verdict.goalHead},
              ${verdict.runId}, ${verdict.at})`,
      });
      const latest = SqlSchema.findAll({
        Request: Schema.String,
        Result: StoredVerdict,
        execute: (goalInstanceId) =>
          sql`SELECT outcome_id AS "outcomeId", outcome_text AS "outcomeText", met, summary,
              evidence_json AS evidence, cards_json AS cards, goal_head AS "goalHead",
              run_id AS "runId", at
            FROM workflow_outcome_verdicts verdict
            WHERE goal_instance_id = ${goalInstanceId}
              AND id = (SELECT max(id) FROM workflow_outcome_verdicts latest
                WHERE latest.goal_instance_id = verdict.goal_instance_id
                  AND latest.outcome_id = verdict.outcome_id)
            ORDER BY outcome_id`,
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
