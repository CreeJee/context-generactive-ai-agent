import { Context, Effect, HashMap, Iterable, Layer, Match, Option, Schema } from "effect";
import { Tool } from "effect/ai";
import type { PlatformError } from "effect/PlatformError";
import type { SqlError } from "effect/sql";
import { actionUnion, eachAction } from "../each-action.ts";
import { ChangeEvents } from "../events/changes.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import {
  GoalTaskDraft,
  GoalTaskPatch,
  goalTaskTransitions,
  BoardEditRefused,
} from "../goals/board-edit-rules.ts";
import type { PlanDependenciesRejected } from "../goals/goal-task-dependencies.ts";
import {
  type PlanExpectedResultsRejected,
  unknownGoalTaskExpectedResultText,
} from "../goals/goal-task-expected-results.ts";
import {
  ExpectedResultVerdicts,
  expectedResultStandings,
  ExpectedResultStatus,
  expectedResultStatusWord,
  type ExpectedResultStanding,
} from "../goals/expected-result-verdicts.ts";
import { GoalStates, type GoalStateStorageError } from "../goals/goal-state.ts";
import { Boards } from "../goals/board.ts";
import { BoardAuthor, GoalTaskStatus } from "../goals/goal-task.ts";
import {
  ChangeDecision,
  GoalChangeVerdict,
  BoardEdits,
  type BoardIntentRefused,
} from "./board-edits.ts";
import type { BoardStorageFailed } from "./goal-task-attempts.ts";
import type { GoalMergeSettingsStorageFailed } from "./goal-merge-settings.ts";
import type { DeveloperDecisionRefused } from "./developer-decision.ts";
import type { PersistedQueueItemsFailed } from "./goal-task-queue-store.ts";
import type { GoalTaskWorktreeFailed } from "./worktree.ts";
import type { PlannerRequestReason } from "./planner-requests.ts";
import type { QuestionAnswerRefused, QuestionNotFound } from "../questions/contracts.ts";

/**
 * The planner's board tools. Goal orchestration runs the Goal tasks; the planner answers what Goal orchestration
 * cannot decide: replanning, users' change requests and a changed Goal. Each change is saved with
 * the calling run as its author.
 */

const GoalTaskId = Schema.String.annotate({
  identifier: "GoalTaskId",
  description: "A Goal task id on the board.",
});

/** A Goal task's status by its name in the code, which the board the model reads shows too. */
const ModelGoalTaskStatus = Schema.toType(GoalTaskStatus);

/*
 * The model writes plain keys (`action`, `verdict`, `decision`), not the engine's `_tag`;
 * the handlers turn them into the board actions' tagged unions.
 */

/** The model's verdict on one Goal task against a changed Goal. */
const VerdictInput = Schema.Union([
  Schema.Struct({ verdict: Schema.Literal("continue"), goalTaskId: GoalTaskId }),
  Schema.Struct({
    verdict: Schema.Literal("amend"),
    goalTaskId: GoalTaskId,
    patch: GoalTaskPatch,
    note: Schema.NonEmptyString,
  }),
  Schema.Struct({
    verdict: Schema.Literal("stop"),
    goalTaskId: GoalTaskId,
    reason: Schema.NonEmptyString,
  }),
  Schema.Struct({
    verdict: Schema.Literal("replace"),
    goalTaskId: GoalTaskId,
    goalTask: GoalTaskDraft,
  }),
  Schema.Struct({
    verdict: Schema.Literal("needs_decision"),
    goalTaskId: GoalTaskId,
    question: Schema.NonEmptyString,
  }),
]).pipe(Schema.toTaggedUnion("verdict"));

const toVerdict = VerdictInput.match({
  continue: ({ goalTaskId }) => GoalChangeVerdict.cases.Continue.make({ goalTaskId }),
  amend: ({ goalTaskId, patch, note }) =>
    GoalChangeVerdict.cases.Amend.make({ goalTaskId, patch, note }),
  stop: ({ goalTaskId, reason }) => GoalChangeVerdict.cases.Stop.make({ goalTaskId, reason }),
  replace: ({ goalTaskId, goalTask }) =>
    GoalChangeVerdict.cases.Replace.make({ goalTaskId, goalTask }),
  needs_decision: ({ goalTaskId, question }) =>
    GoalChangeVerdict.cases.NeedsDecision.make({ goalTaskId, question }),
});

