import { Schema } from "effect";
import { jsonLabeled } from "../json-tagged-union.ts";

/** Why the orchestrator model is needed on a board. */
export const KanbanAttentionReason = Schema.Literals([
  "goal_changed",
  "replan_requested",
  "change_requested",
  "expected_results_open",
  "file_overlap",
  "goal_unverified",
  /** The verification of a card, an expected result or the Goal ended without a verdict. */
  "verifications_unjudged",
  "upstream_regressed",
  /** A card agent stopped a card with yield_card. */
  "card_yielded",
  /** An answer to a domain question changed a choice before the merge; its cards wait to be reconciled. */
  "question_answered",
]);
export type KanbanAttentionReason = typeof KanbanAttentionReason.Type;

/** Reasons as they are stored: a renamed one keeps the name it was first stored with. */
export const StoredAttentionReasons = Schema.Array(
  Schema.Union([
    Schema.Literal("outcomes_open").transform("expected_results_open"),
    Schema.Literal("checks_unjudged").transform("verifications_unjudged"),
    KanbanAttentionReason,
  ]),
);

/**
 * The board's call: the reasons a Goal's loop needs its conversation's model for. The
 * orchestrator's notifications keep it until the model answers the message that tells it.
 */
export const BoardCall = Schema.TaggedStruct("BoardCall", {
  goalInstanceId: Schema.String,
  reasons: StoredAttentionReasons,
}).pipe(jsonLabeled);
export type BoardCall = typeof BoardCall.Type;

/** The reasons of several calls, each once, in the order the reasons are listed. */
export const reasonsOf = (
  calls: ReadonlyArray<{ readonly reasons: ReadonlyArray<KanbanAttentionReason> }>,
) =>
  KanbanAttentionReason.literals.filter((reason) =>
    calls.some((call) => call.reasons.includes(reason)),
  );
