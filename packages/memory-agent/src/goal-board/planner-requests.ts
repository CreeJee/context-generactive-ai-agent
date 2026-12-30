import { Schema } from "effect";
import { jsonLabeled } from "../json-tagged-union.ts";

/** Why the planner is needed on a board. */
export const PlannerRequestReason = Schema.Literals([
  "goal_changed",
  "replan_requested",
  "change_requested",
  "expected_results_open",
  "file_overlap",
  "goal_verification_failed",
  /** The verification of a Goal task, an expected result or the Goal ended without a result. */
  "unverified",
  "upstream_regressed",
  /** A Goal task agent stopped a Goal task with request_goal_task_decision. */
  "goal_task_decision_requested",
  /** An answer to a domain question changed a choice before the merge; its Goal tasks wait to be reconciled. */
  "goal_task_reconciliation",
]);
export type PlannerRequestReason = typeof PlannerRequestReason.Type;

/**
 * The board's planner request: the reasons a Goal's orchestration needs its conversation's model for. The engine's
 * notices keep it until the model answers the message that tells it.
 */
export const PlannerRequest = Schema.TaggedStruct("PlannerRequest", {
  goalInstanceId: Schema.String,
  reasons: Schema.Array(PlannerRequestReason),
}).pipe(jsonLabeled);
export type PlannerRequest = typeof PlannerRequest.Type;

/** The reasons of several calls, each once, in the order the reasons are listed. */
export const reasonsOf = (
  calls: ReadonlyArray<{ readonly reasons: ReadonlyArray<PlannerRequestReason> }>,
) =>
  PlannerRequestReason.literals.filter((reason) =>
    calls.some((call) => call.reasons.includes(reason)),
  );
