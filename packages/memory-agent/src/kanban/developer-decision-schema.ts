import { Schema } from "effect";
import { jsonTagged } from "../json-tagged-union.ts";

/**
 * The stored shapes of developer decisions. They depend on nothing but Schema, so the database
 * migration that moves 0.0.17 rows can read them without the decision service.
 */

/** What a card waits on a person for. The metadata is safe to show: no provider text or paths. */
export const DecisionKind = Schema.Union([
  /** Integrating the card into the Goal branch conflicted in these files. */
  Schema.TaggedStruct("IntegrationConflict", {
    files: Schema.Array(Schema.String),
  }).pipe(jsonTagged),
  /** A Goal change whose effect on the card the orchestrator could not judge (NeedsDecision). */
  Schema.TaggedStruct("ImpactUnclear", {
    fromGoalVersion: Schema.Int,
    toGoalVersion: Schema.Int,
  }).pipe(jsonTagged),
  /** Every attempt of the card failed. */
  Schema.TaggedStruct("RetryExhausted", { attempts: Schema.Int }).pipe(jsonTagged),
  /**
   * The Goal would merge into a protected branch, which is never automatic. A pull request is
   * offered only when the GitHub CLI was found when the Goal asked.
   */
  Schema.TaggedStruct("ProtectedBranchMerge", {
    targetBranch: Schema.String,
    prAvailable: Schema.Boolean,
  }).pipe(jsonTagged),
  /** Merging the user's branch into the Goal branch conflicted in these files. */
  Schema.TaggedStruct("MergeConflict", {
    targetBranch: Schema.String,
    files: Schema.Array(Schema.String),
  }).pipe(jsonTagged),
  /**
   * The card's expected files overlap a card another Goal finished but has not merged yet; the
   * scheduler cannot tell which Goal should go first.
   */
  Schema.TaggedStruct("FileOverlap", {
    otherGoalInstanceId: Schema.String,
    otherCardId: Schema.String,
    files: Schema.Array(Schema.String),
  }).pipe(jsonTagged),
  /** The Goal branch's spec check rejected it twice in a row; `rejections` counts them. */
  Schema.TaggedStruct("SpecCheckRejected", {
    check: Schema.Literals(["interface", "behavioral_spec"]),
    rejections: Schema.Int,
    specSummary: Schema.String,
    extractedSignature: Schema.String,
    rejectionReason: Schema.String,
  }).pipe(jsonTagged),
  /**
   * Checkpoint ②: the Goal passed its Goal-level check and carries a factory briefing, so it stops
   * for a person before it merges. The counts summarize the 배포 전 브리핑. Releases know the count
   * of vocabulary changes as `glossaryChanges`.
   */
  Schema.TaggedStruct("PreReleaseReview", {
    targetBranch: Schema.String,
    protectedBranch: Schema.Boolean,
    prAvailable: Schema.Boolean,
    domainChanges: Schema.Int,
    adrChanges: Schema.Int,
    vocabularyChanges: Schema.Int,
    unansweredDefaults: Schema.Int,
    assumptions: Schema.Int,
  }).pipe(Schema.encodeKeys({ _tag: "type", vocabularyChanges: "glossaryChanges" })),
]).pipe(Schema.toTaggedUnion("_tag"));
export type DecisionKind = typeof DecisionKind.Type;

/** The name stored with every request since before `DeveloperDecision` was the word for it. */
export const developerDecisionWorkflow = "HumanDecisionExecution";

/**
 * A request's identity: the same occasion of the same card is the same payload. What the
 * orchestrator saw when it asked is kept apart, as rows of `human_decision_facts`.
 */
export const DeveloperDecisionPayload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  key: Schema.String,
});
export type DeveloperDecisionPayload = typeof DeveloperDecisionPayload.Type;

/** The payload 0.0.17 stored, with the facts and the time it asked. */
export const LegacyDeveloperDecisionPayload = Schema.Struct({
  ...DeveloperDecisionPayload.fields,
  kind: DecisionKind,
  createdAt: Schema.Finite,
});
