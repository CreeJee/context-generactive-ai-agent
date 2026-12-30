import * as Num from "effect/Number";
import {
  Array as Arr,
  Chunk,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { WorkflowEngine } from "effect/workflow";
import { ChangeEvents } from "../events/changes.ts";
import { Projects } from "../projects/projects.ts";
import { projectUnder } from "../sessions/contracts.ts";
import { Sessions } from "../sessions/sessions.ts";
import { Wiki } from "../wiki/wiki.ts";
import type { OverlayStatus } from "../wiki/contracts.ts";
import { DomainQuestions } from "../questions/questions.ts";
import { GoalTaskApprovalChange, type BoardEditRefused } from "../goals/board-edit-rules.ts";
import { BoardAuthor, goalTaskWaitsForNobody, type GoalTaskStatus } from "../goals/goal-task.ts";
import {
  dependenciesDone,
  startsEarly,
  verifyDependencies,
  waitsInVerify,
} from "../goals/goal-task-dependencies.ts";
import {
  GoalStates,
  type GoalArtifact,
  type GoalTask,
  type GoalState,
} from "../goals/goal-state.ts";
import { GoalTaskVerifier } from "./goal-task-agent.ts";
import { GoalTaskApprovalReviewer } from "./goal-task-approval.ts";
import { executionSubjects } from "../goals/execution-subjects.ts";
import { DurableWorkflowStarts, DurableWorkflowStorage } from "../durable-workflows/storage.ts";
import { providerRetryDelay } from "../goals/provider-retry.ts";
import {
  GoalChange,
  GoalTaskAttempts,
  BoardStorageFailed,
  BoardStorageReason,
  type GoalTaskAttempt,
  type GoalTaskAttemptResult,
  type GoalTaskProgress,
  plannerStalled,
  type BoardGoal,
} from "./goal-task-attempts.ts";
import {
  GoalTaskAttemptExecution,
  goalTaskQueueName,
  ActiveGoalTaskAgents,
  type GoalTaskAttemptPayload,
} from "./goal-task-queue.ts";
import { PersistedQueueItems } from "./goal-task-queue-store.ts";
import {
  goalTaskWorktreeOperations,
  GoalTaskWorktrees,
  WorktreeDisposition,
  type GoalTaskRef,
  type GoalTaskWorktree,
} from "./worktree.ts";
import {
  DecisionScope,
  type DecisionAsked,
  DecisionKind,
  DecisionOccasion,
  DeveloperDecisions,
  type DecisionAnswer,
  type DeveloperDecisionRequest,
} from "./developer-decision.ts";
import { GoalMergeSettingsStore, mergeAllowsGoalCompletion } from "./goal-merge-settings.ts";
import {
  ExpectedResultVerdicts,
  expectedResultStandings,
  ExpectedResultStatus,
} from "../goals/expected-result-verdicts.ts";
import {
  GoalTaskFailure,
  GoalTaskPendingReason,
  endedWithoutVerdict,
  failureCode,
  failureNote,
  VerdictFailure,
  verdictNeedsUser,
  worktreeFailure,
} from "./goal-task-failure-reasons.ts";
import { clearUnverifiedForRetry } from "./unverified.ts";
import { SupervisedStep, retryStopped } from "../runtime/supervised-retry.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { GoalOrchestrationHealth, type BoardRef } from "./goal-orchestration-health.ts";
import { GoalMergeQueue } from "./goal-merge-queue.ts";
import { overlappingBoundaries, GoalScheduler } from "./goal-scheduler.ts";
import { GoalTaskWorktreeCleanup } from "./worktree-cleanup.ts";
import { boardRunId } from "./board-run.ts";
import { PlannerRequestReason } from "./planner-requests.ts";
import { BoardStartRefusalReason } from "./contracts.ts";

/**
 * Runs a Goal's Goal tasks by fixed rules, without a model: it assigns Ready Goal tasks, takes up how attempts
 * ended, verifies and merges finished Goal tasks, and climbs the failure progress. Judgements it
 * cannot make (replanning, user change requests, a changed Goal) are raised as requests to the
 * planner, which answers with the board tools in `tools.ts`.
 *
 * Everything it acts on is stored, so a restarted owner continues from the board and the attempt
 * records; nothing it did is replayed.
 */

/** Whether the Goal task waits for the planner to reconcile a domain question's answer (Goal 태스크 재조정). */
const awaitingGoalTaskReconciliation = (progress: GoalTaskProgress) =>
  progress.reason !== null && Predicate.isTagged(progress.reason, "QuestionReconciling");

/**
 * The reasons Goal orchestration's own work raises; waking the planner for one is a planner round. A user's
 * change and a changed Goal are the user's, and file overlaps are scheduling.
 */
const plannerRoundReasons: readonly PlannerRequestReason[] = [
  "replan_requested",
  "expected_results_open",
  "goal_verification_failed",
  "unverified",
  "upstream_regressed",
  "goal_task_decision_requested",
  "goal_task_reconciliation",
];

/**
 * What Goal orchestration publishes after it stored a call for the model: whose conversation to wake. The
 * call itself waits in the engine's notices (sender `board`).
 */
export interface RaisedPlannerRequest {
  readonly sessionId: string;
  readonly goalInstanceId: string;
  readonly reasons: readonly PlannerRequestReason[];
}

export class BoardStartRefused extends Schema.TaggedError<
  BoardStartRefused,
  { readonly brand: unique symbol }
>()("BoardStartRefused", {
  reason: BoardStartRefusalReason,
}) {}

/** How a repeated failure of a Goal task is answered, by its failures in a row and replans. */
type GoalTaskRetryStep = Data.TaggedEnum<{
  Retry: {};
  Backoff: { readonly delay: Duration.Duration };
  Replan: {};
  DeveloperDecision: {};
}>;
const GoalTaskRetryStep = Data.taggedEnum<GoalTaskRetryStep>();

/**
 * Retry, then a longer backoff, then a request to replan the Goal task, then a person. The streak
 * counts consecutive failures; a replanned Goal task starts a new streak and goes to a person next time.
 */
const goalTaskRetryStep = (
  progress: GoalTaskProgress,
  backoff: Duration.Duration,
): GoalTaskRetryStep =>
  progress.failureStreak <= 1
    ? GoalTaskRetryStep.Retry()
    : progress.failureStreak === 2
      ? GoalTaskRetryStep.Backoff({ delay: backoff })
      : progress.replans === 0
        ? GoalTaskRetryStep.Replan()
        : GoalTaskRetryStep.DeveloperDecision();

/**
 * Goal branch conflicts a Goal task resolves in its own worktree in a row; the next one goes to a
 * person. The same count as the verification rounds of a Goal branch that keeps moving.
 */
const conflictRoundsBeforePerson = 3;

/** Two Goal tasks' expected files overlap when one boundary is the other or lies below it. */
const boundariesOverlap = (left: GoalTask, right: GoalTask) =>
  overlappingBoundaries(left, right).length > 0;

export interface GoalOrchestrationOptions {
  /** Longest wait between looks at a board when nothing in this process woke it. */
  readonly pollInterval?: Duration.Input;
  /**
   * The same wait for an idle board: none of its attempts runs and no Goal task of it could start
   * without someone else acting first. Changes to it wake it; the interval covers a change that
   * sends no signal.
   */
  readonly idlePollInterval?: Duration.Input;
  /** The wait before a Goal task's second retry. */
  readonly backoff?: Duration.Input;
}

/** What a Goal says about the work as a whole, apart from its expected results. */
const sameScope = Schema.toEquivalence(
  Schema.Struct({
    statement: Schema.String,
    constraints: Schema.Array(Schema.String),
    nonGoals: Schema.Array(Schema.String),
  }),
);

/**
 * The unfinished Goal tasks a Goal change may concern: every one when the statement, constraints or
 * non-goals changed or the earlier Goal is unknown; otherwise those serving an expected result
 * whose text changed or that the Goal dropped. A new expected result concerns no Goal task; the model
 * adds Goal tasks for it.
 */
const concernedGoalTasks = (
  before: Option.Option<GoalArtifact>,
  after: GoalArtifact,
  goalTasks: readonly GoalTask[],
) => {
  const unfinished = goalTasks.filter((goalTask) => goalTask.status !== "done");
  if (Option.isNone(before) || !sameScope(before.value, after))
    return unfinished.map((goalTask) => goalTask.id);
  const changed = before.value.expectedResults
    .filter(
      (expectedResult) =>
        !after.expectedResults.some(
          (next) => next.id === expectedResult.id && next.text === expectedResult.text,
        ),
    )
    .map((expectedResult) => expectedResult.id);
  return unfinished
    .filter((goalTask) => goalTask.expectedResults.some((id) => changed.includes(id)))
    .map((goalTask) => goalTask.id);
};

/** Whether the Goal task waits to be classified after the Goal changed. */
const goalChangeConcerns = (goalChange: GoalChange | null, goalTaskId: string) =>
  goalChange !== null &&
  (goalChange.goalTasks === undefined || goalChange.goalTasks.includes(goalTaskId));

const orchestrationAuthor = (goalInstanceId: string): BoardAuthor =>
  BoardAuthor.cases.Run.make({ runId: boardRunId(goalInstanceId) });

/** A squash attempt or Goal sync, read as what Goal orchestration does next. */
type GoalTaskMergeResult = Data.TaggedEnum<{
  Merged: { readonly commit: string | null };
  GoalAdvanced: {};
  Synced: {};
  Conflict: { readonly files: readonly string[] };
  Failed: { readonly failure: GoalTaskFailure };
}>;
const GoalTaskMergeResult = Data.taggedEnum<GoalTaskMergeResult>();

interface UnverifiedGoalTask {
  readonly goalInstanceId: string;
  readonly goalTaskId: string;
  readonly attempt: string;
  readonly failure: VerdictFailure;
}

type VerifyRound = Data.TaggedEnum<{
  Done: {};
  RetrySync: {};
  Unverified: { readonly entry: UnverifiedGoalTask };
}>;
const VerifyRound = Data.taggedEnum<VerifyRound>();

const unverifiedGoalTaskKey = (goalInstanceId: string, goalTaskId: string) =>
  `${goalInstanceId}\n${goalTaskId}`;

const goalTaskVerificationAttempt = (goalTask: GoalTask, generation: number) =>
  JSON.stringify([
    goalTask.id,
    generation,
    goalTask.title,
    goalTask.description,
    goalTask.acceptanceCriteria,
    goalTask.requiredEvidence ?? [],
    goalTask.ruleRefs,
  ]);

const make = (options: GoalOrchestrationOptions) =>
  Effect.gen(function* () {
    const attempts = yield* GoalTaskAttempts;
    const goalStates = yield* GoalStates;
    const worktrees = yield* GoalTaskWorktrees;
    const verifier = yield* GoalTaskVerifier;
    const agents = yield* ActiveGoalTaskAgents;
    const items = yield* PersistedQueueItems;
    const sessions = yield* Sessions;
    const projects = yield* Projects;
    const wiki = yield* Wiki;
    const questions = yield* DomainQuestions;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const executions = yield* DurableWorkflowStorage;
    const workflowStarts = yield* DurableWorkflowStarts;
    const subjects = yield* executionSubjects;
    const events = yield* ChangeEvents;
    const decisions = yield* DeveloperDecisions;
    const scheduler = yield* GoalScheduler;
    const goalMergeQueue = yield* GoalMergeQueue;
    const mergeSettingsStore = yield* GoalMergeSettingsStore;
    const expectedResultVerdicts = yield* ExpectedResultVerdicts;
    const health = yield* GoalOrchestrationHealth;
    const worktreeCleanup = yield* GoalTaskWorktreeCleanup;
    const reviewer = yield* GoalTaskApprovalReviewer;
    const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(5));
    const idlePollInterval = Duration.fromInputUnsafe(
      options.idlePollInterval ?? Duration.minutes(1),
    );
    const backoff = Duration.fromInputUnsafe(options.backoff ?? Duration.minutes(2));
    const goalOrchestrationScope = yield* Effect.scope;
    const orchestrations = yield* FiberMap.make<string>();
    const goalTaskMerges = yield* FiberMap.make<string>();
    const unverifiedGoalTasks = yield* Ref.make(HashMap.empty<string, UnverifiedGoalTask>());
    // One auto mode review of a board's waiting Goal tasks at a time; it runs beside Goal orchestration.
    const approvals = yield* FiberMap.make<string>();
    const pokes = yield* PubSub.unbounded<string>();
    const plannerRequests = yield* PubSub.unbounded<RaisedPlannerRequest>();
    // Looks at boards and requeues take turns, so neither acts on a dead letter the other is
    // handling. Neither waits on an agent or verifier inside it.
    const looking = yield* Semaphore.make(1);
    // The scheduler wakes boards whose share of the slots, dependencies or merges changed.
    yield* scheduler.wakeups.pipe(
      Stream.runForEach((goalInstanceId) => PubSub.publish(pokes, goalInstanceId)),
      Effect.forkScoped,
    );

    const goalTaskRef = (goal: BoardGoal, goalTaskId: string): GoalTaskRef => ({
      projectRoot: goal.projectRoot,
      goalInstanceId: goal.goalInstanceId,
      goalTaskId,
    });
    const worktreeOperations = (goal: BoardGoal) =>
      goalTaskWorktreeOperations(worktrees, goal.mode);
    const goalTaskIn = (state: GoalState, goalTaskId: string) =>
      Option.fromUndefinedOr(state.plan?.goalTasks.find((goalTask) => goalTask.id === goalTaskId));

    /**
     * Moves a Goal task Goal orchestration saw in `from`. A Goal task someone moved meanwhile stays where they put it;
     * the next look at the board continues from there.
     */
    const move = (
      goal: BoardGoal,
      goalTaskId: string,
      from: GoalTaskStatus,
      to: GoalTaskStatus,
      detail: string,
    ) =>
      goalStates
        .transitionGoalTask(
          goal.sessionId,
          { goalTaskId, from, to, detail },
          orchestrationAuthor(goal.goalInstanceId),
        )
        .pipe(
          Effect.tap(() => events.publishSession(goal.sessionId, "run-state")),
          Effect.as(true),
          Effect.catchTag("BoardEditRefused", (refused: BoardEditRefused) =>
            Match.value(refused.reason).pipe(
              Match.whenOr("goal_task_status_changed", "goal_task_missing", () =>
                Effect.succeed(false),
              ),
              Match.orElse(() => Effect.fail(refused)),
            ),
          ),
        );

    /** The Goal task's latest attempt, the one whose result Goal orchestration is acting on. */
    const latestAttempt = (goal: BoardGoal, goalTaskId: string) =>
      Effect.map(attempts.nextAttemptNo(goal.goalInstanceId, goalTaskId), Num.decrement);

    const latestReport = Effect.fnUntraced(function* (goal: BoardGoal, goalTaskId: string) {
      const attemptNo = yield* latestAttempt(goal, goalTaskId);
      if (attemptNo < 1) return "";
      const found = yield* attempts.attempt({
        goalInstanceId: goal.goalInstanceId,
        goalTaskId,
        attemptNo,
      });
      return Option.match(
        Option.flatMapNullishOr(found, (attempt) => attempt.result),
        {
          onNone: () => "",
          onSome: (result) => (Predicate.isTagged(result, "Completed") ? result.report : ""),
        },
      );
    });

    /**
     * Asks a person about a Goal task Goal orchestration saw in `from`; the request moves the Goal task to
     * `developer_decision`. Taking up the same occasion again returns the existing request instead of
     * asking twice. A Goal task someone moved meanwhile stays put.
     */
    const askPerson = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTaskId: string,
      from: GoalTaskStatus,
      asked: DecisionAsked,
    ) {
      yield* Effect.when(
        decisions
          .request({
            ...asked,
            sessionId: goal.sessionId,
            goalInstanceId: goal.goalInstanceId,
            goalTaskId,
            author: orchestrationAuthor(goal.goalInstanceId),
          })
          .pipe(
            Effect.catchTags({
              DeveloperDecisionRefused: (refused) =>
                Match.value(refused.reason).pipe(
                  Match.whenOr("goal_superseded", "goal_task_missing", () => Effect.void),
                  Match.orElse(() => Effect.fail(refused)),
                ),
              BoardEditRefused: (refused) =>
                Match.value(refused.reason).pipe(
                  Match.whenOr("goal_task_status_changed", "goal_task_missing", () => Effect.void),
                  Match.orElse(() => Effect.fail(refused)),
                ),
            }),
          ),
        Effect.map(goalStates.get(goal.sessionId), (state) =>
          Option.exists(
            goalTaskIn(state, goalTaskId),
            (goalTask) => goalTask.status === from || goalTask.status === "developer_decision",
          ),
        ),
      );
    });

    /** Offers the Goal task's next attempt with the Goal and Plan versions it runs against. */
    const offer = Effect.fnUntraced(function* (
      goal: BoardGoal,
      state: GoalState,
      goalTask: GoalTask,
    ) {
      const attemptNo = yield* attempts.nextAttemptNo(goal.goalInstanceId, goalTask.id);
      const progress = yield* attempts.updateProgress(
        goal.goalInstanceId,
        goalTask.id,
        (current) => current,
      );
      const payload = {
        sessionId: goal.sessionId,
        goalInstanceId: goal.goalInstanceId,
        goalTaskId: goalTask.id,
        attemptNo,
        goalVersion: state.goal?.version ?? goal.goalVersion,
        planVersion: state.plan?.version ?? 0,
        notes: progress.notes,
      };
      yield* attempts.open(payload);
      yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
        ...current,
        notBefore: null,
        reason: null,
      }));
      // The notes travel in the payload and leave the stored progress only once an agent run that is told
      // them registers (`GoalTaskAttempts.registerRun`): an attempt that ends before keeps them.
      yield* start(payload);
    });

    /**
     * Starts an opened attempt's workflow; one already started is not offered again. Its id is the
     * attempt's, so a started one is found whatever notes the Goal task holds now: offered with the
     * Goal task's later notes, it would be refused as another execution under the same id, and the
     * owner would not start. The engine resumes a started one itself.
     *
     * The execution is admitted here, with its subject, before the engine runs it: the engine
     * takes a refused admission as a defect, while here it is a storage failure of the attempt.
     */
    const start = Effect.fnUntraced(function* (payload: GoalTaskAttemptPayload) {
      const notStarted = yield* Effect.gen(function* () {
        const executionId = yield* GoalTaskAttemptExecution.executionId(payload);
        const notStarted = Option.isNone(yield* executions.execution(executionId));
        yield* workflowStarts
          .admit(
            { workflow: GoalTaskAttemptExecution, executionId, payload },
            subjects.record(executionId, { sessionId: payload.sessionId, runId: null }),
          )
          .pipe(Effect.when(Effect.succeed(notStarted)));
        return notStarted;
      }).pipe(
        Effect.mapError((cause) =>
          BoardStorageFailed.make({
            operation: "attempt",
            reason: BoardStorageReason.cases.Storage.make({}),
            cause,
          }),
        ),
      );
      yield* GoalTaskAttemptExecution.execute(payload, { discard: true }).pipe(
        Effect.when(Effect.succeed(notStarted)),
        Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
      );
    });

    /**
     * A failed attempt or verification climbs the Goal task's progress, and the Goal task's next attempt starts
     * a new agent conversation. An agent something outside cut off after it got somewhere does
     * not: the Goal task is delivered again after a short wait and goes on in the same conversation.
     */
    const failGoalTask = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTaskId: string,
      from: GoalTaskStatus,
      failure: GoalTaskFailure,
    ) {
      const code = failureCode(failure);
      if (GoalTaskFailure.guards.Disconnected(failure)) {
        const retryAt =
          (yield* Clock.currentTimeMillis) + Duration.toMillis(yield* providerRetryDelay);
        yield* attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
          ...current,
          notBefore: retryAt,
          reason: GoalTaskPendingReason.cases.RetryBackoff.make({ failure }),
        }));
        return yield* move(
          goal,
          goalTaskId,
          from,
          "ready",
          `Goal task ${goalTaskId} cut off (${code}); running again`,
        );
      }
      // A verifier's reason goes to the Goal task's next attempt, which otherwise would not know it.
      // That attempt starts a new conversation: in the old one, a model took its own progress memo
      // for the task and kept checking it instead of doing the fix.
      const progress = yield* attempts.updateProgress(
        goal.goalInstanceId,
        goalTaskId,
        (current) => ({
          ...current,
          failureStreak: current.failureStreak + 1,
          generation: current.generation + 1,
          notes: [...current.notes, ...failureNote(failure)],
        }),
      );
      const next = goalTaskRetryStep(progress, backoff);
      const now = yield* Clock.currentTimeMillis;
      yield* Match.valueTags(next, {
        Retry: () =>
          move(
            goal,
            goalTaskId,
            from,
            "ready",
            `Goal task ${goalTaskId} failed (${code}); retrying`,
          ),
        Backoff: ({ delay }) =>
          Effect.andThen(
            attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
              ...current,
              notBefore: now + Duration.toMillis(delay),
              reason: GoalTaskPendingReason.cases.RetryBackoff.make({ failure }),
            })),
            move(
              goal,
              goalTaskId,
              from,
              "ready",
              `Goal task ${goalTaskId} failed again (${code}); waiting`,
            ),
          ),
        Replan: () =>
          Effect.andThen(
            attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
              ...current,
              reason: GoalTaskPendingReason.cases.ReplanRequested.make({ failure }),
            })),
            move(
              goal,
              goalTaskId,
              from,
              "blocked",
              `Goal task ${goalTaskId} keeps failing (${code}); replan`,
            ),
          ),
        DeveloperDecision: () =>
          Effect.gen(function* () {
            yield* attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
              ...current,
              reason: GoalTaskPendingReason.cases.RepeatedFailure.make({ failure }),
            }));
            const attemptNo = yield* latestAttempt(goal, goalTaskId);
            yield* askPerson(goal, goalTaskId, from, {
              occasion: DecisionOccasion.RetryExhausted({ attemptNo }),
              kind: DecisionKind.cases.RetryExhausted.make({ attempts: attemptNo }),
            });
          }),
      });
    });

    const squash = (goal: BoardGoal, goalTask: GoalTask) =>
      worktreeOperations(goal)
        .squashIntoGoal(goalTaskRef(goal, goalTask.id), goalTask.title)
        .pipe(
          Effect.map((result) =>
            Match.valueTags(result, {
              Merged: ({ commit }): GoalTaskMergeResult => GoalTaskMergeResult.Merged({ commit }),
              AlreadyMerged: ({ commit }): GoalTaskMergeResult =>
                GoalTaskMergeResult.Merged({ commit }),
              NoChanges: (): GoalTaskMergeResult => GoalTaskMergeResult.Merged({ commit: null }),
            }),
          ),
          Effect.catchReason(
            "GoalTaskWorktreeFailed",
            "GoalAdvanced",
            () => Effect.succeed<GoalTaskMergeResult>(GoalTaskMergeResult.GoalAdvanced()),
            (_, failure) =>
              Effect.succeed<GoalTaskMergeResult>(
                GoalTaskMergeResult.Failed({ failure: worktreeFailure(failure) }),
              ),
          ),
        );
    const sync = (goal: BoardGoal, goalTask: GoalTask) =>
      worktreeOperations(goal)
        .syncWithGoal(goalTaskRef(goal, goalTask.id))
        .pipe(
          Effect.as<GoalTaskMergeResult>(GoalTaskMergeResult.Synced()),
          Effect.catchTags({
            GoalTaskMergeConflict: (conflict) =>
              Effect.succeed<GoalTaskMergeResult>(
                GoalTaskMergeResult.Conflict({ files: conflict.files }),
              ),
            GoalTaskWorktreeFailed: (failure) =>
              Effect.succeed<GoalTaskMergeResult>(
                GoalTaskMergeResult.Failed({ failure: worktreeFailure(failure) }),
              ),
          }),
        );

    /** A Goal task that keeps conflicting goes to a person, with the last merge left in its worktree. */
    const askAboutConflict = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTask: GoalTask,
      files: readonly string[],
    ) {
      yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
        ...current,
        reason: GoalTaskPendingReason.cases.MergeConflict.make({ files }),
      }));
      const attemptNo = yield* latestAttempt(goal, goalTask.id);
      // A person who answered sends the Goal task on; a conflict after that is a new occasion.
      const answered = yield* decisions.count(
        DecisionScope.GoalTask({
          sessionId: goal.sessionId,
          goalInstanceId: goal.goalInstanceId,
          goalTaskId: goalTask.id,
        }),
        "IntegrationConflict",
        "Answered",
      );
      yield* askPerson(goal, goalTask.id, "verify", {
        occasion: DecisionOccasion.IntegrationConflict({ attemptNo, answered }),
        kind: DecisionKind.cases.IntegrationConflict.make({ files }),
      });
    });

    /**
     * The Goal task's next attempt resolves the merge the sync left in its worktree; a note tells its
     * agent which files conflict. The owner commits the resolved merge when the attempt finishes.
     */
    const resolveInWorktree = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTask: GoalTask,
      files: readonly string[],
    ) {
      const listed = files.join(", ");
      yield* attempts.updateProgress(goal.goalInstanceId, goalTask.id, (current) => ({
        ...current,
        conflictRounds: current.conflictRounds + 1,
        notes: [
          ...current.notes,
          `The Goal branch changed while you worked. It is now being merged into your worktree and conflicts in ${listed}. Resolve the conflict markers in those files so that both your change and the Goal branch's are kept, then check that the Goal task's work still holds. Do not commit or abort the merge; the owner commits it.`,
        ],
      }));
      yield* move(
        goal,
        goalTask.id,
        "verify",
        "ready",
        `Goal task ${goalTask.id} conflicts with the Goal branch in ${listed}; resolving it in the Goal task`,
      );
    });

    /** A conflicting Goal task resolves the merge itself, until it has done so too often in a row. */
    const resolveConflict = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTask: GoalTask,
      files: readonly string[],
    ) {
      const progress = yield* attempts.progress(goal.goalInstanceId, goalTask.id);
      return yield* progress.conflictRounds < conflictRoundsBeforePerson
        ? resolveInWorktree(goal, goalTask, files)
        : askAboutConflict(goal, goalTask, files);
    });

    const clearUnverifiedGoalTask = (goalInstanceId: string, goalTaskId: string) =>
      Ref.update(
        unverifiedGoalTasks,
        HashMap.remove(unverifiedGoalTaskKey(goalInstanceId, goalTaskId)),
      );

    const clearAllUnverifiedGoalTasks = (goalInstanceId: string) =>
      Ref.update(
        unverifiedGoalTasks,
        HashMap.filter((entry) => entry.goalInstanceId !== goalInstanceId),
      );

    const pruneUnverifiedGoalTasks = (
      goalInstanceId: string,
      goalTasks: readonly GoalTask[],
      progressOf: (goalTaskId: string) => GoalTaskProgress,
    ) =>
      Ref.modify(unverifiedGoalTasks, (found) => {
        const byId = HashMap.fromIterable(
          Iterable.map(goalTasks, (goalTask) => [goalTask.id, goalTask] as const),
        );
        const next = HashMap.filter(found, (entry) =>
          entry.goalInstanceId !== goalInstanceId
            ? true
            : Option.exists(
                HashMap.get(byId, entry.goalTaskId),
                (goalTask) =>
                  goalTask.status === "verify" &&
                  entry.attempt ===
                    goalTaskVerificationAttempt(goalTask, progressOf(goalTask.id).generation),
              ),
        );
        const active = Arr.fromIterable(HashMap.values(next)).filter(
          (entry) => entry.goalInstanceId === goalInstanceId,
        );
        return [active, next] as const;
      });

    const recordUnverifiedGoalTask = Effect.fnUntraced(function* (
      goal: BoardGoal,
      entry: UnverifiedGoalTask,
    ) {
      const goalTasks = (yield* goalStates.get(goal.sessionId)).plan?.goalTasks ?? [];
      const goalTask = goalTasks.find((candidate) => candidate.id === entry.goalTaskId);
      if (goalTask === undefined || goalTask.status !== "verify") return;
      const progress = yield* attempts.progress(goal.goalInstanceId, entry.goalTaskId);
      if (goalTaskVerificationAttempt(goalTask, progress.generation) !== entry.attempt) return;
      yield* Ref.update(
        unverifiedGoalTasks,
        HashMap.set(unverifiedGoalTaskKey(entry.goalInstanceId, entry.goalTaskId), entry),
      );
    });

    /** Verifies a finished Goal task and puts it on the Goal branch, syncing when the Goal moved. */
    const verifyAndMergeGoalTask = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTaskId: string,
      report: string,
    ) {
      const reportedBy = yield* latestAttempt(goal, goalTaskId);
      /**
       * The Goal task while it is still in verify with the work of the attempt that reported, and
       * does not wait to be classified. A changed Goal pauses the Goal task merge at this boundary; the Goal
       * task is verified again once it is classified. A Goal task that ran again meanwhile has other
       * work, and Goal orchestration's next look verifies that.
       */
      const verifying = Effect.gen(function* () {
        const goalTasks = (yield* goalStates.get(goal.sessionId)).plan?.goalTasks ?? [];
        const goalTask = goalTasks.find((goalTask) => goalTask.id === goalTaskId);
        const goalChangePending = Option.exists(
          yield* attempts.goal(goal.goalInstanceId),
          (current) => goalChangeConcerns(current.goalChange, goalTaskId),
        );
        return goalTask?.status === "verify" &&
          !goalChangePending &&
          dependenciesDone(goalTasks)(goalTask) &&
          (yield* latestAttempt(goal, goalTaskId)) === reportedBy
          ? goalTask
          : undefined;
      });
      /** Moves a merged Goal task to done, cleans up its worktree and clears its failure streak. */
      const completeGoalTaskMerge = Effect.fnUntraced(function* (
        commit: string | null,
        evidence: readonly string[],
      ) {
        yield* Effect.when(
          worktreeOperations(goal).cleanup(
            goalTaskRef(goal, goalTaskId),
            WorktreeDisposition.Done(),
          ),
          move(
            goal,
            goalTaskId,
            "verify",
            "done",
            `Goal task ${goalTaskId} merged${commit === null ? " (no changes)" : ` as ${commit}`}; evidence: ${evidence.join("; ")}`,
          ),
        );
        yield* attempts.updateProgress(goal.goalInstanceId, goalTaskId, (current) => ({
          ...current,
          failureStreak: 0,
          conflictRounds: 0,
          reason: null,
          commitSha: commit ?? current.commitSha,
        }));
        yield* clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId);
        return true;
      });
      /** Puts a verified Goal task on the Goal branch. True once the Goal task ends; false asks for another round. */
      const mergeGoalTask = Effect.fnUntraced(function* (
        goalTask: GoalTask,
        evidence: readonly string[],
      ) {
        const squashed = yield* squash(goal, goalTask);
        return yield* Match.valueTags(squashed, {
          Merged: ({ commit }) => completeGoalTaskMerge(commit, evidence),
          Synced: () => Effect.succeed(false),
          GoalAdvanced: () => Effect.succeed(false),
          Conflict: ({ files }) =>
            Effect.andThen(
              clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId),
              Effect.as(resolveConflict(goal, goalTask, files), true),
            ),
          Failed: ({ failure }) =>
            Effect.andThen(
              clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId),
              Effect.as(failGoalTask(goal, goalTaskId, "verify", failure), true),
            ),
        });
      });
      const finishFailure = Effect.fnUntraced(function* (failure: VerdictFailure) {
        yield* clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId);
        yield* failGoalTask(
          goal,
          goalTaskId,
          "verify",
          GoalTaskFailure.cases.Verification.make({ verdict: failure }),
        );
        return VerifyRound.Done();
      });
      const keepUnverifiedGoalTask = Effect.fnUntraced(function* (
        goalTask: GoalTask,
        failure: VerdictFailure,
      ) {
        const progress = yield* attempts.progress(goal.goalInstanceId, goalTaskId);
        yield* Effect.logWarning("Goal task verification ended without a result").pipe(
          Effect.annotateLogs({
            goalInstanceId: goal.goalInstanceId,
            goalTaskId,
            failure: failure._tag,
          }),
        );
        const entry: UnverifiedGoalTask = {
          goalInstanceId: goal.goalInstanceId,
          goalTaskId,
          attempt: goalTaskVerificationAttempt(goalTask, progress.generation),
          failure,
        };
        yield* recordUnverifiedGoalTask(goal, entry);
        return VerifyRound.Unverified({ entry });
      });
      /** Syncs with the Goal branch and verifies the Goal task once. */
      const verifyIn = Effect.fnUntraced(function* (
        goalTask: GoalTask,
        worktree: GoalTaskWorktree,
      ) {
        const synced = yield* sync(goal, goalTask);
        if (!Predicate.isTagged(synced, "Synced"))
          return yield* Match.valueTags(synced, {
            Conflict: ({ files }) =>
              Effect.andThen(
                clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId),
                Effect.as(resolveConflict(goal, goalTask, files), VerifyRound.Done()),
              ),
            Failed: ({ failure }) =>
              Effect.andThen(
                clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId),
                Effect.as(failGoalTask(goal, goalTaskId, "verify", failure), VerifyRound.Done()),
              ),
            Synced: () => Effect.succeed(VerifyRound.Done()),
            Merged: () => Effect.succeed(VerifyRound.Done()),
            GoalAdvanced: () => Effect.succeed(VerifyRound.Done()),
          });
        const current = yield* verifying;
        if (current === undefined) return VerifyRound.Done();
        const verdict = yield* verifier.verify({
          sessionId: goal.sessionId,
          projectId: goal.projectId,
          goalInstanceId: goal.goalInstanceId,
          goalTask: current,
          worktree,
          report,
        });
        yield* worktreeOperations(goal)
          .cleanAfterVerify(goalTaskRef(goal, goalTaskId))
          .pipe(Effect.catch(logFailure("Goal task worktree was not cleaned after verification")));
        // A Goal task amended, or waiting to be classified, since its verification started: the
        // verdict is about work that no longer counts, so nothing joins the Goal branch on it.
        const stillVerifying = yield* verifying;
        if (stillVerifying === undefined) return VerifyRound.Done();
        return yield* Match.valueTags(verdict, {
          Failed: ({ failure }) =>
            endedWithoutVerdict(failure)
              ? keepUnverifiedGoalTask(stillVerifying, failure)
              : finishFailure(failure),
          Passed: ({ evidence }) =>
            Effect.map(mergeGoalTask(stillVerifying, evidence), (done) =>
              done ? VerifyRound.Done() : VerifyRound.RetrySync(),
            ),
        });
      });
      /** One round; finishes once the Goal task moves on, stays unverified, or leaves verify. */
      const round = Effect.flatMap(verifying, (goalTask) =>
        goalTask === undefined
          ? Effect.succeed(VerifyRound.Done())
          : // A Goal task whose worktree is gone is not verified anywhere else; it fails, and its next
            // attempt leases the worktree again.
            worktreeOperations(goal)
              .present(goalTaskRef(goal, goalTaskId))
              .pipe(
                Effect.matchEffect({
                  onFailure: (failure) =>
                    Effect.andThen(
                      clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId),
                      Effect.as(
                        failGoalTask(goal, goalTaskId, "verify", worktreeFailure(failure)),
                        VerifyRound.Done(),
                      ),
                    ),
                  onSuccess: (worktree) => verifyIn(goalTask, worktree),
                }),
              ),
      );
      // Each round verifies the Goal task as it now is; a sync with a moved Goal branch needs another.
      const result = yield* round.pipe(
        Effect.repeat({ until: (result) => !VerifyRound.$is("RetrySync")(result), times: 2 }),
      );
      if (VerifyRound.$is("RetrySync")(result)) {
        yield* clearUnverifiedGoalTask(goal.goalInstanceId, goalTaskId);
        yield* failGoalTask(
          goal,
          goalTaskId,
          "verify",
          GoalTaskFailure.cases.GoalBranchKeptMoving.make({}),
        );
      }
      return VerifyRound.$is("Unverified")(result) ? Option.some(result.entry) : Option.none();
    });

    /** Runs a Goal task's verification and merge once, beside Goal orchestration. */
    const startGoalTaskMerge = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTaskId: string,
      report: string,
    ) {
      const key = `${goal.goalInstanceId}:${goalTaskId}`;
      if (yield* FiberMap.has(goalTaskMerges, key)) return;
      const fiber = yield* FiberMap.run(
        goalTaskMerges,
        key,
        verifyAndMergeGoalTask(goal, goalTaskId, report).pipe(
          // The Goal task stays in verify. A failure that outlasts the retries stops the board, and the
          // look after a restart restarts the Goal task merge.
          health.supervise(goal, "Goal task merge stopped", { goalTaskId }),
        ),
        { onlyIfMissing: true },
      );
      yield* Fiber.await(fiber).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) &&
          SupervisedStep.$is("Continued")(exit.value) &&
          Option.isSome(exit.value.value)
            ? events.publishSession(goal.sessionId, "run-state")
            : Effect.void,
        ),
        Effect.ensuring(PubSub.publish(pokes, goal.goalInstanceId)),
        Effect.forkIn(goalOrchestrationScope),
      );
    });

    /** Takes up one recorded result. */
    const takeUp = Effect.fnUntraced(function* (
      goal: BoardGoal,
      state: GoalState,
      attempt: GoalTaskAttempt,
      result: GoalTaskAttemptResult,
    ) {
      const goalTask = goalTaskIn(state, attempt.goalTaskId);
      return yield* Match.valueTags(result, {
        Superseded: () => Effect.succeed(true),
        // Whoever stopped the attempt already moved the Goal task. A Goal task taken off the board keeps
        // its work on the Goal task branch.
        Stopped: () =>
          Effect.as(
            Option.isNone(goalTask)
              ? worktreeOperations(goal).cleanup(
                  goalTaskRef(goal, attempt.goalTaskId),
                  WorktreeDisposition.Cancelled(),
                )
              : Effect.void,
            true,
          ),
        Failed: ({ failure }) =>
          Effect.as(failGoalTask(goal, attempt.goalTaskId, "in_progress", failure), true),
        // No failure penalty: the streak, generation and worktree stay; the planner is woken.
        DecisionRequested: ({ reason }) =>
          Effect.as(
            Effect.andThen(
              attempts.updateProgress(goal.goalInstanceId, attempt.goalTaskId, (current) => ({
                ...current,
                reason: GoalTaskPendingReason.cases.DecisionRequested.make({ reason }),
              })),
              move(
                goal,
                attempt.goalTaskId,
                "in_progress",
                "blocked",
                `Goal task ${attempt.goalTaskId} requested a decision (${reason._tag})`,
              ),
            ),
            true,
          ),
        // The Goal task goes back to waiting, and starts again once its dependencies are done.
        DependenciesUnmet: () =>
          Effect.as(
            move(
              goal,
              attempt.goalTaskId,
              "in_progress",
              "ready",
              `Goal task ${attempt.goalTaskId} waits for its dependencies; their work in verify is not there to start on`,
            ),
            true,
          ),
        // Work done against an earlier Goal waits until the Goal tasks are classified against it.
        Completed: ({ report }) =>
          goalChangeConcerns(goal.goalChange, attempt.goalTaskId)
            ? Effect.succeed(false)
            : Effect.gen(function* () {
                const moved = yield* move(
                  goal,
                  attempt.goalTaskId,
                  "in_progress",
                  "verify",
                  `Goal task ${attempt.goalTaskId} finished`,
                );
                if (!moved) return true;
                const latestGoalTasks =
                  (yield* goalStates.get(goal.sessionId)).plan?.goalTasks ?? [];
                const current = latestGoalTasks.find(
                  (goalTask) => goalTask.id === attempt.goalTaskId,
                );
                if (current !== undefined && dependenciesDone(latestGoalTasks)(current))
                  yield* startGoalTaskMerge(goal, attempt.goalTaskId, report);
                return true;
              }),
      });
    });

    /**
     * What an answer asks beyond the Goal task's move, which the answer already made as the user: a
     * fresh failure streak, a note for the next attempt, or a replan request.
     */
    const followAnswer = (
      goal: BoardGoal,
      request: DeveloperDecisionRequest,
      answer: DecisionAnswer,
    ) => {
      const resume = (note: string | null) =>
        attempts.updateProgress(goal.goalInstanceId, request.goalTaskId, (current) => ({
          ...current,
          reason: null,
          notes: note === null ? current.notes : [...current.notes, note],
        }));
      return Match.valueTags(answer, {
        RetryExhausted: ({ choice }) =>
          Match.value(choice).pipe(
            Match.when("requeue", () =>
              attempts.updateProgress(goal.goalInstanceId, request.goalTaskId, (current) => ({
                ...current,
                failureStreak: 0,
                notBefore: null,
                reason: null,
              })),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          ),
        IntegrationConflict: ({ choice }) => {
          // After a person's answer the Goal task's next conflict is its own to resolve again.
          const resumeConflicted = (note: string | null) =>
            Effect.andThen(
              resume(note),
              attempts.updateProgress(goal.goalInstanceId, request.goalTaskId, (current) => ({
                ...current,
                conflictRounds: 0,
              })),
            );
          return Match.value(choice).pipe(
            // The Goal task is in verify again. The person's resolution is committed as the merge,
            // and Goal orchestration verifies and merges it; markers left over go back to the Goal task.
            Match.when("resolved", () =>
              Effect.andThen(
                resumeConflicted(null),
                worktreeOperations(goal)
                  .commitWork(
                    goalTaskRef(goal, request.goalTaskId),
                    "Conflicts with the Goal branch resolved by a person",
                  )
                  .pipe(
                    Effect.catchTag("GoalTaskWorktreeFailed", (failure) =>
                      failGoalTask(goal, request.goalTaskId, "verify", worktreeFailure(failure)),
                    ),
                  ),
              ),
            ),
            Match.when("rework", () =>
              resumeConflicted(
                "A person asked to rework this Goal task because it conflicted with the Goal branch. If a merge of the Goal branch is still in progress in your worktree, resolve its conflicts; otherwise re-apply the Goal task's change on the current Goal branch.",
              ),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          );
        },
        ImpactUnclear: ({ choice }) =>
          Match.value(choice).pipe(
            Match.when("continue", () => resume(null)),
            // The planner replaces the Goal task, as for any replan request.
            Match.when("replace", () =>
              attempts.updateProgress(goal.goalInstanceId, request.goalTaskId, (current) => ({
                ...current,
                reason: GoalTaskPendingReason.cases.ReplanRequested.make({ failure: null }),
              })),
            ),
            Match.when("stop", () => Effect.void),
            Match.exhaustive,
          ),
        // The answer moved the Goal task back to ready; the assignment reads the choice from the request.
        FileOverlap: () => resume(null),
        // Goal-level answers are the Goal Merge queue's to follow.
        ProtectedBranchMerge: () => Effect.void,
        MergeConflict: () => Effect.void,
        SpecVerificationRejected: () => Effect.void,
        GoalMergeReview: () => Effect.void,
      });
    };

    /** Follows each answered request of the board once, before Goal tasks are assigned. */
    const followAnswers = Effect.fnUntraced(function* (goal: BoardGoal) {
      yield* Effect.forEach(
        yield* decisions.unfollowedAnswers(goal.sessionId, goal.goalInstanceId),
        ({ request, answer }) =>
          Effect.andThen(
            followAnswer(goal, request, answer),
            attempts.markDecisionApplied(request),
          ),
        { discard: true, concurrency: 1 },
      );
    });

    /** Turns dead-lettered attempts of the Goal into blocked Goal tasks a person or the model requeues. */
    const blockDeadLetters = Effect.fnUntraced(function* (goal: BoardGoal) {
      const dead = yield* attempts.deadLetteredOfGoal(goalTaskQueueName, goal.goalInstanceId);
      yield* Effect.forEach(
        dead,
        (item) =>
          Effect.when(
            attempts
              .updateProgress(goal.goalInstanceId, item.goalTaskId, (current) => ({
                ...current,
                reason: GoalTaskPendingReason.cases.DeadLettered.make({}),
              }))
              .pipe(
                Effect.andThen(
                  move(
                    goal,
                    item.goalTaskId,
                    "in_progress",
                    "blocked",
                    `Goal task ${item.goalTaskId} was dead-lettered; requeue it from the board`,
                  ),
                ),
                Effect.andThen(attempts.markHandled(item)),
              ),
            Effect.map(
              attempts.attempt(item),
              Option.exists((attempt) => !attempt.handled),
            ),
          ),
        { discard: true, concurrency: 1 },
      );
    });

    /**
     * Stops a board: its running Goal tasks and Goal task merges stop, the board is stopped so its orchestration
     * ends at the next look, and its people's waits close with the Goal tasks.
     */
    const halt = Effect.fnUntraced(function* (goal: BoardGoal, goalTasks: readonly GoalTask[]) {
      const { goalInstanceId } = goal;
      yield* Effect.forEach(
        goalTasks,
        (goalTask) =>
          Effect.andThen(
            agents.stop(goalInstanceId, goalTask.id),
            FiberMap.remove(goalTaskMerges, `${goalInstanceId}:${goalTask.id}`),
          ),
        { discard: true, concurrency: 1 },
      );
      yield* clearAllUnverifiedGoalTasks(goalInstanceId);
      yield* attempts.stopGoal(goalInstanceId);
      yield* decisions.close(
        DecisionScope.Goal({ sessionId: goal.sessionId, goalInstanceId }),
        "goal_task_stopped",
      );
      yield* scheduler.forget(goalInstanceId);
      yield* scheduler.clearNotices(goalInstanceId);
    });

    /**
     * Records that the Goal changed since its Goal tasks were classified: those the change may concern
     * wait until they are classified again. One that concerns no Goal task only records the version.
     */
    const recordGoalChange = Effect.fnUntraced(function* (
      goal: BoardGoal,
      after: GoalArtifact,
      goalTasks: readonly GoalTask[],
    ) {
      const before = yield* goalStates.goalAt(goal.sessionId, goal.goalVersion);
      const concerned = concernedGoalTasks(before, after, goalTasks);
      if (concerned.length === 0) {
        yield* attempts.setGoalChange(goal.goalInstanceId, null, after.version);
        return { ...goal, goalVersion: after.version };
      }
      const goalChange = GoalChange.make({
        fromVersion: goal.goalVersion,
        toVersion: after.version,
        goalTasks: concerned,
      });
      yield* attempts.setGoalChange(goal.goalInstanceId, goalChange, goal.goalVersion);
      return { ...goal, goalChange };
    });

    /**
     * Whether a waiting Goal task starts before its dependencies are done. One whose latest attempt
     * found their work not there to start on waits until they are done.
     */
    const startingEarly = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTasks: readonly GoalTask[],
    ) {
      const early = startsEarly(goalTasks);
      const unmet = yield* attempts.dependenciesUnmet(goal.goalInstanceId);
      return (goalTask: GoalTask) =>
        goal.mode === "worktree" && early(goalTask) && !HashSet.has(unmet, goalTask.id);
    });

    /** The board's Goal tasks that may start now, in the order they start. */
    const assignable = Effect.fnUntraced(function* (
      goal: BoardGoal,
      goalTasks: readonly GoalTask[],
      progressOf: (goalTaskId: string) => GoalTaskProgress,
      early: (goalTask: GoalTask) => boolean,
    ) {
      const busy = HashSet.fromIterable(
        Iterable.map(yield* attempts.pending(goal.goalInstanceId), (attempt) => attempt.goalTaskId),
      );
      const now = yield* Clock.currentTimeMillis;
      const waiting = waitsInVerify(goalTasks);
      const working = goalTasks.filter(
        (goalTask) =>
          HashSet.has(busy, goalTask.id) || (goalTask.status === "verify" && !waiting(goalTask)),
      );
      // A Goal task a person or a restart left in_progress without an attempt continues first, unless
      // it waits to be classified.
      const orphans = goalTasks.filter(
        (goalTask) =>
          goalTask.status === "in_progress" &&
          !HashSet.has(busy, goalTask.id) &&
          !goalChangeConcerns(goal.goalChange, goalTask.id) &&
          !awaitingGoalTaskReconciliation(progressOf(goalTask.id)),
      );
      const dependenciesInVerify = verifyDependencies(goalTasks);
      const ready = goalTasks.filter(
        (goalTask) =>
          (goalTask.status === "ready" || early(goalTask)) &&
          !goalChangeConcerns(goal.goalChange, goalTask.id) &&
          !awaitingGoalTaskReconciliation(progressOf(goalTask.id)) &&
          !HashSet.has(busy, goalTask.id) &&
          (progressOf(goalTask.id).notBefore ?? 0) <= now,
      );
      // A Chunk adds a planned Goal task without copying the ones before it.
      const planned = yield* Effect.reduce(
        [...orphans, ...ready],
        (): Chunk.Chunk<GoalTask> => Chunk.empty(),
        (planned, goalTask) => {
          const buildsOn = HashSet.fromIterable(dependenciesInVerify(goalTask));
          // Expected files that overlap a working Goal task wait for it, except a dependency in verify
          // whose committed work this Goal task builds on.
          const blockedByOverlap = [working, planned].some((goalTasks) =>
            Iterable.some(
              goalTasks,
              (other) =>
                other.id !== goalTask.id &&
                !HashSet.has(buildsOn, other.id) &&
                boundariesOverlap(goalTask, other),
            ),
          );
          return blockedByOverlap
            ? Effect.succeed(planned)
            : Effect.flatMap(scheduler.crossGoalOverlap(goal, goalTask), (overlap) =>
                Match.valueTags(overlap, {
                  None: () => Effect.succeed(Chunk.append(planned, goalTask)),
                  // Another Goal's running Goal task goes first; both boards hear about it.
                  Running: (running) =>
                    Effect.as(scheduler.notice(goal.goalInstanceId, goalTask.id, running), planned),
                  Waiting: () => Effect.succeed(planned),
                  // Another Goal finished these files but has not merged: a person picks the order.
                  Unmerged: ({ otherGoalInstanceId, otherGoalTaskId, files }) =>
                    Effect.as(
                      askPerson(goal, goalTask.id, goalTask.status, {
                        occasion: DecisionOccasion.FileOverlap({ otherGoalInstanceId }),
                        kind: DecisionKind.cases.FileOverlap.make({
                          otherGoalInstanceId,
                          otherGoalTaskId,
                          files,
                        }),
                      }),
                      planned,
                    ),
                }),
              );
        },
      );
      return Chunk.toReadonlyArray(planned);
    });

    /**
     * Decides the Goal tasks the planner added that wait for approval, as the project's permission mode
     * says when the look happens: full approves them, ask leaves them to the user, auto has its
     * reviewer judge the ones not reviewed yet and leaves the rest to the user with the reason.
     * The Goal tasks wait in backlog meanwhile; the Goal tasks already approved keep running.
     */
    const resolveApprovals = Effect.fnUntraced(function* (goal: BoardGoal, state: GoalState) {
      const waiting = (state.plan?.goalTasks ?? []).filter(
        (goalTask) => goalTask.approval !== undefined && goalTask.approval.review === undefined,
      );
      if (waiting.length === 0 || state.goal === null) return;
      const goalArtifact = state.goal;
      // The Goal's conversation says under which permission mode its Goal tasks are approved.
      const found = yield* Effect.all(
        [projects.get(goal.projectId), sessions.get(goal.sessionId)],
        { concurrency: 1 },
      ).pipe(Effect.option);
      if (Option.isNone(found)) return;
      const project = projectUnder(...found.value);
      // A Goal task cancelled or approved since the read refuses the batch; the next look decides the rest.
      const applyApproval = (change: GoalTaskApprovalChange) =>
        goalStates
          .resolveGoalTaskApproval(
            goal.sessionId,
            waiting.map((goalTask) => goalTask.id),
            change,
            orchestrationAuthor(goal.goalInstanceId),
          )
          .pipe(Effect.catchTag("BoardEditRefused", () => Effect.void));
      yield* Match.value(project.permissionMode).pipe(
        Match.when("full", () => applyApproval(GoalTaskApprovalChange.Approve())),
        Match.whenOr("ask", "supervised", () => Effect.void),
        Match.when("auto", () =>
          FiberMap.run(
            approvals,
            goal.goalInstanceId,
            reviewer
              .review({
                project,
                sessionId: goal.sessionId,
                goal: goalArtifact,
                goalTasks: waiting,
              })
              .pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => applyApproval(GoalTaskApprovalChange.Approve()),
                    onSome: (review) => applyApproval(GoalTaskApprovalChange.Review({ review })),
                  }),
                ),
                Effect.andThen(PubSub.publish(pokes, goal.goalInstanceId)),
                // Undecided Goal tasks are reviewed again at the next look.
                Effect.catchCause((cause) =>
                  Effect.logWarning("Goal task approval review was not recorded", cause),
                ),
              ),
            { onlyIfMissing: true },
          ),
        ),
        Match.exhaustive,
      );
    });

    /**
     * One look at a board: take up results, then assign what may run. It ends `idle` when no
     * attempt of the board is running and no Goal task of it could start: its Goal tasks wait for a person,
     * the planner, a check or merge beside Goal orchestration, or another Goal, and those wake it.
     */
    const tick = Effect.fnUntraced(function* (goalInstanceId: string) {
      const found = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(found) || !found.value.active) return "stopped" as const;
      const stored = found.value;
      if ((yield* goalStates.goalInstanceId(stored.sessionId)) !== goalInstanceId) {
        // A new Goal took over the session; this board's items complete as Superseded and its
        // people's waits close.
        yield* clearAllUnverifiedGoalTasks(goalInstanceId);
        yield* attempts.stopGoal(goalInstanceId);
        yield* decisions.closeSuperseded(stored.sessionId);
        yield* scheduler.forget(goalInstanceId);
        yield* scheduler.clearNotices(goalInstanceId);
        yield* worktreeCleanup.cleanupEndedGoal(stored);
        return "stopped" as const;
      }
      const before = yield* goalStates.get(stored.sessionId);
      if (before.plan?.status === "closed" || before.goal?.status === "failed") {
        // A closed Plan, or a Goal the user stopped, runs no Goal task again: its running Goal tasks stop,
        // its board stops and its people's waits close with the Goal tasks.
        yield* halt(stored, before.plan?.goalTasks ?? []);
        // Not in `halt`: a conversation being deleted halts its boards too and keeps the disk.
        yield* worktreeCleanup.cleanupEndedGoal(stored);
        return "stopped" as const;
      }
      const goal: BoardGoal =
        before.goal !== null &&
        before.goal.version > stored.goalVersion &&
        stored.goalChange === null
          ? yield* recordGoalChange(stored, before.goal, before.plan?.goalTasks ?? [])
          : stored;
      // No Goal task waits to be classified for the Goal's version: the Plan follows that version.
      yield* Effect.when(
        goalStates.goalTasksReclassified(
          goal.sessionId,
          goal.goalVersion,
          orchestrationAuthor(goal.goalInstanceId),
        ),
        Effect.succeed(
          goal.goalChange === null &&
            before.plan !== null &&
            before.plan.goalVersion !== goal.goalVersion,
        ),
      );

      yield* blockDeadLetters(goal);
      const pending = yield* attempts.pending(goalInstanceId);
      const results = pending.flatMap((attempt) =>
        attempt.result === null ? [] : [{ attempt, result: attempt.result }],
      );
      yield* Effect.forEach(
        results,
        ({ attempt, result }) =>
          Effect.when(attempts.markHandled(attempt), takeUp(goal, before, attempt, result)),
        { discard: true, concurrency: 1 },
      );

      yield* resolveApprovals(goal, before);
      const state = yield* goalStates.get(goal.sessionId);
      // After reading the board: an answer is stored before it moves its Goal task, so every Goal task an
      // answer moved in this board is followed before it can be assigned.
      yield* followAnswers(goal);
      const goalTasks = state.plan?.goalTasks ?? [];
      const progressOf = yield* attempts.progressByGoalTask(goalInstanceId);
      const replanning = goalTasks
        .filter(
          (goalTask) =>
            goalTask.status === "blocked" &&
            Predicate.isTagged(progressOf(goalTask.id).reason, "ReplanRequested"),
        )
        .map((goalTask) => goalTask.id);
      const requests = yield* attempts.pendingChangeRequests(goal.sessionId);
      const allDone =
        goalTasks.length > 0 && goalTasks.every((goalTask) => goalTask.status === "done");
      const standings = expectedResultStandings({
        expectedResults: state.goal?.expectedResults ?? [],
        goalTasks,
        latest: yield* expectedResultVerdicts.latest(goalInstanceId),
      });
      // The Goal is reached when every Goal task is done and the verifier judged every expected result
      // met.
      const reached =
        allDone && standings.every((standing) => ExpectedResultStatus.guards.Met(standing.status));
      // An expected result has no Goal task (a new one, or the Plan missed it) or its done Goal tasks were
      // judged not met: the model adds Goal tasks.
      const expectedResultsOpen = standings.some(
        (standing) =>
          ExpectedResultStatus.guards.Unplanned(standing.status) ||
          ExpectedResultStatus.guards.NotMet(standing.status),
      );

      // Goal tasks in verify with no merge in progress (after a restart, or a person moved
      // them there) are verified again, unless their last verification ended without a result and
      // waits to be asked for again. A changed Goal verifies none until its Goal tasks are classified:
      // the Goal task merge would end at once and wake the board for another look, over and over.
      const activeUnverifiedGoalTasks = yield* pruneUnverifiedGoalTasks(
        goalInstanceId,
        goalTasks,
        progressOf,
      );
      const unverifiedGoalTaskIds = HashSet.fromIterable(
        Iterable.map(activeUnverifiedGoalTasks, (entry) => entry.goalTaskId),
      );
      const readyToVerify = goalTasks.filter(
        (goalTask) =>
          !goalChangeConcerns(goal.goalChange, goalTask.id) &&
          !HashSet.has(unverifiedGoalTaskIds, goalTask.id) &&
          goalTask.status === "verify" &&
          dependenciesDone(goalTasks)(goalTask),
      );
      yield* Effect.forEach(
        readyToVerify,
        (goalTask) =>
          Effect.gen(function* () {
            if (yield* FiberMap.has(goalTaskMerges, `${goalInstanceId}:${goalTask.id}`)) return;
            yield* startGoalTaskMerge(goal, goalTask.id, yield* latestReport(goal, goalTask.id));
          }),
        { discard: true, concurrency: 1 },
      );

      const executing = state.phase === "running" && state.plan?.status === "executing";
      // A paused Goal starts no Goal task; the Goal tasks it runs finish.
      const paused = state.goal?.status === "paused";
      // A Goal waiting for another Goal's merge takes no slots; its Goal tasks stay where they are.
      const waitingOn = yield* scheduler.waitingOn(goalInstanceId);
      yield* scheduler.reviewNotices(goalInstanceId);
      const early = yield* startingEarly(goal, goalTasks);
      const planned =
        executing && !paused && waitingOn.length === 0
          ? yield* assignable(goal, goalTasks, progressOf, early)
          : [];
      // Every look reports the Goal tasks it could start; the scheduler picks the project's next ones.
      const granted = yield* scheduler.grant(goal, planned);
      yield* Effect.forEach(
        granted,
        (goalTask) =>
          Effect.when(
            offer(goal, state, goalTask),
            goalTask.status === "in_progress"
              ? Effect.succeed(true)
              : move(
                  goal,
                  goalTask.id,
                  goalTask.status,
                  "in_progress",
                  `Goal task ${goalTask.id} assigned`,
                ),
          ),
        { discard: true, concurrency: 1 },
      );

      // The Goal is reached: the Goal Merge queue takes it into its target branch.
      const mergeSettings = yield* mergeSettingsStore.get(goalInstanceId);
      const readyToMerge = executing && goal.goalChange === null && reached;
      if (readyToMerge) yield* goalMergeQueue.offer(goal);
      // Its work delivered, or run in the project itself, the Goal and its Plan complete.
      const goalCompleted =
        readyToMerge &&
        (goal.mode === "sequential" ||
          Option.exists(mergeSettings, (found) => mergeAllowsGoalCompletion(found.merge)));
      yield* Effect.when(
        goalStates.completeFromExpectedResults(
          goal.sessionId,
          {
            goalVersion: state.goal?.version ?? -1,
            planVersion: state.plan?.version ?? -1,
            met: standings.flatMap(({ expectedResultId, status }) =>
              ExpectedResultStatus.guards.Met(status)
                ? [{ expectedResultId, summary: status.summary }]
                : [],
            ),
          },
          orchestrationAuthor(goalInstanceId),
        ),
        Effect.succeed(goalCompleted),
      );
      yield* Effect.when(
        worktrees
          .removeGoalFolder(goal)
          .pipe(
            Effect.catchTag("GoalTaskWorktreeFailed", logFailure("Goal folder was not removed")),
          ),
        Effect.succeed(goalCompleted && goal.mode === "worktree"),
      );
      // An expected result whose Goal tasks are all done is judged on the Goal's work.
      yield* Effect.when(
        goalMergeQueue.verifyExpectedResults(goal),
        Effect.succeed(executing && goal.goalChange === null),
      );
      yield* Effect.when(
        goalMergeQueue.takeUpstream(goal),
        Effect.succeed(Option.exists(mergeSettings, (found) => found.upstreamPending)),
      );
      const notices = yield* scheduler.notices(goalInstanceId);
      // The Goal-level verification counts at the Goal branch's head now; an earlier head's failure
      // is verified again at merge, after the Goal tasks added since.
      const goalFailure = yield* goalMergeQueue.goalVerificationFailure(
        goal,
        Option.getOrNull(Option.map(mergeSettings, (found) => found.merge)),
      );
      const unverified = yield* goalMergeQueue.unverified(goalInstanceId);
      const reconcilingAnswers = (yield* questions.reconcilingAnswers(goalInstanceId)).map(
        (answer) => `${answer.questionId}=${answer.choiceId}`,
      );
      const raised = {
        goal_changed: goal.goalChange !== null,
        replan_requested: replanning.length > 0,
        change_requested: requests > 0,
        expected_results_open: executing && expectedResultsOpen,
        file_overlap: notices.length > 0,
        goal_verification_failed: Option.exists(goalFailure, VerdictFailure.guards.Rejected),
        unverified:
          activeUnverifiedGoalTasks.length > 0 ||
          unverified.length > 0 ||
          Option.exists(goalFailure, (failure) => !VerdictFailure.guards.Rejected(failure)),
        upstream_regressed: goalTasks.some(
          (goalTask) =>
            goalTask.status === "done" &&
            Predicate.isTagged(progressOf(goalTask.id).reason, "UpstreamRegressed"),
        ),
        goal_task_decision_requested: goalTasks.some(
          (goalTask) =>
            goalTask.status === "blocked" &&
            Predicate.isTagged(progressOf(goalTask.id).reason, "DecisionRequested"),
        ),
        goal_task_reconciliation: reconcilingAnswers.length > 0,
      } as const satisfies Record<PlannerRequestReason, boolean>;
      // A paused Goal wakes no planner; the model hears about the board once it resumes.
      const reasons = paused
        ? []
        : PlannerRequestReason.literals.filter((reason) => raised[reason]);
      const met = Arr.countBy(standings, (standing) =>
        ExpectedResultStatus.guards.Met(standing.status),
      );
      // A newly met expected result is progress: the planner rounds count again from zero.
      const counted =
        met > goal.planner.met
          ? { rounds: 0, met }
          : { rounds: goal.planner.rounds, met: goal.planner.met };

      // The model hears about a situation once; a later look finding the same one stays quiet.
      // The Goal's row keeps the situation, so a restarted owner stays quiet about it too.
      const unverifiedSummary = [
        ...activeUnverifiedGoalTasks.map(
          (entry) =>
            `goal-task:${entry.goalTaskId}:${verdictNeedsUser(entry.failure) ? "user" : "retry"}`,
        ),
        ...unverified.map(
          (entry) =>
            `expected_result:${entry.expectedResultId}:${verdictNeedsUser(entry.failure) ? "user" : "retry"}`,
        ),
        ...goalFailure.pipe(
          Option.filter((failure) => !VerdictFailure.guards.Rejected(failure)),
          Option.map((failure) => `goal:${verdictNeedsUser(failure) ? "user" : "retry"}`),
          Option.toArray,
        ),
      ].join(",");
      const baseSituation = [
        reasons.join(","),
        goal.goalChange?.toVersion ?? "",
        replanning.join(","),
        requests,
        notices.join(","),
        reconcilingAnswers.join(","),
      ].join("|");
      const situation =
        unverifiedSummary === "" ? baseSituation : `${baseSituation}|${unverifiedSummary}`;
      const changed = goal.planner.situation !== situation;
      const announcing = reasons.length > 0 && changed;
      const round = announcing && reasons.some((reason) => plannerRoundReasons.includes(reason));
      const planner = {
        ...(round ? { rounds: counted.rounds + 1, met } : counted),
        situation,
      };
      // Past the limit Goal orchestration's own reasons wait for the user; theirs still wake the planner.
      const told = plannerStalled(planner)
        ? reasons.filter((reason) => !plannerRoundReasons.includes(reason))
        : reasons;
      // A changed situation replaces the call that waits for the model with what the board needs
      // now; with nothing to tell, no call waits.
      yield* Effect.when(
        attempts.recordPlanner(goal, planner, changed ? Option.some(told) : Option.none()),
        Effect.succeed(
          changed || planner.rounds !== goal.planner.rounds || planner.met !== goal.planner.met,
        ),
      );
      // The call is stored: the conversation is woken to take it up.
      if (announcing && told.length > 0)
        yield* PubSub.publish(plannerRequests, {
          sessionId: goal.sessionId,
          goalInstanceId,
          reasons: told,
        });
      // The board shows that it stopped waking the planner.
      yield* Effect.when(
        events.publishSession(goal.sessionId, "run-state"),
        Effect.succeed(plannerStalled(planner) !== plannerStalled(goal.planner)),
      );
      // A Goal task that waits only for a free slot, a working Goal task or its retry delay starts without
      // anyone waking the board, so the board keeps looking for it.
      const startable =
        executing &&
        !paused &&
        waitingOn.length === 0 &&
        goalTasks.some(
          (goalTask) =>
            (goalTask.status === "ready" || goalTask.status === "in_progress" || early(goalTask)) &&
            goalTaskWaitsForNobody(goalTask) &&
            !goalChangeConcerns(goal.goalChange, goalTask.id),
        );
      return startable || pending.some((attempt) => attempt.result === null)
        ? ("running" as const)
        : ("idle" as const);
    });

    /**
     * Goal orchestration: a look after every recorded result, poke, change to the board's
     * conversation, or poll interval; an idle board's interval is `idlePollInterval`. A look that
     * fails is retried with backoff (`retrySchedule`); the board and records are unchanged by
     * it. When the retries run out or a defect happens, here or during a Goal task merge or a Goal merge
     * beside it, Goal orchestration stops and the board shows why until a person restarts it.
     */
    const orchestrate = (board: BoardRef) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { goalInstanceId } = board;
          const wakeups = yield* PubSub.subscribe(pokes);
          yield* attempts.recordedResults(goalInstanceId).pipe(
            Stream.runForEach(() => PubSub.publish(pokes, goalInstanceId)),
            Effect.forkScoped,
          );
          // A person or the model changed the conversation's Goal, Plan, Goal tasks or decisions.
          yield* Stream.unwrap(events.sessionStream(board.sessionId)).pipe(
            Stream.filter((frame) => frame.event === "changed" && frame.data.topic === "run-state"),
            Stream.runForEach(() => PubSub.publish(pokes, goalInstanceId)),
            Effect.forkScoped,
          );
          /** One look, then a wait for the next reason to look; true once Goal orchestration stops. */
          const look = Effect.gen(function* () {
            if (retryStopped(yield* health.get(goalInstanceId))) return true;
            const looked = yield* looking
              .withPermits(1)(tick(goalInstanceId))
              .pipe(health.supervise(board, "Goal board look failed", {}));
            const found = Match.valueTags(looked, {
              Stopped: () => "stopped" as const,
              Continued: ({ value }) => value,
            });
            // Pokes that queued up meanwhile all come before the next look: it covers them all.
            yield* Effect.when(
              PubSub.takeAll(wakeups).pipe(
                Effect.repeat({ until: (woken) => woken.includes(goalInstanceId) }),
                Effect.timeoutOption(found === "idle" ? idlePollInterval : pollInterval),
              ),
              Effect.succeed(found !== "stopped"),
            );
            return found === "stopped";
          });
          yield* look.pipe(Effect.repeat({ until: (stopped) => stopped }));
        }),
      );

    const run = (board: BoardRef) =>
      FiberMap.run(orchestrations, board.goalInstanceId, orchestrate(board), {
        onlyIfMissing: true,
      });

    /**
     * Offers attempts whose workflow never started, with the notes the Goal task holds; a started one
     * is not offered again. The notes stay for the Goal task's next attempt.
     */
    const recover = Effect.fnUntraced(function* (goal: BoardGoal) {
      yield* Effect.forEach(
        (yield* attempts.pending(goal.goalInstanceId)).filter((attempt) => attempt.result === null),
        Effect.fnUntraced(function* (attempt) {
          const { notes } = yield* attempts.progress(attempt.goalInstanceId, attempt.goalTaskId);
          yield* start({
            sessionId: attempt.sessionId,
            goalInstanceId: attempt.goalInstanceId,
            goalTaskId: attempt.goalTaskId,
            attemptNo: attempt.attemptNo,
            goalVersion: attempt.goalVersion,
            planVersion: attempt.planVersion,
            notes,
          });
        }),
        { discard: true, concurrency: 1 },
      );
    });

    // Each Goal's orchestration recovers on its own: one that cannot stops that board, not the owner, which
    // otherwise failed to start and every request with it.
    yield* Effect.forEach(
      yield* attempts.activeGoals,
      (goal) =>
        FiberMap.run(
          orchestrations,
          goal.goalInstanceId,
          recover(goal).pipe(
            health.supervise(goal, "Goal task attempt recovery failed", {}),
            Effect.andThen(orchestrate(goal)),
          ),
          { onlyIfMissing: true },
        ),
      { discard: true, concurrency: 1 },
    );

    return {
      /**
       * Runs the session's current Goal as a Goal board. The Plan must be executing. A project
       * that cannot have worktrees runs its Goal tasks one at a time in the project itself.
       */
      start: Effect.fn("GoalOrchestration.start")(function* (
        sessionId: string,
        approval?: import("../goals/contracts.ts").GoalApproval | null,
        expectedGoalInstanceId = approval?.goalInstanceId,
      ) {
        const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
        const state = yield* goalStates.get(sessionId);
        if (
          goalInstanceId === null ||
          state.goal === null ||
          (expectedGoalInstanceId !== undefined && expectedGoalInstanceId !== goalInstanceId)
        )
          return yield* BoardStartRefused.make({ reason: "goal_missing" });
        if (state.phase !== "running" || state.plan?.status !== "executing")
          return yield* BoardStartRefused.make({ reason: "plan_not_executing" });
        const session = yield* sessions.get(sessionId);
        if (
          approval !== undefined &&
          (approval === null ||
            approval.goalInstanceId !== goalInstanceId ||
            approval.goalVersion !== state.goal.version ||
            approval.planVersion !== state.plan.version ||
            approval.specVersion !== (yield* wiki.specVersion(session.projectId, goalInstanceId)))
        )
          return yield* BoardStartRefused.make({ reason: "plan_not_executing" });
        // The Goal runs for its conversation's folder: the project's, or the worktree of the
        // project's repository the conversation was started in. Its branch starts at that
        // folder's HEAD and merges into the branch checked out there.
        const project = yield* sessions.projectForRun(
          yield* projects.get(session.projectId),
          session,
        );
        // A Goal whose spec Overlay is still a draft runs no board until the spec is approved.
        const overlay = yield* wiki.activeOverlay(project.id, goalInstanceId);
        if (Option.exists(overlay, ({ status }) => status === "draft"))
          return yield* BoardStartRefused.make({ reason: "spec_not_approved" });
        const mode = yield* worktrees
          .prepareGoal({ projectRoot: project.root, goalInstanceId })
          .pipe(
            Effect.as("worktree" as const),
            Effect.catchReason(
              "GoalTaskWorktreeFailed",
              "SequentialRequired",
              () => Effect.succeed("sequential" as const),
              () => Effect.fail(BoardStartRefused.make({ reason: "worktree_unavailable" })),
            ),
          );
        // The Goal merges into the branch the user had checked out when its board started.
        const targetBranch =
          mode === "worktree"
            ? Option.getOrNull(
                yield* worktrees
                  .currentBranch(project.root)
                  .pipe(
                    Effect.catchTag("GoalTaskWorktreeFailed", () =>
                      Effect.succeed(Option.none<string>()),
                    ),
                  ),
              )
            : null;
        yield* mergeSettingsStore.register({ goalInstanceId, targetBranch });
        yield* attempts.registerGoal({
          goalInstanceId,
          projectRoot: project.root,
          mode,
          goalVersion: state.goal.version,
        });
        yield* run({ sessionId, goalInstanceId });
        // A board already running looks now instead of at its next interval.
        yield* PubSub.publish(pokes, goalInstanceId);
        return { goalInstanceId, mode };
      }),

      /** Runs a Goal's orchestration again after it stopped on exhausted retries or a defect. */
      restart: (board: BoardRef) => Effect.andThen(health.restart(board), run(board)),

      /** Wakes a Goal's orchestration now, after a change it should see. */
      poke: (goalInstanceId: string) => PubSub.publish(pokes, goalInstanceId),

      specChanged: Effect.fn("GoalOrchestration.specChanged")(function* (
        goalInstanceId: string,
        status: OverlayStatus | null,
      ) {
        if (status === "approved") yield* goalMergeQueue.reverify(goalInstanceId);
        yield* PubSub.publish(pokes, goalInstanceId);
      }),

      /**
       * The user spoke to the planner: the board counts its planner rounds again from zero and
       * tells the planner what it held back, if the board had stopped waking it.
       */
      resumePlanner: Effect.fn("GoalOrchestration.resumePlanner")(function* (sessionId: string) {
        const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
        if (goalInstanceId === null) return;
        // Between looks: a look in progress read the stalled rounds and would record the situation
        // as told again after this cleared it, so the next look would stay quiet.
        const reset = yield* looking.withPermits(1)(
          Effect.gen(function* () {
            const found = yield* attempts.goal(goalInstanceId);
            if (Option.isNone(found) || !found.value.active || found.value.planner.rounds === 0)
              return false;
            yield* attempts.recordPlanner(
              found.value,
              { ...found.value.planner, rounds: 0, situation: null },
              Option.none(),
            );
            return true;
          }),
        );
        if (!reset) return;
        yield* events.publishSession(sessionId, "run-state");
        yield* PubSub.publish(pokes, goalInstanceId);
      }),

      /**
       * A planner run told about the board's replan requests ended: a Goal task it left blocked waits
       * for the user, and the board says so. The planner is not woken for it again until the user
       * speaks.
       */
      replanUnanswered: Effect.fn("GoalOrchestration.replanUnanswered")(function* (
        sessionId: string,
      ) {
        const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
        if (goalInstanceId === null) return;
        const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
        const progressOf = yield* attempts.progressByGoalTask(goalInstanceId);
        const left = goalTasks.filter((goalTask) => {
          const { reason } = progressOf(goalTask.id);
          return (
            goalTask.status === "blocked" &&
            Predicate.isTagged(reason, "ReplanRequested") &&
            reason.awaitingUser !== true
          );
        });
        yield* Effect.forEach(
          left,
          (goalTask) =>
            attempts.updateProgress(goalInstanceId, goalTask.id, (current) => ({
              ...current,
              reason: Predicate.isTagged(current.reason, "ReplanRequested")
                ? { ...current.reason, awaitingUser: true }
                : current.reason,
            })),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.when(
          events.publishSession(sessionId, "run-state"),
          Effect.succeed(left.length > 0),
        );
      }),

      /** The board's Goal tasks whose last verification ended without a result, and why. */
      unverifiedGoalTasks: (goalInstanceId: string) =>
        Effect.map(Ref.get(unverifiedGoalTasks), (found) =>
          Arr.fromIterable(HashMap.values(found)).flatMap((entry) =>
            entry.goalInstanceId === goalInstanceId
              ? [{ goalTaskId: entry.goalTaskId, failure: entry.failure }]
              : [],
          ),
        ),

      /** The board's expected results whose last verification ended without a result, and why. */
      unverifiedExpectedResults: (goalInstanceId: string) =>
        goalMergeQueue.unverified(goalInstanceId),

      /**
       * Why the board's Goal-level verification failed at the Goal branch's head now; none when it
       * did not, or failed at an earlier head that the merge verifies again.
       */
      goalVerificationFailure: goalMergeQueue.goalVerificationFailure,

      /**
       * Runs again the verifications of the session's board (of Goal tasks, expected results and the
       * Goal) that ended without a result and that `shouldRerun` picks; the board looks now and
       * starts them. How many it runs again, and how many it left. A user leaves `shouldRerun` out:
       * they may have changed what kept a verification from a verdict, such as the verifier's model
       * or account.
       */
      retryVerification: Effect.fn("GoalOrchestration.retryVerification")(function* (
        sessionId: string,
        shouldRerun: (failure: VerdictFailure) => boolean = () => true,
      ) {
        const none = { rerun: 0, left: 0 };
        const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
        if (goalInstanceId === null) return none;
        const goal = yield* attempts.goal(goalInstanceId);
        if (Option.isNone(goal)) return none;
        const goalTasks = yield* clearUnverifiedForRetry({
          unverified: unverifiedGoalTasks,
          goalInstanceId,
          shouldRerun,
        });
        const goalVerifications = yield* goalMergeQueue.retryVerification(goal.value, shouldRerun);
        const rerun = goalTasks.rerun + goalVerifications.rerun;
        if (goalTasks.rerun > 0) yield* events.publishSession(sessionId, "run-state");
        if (rerun > 0) yield* PubSub.publish(pokes, goalInstanceId);
        return { rerun, left: goalTasks.left + goalVerifications.left };
      }),

      /** Why Goals need the planner, as their orchestration finds out. */
      plannerRequests: Stream.fromPubSub(plannerRequests),

      /** Stops a Goal task's running attempt; its delivery completes as Stopped. */
      stopAttempt: (goalInstanceId: string, goalTaskId: string) =>
        agents.stop(goalInstanceId, goalTaskId),

      /** Runs a change of the board while no look runs, so none starts a Goal task in the middle of it. */
      betweenLooks: looking.withPermits(1),

      /**
       * Puts the in_progress Goal tasks of the conversation's boards back to ready and stops their
       * agents, as the user's stop of the chat asks. Their deliveries end as Stopped, so no
       * failure is counted. Verifications go on. No look runs meanwhile.
       */
      stopGoalTasks: Effect.fn("GoalOrchestration.stopGoalTasks")(function* (sessionId: string) {
        const goals = yield* attempts.activeGoalsOfSession(sessionId);
        const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
        yield* Effect.forEach(
          goals,
          (goal) =>
            Effect.forEach(
              goalTasks.filter((goalTask) => goalTask.status === "in_progress"),
              (goalTask) =>
                move(
                  goal,
                  goalTask.id,
                  "in_progress",
                  "ready",
                  `Goal task ${goalTask.id} stopped by the user's stop`,
                ).pipe(Effect.andThen(agents.stop(goal.goalInstanceId, goalTask.id))),
              { discard: true, concurrency: 1 },
            ),
          { discard: true, concurrency: 1 },
        );
      }, looking.withPermits(1)),

      /**
       * Stops the conversation's running boards before it is deleted, as a closed Plan stops them.
       * No look runs meanwhile, so none starts a Goal task after its board stopped.
       */
      stopSession: Effect.fn("GoalOrchestration.stopSession")(function* (sessionId: string) {
        const goals = yield* attempts.activeGoalsOfSession(sessionId);
        const goalTasks = (yield* goalStates.get(sessionId)).plan?.goalTasks ?? [];
        yield* Effect.forEach(goals, (goal) => halt(goal, goalTasks), {
          discard: true,
          concurrency: 1,
        });
      }, looking.withPermits(1)),

      /**
       * Puts a blocked Goal task whose attempt was dead-lettered back on the queue: the same item with
       * a fresh delivery, continuing in the Goal task's worktree.
       */
      requeue: Effect.fn("GoalOrchestration.requeue")(function* (
        sessionId: string,
        goalTaskId: string,
        author: BoardAuthor,
      ) {
        const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
        if (goalInstanceId === null) return false;
        const dead = yield* attempts.lastDeadLetteredOfGoalTask(
          goalTaskQueueName,
          goalInstanceId,
          goalTaskId,
        );
        if (Option.isNone(dead)) return false;
        const item = dead.value;
        yield* attempts.updateProgress(item.goalInstanceId, goalTaskId, (current) => ({
          ...current,
          reason: null,
        }));
        yield* attempts.reopen(item);
        yield* goalStates.transitionGoalTask(
          sessionId,
          { goalTaskId, from: "blocked", to: "ready", detail: `Goal task ${goalTaskId} requeued` },
          author,
        );
        yield* goalStates.transitionGoalTask(
          sessionId,
          {
            goalTaskId,
            from: "ready",
            to: "in_progress",
            detail: `Goal task ${goalTaskId} continues`,
          },
          author,
        );
        yield* items.requeue(goalTaskQueueName, item.itemId);
        yield* PubSub.publish(pokes, item.goalInstanceId);
        return true;
      }, looking.withPermits(1)),
    };
  });

/** The orchestration of this owner's Goals. */
export class GoalOrchestration extends Context.Service<
  GoalOrchestration,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/goal-board/goal-orchestration/GoalOrchestration") {
  static readonly layer = (options: GoalOrchestrationOptions = {}) =>
    Layer.effect(GoalOrchestration, make(options)).pipe(
      Layer.provide([Wiki.layer, DomainQuestions.layer]),
    );
}
