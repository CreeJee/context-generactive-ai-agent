import { Schema } from "effect";
import { RunFailureCode } from "../runtime/shown-failure.ts";
import {
  cardWorktreeFailedReasonName,
  type CardWorktreeFailed,
  type CardWorktreeFailedReason,
} from "./worktree.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * Why kanban cards fail and why the loop holds them, as closed literal sets (decisions.md "칸반 실패
 * 사유는 닫힌 태그로 (2026-10-18)"). Pages pick their wording from the tags; words a model wrote are
 * kept apart in `note` and never branched on. Anything not named here is a `Defect`.
 */

/**
 * What a spec check (blind interface review or behavioral spec run) found when it rejected a Goal
 * branch. Absent on an ordinary verifier rejection.
 */
export const SpecCheckDetail = Schema.Struct({
  check: Schema.Literals(["interface", "behavioral_spec"]),
  specSummary: Schema.String,
  extractedSignature: Schema.String,
  rejectionReason: Schema.String,
});
export type SpecCheckDetail = typeof SpecCheckDetail.Type;

/** Why a verifier did not pass a card or a Goal branch. Only `Rejected` carries its own words. */
export const VerdictFailure = JsonTaggedUnion({
  /** The verifier checked and found the work short; `note` is what it wrote. */
  Rejected: { note: Schema.String, specCheck: Schema.optionalKey(SpecCheckDetail) },
  /** The verifier finished without recording a verdict. */
  NoVerdict: {},
  /**
   * The verifier's run ended before it recorded a verdict; `code` is the run's `RUN_ERROR` code
   * when it recorded one, such as a spent account limit.
   */
  NotFinished: { code: Schema.optionalKey(RunFailureCode) },
  /** No model is chosen for the verifier. */
  ModelSelectionRequired: {},
  /** The verifier could not run: its session, project or run failed. */
  Unavailable: {},
  /** The verifier changed tracked files of the work it judged; what it changed would not be integrated. */
  ChangedWork: { files: Schema.Array(Schema.String) },
});
export type VerdictFailure = typeof VerdictFailure.Type;

/** The verdict failure's tag, as failure codes name it. */
const verdictFailureName = VerdictFailure.match({
  Rejected: () => "Rejected" as const,
  NoVerdict: () => "NoVerdict" as const,
  NotFinished: () => "NotFinished" as const,
  ModelSelectionRequired: () => "ModelSelectionRequired" as const,
  Unavailable: () => "Unavailable" as const,
  ChangedWork: () => "ChangedWork" as const,
});

/**
 * Whether only a person can make a verifier run again with a different result: no model is chosen,
 * or its account's limit is spent or its login refused. Running it again as it is fails the same
 * way, so the planner does not; it tells the person.
 */
export const verdictNeedsUser = VerdictFailure.match({
  Rejected: () => false,
  NoVerdict: () => false,
  NotFinished: ({ code }) => code === "provider_quota_exhausted" || code === "provider_auth_failed",
  ModelSelectionRequired: () => true,
  Unavailable: () => false,
  ChangedWork: () => false,
});

/** Whether a verifier run ended without judging the work: it could not run or recorded no verdict. */
export const verdictUnjudged = VerdictFailure.match({
  Rejected: () => false,
  ChangedWork: () => false,
  NoVerdict: () => true,
  NotFinished: () => true,
  ModelSelectionRequired: () => true,
  Unavailable: () => true,
});

/** How a card's agent run ended without finishing the card. */
export const AgentFailureCode = Schema.Literals([
  "model_selection_required",
  "not_started",
  "failed",
  "cancelled",
  /** The run could not start or record itself: session, project or run storage failed. */
  "unavailable",
]);
export type AgentFailureCode = typeof AgentFailureCode.Type;

export const WorktreeFailureReason = Schema.Literals([
  "SequentialRequired",
  "InvalidId",
  "UnsafeWorktreeBase",
  "GoalBranchMissing",
  "WorktreeOccupied",
  "WorktreeMissing",
  "WorktreeDirty",
  "InUse",
  "GoalAdvanced",
  "ConflictUnresolved",
  "TargetMissing",
  "GitFailed",
] as const satisfies readonly (keyof (typeof CardWorktreeFailedReason)["cases"])[]);

