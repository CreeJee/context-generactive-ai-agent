import { Schema } from "effect";
import { LoopHealth } from "../runtime/loop-health.ts";
import { CardStatus } from "../workflow/card.ts";
import { CardHoldReason, VerdictFailure } from "./failures.ts";
import { DecisionKind, SpecVerificationRejectedTag } from "./developer-decision-schema.ts";
import { jsonLabeled, jsonTagged, JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * Kanban boards, decisions and project kanban settings as the page reads and answers them. This
 * module imports no server code, so the browser bundle can use it; `developer-decision.ts`,
 * `goal-schedules.ts`, `card-attempts.ts` and `board-actions.ts` keep them.
 */

/** Branches a project's Goals never merge into on their own. */
export const ProtectedBranches = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)),
);

/** A person's answer; its tag must be the request's kind. */
export const DecisionAnswer = Schema.Union([
  Schema.TaggedStruct("IntegrationConflict", {
    choice: Schema.Literals(["resolved", "rework", "stop"]),
  }).pipe(jsonTagged),
  Schema.TaggedStruct("ImpactUnclear", {
    choice: Schema.Literals(["continue", "replace", "stop"]),
  }).pipe(jsonTagged),
  Schema.TaggedStruct("RetryExhausted", {
    choice: Schema.Literals(["requeue", "stop"]),
  }).pipe(jsonTagged),
  Schema.TaggedStruct("ProtectedBranchMerge", {
    choice: Schema.Literals(["create_pr", "manual_merge"]),
  }).pipe(jsonTagged),
  Schema.TaggedStruct("MergeConflict", {
    choice: Schema.Literals(["resolved", "stop"]),
  }).pipe(jsonTagged),
  Schema.TaggedStruct("FileOverlap", {
    choice: Schema.Literals(["wait", "proceed"]),
  }).pipe(jsonTagged),
  /** No choice skips the spec verification. */
  Schema.Struct({
    _tag: SpecVerificationRejectedTag,
    choice: Schema.Literals(["redesign", "update_wiki"]),
  }).pipe(Schema.encodeKeys({ _tag: "type" })),
  Schema.TaggedStruct("PreReleaseReview", {
    choice: Schema.Literals(["merge", "create_pr", "manual_merge", "rework"]),
  }).pipe(jsonTagged),
]).pipe(Schema.toTaggedUnion("_tag"));
export type DecisionAnswer = typeof DecisionAnswer.Type;

type PreReleaseChoice = (typeof DecisionAnswer.cases.PreReleaseReview.Type)["choice"];

/**
 * The answers a PreReleaseReview takes: an unprotected target merges, a protected one takes a pull
 * request (only with the GitHub CLI) or a manual merge; rework is always offered.
 */
export const preReleaseChoices = (facts: {
  readonly protectedBranch: boolean;
  readonly prAvailable: boolean;
}): ReadonlyArray<PreReleaseChoice> =>
  facts.protectedBranch
    ? facts.prAvailable
      ? ["create_pr", "manual_merge", "rework"]
      : ["manual_merge", "rework"]
    : ["merge", "rework"];

/**
 * The card id of Goal-level requests. They are about the Goal's merge into the user's branch, not
 * a card, so they move no card. A worktree card id cannot start with `@`.
 */
export const goalDecisionCardId = "@goal";

/** Why a wait ended without an answer. A close is never an answer, and never a refusal. */
export const DecisionCloseReason = Schema.Literals([
  "orchestrator_cancelled",
  "goal_replaced",
  "card_stopped",
]);
export type DecisionCloseReason = typeof DecisionCloseReason.Type;

const State = JsonTaggedUnion({
  Pending: {},
  Answered: { answer: DecisionAnswer },
  Closed: { reason: Schema.NullOr(DecisionCloseReason) },
});
export type DecisionState = typeof State.Type;

export const DeveloperDecisionRequest = Schema.Struct({
  requestId: Schema.String,
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  /** The latest facts the orchestrator saw at the occasion. */
  kind: DecisionKind,
  /** Which facts `kind` is, counting from 1; an answer names it. */
  factsSeq: Schema.Finite,
  /** The facts changed after the request first asked. */
  factsChanged: Schema.Boolean,
  createdAt: Schema.Finite,
  state: State,
});
export type DeveloperDecisionRequest = typeof DeveloperDecisionRequest.Type;