/** Resolving a change request; a rejection carries the reason the user is shown. */
const ResolveChangeRequestInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("resolve_change_request"),
    requestId: Schema.Int,
    decision: Schema.Literals(["apply", "reassign"]),
  }),
  Schema.Struct({
    action: Schema.Literal("resolve_change_request"),
    requestId: Schema.Int,
    decision: Schema.Literal("reject"),
    reason: Schema.NonEmptyString,
  }),
]);

const toDecision = (request: typeof ResolveChangeRequestInput.Type): ChangeDecision =>
  Match.value(request).pipe(
    Match.discriminatorsExhaustive("decision")({
      apply: () => ChangeDecision.cases.Apply.make({}),
      reassign: () => ChangeDecision.cases.Reassign.make({}),
      reject: ({ reason }) => ChangeDecision.cases.Reject.make({ reason }),
    }),
  );

/** One change to the board; the tool description says what each does. */
const GoalBoardEdit = actionUnion([
  Schema.Struct({
    action: Schema.Literal("split"),
    goalTaskId: GoalTaskId,
    parts: Schema.Array(GoalTaskDraft).pipe(Schema.check(Schema.isMinLength(2))),
  }),
  Schema.Struct({
    action: Schema.Literal("merge"),
    goalTaskIds: Schema.Array(GoalTaskId).pipe(Schema.check(Schema.isMinLength(2))),
    goalTask: GoalTaskDraft,
  }),
  Schema.Struct({
    action: Schema.Literal("mark_reconciled"),
    questionIds: Schema.optional(Schema.Array(Schema.String)),
    reconciledGoalTaskIds: Schema.Array(GoalTaskId),
  }),
  Schema.Struct({
    action: Schema.Literal("insert_prerequisite"),
    goalTask: GoalTaskDraft,
    goalTaskIds: Schema.Array(GoalTaskId).pipe(Schema.check(Schema.isMinLength(1))),
  }),
  eachAction({ actions: ["cancel", "requeue"], fields: { goalTaskId: GoalTaskId } }),
  Schema.Struct({
    action: Schema.Literal("move"),
    goalTaskId: GoalTaskId,
    from: ModelGoalTaskStatus,
    to: ModelGoalTaskStatus,
  }),
  ...ResolveChangeRequestInput.members,
  Schema.Struct({
    action: Schema.Literal("apply_goal_change"),
    verdicts: Schema.Array(VerdictInput),
  }),
  eachAction({ actions: ["retarget", "reverify"], fields: {} }),
]);
const EditBoardInput = Schema.Struct({ edit: GoalBoardEdit });

/** What a board change can fail with; refusals are answered to the model, the rest fail the call. */
/** A refused move, with the Goal task's status now and the statuses it may move to from there. */
class MoveRefused extends Schema.TaggedError<MoveRefused, { readonly brand: unique symbol }>()(
  "MoveRefused",
  {
    reason: BoardEditRefused.fields.reason,
    status: ModelGoalTaskStatus,
    allowed: Schema.Array(ModelGoalTaskStatus),
  },
) {}

type ActionFailure =
  | BoardIntentRefused
  | BoardEditRefused
  | MoveRefused
  | DeveloperDecisionRefused
  | PlanDependenciesRejected
  | PlanExpectedResultsRejected
  | BoardStorageFailed
  | GoalTaskWorktreeFailed
  | GoalMergeSettingsStorageFailed
  | PersistedQueueItemsFailed
  | GoalStateStorageError
  | QuestionAnswerRefused
  | QuestionNotFound
  | SqlError.SqlError
  | PlatformError;

