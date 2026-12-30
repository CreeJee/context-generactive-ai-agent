import { Schema } from "effect";
import { AgentAssumption, DomainQuestion } from "../questions/contracts.ts";
import { OverlayStatus, WikiDiff } from "../wiki/contracts.ts";
import { SupervisedRetryHealth } from "../runtime/supervised-retry.ts";
import { GoalTaskStatus } from "../goals/goal-task.ts";
import { GoalTaskPendingReason, VerdictFailure } from "./goal-task-failure-reasons.ts";
import { DecisionKind } from "./developer-decision-schema.ts";
import { jsonLabeled, JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * Goal boards, decisions and project board settings as the page reads and answers them. This
 * module imports no server code, so the browser bundle can use it; `developer-decision.ts`,
 * `goal-merge-settings.ts`, `goal-task-attempts.ts` and `board-edits.ts` keep them.
 */

export const GoalMergeBriefingView = Schema.Struct({
  specVersion: Schema.optionalKey(Schema.String),
  goalInstanceId: Schema.String,
  overlayStatus: Schema.NullOr(OverlayStatus),
  wikiDiff: WikiDiff,
  questions: Schema.Struct({
    implementedDefaults: Schema.Array(DomainQuestion),
    answered: Schema.Array(DomainQuestion),
    reconcilingCount: Schema.Int,
  }),
  assumptions: Schema.Array(AgentAssumption),
  canRelease: Schema.Boolean,
});
export type GoalMergeBriefingView = typeof GoalMergeBriefingView.Type;

/** Branches a project's Goals never merge into on their own. */
export const ProtectedBranches = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)),
);

/** A person's answer; its tag must be the request's kind. */
export const DecisionAnswer = JsonTaggedUnion({
  IntegrationConflict: { choice: Schema.Literals(["resolved", "rework", "stop"]) },
  ImpactUnclear: { choice: Schema.Literals(["continue", "replace", "stop"]) },
  RetryExhausted: { choice: Schema.Literals(["requeue", "stop"]) },
  ProtectedBranchMerge: { choice: Schema.Literals(["create_pr", "manual_merge"]) },
  MergeConflict: { choice: Schema.Literals(["resolved", "stop"]) },
  FileOverlap: { choice: Schema.Literals(["wait", "proceed"]) },
  /** No choice skips the spec verification. */
  SpecVerificationRejected: { choice: Schema.Literals(["redesign", "update_wiki"]) },
  GoalMergeReview: { choice: Schema.Literals(["merge", "create_pr", "manual_merge", "rework"]) },
});
export type DecisionAnswer = typeof DecisionAnswer.Type;

type GoalMergeReviewChoice = (typeof DecisionAnswer.cases.GoalMergeReview.Type)["choice"];

/**
 * The answers a GoalMergeReview takes: an unprotected target merges, a protected one takes a pull
 * request (only with the GitHub CLI) or a manual merge; rework is always offered.
 */
export const goalMergeReviewChoices = (facts: {
  readonly protectedBranch: boolean;
  readonly prAvailable: boolean;
}): ReadonlyArray<GoalMergeReviewChoice> =>
  facts.protectedBranch
    ? facts.prAvailable
      ? ["create_pr", "manual_merge", "rework"]
      : ["manual_merge", "rework"]
    : ["merge", "rework"];

/**
 * The Goal task id of Goal-level requests. They are about the Goal's merge into the user's branch, not
 * a Goal task, so they move no Goal task. A worktree Goal task id cannot start with `@`.
 */
export const goalWideDecisionId = "@goal";