/** Where a Goal's merge into its target branch stands. Only metadata, never provider text. */
export const GoalMergeState = JsonTaggedUnion({
  /** Taking in the target stopped on conflicts in `files`; an agent resolves them on the Goal branch. */
  ResolvingConflict: { files: Schema.Array(Schema.String) },
  /** The Goal branch at `head` is being verified as a whole. */
  Verifying: { head: Schema.String },
  /** The Goal-level verification failed at `head`; a new Goal branch commit is verified again. */
  VerifyFailed: { head: Schema.String, verdict: VerdictFailure },
  /** The target is checked out with uncommitted changes there; the merge waits for them. */
  WaitingWorktree: { head: Schema.String, worktree: Schema.String },
  /** The target kept moving while the merge ran; the next look tries again. */
  TargetMoving: {},
  /** A person decides (protected branch or conflict); the request names the wait. */
  AwaitingDecision: { requestId: Schema.String },
  Merged: { commit: Schema.String },
  /** The person merges by hand; the Goal branch stays. */
  ManualMerge: {},
  /** The push and pull request ran without a recorded result. Never run again on its own. */
  PullRequestPending: {},
  PullRequestCreated: { url: Schema.String },
  /** The owner stopped while a pull request was being made; a person checks what happened. */
  PullRequestUncertain: {},
  PullRequestFailed: { stage: Schema.Literals(["push", "create"]) },
  Stopped: {
    reason: Schema.Literals(["no_target", "target_missing", "conflict_stopped", "goal_replaced"]),
  },
});
export type GoalMergeState = typeof GoalMergeState.Type;

/** A Goal instance stopped by the orchestrator until its cards are classified against a new Goal. */
export const AssignmentHold = Schema.TaggedStruct("GoalChanged", {
  fromVersion: Schema.Int,
  toVersion: Schema.Int,
  /**
   * The cards the change may concern, held until they are classified; the board's other cards go
   * on. Holds saved before cards were named hold every card.
   */
  cards: Schema.optionalKey(Schema.Array(Schema.String)),
}).pipe(jsonLabeled);
export type AssignmentHold = typeof AssignmentHold.Type;

export const KanbanMode = Schema.Literals(["worktree", "sequential"]);
export type KanbanMode = typeof KanbanMode.Type;

/** What the loop knows about a card beyond the Plan. */
export const KanbanCardView = Schema.Struct({
  cardId: Schema.String,
  status: CardStatus,
  /** Why the loop stopped or delayed the card. */
  reason: Schema.NullOr(CardHoldReason),
  failures: Schema.Finite,
  replans: Schema.Finite,
  /** Goal branch conflicts the card was sent to resolve since it last joined the Goal branch. */
  conflictRounds: Schema.Finite,
  /** Clock milliseconds before which the card is not assigned again. */
  notBefore: Schema.NullOr(Schema.Finite),
  /** The Goal branch commit the card's work landed as; null before it integrates. */
  commitSha: Schema.NullOr(Schema.String),
});
export type KanbanCardView = typeof KanbanCardView.Type;

/**
 * Where a card's work is on disk, for the person asked to look at it or fix it by hand. It is read
 * apart from the board and the decisions, so a path never rides along in them.
 */
export const CardFolderView = Schema.Struct({
  /** The folder the card's tools run in. */
  folder: Schema.String,
  /** The card's branch; null when the cards run in the project itself. */
  branch: Schema.NullOr(Schema.String),
});
export type CardFolderView = typeof CardFolderView.Type;

/** Another kanban Goal of the project, as a Goal this one can wait for. */
export const KanbanGoalOption = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  statement: Schema.NullOr(Schema.String),
  merge: Schema.NullOr(GoalMergeState),
});
export type KanbanGoalOption = typeof KanbanGoalOption.Type;

/**
 * How the project scheduler treats the board's Goal. Its place in the priority tree is the
 * project board's business (`GoalOrder`), not the Goal's own.
 */