const readBoard = {
  name: "read_goal_board",
  description:
    "Read the Goal board: each Goal task's status and the expected results of the Goal it serves, why Goal orchestration stopped it (failures, replan requests, conflicts), users' pending change requests, the Goal tasks that wait until you classify them after the Goal changed (goalChange.goalTasks), the Goal tasks you added that wait for approval before they run (awaitingApproval), the status of each expected result of the Goal: unplanned (no Goal task serves it), in_progress (its Goal tasks are not done), awaiting_verification (its Goal tasks are done and the owner is judging it), met or not_met (the owner's verdict on the Goal branch), the Goal task verifications that ended without a verdict and why (unjudgedGoalTasks; needsUser when only the user can unblock one), the expected result verifications that ended without a verdict and why (unjudgedExpectedResults; needsUser when only the user can unblock one), the Goal-level verification of the Goal branch when it ended without a verdict (unjudgedGoal), and the Goal's merge (schedule.merge; VerifyFailed there is the Goal-level verification of the Goal branch's head now).",
  parameters: Tool.EmptyParams,
} as const;

const editBoard = {
  name: "edit_goal_board",
  description: `Change the Goal board; edit.action picks the change:
- split: replace a Goal task that is not running with smaller Goal tasks. The parts keep its dependencies, and Goal tasks that depended on it wait for every part.
- merge: replace Goal tasks that are not running with one Goal task that does all of their work. Goal tasks that depended on any of them depend on the new Goal task.
- insert_prerequisite: add one Goal task for work that Goal tasks stopped with a MissingPrerequisite decision request need first. Every Goal task in goalTaskIds must be blocked with a DecisionRequested pending reason; each comes to depend on the new Goal task, restarts in a fresh agent conversation on a clean worktree from the Goal HEAD (its failure streak kept) and goes to backlog, so it becomes ready once the new Goal task is done. List every Goal task asking for the same work in one call.
- mark_reconciled: after adapting the board to domain question answers (question_answered), mark those questions reconciled (questionIds; every reconciling question of the Goal when omitted). The Goal tasks in reconciledGoalTaskIds lose their QuestionReconciling pending reason; blocked ones go back to ready, or backlog while a dependency is unfinished, keeping their failure streak.
- cancel: take a Goal task off the board. A running attempt is stopped; the Goal task's work stays on its branch.
- move: move a Goal task between statuses. Moving a running Goal task stops its attempt. Moving a blocked Goal task back to ready after replanning it starts a new failure streak; the next repeated failure goes to a person. A refused move answers the Goal task's status now and the statuses it may move to.
- requeue: put a blocked Goal task the queue dead-lettered back on the queue. It continues in its worktree.
- resolve_change_request: resolve a user's pending change to a running Goal task. decision apply continues the Goal task with the change at once, reassign applies it and restarts the Goal task in a fresh agent conversation, reject keeps the Goal task as it is and records your reason for the user.
- apply_goal_change: after the Goal changed, give one verdict per Goal task goalChange.goalTasks names (a Goal task without one continues): continue, amend (change the Goal task and tell its agent), stop (block it with a reason), replace (a new Goal task takes its place) or needs_decision (a person decides). Only Goal tasks serving a changed or dropped expected result wait, or every unfinished Goal task when the statement, constraints or non-goals changed; the others keep running. The waiting Goal tasks go on once this is saved.
- reverify: run again the verifications that ended without a verdict: the Goal tasks in unjudgedGoalTasks, the expected results in unjudgedExpectedResults and the Goal in unjudgedGoal whose needsUser is false. Refused with needs_user when every such verification waits for the user (no verifier model chosen, its account's limit spent or its login refused), or nothing_to_reverify.
- retarget: make the branch checked out in the project now the Goal's target (the board's schedule.targetBranch) and restart the Goal branch from it, so new Goal tasks start from that branch. Only before the Goal has work of its own; refused with not_worktree, merge_started, detached_head, goal_has_work (the Goal branch has commits neither branch holds) or goal_tasks_started (branches ctx/goal-task/<goalInstanceId>/* exist, cancelled Goal tasks' included).
A new or changed Goal task names in expectedResults the ids of the current Goal's expected results it serves; an id the Goal does not have refuses the change with plan_expected_results_rejected.`,
  parameters: EditBoardInput,
} as const;