/** Why one attempt or verification of a card failed. */
export const CardFailure = JsonTaggedUnion({
  Agent: { code: AgentFailureCode },
  /**
   * Something outside the run cut the agent off (`cutFromOutside`) after its run got somewhere, so
   * the card runs again off the ladder. `code` is the run's `RUN_ERROR` code. A run that went on
   * with a cut one and saved no step is an `Agent` failure instead.
   */
  CutOff: { code: RunFailureCode },
  Worktree: { reason: WorktreeFailureReason },
  Verification: { verdict: VerdictFailure },
  /** The Goal branch moved during every verification round. */
  GoalBranchKeptMoving: {},
  Defect: {},
});
export type CardFailure = typeof CardFailure.Type;

/**
 * What the card's next attempt reads about a failure it can act on: the verifier's own words, when
 * it wrote why it did not pass the work (the board shows them as the verifier's opinion), the files
 * a verifier changed and left in the card's folder, or the conflict markers its last run left.
 */
export const failureNote = (failure: CardFailure): ReadonlyArray<string> =>
  CardFailure.guards.Verification(failure) && VerdictFailure.guards.Rejected(failure.verdict)
    ? [`The verifier did not pass your last work: ${failure.verdict.note}`]
    : CardFailure.guards.Verification(failure) && VerdictFailure.guards.ChangedWork(failure.verdict)
      ? [
          `A verifier changed files of your work instead of only judging it, so its verdict did not count: ${failure.verdict.files.join(", ")}. Its changes are still in your folder, uncommitted. Check each one, keep what the card needs and undo the rest.`,
        ]
      : CardFailure.guards.Worktree(failure) && failure.reason === "ConflictUnresolved"
        ? [
            "Your last run left conflict markers in files the Goal branch merge conflicted in, so nothing was committed. The merge is still in progress in your worktree; resolve the remaining conflicts.",
          ]
        : [];

export const worktreeFailure = (failure: CardWorktreeFailed): CardFailure =>
  CardFailure.cases.Worktree.make({ reason: cardWorktreeFailedReasonName(failure.reason) });

/**
 * Why a card agent stopped a card with yield_card instead of finishing it. `note` holds the
 * model's words for the planner and a person; the code never branches on it.
 */
export const CardYieldReason = JsonTaggedUnion({
  /** Out-of-scope prerequisite work must be done first. */
  MissingPrerequisite: { note: Schema.String },
  /** The card is too large and should be split. */
  TooLarge: { note: Schema.String },
  /** A rule or decision the card depends on is unclear. */
  RuleUnclear: { note: Schema.String },
});
export type CardYieldReason = typeof CardYieldReason.Type;

/** Why the loop stopped or delayed a card, as the board shows it. */
export const CardHoldReason = JsonTaggedUnion({
  RetryBackoff: { failure: CardFailure },
  /**
   * The orchestrator model replaces the card; no failure when a person asked for it. `awaitingUser`
   * once a planner run told about it ended and left the card blocked: it waits for the user.
   */
  ReplanRequested: {
    failure: Schema.NullOr(CardFailure),
    awaitingUser: Schema.optionalKey(Schema.Boolean),
  },
  RepeatedFailure: { failure: CardFailure },
  MergeConflict: { files: Schema.Array(Schema.String) },
  /**
   * The queue dead-lettered the card's item: its payload could not be read. Items an earlier
   * version dead-lettered after three deliveries keep it too.
   */
  DeadLettered: {},
  /** The orchestrator model stopped the card or asks a person about it after a Goal change. */
  GoalChanged: { note: Schema.String },
  UpstreamRegressed: { verdict: VerdictFailure },
  /** The card agent stopped the card with yield_card; no failure penalty. */
  Yielded: { reason: CardYieldReason },
  /**
   * A stakeholder's answer changed a choice the card was built on (4-A 재조정); the card waits
   * without a failure penalty until the planner marks it reconciled.
   */
  QuestionReconciling: { questionIds: Schema.Array(Schema.String) },
});
export type CardHoldReason = typeof CardHoldReason.Type;

/** The failure as revision details and logs name it: tags only, never a model's words. */
export const failureCode = CardFailure.match({
  Agent: (failure) => `agent_${failure.code}`,
  CutOff: (failure) => `cut_off_${failure.code}`,
  Worktree: (failure) => `worktree_${failure.reason}`,
  Verification: (failure) => `verification_${verdictFailureName(failure.verdict)}`,
  GoalBranchKeptMoving: () => "goal_branch_kept_moving",
  Defect: () => "defect",
});