/** Why a wait ended without an answer. A close is never an answer, and never a refusal. */
export const DecisionCloseReason = Schema.Literals([
  "planner_cancelled",
  "goal_replaced",
  "goal_task_stopped",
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
  goalTaskId: Schema.String,
  /** The latest facts Goal orchestration saw at the occasion. */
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

/** A change of the Goal that its Goal tasks are not classified against yet. */
export const GoalChange = Schema.TaggedStruct("GoalChanged", {
  fromVersion: Schema.Int,
  toVersion: Schema.Int,
  /**
   * The Goal tasks the change may concern, which wait until they are classified; the board's other
   * Goal tasks go on. A change saved without this field concerns every Goal task.
   */
  goalTasks: Schema.optionalKey(Schema.Array(Schema.String)),
}).pipe(jsonLabeled);
export type GoalChange = typeof GoalChange.Type;

export const BoardMode = Schema.Literals(["worktree", "sequential"]);
export type BoardMode = typeof BoardMode.Type;

/** What Goal orchestration knows about a Goal task beyond the Plan. */
export const RunningBoardGoalTaskView = Schema.Struct({
  goalTaskId: Schema.String,
  status: GoalTaskStatus,
  /** Why Goal orchestration stopped or delayed the Goal task. */
  reason: Schema.NullOr(GoalTaskPendingReason),
  failures: Schema.Finite,
  replans: Schema.Finite,
  /** Goal branch conflicts the Goal task was sent to resolve since it last joined the Goal branch. */
  conflictRounds: Schema.Finite,
  /** Clock milliseconds before which the Goal task is not assigned again. */
  notBefore: Schema.NullOr(Schema.Finite),
  /** The Goal branch commit the Goal task's work landed as; null before the Goal task merge. */
  commitSha: Schema.NullOr(Schema.String),
});
export type RunningBoardGoalTaskView = typeof RunningBoardGoalTaskView.Type;

/**
 * Where a Goal task's work is on disk, for the person asked to look at it or fix it by hand. It is read
 * apart from the board and the decisions, so a path never rides along in them.
 */
export const GoalTaskFolderView = Schema.Struct({
  /** The folder the Goal task's tools run in. */
  folder: Schema.String,
  /** The Goal task's branch; null when the Goal tasks run in the project itself. */
  branch: Schema.NullOr(Schema.String),
});
export type GoalTaskFolderView = typeof GoalTaskFolderView.Type;

/** Another Goal of the project, as a Goal this one can wait for. */
export const OtherGoalView = Schema.Struct({
  goalInstanceId: Schema.String,
  sessionId: Schema.String,
  sessionTitle: Schema.NullOr(Schema.String),
  statement: Schema.NullOr(Schema.String),
  merge: Schema.NullOr(GoalMergeState),
});
export type OtherGoalView = typeof OtherGoalView.Type;

/**
 * How the Goal Scheduler treats the board's Goal. Its place in the priority tree is the
 * project board's business (`GoalExecutionOrder`), not the Goal's own.
 */
export const GoalMergeSettingsView = Schema.Struct({
  /** The branch the Goal merges into; none when the board started on a detached HEAD. */
  targetBranch: Schema.NullOr(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  /** The Goals it depends on that have not merged yet; while any remain it takes no slots. */
  waitingOn: Schema.Array(Schema.String),
  merge: Schema.NullOr(GoalMergeState),
  upstreamPending: Schema.Boolean,
  otherGoals: Schema.Array(OtherGoalView),
});
export type GoalMergeSettingsView = typeof GoalMergeSettingsView.Type;

/** An expected result whose verification ended without a result, and why. */
const UnverifiedExpectedResult = Schema.Struct({
  expectedResultId: Schema.String,
  failure: VerdictFailure,
  needsUser: Schema.Boolean,
});

/** The session's Goal board as Goal orchestration sees it. */
export const RunningBoardView = Schema.Struct({
  goalInstanceId: Schema.String,
  mode: BoardMode,
  goalChange: Schema.NullOr(GoalChange),
  goalTasks: Schema.Array(RunningBoardGoalTaskView),
  mergeSettings: Schema.NullOr(GoalMergeSettingsView),
  /** How Goal orchestration stands; a stopped one waits for `restartOrchestration`. */
  orchestration: SupervisedRetryHealth,
  /**
   * The board stopped waking its planner: it woke it several times in a row and no new expected
   * result was met. A user statement in the conversation wakes it again.
   */
  plannerStalled: Schema.Boolean,
  /** The user paused the Goal: the board starts no new Goal task; Goal tasks already running finish. */
  goalPaused: Schema.Boolean,
  /** Each remaining Goal task is suspended or depends on a suspended Goal task. */
  allGoalTasksSuspended: Schema.Boolean,
  /**
   * Goal tasks whose last verification ended without a result, and why; they stay in verify waiting
   * for a new one. `needsUser` when only a person can unblock it (`verdictNeedsUser`), so the
   * planner does not verify it again.
   */
  unverifiedGoalTasks: Schema.Array(
    Schema.Struct({
      goalTaskId: Schema.String,
      failure: VerdictFailure,
      needsUser: Schema.Boolean,
    }),
  ),
  /**
   * Expected results whose last verification ended without a result, and why; they wait for a new
   * one, with `needsUser` as above.
   */
  unverifiedExpectedResults: Schema.Array(UnverifiedExpectedResult),
  /**
   * Why the Goal-level verification of the Goal branch's head ended without a result; it waits for
   * a new one like the expected results above. A rejection is `schedule.merge`'s alone.
   */
  unverifiedGoal: Schema.NullOr(
    Schema.Struct({ failure: VerdictFailure, needsUser: Schema.Boolean }),
  ),
});
export type RunningBoardView = typeof RunningBoardView.Type;

/** A Goal that started running as a Goal board, and how its Goal tasks run. */
export const BoardStarted = Schema.Struct({ goalInstanceId: Schema.String, mode: BoardMode });
export type BoardStarted = typeof BoardStarted.Type;

/** Why a Goal cannot start as a board: no Goal, no executing Plan, or no usable worktree. */
export const BoardStartRefusalReason = Schema.Literals([
  "goal_missing",
  "plan_not_executing",
  "worktree_unavailable",
  "spec_not_approved",
]);

/** Why the board's state does not fit a board edit. */
export const BoardIntentRefusalReason = Schema.Literals([
  "board_not_running",
  "goal_task_missing",
  "goal_task_running",
  /**
   * Only the planner's tools raise these two, so no page gets them. `request_missing` is also
   * a decision's 404.
   */
  "request_missing",
  "request_resolved",
  "reassign_needs_edit",
  "no_goal_change",
  "goal_task_not_blocked",
  "goal_task_not_running",
  "reorder_across_columns",
  /** A Goal task waiting for a person's decision stays until it is answered or cancelled. */
  "goal_task_waiting",
  /** Other Goal tasks of the Plan depend on it; they would be left waiting for nothing. */
  "goal_task_has_dependents",
  /** The transfer target is this Plan, another project's conversation, or has no Plan. */
  "transfer_target_invalid",
  /** The board runs its Goal tasks one at a time in the project; there is no Goal branch to move. */
  "not_worktree",
  /** The Goal's merge into its target has begun; it stays on the branch it is merging into. */
  "merge_started",
  /** The project has no branch checked out to target. */
  "detached_head",
  /** The Goal branch has commits that neither branch holds; moving it would drop them. */
  "goal_has_work",
  /** Goal task branches of the Goal exist, cancelled Goal tasks' included; they started from the old head. */
  "goal_tasks_started",
  /** No verification of the board ended without a result. */
  "nothing_to_reverify",
  /** Every verification without a verdict needs a person first: a model, account limit or login. */
  "needs_user",
  /** The Goal task is a part of a part of a split; splitting it again would go past depth 2. */
  "split_too_deep",
]);

/** Why a Goal's dependencies or its place in the project's Goal Execution Order are refused. */
export const GoalMergeSettingsRefusalReason = Schema.Literals([
  "goal_missing",
  "self_dependency",
  "other_project",
  "dependency_cycle",
]);