/** An expected result's status as the model reads it: plain keys, the status a word. */
const expectedResultView = ({
  expectedResultId,
  expectedResultText,
  status,
}: ExpectedResultStanding) => ({
  id: expectedResultId,
  text: expectedResultText,
  status: expectedResultStatusWord(status),
  ...ExpectedResultStatus.match(status, {
    Unplanned: () => ({}),
    InProgress: ({ pending }) => ({ pendingGoalTasks: pending }),
    AwaitingVerification: ({ stale }) => ({ earlierVerdictStale: stale }),
    Met: ({ summary }) => ({ verdict: summary }),
    NotMet: ({ summary }) => ({ verdict: summary }),
  }),
});

const make = Effect.gen(function* () {
  const events = yield* ChangeEvents;
  const boards = yield* Boards;
  const goalStates = yield* GoalStates;
  const expectedResultVerdicts = yield* ExpectedResultVerdicts;
  const runtime = yield* Effect.context<BoardEdits | Boards>();

  /** The tools' calls in `sessionId`, each change saved as the run `runId`'s. */
  const callsFor = (sessionId: string, runId: string) => {
    const author: BoardAuthor = BoardAuthor.cases.Run.make({ runId });
    /**
     * Runs a board change and tells pages the board moved. A refusal changed nothing: it is the
     * call's answer and tells no one.
     */
    const change = <A>(
      effect: (boardEdits: BoardEdits["Service"]) => Effect.Effect<A, ActionFailure>,
    ) =>
      Effect.flatMap(BoardEdits, effect).pipe(
        Effect.tap(() => events.publishSession(sessionId, "run-state")),
        Effect.catchTags({
          BoardIntentRefused: (refused) =>
            Effect.succeed({ error: "board_intent_refused" as const, reason: refused.reason }),
          BoardEditRefused: (refused) =>
            Effect.succeed({ error: "board_edit_refused" as const, reason: refused.reason }),
          MoveRefused: ({ reason, status, allowed }) =>
            Effect.succeed({ error: "board_edit_refused" as const, reason, status, allowed }),
          DeveloperDecisionRefused: (refused) =>
            Effect.succeed({
              error: "developer_decision_refused" as const,
              reason: refused.reason,
            }),
          PlanDependenciesRejected: () =>
            Effect.succeed({ error: "plan_dependencies_rejected" as const }),
          QuestionAnswerRefused: (refused) =>
            Effect.succeed({ error: "question_answer_refused" as const, reason: refused.reason }),
          QuestionNotFound: ({ questionId }) =>
            Effect.succeed({ error: "question_not_found" as const, questionId }),
          PlanExpectedResultsRejected: (rejected) =>
            Effect.succeed({
              error: "plan_expected_results_rejected" as const,
              issues: rejected.unknown.map(unknownGoalTaskExpectedResultText),
            }),
        }),
        Effect.provideContext(runtime),
      );
    /** A refused move answered with the Goal task's status now and where it may go from there. */
    const refusedMove = (goalTaskId: string) => (refused: BoardEditRefused) =>
      Effect.flatMap(boards.view(sessionId), (board) => {
        const status = board.goalTasks.find(({ goalTask }) => goalTask.id === goalTaskId)?.goalTask
          .status;
        return Effect.fail(
          status === undefined
            ? refused
            : MoveRefused.make({
                reason: refused.reason,
                status,
                allowed: goalTaskTransitions[status],
              }),
        );
      });

    return {
      readBoard: () =>
        Effect.gen(function* () {
          return yield* Option.match(yield* (yield* BoardEdits).view(sessionId), {
            onNone: () => Effect.succeed({ error: "board_not_running" as const }),
            onSome: (view) =>
              Effect.gen(function* () {
                const board = yield* boards.view(sessionId);
                const state = yield* goalStates.get(sessionId);
                const titles = HashMap.fromIterable(
                  Iterable.map(board.goalTasks, ({ goalTask }) => [goalTask.id, goalTask]),
                );
                const expectedResults = expectedResultStandings({
                  expectedResults: state.goal?.expectedResults ?? [],
                  goalTasks: state.plan?.goalTasks ?? [],
                  latest: yield* expectedResultVerdicts.latest(view.goalInstanceId),
                });
                return {
                  ...view,
                  goalTasks: view.goalTasks.map((goalTask) => {
                    const found = Option.getOrUndefined(HashMap.get(titles, goalTask.goalTaskId));
                    return {
                      ...goalTask,
                      title: found?.title ?? "",
                      dependsOn: found?.dependsOn ?? [],
                      expectedResults: found?.expectedResults ?? [],
                      awaitingApproval: found?.approval !== undefined,
                    };
                  }),
                  pendingChanges: board.pendingChanges,
                  expectedResults: expectedResults.map(expectedResultView),
                };
              }),
          });
        }).pipe(Effect.provideContext(runtime)),

      editBoard: ({ edit }: typeof EditBoardInput.Type) =>
        change((boardEdits) =>
          Match.value(edit).pipe(
            Match.discriminatorsExhaustive("action")({
              split: ({ goalTaskId, parts }) =>
                boardEdits.splitGoalTask(sessionId, goalTaskId, parts, author),
              merge: ({ goalTaskIds, goalTask }) =>
                boardEdits.mergeGoalTasks(sessionId, goalTaskIds, goalTask, author),
              insert_prerequisite: ({ goalTask, goalTaskIds }) =>
                boardEdits.insertPrerequisite(sessionId, goalTask, goalTaskIds, author),
              mark_reconciled: ({ questionIds, reconciledGoalTaskIds }) =>
                boardEdits.markReconciled(
                  { sessionId, questionIds, reconciledGoalTaskIds },
                  author,
                ),
              cancel: ({ goalTaskId }) => boardEdits.cancelGoalTask(sessionId, goalTaskId, author),
              move: ({ goalTaskId, from, to }) =>
                boardEdits
                  .moveGoalTask(sessionId, { goalTaskId, from, to }, author)
                  .pipe(Effect.catchTag("BoardEditRefused", refusedMove(goalTaskId))),
              requeue: ({ goalTaskId }) =>
                Effect.map(
                  boardEdits.requeueGoalTask(sessionId, goalTaskId, author),
                  (requeued) => ({
                    requeued,
                  }),
                ),
              resolve_change_request: (request) =>
                boardEdits.resolveChangeRequest(
                  sessionId,
                  request.requestId,
                  toDecision(request),
                  author,
                ),
              apply_goal_change: ({ verdicts }) =>
                boardEdits.applyGoalChange(sessionId, verdicts.map(toVerdict), author),
              retarget: () => boardEdits.retarget(sessionId),
              reverify: () => boardEdits.rerunUnjudgedVerifications(sessionId),
            }),
          ),
        ),
    };
  };

  return {
    /** The board tools of a run in `sessionId`. */
    toolsFor(sessionId: string, runId: string): RunTool[] {
      const calls = callsFor(sessionId, runId);
      return [
        runTool({ ...readBoard, handler: calls.readBoard }),
        runTool({ ...editBoard, handler: calls.editBoard }),
      ];
    },
  };
});