export const KanbanScheduleView = Schema.Struct({
  /** The branch the Goal merges into; none when the board started on a detached HEAD. */
  targetBranch: Schema.NullOr(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  /** The Goals it depends on that have not merged yet; while any remain it takes no slots. */
  waitingOn: Schema.Array(Schema.String),
  merge: Schema.NullOr(GoalMergeState),
  upstreamPending: Schema.Boolean,
  otherGoals: Schema.Array(KanbanGoalOption),
});
export type KanbanScheduleView = typeof KanbanScheduleView.Type;

/** An expected result whose verification ended without a verdict, and why. */
const UnjudgedExpectedResult = Schema.Struct({
  expectedResultId: Schema.String,
  failure: VerdictFailure,
  needsUser: Schema.Boolean,
}).pipe(Schema.encodeKeys({ expectedResultId: "outcomeId" }));

/**
 * The session's kanban board as the loop sees it; `releasedKanbanKeys` are the names it is sent
 * with.
 */
export const KanbanBoardView = Schema.Struct({
  goalInstanceId: Schema.String,
  mode: KanbanMode,
  goalChange: Schema.NullOr(AssignmentHold),
  cards: Schema.Array(KanbanCardView),
  schedule: Schema.NullOr(KanbanScheduleView),
  /** How the board's loop stands; a stopped one waits for `restartLoop`. */
  loop: LoopHealth,
  /**
   * The board stopped waking its planner: it woke it several times in a row and no new expected
   * result was met. A user statement in the conversation wakes it again.
   */
  plannerStalled: Schema.Boolean,
  /** The user paused the Goal: the board starts no new card; cards already running finish. */
  goalPaused: Schema.Boolean,
  /** Every card left waits for a person's hold (`boardAllHeld`); no card moves for it. */
  allHeld: Schema.Boolean,
  /**
   * Cards whose last verification ended without a verdict, and why; they stay in verify waiting
   * for a new one. `needsUser` when only a person can unblock it (`verdictNeedsUser`), so the
   * planner does not verify it again.
   */
  unjudgedCards: Schema.Array(
    Schema.Struct({ cardId: Schema.String, failure: VerdictFailure, needsUser: Schema.Boolean }),
  ),
  /**
   * Expected results whose last verification ended without a verdict, and why; they wait for a new
   * one, with `needsUser` as above.
   */
  unjudgedExpectedResults: Schema.Array(UnjudgedExpectedResult),
  /**
   * Why the Goal-level verification of the Goal branch's head ended without a verdict; it waits for
   * a new one like the expected results above. A rejection is `schedule.merge`'s alone.
   */
  unjudgedGoal: Schema.NullOr(
    Schema.Struct({ failure: VerdictFailure, needsUser: Schema.Boolean }),
  ),
});
export type KanbanBoardView = typeof KanbanBoardView.Type;

/** Names of a kanban board's fields that are sent as releases know them. */
export const releasedKanbanKeys = {
  unjudgedExpectedResults: "unjudgedOutcomes",
  unjudgedGoal: "goalCheck",
} as const;

/** A Goal that started running as a kanban board, and how its cards run. */
export const KanbanStarted = Schema.Struct({ goalInstanceId: Schema.String, mode: KanbanMode });
export type KanbanStarted = typeof KanbanStarted.Type;

/** Why a Goal cannot start as a board: no Goal, no executing Plan, or no usable worktree. */
export const KanbanStartRefusalReason = Schema.Literals([
  "goal_missing",
  "plan_not_executing",
  "worktree_unavailable",
  "spec_not_approved",
]);

/** Why the board's state does not fit a kanban action. */
export const KanbanActionRefusalReason = Schema.Literals([
  "not_kanban",
  "card_missing",
  "card_running",
  /**
   * Only the orchestrator's tools raise these two, so no page gets them. `request_missing` is also
   * a decision's 404.
   */
  "request_missing",
  "request_resolved",
  "reassign_needs_edit",
  "no_goal_change",
  "card_not_blocked",
  "card_not_running",
  "reorder_across_columns",
  /** A card waiting for a person's decision stays until it is answered or cancelled. */
  "card_waiting",
  /** Other cards of the Plan depend on it; they would be left waiting for nothing. */
  "card_has_dependents",
  /** The transfer target is this Plan, another project's conversation, or has no Plan. */
  "transfer_target_invalid",
  /** The board runs its cards one at a time in the project; there is no Goal branch to move. */
  "not_worktree",
  /** The Goal's merge into its target has begun; it stays on the branch it is merging into. */
  "merge_started",
  /** The project has no branch checked out to target. */
  "detached_head",
  /** The Goal branch has commits that neither branch holds; moving it would drop them. */
  "goal_has_work",
  /** Card branches of the Goal exist, cancelled cards' included; they started from the old head. */
  "cards_started",
  /** No verification of the board ended without a verdict. */
  "nothing_to_recheck",
  /** Every verification without a verdict needs a person first: a model, account limit or login. */
  "needs_user",
  /** The card is a part of a part of a split; splitting it again would go past depth 2. */
  "split_too_deep",
]);

/** Why a Goal's dependencies or its place in the project's Goal order are refused. */
export const GoalScheduleRefusalReason = Schema.Literals([
  "goal_missing",
  "self_dependency",
  "other_project",
  "dependency_cycle",
]);
