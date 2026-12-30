import {
  Array as EffectArray,
  Clock,
  Context,
  DateTime,
  Effect,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import { optionalProperty } from "../optional-property.ts";
import {
  BoardEdit,
  BoardEditRefused,
  BoardEditResult,
  GoalTaskApprovalChange,
  GoalTaskDraft,
  GoalTaskPatch,
  UserChange,
  goalTaskTransitions,
  type BoardIntent,
} from "../goals/board-edit-rules.ts";
import { BoardAuthor, GoalTaskStatus } from "../goals/goal-task.ts";
import { GoalStates, type GoalTask } from "../goals/goal-state.ts";
import { goalOrchestrationEdits } from "./goal-orchestration-edits.ts";
import { GoalTaskAttempts, plannerStalled, type BoardGoal } from "./goal-task-attempts.ts";
import {
  GoalTaskPendingReason,
  VerdictFailure,
  verdictNeedsUser,
} from "./goal-task-failure-reasons.ts";
import {
  DecisionScope,
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
  type DecisionCloseReason,
} from "./developer-decision.ts";
import { areAllGoalTasksSuspended } from "./all-goal-tasks-suspended.ts";
import { GoalOrchestration } from "./goal-orchestration.ts";
import {
  goalTaskBranchName,
  goalTaskWorktreeOperations,
  GoalTaskWorktrees,
  GoalRetarget,
  WorktreeDisposition,
} from "./worktree.ts";
import { Sessions } from "../sessions/sessions.ts";
import { GoalMergeState, GoalMergeSettingsStore, mergeHandedOff } from "./goal-merge-settings.ts";
import { DomainQuestions } from "../questions/questions.ts";
import {
  QuestionAnswerRefused,
  QuestionNotFound,
  type QuestionAnswer,
} from "../questions/contracts.ts";
import { suggestedGoalOf } from "../questions/markdown.ts";
import { GoalScheduler } from "./goal-scheduler.ts";
import { GoalOrchestrationHealth } from "./goal-orchestration-health.ts";
import {
  type GoalTaskFolderView,
  BoardIntentRefusalReason,
  type RunningBoardView,
  type RunningBoardGoalTaskView,
  type GoalMergeSettingsView,
} from "./contracts.ts";

/**
 * What the planner does on a Goal board: split, merge, cancel and move Goal tasks, resolve users'
 * change requests to executing Goal tasks, and apply its classification of Goal tasks against a changed
 * Goal. Every change is saved with the calling run as its author. Goal orchestration picks the board
 * up from there.
 */

export class BoardIntentRefused extends Schema.TaggedError<
  BoardIntentRefused,
  { readonly brand: unique symbol }
>()("BoardIntentRefused", {
  reason: BoardIntentRefusalReason,
}) {}

/** How the planner resolves a user's change to an executing Goal task. */
export const ChangeDecision = Schema.TaggedUnion({
  /** Apply it now; a running attempt stops and the Goal task continues with the change at once. */
  Apply: {},
  /** Stop the attempt, apply the change, and reschedule the Goal task in a fresh agent conversation. */
  Reassign: {},
  Reject: { reason: Schema.NonEmptyString },
});
export type ChangeDecision = typeof ChangeDecision.Type;

/** The planner's judgement of one Goal task against a changed Goal. */
export const GoalChangeVerdict = Schema.TaggedUnion({
  Continue: { goalTaskId: Schema.String },
  Amend: {
    goalTaskId: Schema.String,
    patch: GoalTaskPatch,
    note: Schema.NonEmptyString,
  },
  Stop: { goalTaskId: Schema.String, reason: Schema.NonEmptyString },
  Replace: { goalTaskId: Schema.String, goalTask: GoalTaskDraft },
  NeedsDecision: { goalTaskId: Schema.String, question: Schema.NonEmptyString },
});
export type GoalChangeVerdict = typeof GoalChangeVerdict.Type;

/** A Goal task attempt is running or waiting in the queue while the Goal task is in these columns. */
const running = (goalTask: GoalTask) =>
  goalTask.status === "in_progress" || goalTask.status === "verify";

/**
 * The Goal task as a draft for another Plan: its contract travels, its dependencies and the expected
 * results it served (ids of this Goal) do not.
 */
const draftOf = (goalTask: GoalTask): GoalTaskDraft => ({
  title: goalTask.title,
  description: goalTask.description,
  dependsOn: [],
  acceptanceCriteria: goalTask.acceptanceCriteria,
  ...optionalProperty("boundaries", goalTask.boundaries),
  ...optionalProperty("risk", goalTask.risk),
  ...optionalProperty("requiredEvidence", goalTask.requiredEvidence),
  ...optionalProperty("developerDecision", goalTask.developerDecision),
});

const describePatch = (patch: GoalTaskPatch) =>
  Object.entries(patch)
    .map(([field, value]) => `${field}: ${JSON.stringify(value)}`)
    .join("; ");

/** The answer to a domain question: the conversation whose Goal asked, and the choice. */
export interface QuestionAnswerInput {
  readonly sessionId: string;
  readonly questionId: string;
  readonly choiceId: string;
  readonly note?: string | undefined;
}

/** The planner's word that it reconciled answers with the Goal tasks it lists. */
export interface MarkReconciledInput {
  readonly sessionId: string;
  /** The questions it reconciled; all of the Goal's reconciling questions when absent. */
  readonly questionIds?: ReadonlyArray<string> | undefined;
  readonly reconciledGoalTaskIds: ReadonlyArray<string>;
}

const make = Effect.gen(function* () {
  const goalStates = yield* GoalStates;
  const goalTaskEdits = goalOrchestrationEdits(goalStates);
  const attempts = yield* GoalTaskAttempts;
  const goalOrchestration = yield* GoalOrchestration;
  const worktrees = yield* GoalTaskWorktrees;
  const decisions = yield* DeveloperDecisions;
  const mergeSettingsStore = yield* GoalMergeSettingsStore;
  const scheduler = yield* GoalScheduler;
  const sessions = yield* Sessions;
  const health = yield* GoalOrchestrationHealth;
  const questions = yield* DomainQuestions;
  /** Stores an answer; an answer this service built always encodes, so a SchemaError is a defect. */
  const storeAnswer = (
    projectId: string,
    goalInstanceId: string,
    questionId: string,
    answer: QuestionAnswer,
  ) =>
    questions
      .saveAnswer(projectId, goalInstanceId, questionId, answer)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
  /** The Goal's questions; a stored row that does not decode is a defect. */
  const questionsOf = (projectId: string, goalInstanceId: string) =>
    questions
      .listQuestions(projectId, goalInstanceId)
      .pipe(Effect.catchTag("SchemaError", Effect.die));
  /** The project of a conversation that answers; one that is gone has no Goal to answer. */
  const projectOf = (sessionId: string) =>
    sessions.get(sessionId).pipe(
      Effect.map((session) => session.projectId),
      Effect.catchTags({
        SchemaError: Effect.die,
        SessionNotFound: () => Effect.fail(QuestionAnswerRefused.make({ reason: "goal_missing" })),
      }),
    );
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  const refuse = (reason: BoardIntentRefused["reason"]) => BoardIntentRefused.make({ reason });

  /** The Goal's schedule with the project's other Goals it may wait for. */
  const mergeSettingsView = Effect.fnUntraced(function* (goal: BoardGoal) {
    const found = yield* mergeSettingsStore.get(goal.goalInstanceId);
    if (Option.isNone(found)) return null;
    const mergeSettings = found.value;
    return {
      targetBranch: mergeSettings.targetBranch,
      dependsOn: yield* mergeSettingsStore.dependenciesOf(goal.goalInstanceId),
      waitingOn: yield* scheduler.waitingOn(goal.goalInstanceId),
      // A Goal-level verification that failed at an earlier head no longer stands: the merge checks
      // the Goal branch again after the Goal tasks added since.
      merge:
        Predicate.isTagged(mergeSettings.merge, "VerifyFailed") &&
        Option.isNone(yield* goalOrchestration.goalVerificationFailure(goal, mergeSettings.merge))
          ? null
          : mergeSettings.merge,
      upstreamPending: mergeSettings.upstreamPending,
      otherGoals: yield* mergeSettingsStore.otherGoalsOf(
        goal.goalInstanceId,
        mergeSettings.projectId,
      ),
    } satisfies GoalMergeSettingsView;
  });

  /** The board the session's current Goal instance runs, with the Goal task the call is about. */
  const board = Effect.fnUntraced(function* (sessionId: string) {
    const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
    const goal = goalInstanceId === null ? Option.none() : yield* attempts.goal(goalInstanceId);
    return yield* Effect.fromOption(Option.filter(goal, (found) => found.active)).pipe(
      Effect.mapError(() => refuse("board_not_running")),
    );
  });
  /** The board when the session's Goal runs as one; storage failures still fail. */
  const boardGoalOf = (sessionId: string) =>
    board(sessionId).pipe(
      Effect.asSome,
      // `board` refuses only with `board_not_running`.
      Effect.catchTag("BoardIntentRefused", () => Effect.succeedNone),
    );
  const goalTaskOf = Effect.fnUntraced(function* (sessionId: string, goalTaskId: string) {
    const goalTask = (yield* goalStates.get(sessionId)).plan?.goalTasks.find(
      (goalTask) => goalTask.id === goalTaskId,
    );
    return yield* Effect.fromOption(Option.fromUndefinedOr(goalTask)).pipe(
      Effect.mapError(() => refuse("goal_task_missing")),
    );
  });
  const idle = Effect.fnUntraced(function* (sessionId: string, goalTaskId: string) {
    const goalTask = yield* goalTaskOf(sessionId, goalTaskId);
    return yield* running(goalTask)
      ? Effect.fail(refuse("goal_task_running"))
      : Effect.succeed(goalTask);
  });
  /** Ends the Goal tasks' open waits for a person; closing is not an answer, so nothing moves. */
  const closeDecisions = (
    goal: BoardGoal,
    goalTaskIds: readonly string[],
    reason: DecisionCloseReason,
  ) =>
    Effect.forEach(
      goalTaskIds,
      (goalTaskId) =>
        decisions.close(
          DecisionScope.GoalTask({
            sessionId: goal.sessionId,
            goalInstanceId: goal.goalInstanceId,
            goalTaskId,
          }),
          reason,
        ),
      { discard: true, concurrency: 1 },
    );
  /** Takes a Goal task that is not running off the board, keeping its earlier work on its branch. */
  const retire = Effect.fnUntraced(function* (goal: BoardGoal, goalTaskIds: readonly string[]) {
    yield* closeDecisions(goal, goalTaskIds, "goal_task_stopped");
    yield* Effect.forEach(
      goalTaskIds,
      (goalTaskId) =>
        goalTaskWorktreeOperations(worktrees, goal.mode).cleanup(
          { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId, goalTaskId },
          WorktreeDisposition.Cancelled(),
        ),
      { discard: true, concurrency: 1 },
    );
  });
  /**
   * Stops a running Goal task's attempt and puts it where Goal orchestration continues it. The attempt's
   * delivery completes as Stopped; the Goal task is assigned again once it has.
   */
  const interrupt = Effect.fnUntraced(function* (
    goal: BoardGoal,
    goalTask: GoalTask,
    to: GoalTaskStatus,
    detail: string,
    author: BoardAuthor,
  ) {
    yield* goalStates.transitionGoalTask(
      goal.sessionId,
      { goalTaskId: goalTask.id, from: goalTask.status, to, detail },
      author,
    );
    yield* goalOrchestration.stopAttempt(goal.goalInstanceId, goalTask.id);
  });
  const note = (goal: BoardGoal, goalTaskId: string, text: string, generation = 0) =>
    attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
      ...current,
      generation: current.generation + generation,
      notes: [...current.notes, text],
    }));

  /** Applies a Goal task change; a running Goal task stops and continues with it. */
  const amend = Effect.fnUntraced(function* (
    goal: BoardGoal,
    goalTask: GoalTask,
    patch: GoalTaskPatch,
    text: string,
    author: BoardAuthor,
    fresh: boolean,
  ) {
    yield* goalTaskEdits.editGoalTask(goal.sessionId, goalTask.id, patch, author);
    yield* note(goal, goalTask.id, text, fresh ? 1 : 0);
    yield* Effect.when(
      interrupt(
        goal,
        goalTask,
        goalTask.status === "verify" ? "in_progress" : "ready",
        `Goal task ${goalTask.id} changed: ${text}`,
        author,
      ),
      Effect.succeed(running(goalTask)),
    );
  });

  /** A Goal task its agent stopped with request_goal_task_decision because other work must be done first. */
  const waitsForPrerequisite = (reason: GoalTaskPendingReason | null) =>
    reason !== null &&
    Predicate.isTagged(reason, "DecisionRequested") &&
    Predicate.isTagged(reason.reason, "MissingPrerequisite");
  /**
   * Restarts a Goal task blocked by a missing prerequisite: a new agent conversation (generation + 1)
   * with its failure streak kept, and a clean worktree from the Goal HEAD; the stopped worktree's
   * work stays reachable from a snapshot ref.
   */
  const restartAfterPrerequisite = Effect.fnUntraced(function* (
    goal: BoardGoal,
    goalTaskId: string,
  ) {
    const before = yield* attempts.progress(goal.goalInstanceId, goalTaskId);
    const note =
      goal.mode === "worktree"
        ? "Your prerequisite Goal task is done. This Goal task restarted from the Goal HEAD in a fresh worktree; earlier unfinished work did not carry over."
        : "Your prerequisite Goal task is done. This Goal task restarted in a new conversation; the files from the earlier attempt are still in the project.";
    yield* attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
      ...current,
      generation: current.generation + 1,
      notBefore: null,
      reason: null,
      notes: [...current.notes, note],
    }));
    yield* goalTaskWorktreeOperations(worktrees, goal.mode).cleanup(
      { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId, goalTaskId },
      WorktreeDisposition.Restarted({ generation: before.generation }),
    );
  });

  /**
   * Moves a Goal task. Moving a running Goal task stops its attempt. A blocked or waiting Goal task moved back
   * to ready starts a new failure streak, and counts as replanned when it was waiting for that.
   */
  const moveGoalTask = Effect.fn("BoardEdits.moveGoalTask")(function* (
    sessionId: string,
    move: {
      readonly goalTaskId: string;
      readonly from: GoalTaskStatus;
      readonly to: GoalTaskStatus;
    },
    author: BoardAuthor,
  ) {
    const goal = yield* board(sessionId);
    const goalTask = yield* goalTaskOf(sessionId, move.goalTaskId);
    const detail = `Goal task ${move.goalTaskId} ${move.from} -> ${move.to}`;
    const previousReason = (yield* attempts.progress(goal.goalInstanceId, move.goalTaskId)).reason;
    // Moving a waiting Goal task decides for the person; their wait ends unanswered.
    if (goalTask.status === "developer_decision" && move.to !== "developer_decision")
      yield* closeDecisions(goal, [goalTask.id], "planner_cancelled");
    const resumed = move.to === "ready" || move.to === "backlog";
    const allowed: readonly GoalTaskStatus[] = goalTaskTransitions[move.from];
    // Restart before the move: once the Goal task is in backlog/ready Goal orchestration may start it in its old
    // conversation or worktree. A refused move fails in transitionGoalTask before any restart.
    const restartsFirst =
      resumed &&
      waitsForPrerequisite(previousReason) &&
      !running(goalTask) &&
      goalTask.status === move.from &&
      allowed.includes(move.to);
    if (restartsFirst) yield* restartAfterPrerequisite(goal, move.goalTaskId);
    yield* running(goalTask) && goalTask.status === move.from
      ? interrupt(goal, goalTask, move.to, detail, author)
      : goalStates.transitionGoalTask(sessionId, { ...move, detail }, author);
    if (restartsFirst) yield* Effect.void;
    else if (resumed && waitsForPrerequisite(previousReason))
      yield* restartAfterPrerequisite(goal, move.goalTaskId);
    else if (resumed)
      yield* attempts.updateProgress(goal.goalInstanceId, move.goalTaskId, (current) => ({
        ...current,
        failureStreak: 0,
        notBefore: null,
        replans: current.replans + (Predicate.isTagged(current.reason, "ReplanRequested") ? 1 : 0),
        reason: null,
      }));
    yield* goalOrchestration.poke(goal.goalInstanceId);
  });

  return {
    /** Replaces a Goal task that is not running with smaller Goal tasks; its dependents wait for all of them. */
    splitGoalTask: Effect.fn("BoardEdits.splitGoalTask")(function* (
      sessionId: string,
      goalTaskId: string,
      parts: readonly GoalTaskDraft[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const goalTask = yield* idle(sessionId, goalTaskId);
      const splitDepth = (goalTask.splitDepth ?? 0) + 1;
      if (splitDepth > 2) return yield* refuse("split_too_deep");
      const added = EffectArray.getSomes(
        yield* Effect.forEach(
          parts,
          (part) =>
            Effect.map(
              goalTaskEdits.addGoalTask(
                sessionId,
                { ...part, dependsOn: [...goalTask.dependsOn, ...part.dependsOn], splitDepth },
                author,
              ),
              Option.map((saved) => saved.id),
            ),
          { concurrency: 1 },
        ),
      );
      yield* goalTaskEdits.replaceGoalTasks(sessionId, [goalTaskId], added, author);
      yield* retire(goal, [goalTaskId]);
      yield* goalOrchestration.poke(goal.goalInstanceId);
      return { goalTaskIds: added };
    }),

    /** Replaces Goal tasks that are not running with one Goal task that does all of them. */
    mergeGoalTasks: Effect.fn("BoardEdits.mergeGoalTasks")(function* (
      sessionId: string,
      goalTaskIds: readonly string[],
      merged: GoalTaskDraft,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const goalTasks = yield* Effect.forEach(
        goalTaskIds,
        (goalTaskId) => idle(sessionId, goalTaskId),
        {
          concurrency: 1,
        },
      );
      const ids = HashSet.fromIterable(goalTaskIds);
      const dependsOn = EffectArray.dedupe([
        ...goalTasks.flatMap((goalTask) => goalTask.dependsOn),
        ...merged.dependsOn,
      ]).filter((id) => !HashSet.has(ids, id));
      const saved = yield* goalTaskEdits.addGoalTask(sessionId, { ...merged, dependsOn }, author);
      const added = Option.map(saved, (goalTask) => goalTask.id);
      yield* goalTaskEdits.replaceGoalTasks(sessionId, goalTaskIds, Option.toArray(added), author);
      yield* retire(goal, goalTaskIds);
      yield* goalOrchestration.poke(goal.goalInstanceId);
      return { goalTaskId: Option.getOrNull(added) };
    }),

    /**
     * Adds one prerequisite Goal task for Goal tasks their agents stopped with request_goal_task_decision: each listed Goal task
     * depends on it, restarts (generation + 1, failure streak kept, clean worktree) and goes to
     * backlog, so it becomes ready once the prerequisite is done.
     */
    insertPrerequisite: Effect.fn("BoardEdits.insertPrerequisite")(function* (
      sessionId: string,
      goalTask: GoalTaskDraft,
      goalTaskIds: readonly string[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const applyPrerequisite = Effect.gen(function* () {
        const decisionRequesters = yield* Effect.forEach(
          goalTaskIds,
          (goalTaskId) =>
            Effect.flatMap(goalTaskOf(sessionId, goalTaskId), (found) =>
              Effect.flatMap(attempts.progress(goal.goalInstanceId, goalTaskId), (progress) =>
                found.status === "blocked" &&
                progress.reason !== null &&
                Predicate.isTagged(progress.reason, "DecisionRequested")
                  ? Effect.succeed(found)
                  : Effect.fail(refuse("goal_task_not_blocked")),
              ),
            ),
          { concurrency: 1 },
        );
        const addedId = Option.map(
          yield* goalTaskEdits.addGoalTask(sessionId, goalTask, author),
          (goalTask) => goalTask.id,
        );
        yield* Effect.forEach(
          decisionRequesters,
          Effect.fnUntraced(function* (goalTask) {
            yield* Option.match(addedId, {
              onNone: () => Effect.void,
              onSome: (id) =>
                Effect.asVoid(
                  goalTaskEdits.editGoalTask(
                    sessionId,
                    goalTask.id,
                    { dependsOn: EffectArray.dedupe([...goalTask.dependsOn, id]) },
                    author,
                  ),
                ),
            });
            yield* restartAfterPrerequisite(goal, goalTask.id);
            yield* goalStates.transitionGoalTask(
              sessionId,
              {
                goalTaskId: goalTask.id,
                from: "blocked",
                to: "backlog",
                detail: `Goal task ${goalTask.id} blocked -> backlog after its prerequisite was added`,
              },
              author,
            );
          }),
          { discard: true, concurrency: 1 },
        );
        return addedId;
      });
      // No look until the prerequisite is wired and every Goal task that asked is back in backlog.
      const added = yield* goalOrchestration.betweenLooks(applyPrerequisite);
      yield* goalOrchestration.poke(goal.goalInstanceId);
      return { goalTaskId: Option.getOrNull(added) };
    }),

    /** Takes a Goal task off the board, stopping its attempt; its work stays on the Goal task branch. */
    cancelGoalTask: Effect.fn("BoardEdits.cancelGoalTask")(function* (
      sessionId: string,
      goalTaskId: string,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const goalTask = yield* goalTaskOf(sessionId, goalTaskId);
      yield* goalTaskEdits.cancelGoalTask(sessionId, goalTaskId, author);
      yield* closeDecisions(goal, [goalTaskId], "goal_task_stopped");
      // A running attempt ends as Stopped and Goal orchestration then cleans up the worktree.
      yield* running(goalTask)
        ? goalOrchestration.stopAttempt(goal.goalInstanceId, goalTaskId)
        : retire(goal, [goalTaskId]);
      yield* goalOrchestration.poke(goal.goalInstanceId);
    }),

    moveGoalTask,

    /**
     * Reopens a Goal task for a person's message to an agent that worked on it:
     * the Goal task's next attempt goes on in that agent's
     * conversation (`generation`) and is told the message (`note`). A running attempt stops, a
     * Goal task in verify goes back to work, a blocked or waiting Goal task goes back to ready with a new
     * failure streak, and a Goal task in backlog takes the message when it runs. Gives the Goal task's status
     * after, or none when it cannot reopen: its board does not run, the Goal task left the Plan, or it
     * is done and its work joined the Goal.
     */
    reopenForMessage: Effect.fn("BoardEdits.reopenForMessage")(function* (
      sessionId: string,
      reopen: {
        readonly goalInstanceId: string;
        readonly goalTaskId: string;
        readonly generation: number;
        readonly note: string;
      },
      author: BoardAuthor,
    ) {
      const goal = Option.filter(
        yield* boardGoalOf(sessionId),
        (found) => found.goalInstanceId === reopen.goalInstanceId,
      );
      const goalTask = Option.filter(
        Option.fromUndefinedOr(
          (yield* goalStates.get(sessionId)).plan?.goalTasks.find(
            (goalTask) => goalTask.id === reopen.goalTaskId,
          ),
        ),
        (found) => found.status !== "done",
      );
      if (Option.isNone(goal) || Option.isNone(goalTask)) return Option.none<GoalTaskStatus>();
      const detail = `Goal task ${reopen.goalTaskId} reopened for a person's message to its agent`;
      const restart = attempts.updateProgress(
        goal.value.goalInstanceId,
        reopen.goalTaskId,
        (current) => ({
          ...current,
          failureStreak: 0,
          notBefore: null,
          reason: null,
        }),
      );
      yield* attempts.updateProgress(goal.value.goalInstanceId, reopen.goalTaskId, (current) => ({
        ...current,
        generation: reopen.generation,
        notes: [...current.notes, reopen.note],
      }));
      yield* Match.value(goalTask.value.status).pipe(
        Match.when("in_progress", () =>
          Effect.andThen(restart, interrupt(goal.value, goalTask.value, "ready", detail, author)),
        ),
        // As an amended Goal task does: it goes on before the Goal tasks that wait to start.
        Match.when("verify", () =>
          Effect.andThen(
            restart,
            interrupt(goal.value, goalTask.value, "in_progress", detail, author),
          ),
        ),
        Match.whenOr("blocked", "developer_decision", (from) =>
          moveGoalTask(sessionId, { goalTaskId: reopen.goalTaskId, from, to: "ready" }, author),
        ),
        Match.when("ready", () => restart),
        Match.orElse(() => Effect.void),
      );
      yield* goalOrchestration.poke(goal.value.goalInstanceId);
      return Option.some((yield* goalTaskOf(sessionId, reopen.goalTaskId)).status);
    }),

    /**
     * Carries out what a person meant by dragging a Goal task; the owner decides the Goal task's status.
     * Reordering, change requests and cancelling work on any board. Requeueing needs Goal
     * orchestration, which assigns Goal tasks; suspending needs it too once the Plan executes. An intent
     * the Goal task's state does not fit is refused.
     */
    applyIntent: Effect.fn("BoardEdits.applyIntent")(function* (
      sessionId: string,
      intent: BoardIntent,
      author: BoardAuthor,
    ) {
      const goalTask = yield* goalTaskOf(sessionId, intent.goalTaskId);
      const planVersion = (yield* goalStates.get(sessionId)).plan?.version ?? 0;
      const boardGoal = yield* boardGoalOf(sessionId);
      const poke = Option.match(boardGoal, {
        onNone: () => Effect.void,
        onSome: (goal) => goalOrchestration.poke(goal.goalInstanceId),
      });
      const applied = Effect.map(goalStates.get(sessionId), (state): BoardEditResult =>
        BoardEditResult.Applied({ state }),
      );
      /**
       * Suspending works on the Goal board, and before it on a draft or ready Plan; only backlog
       * and ready Goal tasks take it (planGoalTaskSuspension).
       */
      const setSuspended = Effect.fnUntraced(function* (suspended: boolean) {
        const planStatus = (yield* goalStates.get(sessionId)).plan?.status;
        yield* Option.isNone(boardGoal) && (planStatus === "draft" || planStatus === "ready")
          ? Effect.void
          : board(sessionId);
        yield* goalStates.setGoalTaskSuspended(
          sessionId,
          { goalTaskId: goalTask.id, suspended },
          author,
        );
        // A suspended Goal task waits for the person, not a retry timer: without its backoff
        // allGoalTasksSuspended can become true.
        yield* suspended && Option.isSome(boardGoal)
          ? attempts.updateProgress(boardGoal.value.goalInstanceId, goalTask.id, (current) => ({
              ...current,
              notBefore: null,
              reason: Predicate.isTagged(current.reason, "RetryBackoff") ? null : current.reason,
            }))
          : Effect.void;
        yield* poke;
        return yield* applied;
      });
      /**
       * Moves the Goal task to another conversation's Plan of the same project. Only a Goal task that is not
       * started, or blocked, goes: it is added there first (so a refused add leaves this Plan as
       * it was), then cancelled here, which keeps its earlier work on its Goal task branch.
       */
      const transfer = Effect.fnUntraced(function* (toSessionId: string, at: string | null) {
        const refuseWhen = (reason: BoardIntentRefused["reason"], refused: boolean) =>
          Effect.when(Effect.fail(refuse(reason)), Effect.succeed(refused));
        yield* refuseWhen("transfer_target_invalid", toSessionId === sessionId);
        yield* refuseWhen("goal_task_running", running(goalTask));
        yield* refuseWhen("goal_task_waiting", goalTask.status === "developer_decision");
        yield* Effect.when(
          Effect.fail(BoardEditRefused.make({ reason: "goal_task_finished" })),
          Effect.succeed(goalTask.status === "done"),
        );
        const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
        yield* refuseWhen(
          "goal_task_has_dependents",
          goalTasks.some(
            (other) => other.id !== goalTask.id && other.dependsOn.includes(goalTask.id),
          ),
        );
        // Two reads, not `Effect.all` over a tuple: that contextual type loses the error types.
        const source = yield* sessions.get(sessionId);
        const target = yield* sessions.get(toSessionId).pipe(
          Effect.asSome,
          Effect.catchTag("SessionNotFound", () => Effect.succeedNone),
        );
        if (Option.isNone(target) || target.value.projectId !== source.projectId)
          return yield* refuse("transfer_target_invalid");
        const targetPlan = (yield* goalStates.get(toSessionId)).plan;
        if (targetPlan === null) return yield* refuse("transfer_target_invalid");
        const before =
          at === null ? -1 : targetPlan.goalTasks.findIndex((goalTask) => goalTask.id === at);
        const added = { planVersion: targetPlan.version, goalTask: draftOf(goalTask) };
        yield* goalStates.editBoard(
          toSessionId,
          BoardEdit.cases.AddGoalTask.make(before < 0 ? added : { ...added, index: before }),
          author,
        );
        yield* goalTaskEdits.cancelGoalTask(sessionId, goalTask.id, author);
        yield* Option.match(boardGoal, {
          onNone: () => Effect.void,
          onSome: (goal) => retire(goal, [goalTask.id]),
        });
        yield* poke;
        const targetBoardGoal = yield* boardGoalOf(toSessionId);
        yield* Option.match(targetBoardGoal, {
          onNone: () => Effect.void,
          onSome: (goal) => goalOrchestration.poke(goal.goalInstanceId),
        });
        return yield* applied;
      });
      return yield* Match.valueTags(intent, {
        /** The Goal task takes the place of `at` in its own Plan: Goal tasks are ordered inside their Goal. */
        Reorder: Effect.fnUntraced(function* ({ at }) {
          const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
          const index = goalTasks.findIndex((goalTask) => goalTask.id === at);
          const target = yield* Effect.fromOption(Option.fromUndefinedOr(goalTasks[index]), () =>
            refuse("goal_task_missing"),
          );
          yield* Effect.when(
            Effect.fail(refuse("reorder_across_columns")),
            Effect.succeed(target.status !== goalTask.status),
          );
          const result = yield* goalStates.editBoard(
            sessionId,
            BoardEdit.cases.MoveGoalTask.make({ planVersion, goalTaskId: goalTask.id, index }),
            author,
          );
          yield* poke;
          return result;
        }),
        Requeue: Effect.fnUntraced(function* () {
          yield* board(sessionId);
          yield* Effect.when(
            Effect.fail(refuse("goal_task_not_blocked")),
            Effect.succeed(goalTask.status !== "blocked"),
          );
          // A dead-lettered attempt continues as the same queue item; any other blocked Goal task
          // starts a new failure streak from ready.
          yield* Effect.when(
            moveGoalTask(
              sessionId,
              { goalTaskId: goalTask.id, from: "blocked", to: "ready" },
              author,
            ),
            Effect.map(
              goalOrchestration.requeue(sessionId, goalTask.id, author),
              (requeued) => !requeued,
            ),
          );
          return yield* applied;
        }),
        Suspend: () => setSuspended(true),
        Resume: () => setSuspended(false),
        Approve: Effect.fnUntraced(function* () {
          yield* board(sessionId);
          yield* goalStates.resolveGoalTaskApproval(
            sessionId,
            [goalTask.id],
            GoalTaskApprovalChange.Approve(),
            author,
          );
          yield* poke;
          return yield* applied;
        }),
        ChangeRequest: ({ patch }) =>
          goalTask.status !== "in_progress"
            ? Effect.fail(refuse("goal_task_not_running"))
            : goalStates.editBoard(
                sessionId,
                BoardEdit.cases.EditGoalTask.make({ planVersion, goalTaskId: goalTask.id, patch }),
                author,
              ),
        Cancel: Effect.fnUntraced(function* () {
          const result = yield* goalStates.editBoard(
            sessionId,
            BoardEdit.cases.CancelGoalTask.make({ planVersion, goalTaskId: goalTask.id }),
            author,
          );
          // A stopped Goal task's decision is closed, not answered: nobody refused it.
          if (Predicate.isTagged(result, "Applied") && Option.isSome(boardGoal))
            yield* closeDecisions(boardGoal.value, [goalTask.id], "goal_task_stopped");
          yield* poke;
          return result;
        }),
        Transfer: ({ toSessionId, at }) => transfer(toSessionId, at),
      });
    }),

    /** Resolves a user's pending change to an executing Goal task and records the decision. */
    resolveChangeRequest: Effect.fn("BoardEdits.resolveChangeRequest")(function* (
      sessionId: string,
      requestId: number,
      decision: ChangeDecision,
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const request = yield* Effect.fromOption(
        yield* attempts.changeRequest(sessionId, requestId),
      ).pipe(Effect.mapError(() => refuse("request_missing")));
      yield* Effect.when(
        Effect.fail(refuse("request_resolved")),
        Effect.succeed(request.status !== "pending"),
      );
      const change: UserChange = request.change_json;
      const recordResolution = (
        status: "applied" | "reassigned" | "rejected",
        reason: string | null,
      ) => attempts.resolveChangeRequest(requestId, { status, reason });
      const apply = Effect.fnUntraced(function* (fresh: boolean) {
        yield* UserChange.match(change, {
          Cancel: () =>
            fresh
              ? Effect.fail(refuse("reassign_needs_edit"))
              : Effect.gen(function* () {
                  const goalTask = yield* goalTaskOf(sessionId, request.goal_task_id);
                  yield* goalTaskEdits.cancelGoalTask(sessionId, goalTask.id, author);
                  yield* closeDecisions(goal, [goalTask.id], "goal_task_stopped");
                  yield* running(goalTask)
                    ? goalOrchestration.stopAttempt(goal.goalInstanceId, goalTask.id)
                    : retire(goal, [goalTask.id]);
                }),
          Edit: ({ patch }) =>
            Effect.flatMap(goalTaskOf(sessionId, request.goal_task_id), (goalTask) =>
              amend(
                goal,
                goalTask,
                patch,
                `The user changed this Goal task (${describePatch(patch)}).`,
                author,
                fresh,
              ),
            ),
        });
        yield* recordResolution(fresh ? "reassigned" : "applied", null);
        yield* goalOrchestration.poke(goal.goalInstanceId);
        return { status: fresh ? ("reassigned" as const) : ("applied" as const) };
      });
      return yield* Match.valueTags(decision, {
        Reject: ({ reason }) =>
          Effect.as(recordResolution("rejected", reason), { status: "rejected" as const }),
        Apply: () => apply(false),
        Reassign: () => apply(true),
      });
    }),

    /**
     * Applies the planner's verdicts on every Goal task against the changed Goal, then lets Goal tasks be
     * assigned again. A Goal task without a verdict continues.
     */
    applyGoalChange: Effect.fn("BoardEdits.applyGoalChange")(function* (
      sessionId: string,
      verdicts: readonly GoalChangeVerdict[],
      author: BoardAuthor,
    ) {
      const goal = yield* board(sessionId);
      const goalChange = yield* Effect.fromOption(Option.fromNullishOr(goal.goalChange), () =>
        refuse("no_goal_change"),
      );
      yield* Effect.forEach(
        verdicts,
        Effect.fnUntraced(function* (verdict) {
          const goalTask = yield* goalTaskOf(sessionId, verdict.goalTaskId);
          yield* Match.valueTags(verdict, {
            Continue: () => Effect.void,
            Amend: ({ patch, note }) => amend(goal, goalTask, patch, note, author, false),
            Stop: ({ reason }) =>
              Effect.gen(function* () {
                yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
                  ...current,
                  reason: GoalTaskPendingReason.cases.GoalChanged.make({ note: reason }),
                }));
                yield* closeDecisions(goal, [goalTask.id], "goal_task_stopped");
                if (running(goalTask))
                  return yield* interrupt(
                    goal,
                    goalTask,
                    "blocked",
                    `Goal task ${goalTask.id} stopped: ${reason}`,
                    author,
                  );
                if (goalTask.status === "blocked" || goalTask.status === "done") return;
                return yield* goalStates.transitionGoalTask(
                  sessionId,
                  {
                    goalTaskId: goalTask.id,
                    from: goalTask.status,
                    to: "blocked",
                    detail: `Goal task ${goalTask.id} stopped: ${reason}`,
                  },
                  author,
                );
              }),
            Replace: ({ goalTask: draft }) =>
              Effect.gen(function* () {
                yield* closeDecisions(goal, [goalTask.id], "goal_task_stopped");
                const replacement = yield* goalTaskEdits.addGoalTask(sessionId, draft, author);
                yield* goalTaskEdits.replaceGoalTasks(
                  sessionId,
                  [goalTask.id],
                  Option.toArray(Option.map(replacement, (added) => added.id)),
                  author,
                );
                // The replaced Goal task's branch stays for the new Goal task to consult.
                yield* running(goalTask)
                  ? goalOrchestration.stopAttempt(goal.goalInstanceId, goalTask.id)
                  : retire(goal, [goalTask.id]);
              }),
            NeedsDecision: ({ question }) =>
              Effect.gen(function* () {
                yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
                  ...current,
                  reason: GoalTaskPendingReason.cases.GoalChanged.make({ note: question }),
                }));
                if (goalTask.status === "done") return;
                // The request moves the Goal task first, so a running attempt then ends as Stopped. One
                // Goal change asks about a Goal task once.
                yield* decisions.request({
                  sessionId,
                  goalInstanceId: goal.goalInstanceId,
                  goalTaskId: goalTask.id,
                  occasion: DecisionOccasion.ImpactUnclear({
                    fromVersion: goalChange.fromVersion,
                    toVersion: goalChange.toVersion,
                  }),
                  kind: DecisionKind.cases.ImpactUnclear.make({
                    fromGoalVersion: goalChange.fromVersion,
                    toGoalVersion: goalChange.toVersion,
                  }),
                  author,
                });
                yield* Effect.when(
                  goalOrchestration.stopAttempt(goal.goalInstanceId, goalTask.id),
                  Effect.succeed(running(goalTask)),
                );
              }),
          });
        }),
        { discard: true, concurrency: 1 },
      );
      yield* attempts.setGoalChange(goal.goalInstanceId, null, goalChange.toVersion);
      yield* goalOrchestration.poke(goal.goalInstanceId);
      return { goalVersion: goalChange.toVersion };
    }),

    /**
     * The session's Goal board as Goal orchestration sees it: why it stopped each Goal task. None when the
     * session's Goal does not run as a board.
     */
    view: Effect.fn("BoardEdits.view")(function* (sessionId: string) {
      const goal = yield* boardGoalOf(sessionId);
      if (Option.isNone(goal)) return Option.none<RunningBoardView>();
      const { goalInstanceId, mode, goalChange } = goal.value;
      const state = yield* goalStates.get(sessionId);
      const goalTasks = state.plan?.goalTasks ?? [];
      const progressOf = yield* attempts.progressByGoalTask(goalInstanceId);
      const views = goalTasks.map((goalTask): RunningBoardGoalTaskView => {
        const progress = progressOf(goalTask.id);
        return {
          goalTaskId: goalTask.id,
          status: goalTask.status,
          reason: progress.reason,
          failures: progress.failureStreak,
          replans: progress.replans,
          conflictRounds: progress.conflictRounds,
          notBefore: progress.notBefore,
          commitSha: progress.commitSha,
        };
      });
      const mergeSettings = yield* mergeSettingsView(goal.value);
      // The schedule keeps only a Goal-level verification of the Goal branch's head now.
      const merge = mergeSettings?.merge ?? null;
      const orchestration = yield* health.get(goalInstanceId);
      const goalPaused = state.goal?.status === "paused";
      const openDecisions = yield* decisions.countOpen(
        DecisionScope.Goal({ sessionId, goalInstanceId }),
      );
      const allGoalTasksSuspended = areAllGoalTasksSuspended({
        active: state.plan?.status === "executing",
        goalPaused,
        orchestration,
        goalChange: goalChange,
        openDecisions,
        goalTasks: goalTasks.map((goalTask) => ({
          ...goalTask,
          notBefore: progressOf(goalTask.id).notBefore,
        })),
      });
      return Option.some<RunningBoardView>({
        goalInstanceId,
        mode,
        goalChange: goalChange,
        goalTasks: views,
        mergeSettings,
        orchestration,
        plannerStalled: plannerStalled(goal.value.planner),
        goalPaused,
        allGoalTasksSuspended,
        unverifiedGoalTasks: (yield* goalOrchestration.unverifiedGoalTasks(goalInstanceId)).map(
          (unverified) => ({
            ...unverified,
            needsUser: verdictNeedsUser(unverified.failure),
          }),
        ),
        unverifiedExpectedResults: (yield* goalOrchestration.unverifiedExpectedResults(
          goalInstanceId,
        )).map((unverified) => ({
          ...unverified,
          needsUser: verdictNeedsUser(unverified.failure),
        })),
        unverifiedGoal:
          Predicate.isTagged(merge, "VerifyFailed") &&
          !VerdictFailure.guards.Rejected(merge.verdict)
            ? { failure: merge.verdict, needsUser: verdictNeedsUser(merge.verdict) }
            : null,
      });
    }),

    /**
     * Where the Goal task's work is on disk now. None when the session's Goal does not run as a board,
     * or the Goal task has no folder: it has not started, or it finished and the folder was removed.
     */
    goalTaskFolder: Effect.fn("BoardEdits.goalTaskFolder")(function* (
      sessionId: string,
      goalTaskId: string,
    ) {
      const goal = yield* boardGoalOf(sessionId);
      if (Option.isNone(goal)) return Option.none<GoalTaskFolderView>();
      const { projectRoot, goalInstanceId, mode } = goal.value;
      const branch = mode === "worktree" ? goalTaskBranchName(goalInstanceId, goalTaskId) : null;
      return yield* goalTaskWorktreeOperations(worktrees, mode)
        .present({ projectRoot, goalInstanceId, goalTaskId })
        .pipe(
          Effect.map((worktree) =>
            Option.some<GoalTaskFolderView>({ folder: worktree.toolRoot, branch }),
          ),
          // Whatever kept the folder from being found, there is none to point the person at.
          Effect.catchTag("GoalTaskWorktreeFailed", () => Effect.succeedNone),
        );
    }),

    /**
     * Sets the Goals of the project this Goal waits for; it takes no slots until they merge. An
     * empty list lifts the wait. A cycle is refused.
     */
    setDependencies: Effect.fn("BoardEdits.setDependencies")(function* (
      sessionId: string,
      dependsOn: readonly string[],
    ) {
      const goal = yield* board(sessionId);
      return yield* scheduler.setDependencies(goal.goalInstanceId, dependsOn);
    }),

    /**
     * Makes the branch checked out in the project now the Goal's target and starts the Goal branch
     * over from it, so new Goal tasks see that branch. Only before the Goal has work of its own; see
     * `GoalTaskWorktrees.retargetGoal`.
     */
    retarget: Effect.fn("BoardEdits.retarget")(function* (sessionId: string) {
      const goal = yield* board(sessionId);
      if (goal.mode !== "worktree") return yield* refuse("not_worktree");
      const mergeSettings = yield* Effect.flatMap(
        mergeSettingsStore.get(goal.goalInstanceId),
        Option.match({
          onNone: () => Effect.fail(refuse("board_not_running")),
          onSome: Effect.succeed,
        }),
      );
      if (mergeSettings.merge !== null) return yield* refuse("merge_started");
      const branch = yield* Effect.flatMap(
        worktrees.currentBranch(goal.projectRoot),
        Option.match({
          onNone: () => Effect.fail(refuse("detached_head")),
          onSome: Effect.succeed,
        }),
      );
      const goalHead = yield* worktrees
        .retargetGoal(
          { projectRoot: goal.projectRoot, goalInstanceId: goal.goalInstanceId },
          mergeSettings.targetBranch,
          branch,
        )
        .pipe(
          Effect.flatMap(
            GoalRetarget.$match({
              Moved: ({ head }) => Effect.succeed(head),
              GoalHasWork: () => Effect.fail(refuse("goal_has_work")),
              GoalTasksStarted: () => Effect.fail(refuse("goal_tasks_started")),
            }),
          ),
        );
      yield* mergeSettingsStore.setTargetBranch(goal.goalInstanceId, branch);
      yield* goalOrchestration.poke(goal.goalInstanceId);
      return { targetBranch: branch, goalHead };
    }),

    /**
     * The planner asks again for the board's verifications that ended without a result, of Goal tasks,
     * expected results and the Goal, except those only a person can unblock (`verdictNeedsUser`):
     * running them again as they are would fail the same way.
     */
    retryVerification: Effect.fn("BoardEdits.retryVerification")(function* (sessionId: string) {
      yield* board(sessionId);
      const { rerun, left } = yield* goalOrchestration.retryVerification(
        sessionId,
        (failure) => !verdictNeedsUser(failure),
      );
      if (rerun > 0) return { rerun };
      return yield* refuse(left > 0 ? "needs_user" : "nothing_to_reverify");
    }),

    /** Runs Goal orchestration again after it stopped on exhausted retries or a defect. */
    restartOrchestration: Effect.fn("BoardEdits.restartOrchestration")(function* (
      sessionId: string,
    ) {
      const goal = yield* board(sessionId);
      yield* goalOrchestration.restart({ sessionId, goalInstanceId: goal.goalInstanceId });
    }),

    /**
     * Takes the answer to a domain question (Goal 태스크 재조정). The same choice as the one the work follows only
     * updates the note. After handoff or completion a changed answer suggests a follow-up Goal.
     * Otherwise it applies directly before the board or affected work starts, or
     * stops the affected Goal tasks (QuestionReconciling, no failure counted), closes the Goal's open
     * merge reviews and wakes the planner with goal_task_reconciliation.
     */
    answerQuestion: Effect.fn("BoardEdits.answerQuestion")(function* (input: QuestionAnswerInput) {
      const goalInstanceId = yield* goalStates.goalInstanceId(input.sessionId);
      if (goalInstanceId === null)
        return yield* QuestionAnswerRefused.make({ reason: "goal_missing" });
      const projectId = yield* projectOf(input.sessionId);
      const question = (yield* questionsOf(projectId, goalInstanceId)).find(
        (found) => found.questionId === input.questionId,
      );
      if (question === undefined)
        return yield* QuestionNotFound.make({ goalInstanceId, questionId: input.questionId });
      if (!question.choices.some(({ id }) => id === input.choiceId))
        return yield* QuestionAnswerRefused.make({ reason: "choice_invalid" });
      const previous = question.answer;
      const answeredAt = yield* isoNow;
      const note = input.note ?? previous?.note;
      const save = (answer: QuestionAnswer) =>
        Effect.as(storeAnswer(projectId, goalInstanceId, question.questionId, answer), answer);
      const effectiveBefore = previous?.choiceId ?? question.defaultChoiceId;
      // The note never decides: the same choice only updates it.
      if (input.choiceId === effectiveBefore)
        return yield* save({
          ...previous,
          choiceId: input.choiceId,
          ...optionalProperty("note", note),
          resolution: previous?.resolution ?? "confirmed_default",
          answeredAt,
        });
      const answered = { choiceId: input.choiceId, ...optionalProperty("note", note), answeredAt };
      const state = yield* goalStates.get(input.sessionId);
      const merge = Option.getOrNull(
        Option.map(yield* mergeSettingsStore.get(goalInstanceId), (found) => found.merge),
      );
      const cannotApplyToCurrentGoal =
        mergeHandedOff(merge) ||
        state.goal?.status === "completed" ||
        state.plan?.status === "completed" ||
        state.plan?.status === "closed";
      // Merged work and completed Goals stay as they are; a follow-up Goal is only suggested.
      if (cannotApplyToCurrentGoal)
        return yield* save({
          ...answered,
          resolution: "unapplied_post_merge",
          suggestedGoal: suggestedGoalOf({ question, choiceId: input.choiceId }),
        });
      const goalTasks = state.plan?.goalTasks ?? [];
      const affected = goalTasks.filter((goalTask) =>
        question.affectedGoalTaskIds.length > 0
          ? question.affectedGoalTaskIds.includes(goalTask.id)
          : goalTask.status !== "done",
      );
      const boardGoal = yield* boardGoalOf(input.sessionId);
      const started = affected.some(
        (goalTask) =>
          goalTask.status === "in_progress" ||
          goalTask.status === "verify" ||
          goalTask.status === "done",
      );
      if (Option.isNone(boardGoal) && !started)
        return yield* save({ ...answered, resolution: "applied_pre_merge" });
      const saved = yield* save({ ...answered, resolution: "reconciling" });
      if (Option.isNone(boardGoal)) return saved;
      const goal = boardGoal.value;
      const author = BoardAuthor.cases.User.make({});
      // Done Goal tasks stay done; the planner adds Goal tasks for what the answer changes in them.
      const unfinished = affected.filter((goalTask) => goalTask.status !== "done");
      const recordReconciling = Effect.forEach(
        unfinished,
        (goalTask) =>
          attempts.updateProgress(goalInstanceId, goalTask.id, (current) => ({
            ...current,
            reason: GoalTaskPendingReason.cases.QuestionReconciling.make({
              questionIds: EffectArray.dedupe([
                ...(current.reason !== null &&
                GoalTaskPendingReason.guards.QuestionReconciling(current.reason)
                  ? current.reason.questionIds
                  : []),
                question.questionId,
              ]),
            }),
          })),
        { discard: true, concurrency: 1 },
      );
      const stopRunningGoalTasks = Effect.forEach(
        unfinished,
        (other) =>
          // Read again: Goal orchestration may have started the Goal task since the answer read the board.
          Effect.flatMap(goalTaskOf(goal.sessionId, other.id), (goalTask) =>
            // Its delivery ends as Stopped: no failure, and the generation stays.
            Effect.when(
              interrupt(
                goal,
                goalTask,
                "blocked",
                `Goal task ${goalTask.id} waits for question ${question.questionId} to be reconciled`,
                author,
              ),
              Effect.succeed(running(goalTask)),
            ),
          ).pipe(
            // A verification may move its Goal task between the read and the stop.
            Effect.retry({
              times: 3,
              while: (error) =>
                Predicate.isTagged(error, "BoardEditRefused") &&
                error.reason === "goal_task_status_changed",
            }),
            // Taken off the board meanwhile: nothing of it runs.
            Effect.catchTag("BoardIntentRefused", () => Effect.void),
          ),
        { discard: true, concurrency: 1 },
      );
      // A stopped Goal task frees a slot. A look in between would give it to an affected Goal task not
      // stopped yet, which would work on the old answer.
      yield* goalOrchestration.betweenLooks(
        Effect.andThen(recordReconciling, stopRunningGoalTasks),
      );
      // The Goal's merge reviews were about work the answer changes.
      yield* decisions.closeKinds(
        DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId }),
        ["GoalMergeReview", "ProtectedBranchMerge"],
        "planner_cancelled",
      );
      yield* mergeSettingsStore.setVerifiedHead(goalInstanceId, null);
      if (merge !== null && GoalMergeState.guards.AwaitingDecision(merge))
        yield* mergeSettingsStore.setMerge(goalInstanceId, null);
      yield* goalOrchestration.poke(goalInstanceId);
      return saved;
    }),

    /**
     * The planner reconciled answers: they count as applied before the merge, the listed Goal tasks'
     * QuestionReconciling pending reasons end, and blocked ones go back to ready (backlog while a
     * dependency is unfinished) with their failure streak kept.
     */
    markReconciled: Effect.fn("BoardEdits.markReconciled")(function* (
      input: MarkReconciledInput,
      author: BoardAuthor,
    ) {
      const goalInstanceId = yield* goalStates.goalInstanceId(input.sessionId);
      if (goalInstanceId === null)
        return yield* QuestionAnswerRefused.make({ reason: "goal_missing" });
      const projectId = yield* projectOf(input.sessionId);
      const reconciling = (yield* questionsOf(projectId, goalInstanceId)).filter(
        (question) =>
          question.answer?.resolution === "reconciling" &&
          (input.questionIds === undefined || input.questionIds.includes(question.questionId)),
      );
      yield* Effect.forEach(
        reconciling,
        (question) =>
          question.answer === null
            ? Effect.void
            : storeAnswer(projectId, goalInstanceId, question.questionId, {
                ...question.answer,
                resolution: "applied_pre_merge",
                reconciledGoalTaskIds: input.reconciledGoalTaskIds,
              }),
        { discard: true, concurrency: 1 },
      );
      const stillReconcilingIds = HashSet.fromIterable(
        Iterable.map(
          Iterable.filter(
            yield* questionsOf(projectId, goalInstanceId),
            (question) => question.answer?.resolution === "reconciling",
          ),
          (question) => question.questionId,
        ),
      );
      const goalTasks = (yield* goalStates.get(input.sessionId)).plan?.goalTasks ?? [];
      yield* Effect.forEach(
        goalTasks,
        Effect.fnUntraced(function* (goalTask) {
          const progress = yield* attempts.progress(goalInstanceId, goalTask.id);
          if (
            progress.reason === null ||
            !GoalTaskPendingReason.guards.QuestionReconciling(progress.reason)
          )
            return;
          const remaining = progress.reason.questionIds.filter((id) =>
            HashSet.has(stillReconcilingIds, id),
          );
          if (remaining.length > 0) {
            if (remaining.length === progress.reason.questionIds.length) return;
            yield* attempts.updateProgress(goalInstanceId, goalTask.id, (current) => ({
              ...current,
              reason: GoalTaskPendingReason.cases.QuestionReconciling.make({
                questionIds: remaining,
              }),
            }));
            return;
          }
          yield* attempts.updateProgress(goalInstanceId, goalTask.id, (current) => ({
            ...current,
            reason: null,
          }));
          if (goalTask.status !== "blocked") return;
          const waiting = goalTask.dependsOn.some(
            (id) => goalTasks.find((other) => other.id === id)?.status !== "done",
          );
          yield* goalStates.transitionGoalTask(
            input.sessionId,
            {
              goalTaskId: goalTask.id,
              from: "blocked",
              to: waiting ? "backlog" : "ready",
              detail: `Goal task ${goalTask.id} reconciled with the domain question's answer`,
            },
            author,
          );
        }),
        { discard: true, concurrency: 1 },
      );
      yield* goalOrchestration.poke(goalInstanceId);
      return { reconciledQuestionIds: reconciling.map((question) => question.questionId) };
    }),

    /** Puts a dead-lettered Goal task back on the queue. */
    requeueGoalTask: (sessionId: string, goalTaskId: string, author: BoardAuthor) =>
      goalOrchestration.requeue(sessionId, goalTaskId, author),
  };
});

/** The planner's and the user's actions on a Goal board. */
export class BoardEdits extends Context.Service<BoardEdits, Effect.Success<typeof make>>()(
  "memory-agent/goal-board/board-edits/BoardEdits",
) {
  static readonly layer = Layer.effect(BoardEdits, make).pipe(Layer.provide(DomainQuestions.layer));
}