/** Board tools of a session whose Goal runs as a Goal board. */
export class BoardTools extends Context.Service<BoardTools, Effect.Success<typeof make>>()(
  "memory-agent/goal-board/tools/BoardTools",
) {
  static readonly layer = Layer.effect(BoardTools, make);
}

export const boardInstructions = `This Goal runs as a Goal board. The Goal Scheduler selects ready Goal tasks. Goal orchestration assigns them to Goal task agents and verifies their work. In Git Worktree mode it squashes each verified change into the Goal branch. You do not execute Goal tasks or mark their progress yourself.
Your part is what Goal orchestration cannot decide. Read the board with read_goal_board, then change it with edit_goal_board:
- A blocked Goal task with a replan request: split, merge or cancel it, or change its fields with edit_plan, then move it back to ready.
- A user's change request to a running Goal task: resolve_change_request (apply, reassign, or reject with a reason).
- A changed Goal: apply_goal_change for the Goal tasks in goalChange.goalTasks; they wait for it. A new expected result keeps no Goal task waiting: add Goal tasks for it.
- A blocked Goal task with a DecisionRequested pending reason: its agent stopped it with request_goal_task_decision. Read the reason and note: MissingPrerequisite needs a Goal task for the missing work: give the Goal tasks whose notes ask for the same work one insert_prerequisite call listing them all, never one Goal task each. TooLarge needs a split, RuleUnclear needs a decision or a question to the user.
- Goal tasks with a QuestionReconciling pending reason: a domain question answer changed a choice they were built on. Adapt the board to the new choice (edit, add or split Goal tasks; never reopen done Goal tasks: add Goal tasks instead), then mark_reconciled with the question ids and the Goal tasks that may continue.
- A blocked Goal task whose deliveries ran out: requeue once the cause is understood.
- The user asks the board to target the branch they now have checked out: retarget.
- An expected result of the Goal that is unplanned or not_met: add Goal tasks that serve it (their expectedResults name its id), reading a not_met verdict for what is missing.
- A verification that ended without a verdict (unjudgedGoalTasks, unjudgedExpectedResults, unjudgedGoal) is not work that failed: do not add Goal tasks for it or re-run the Goal task. reverify it once when its failure is passing, such as the provider failing or limiting requests. When needsUser is set, or reverify is refused with needs_user, tell the user what to change (the verifier's model or account in settings) and that they can verify again from the board.
Goal tasks you add while the board runs wait for approval (awaitingApproval) before Goal orchestration assigns them: the project's permission mode decides who approves them (the user in ask, a reviewer model in auto, nobody in full). The Goal tasks already approved keep running meanwhile; do not add the same Goal tasks again.
The verifier judges each expected result once its Goal tasks are done. When every expected result is met the owner merges the Goal branch and completes the Goal and its Plan; you never record their completion.
Goal tasks in developer_decision wait for a person; do not move them yourself unless the user tells you to.`;

