import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * The stored shapes of developer decisions. They depend on nothing but Schema, so the database
 * migration that moves 0.0.17 rows can read them without the decision service.
 */

/** Which spec verification judged the Goal branch: its interface, or its behavioral test. */
export const SpecVerificationKind = Schema.Literals(["wiki_rule", "behavioral_test"]);

/** What a Goal task waits on a person for. The metadata is safe to show: no provider text or paths. */
export const DecisionKind = JsonTaggedUnion({
  /** A Goal task merge conflict. Existing decisions use the IntegrationConflict tag. */
  IntegrationConflict: { files: Schema.Array(Schema.String) },
  /** A Goal change whose effect on the Goal task the planner could not judge (NeedsDecision). */
  ImpactUnclear: { fromGoalVersion: Schema.Int, toGoalVersion: Schema.Int },
  /** Every attempt of the Goal task failed. */
  RetryExhausted: { attempts: Schema.Int },
  /**
   * The Goal would merge into a protected branch, which is never automatic. A pull request is
   * offered only when the GitHub CLI was found when the Goal asked.
   */
  ProtectedBranchMerge: {
    specVersion: Schema.optionalKey(Schema.String),
    targetBranch: Schema.String,
    prAvailable: Schema.Boolean,
  },
  /** Merging the user's branch into the Goal branch conflicted in these files. */
  MergeConflict: { targetBranch: Schema.String, files: Schema.Array(Schema.String) },
  /**
   * The Goal task's expected files overlap those of a Goal task another Goal finished but has not
   * merged yet; the scheduler cannot tell which Goal should go first.
   */
  FileOverlap: {
    otherGoalInstanceId: Schema.String,
    otherGoalTaskId: Schema.String,
    files: Schema.Array(Schema.String),
  },
  /** The Goal branch's spec verification rejected it twice in a row; `rejections` counts them. */
  SpecVerificationRejected: {
    verification: SpecVerificationKind,
    rejections: Schema.Int,
    specSummary: Schema.String,
    extractedSignature: Schema.String,
    rejectionReason: Schema.String,
  },
  /**
   * Goal merge review: the Goal passed its Goal-level verification and carries a Goal merge briefing, so it
   * stops for a person before it merges. The counts summarize the Goal 병합 브리핑.
   */
  GoalMergeReview: {
    specVersion: Schema.optionalKey(Schema.String),
    targetBranch: Schema.String,
    protectedBranch: Schema.Boolean,
    prAvailable: Schema.Boolean,
    domainChanges: Schema.Int,
    adrChanges: Schema.Int,
    vocabularyChanges: Schema.Int,
    unansweredDefaults: Schema.Int,
    assumptions: Schema.Int,
  },
});
export type DecisionKind = typeof DecisionKind.Type;

/** The workflow a request runs as; it waits until a person answers. */
export const developerDecisionWorkflow = "DeveloperDecisionExecution";

/**
 * A request's identity: the same occasion of the same Goal task is the same payload. What Goal
 * orchestration saw when it asked is kept apart, as rows of `developer_decision_facts`.
 */
export const DeveloperDecisionPayload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  key: Schema.String,
});
export type DeveloperDecisionPayload = typeof DeveloperDecisionPayload.Type;