const reasonText = {
  goal_changed:
    "The Goal changed: classify the Goal tasks waiting for it with edit_goal_board apply_goal_change.",
  replan_requested: "A Goal task keeps failing and asks to be replanned.",
  change_requested:
    "A user asked to change a running Goal task: resolve it with resolve_change_request.",
  expected_results_open:
    "An expected result of the Goal is unplanned or not_met: add Goal tasks that serve it.",
  file_overlap:
    "A Goal task's expected files overlap a running Goal task of another Goal; the later Goal task waits. Reorder or split Goal tasks if waiting is not right.",
  goal_unverified:
    "The Goal-level verification rejected the Goal branch: add or replan Goal tasks to fix it; the merge is verified again once they are done.",
  verifications_unjudged:
    "The verification of a Goal task, an expected result or the Goal ended without a verdict: reverify it if its failure is passing, or tell the user what to change; do not add Goal tasks for it or re-run the Goal task.",
  upstream_regressed:
    "Another Goal merged into this Goal's target and a finished Goal task no longer passes: add Goal tasks to fix it.",
  goal_task_decision_requested:
    "A Goal task agent stopped its Goal task with request_goal_task_decision: read each such Goal task's reason and note on the board. MissingPrerequisite: merge the requests that ask for the same work into one insert_prerequisite call listing every such Goal task. TooLarge: split the Goal task. RuleUnclear: decide or ask the user.",
  question_answered:
    "A domain question was answered with a choice other than the one the work followed, before the merge. The Goal tasks it affects wait with a QuestionReconciling pending reason (running ones were stopped without a failure; done Goal tasks stay done). Change, add or split Goal tasks for the new choice, then call edit_goal_board mark_reconciled with the question ids and the Goal tasks that may continue; the Goal does not verify or merge until then.",
} as const satisfies { readonly [Reason in PlannerRequestReason]: string };

/** The automatic follow-up prompt when Goal orchestration needs the model. */
export const plannerRequestPrompt = (reasons: readonly PlannerRequestReason[]) =>
  [
    "This is an automatic Goal board follow-up, not a new user request or approval. Read the board with read_goal_board and handle:",
    ...reasons.map((reason) => `- ${reasonText[reason]}`),
  ].join("\n");
