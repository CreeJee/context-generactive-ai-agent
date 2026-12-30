import {
  Cause,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Match,
  Option,
  PubSub,
  Schema,
  Semaphore,
} from "effect";
import { PersistedQueue } from "effect/persistence";
import { Activity, DurableQueue, Workflow } from "effect/workflow";
import { goalTaskConcurrencyLimit } from "../settings/contracts.ts";
import { BoardSettings } from "../settings/board-settings.ts";
import {
  dependenciesCommitted,
  dependenciesDone,
  verifyDependencies,
} from "../goals/goal-task-dependencies.ts";
import type { GoalTask } from "../goals/contracts.ts";
import { GoalStates } from "../goals/goal-state.ts";
import { GoalTaskAgent, type GoalTaskAgentResult } from "./goal-task-agent.ts";
import {
  GoalTaskAttemptResult,
  GoalTaskAttempts,
  BoardStorageFailed,
  BoardStorageReason,
  type GoalTaskAttemptKey,
  type BoardGoal,
} from "./goal-task-attempts.ts";
import {
  goalTaskWorktreeOperations,
  GoalTaskWorktrees,
  DependencySeed,
  type GoalTaskRef,
  type GoalTaskWorktreeOperations,
  type GoalTaskWorktree,
} from "./worktree.ts";
import { GoalTaskFailure, worktreeFailure } from "./goal-task-failure-reasons.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { GoalTaskWorktreeCleanup } from "./worktree-cleanup.ts";

/**
 * Goal task assignment on DurableQueue. One
 * Goal task attempt is one queue item keyed `goalInstanceId:goalTaskId:attemptNo`; its
 * `GoalTaskAttemptExecution` workflow only offers the item and waits for the worker's result. The
 * handler records the result itself, so Goal orchestration reads results from the database and a
 * redelivered item whose result is already recorded returns it without running anything.
 */

export const GoalTaskAttemptPayload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  /** Chosen by the owner from stored attempts, never from a process counter. */
  attemptNo: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The Goal and Plan versions fixed when the Goal task was assigned. */
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
  /** Changes applied to the Goal task that this attempt must follow. */
  notes: Schema.Array(Schema.String),
});
export type GoalTaskAttemptPayload = typeof GoalTaskAttemptPayload.Type;

const goalTaskAttemptKey = (attempt: GoalTaskAttemptKey) =>
  `${attempt.goalInstanceId}:${attempt.goalTaskId}:${attempt.attemptNo}`;

const GoalTaskQueue = DurableQueue.make({
  name: "GoalTaskAttempt",
  payload: GoalTaskAttemptPayload,
  success: GoalTaskAttemptResult,
  error: BoardStorageFailed,
  idempotencyKey: goalTaskAttemptKey,
});

/** The PersistedQueue name DurableQueue gives the Goal task queue; dead letters are read by it. */
export const goalTaskQueueName = `DurableQueue/${GoalTaskQueue.name}`;

/** The durable waiter of one Goal task attempt. Replaying it re-offers nothing: the item id is stable. */
export const GoalTaskAttemptExecution = Workflow.make("GoalTaskAttemptExecution", {
  payload: GoalTaskAttemptPayload.fields,
  success: GoalTaskAttemptResult,
  error: BoardStorageFailed,
  idempotencyKey: goalTaskAttemptKey,
});

/**
 * Goal tasks that may run at once across every Goal. The Goal task queue takes an item only while holding a
 * permit, so a resize changes how many run without interrupting any. Every saved concurrency
 * change resizes it.
 */
export class GoalTaskQueueGate extends Context.Service<
  GoalTaskQueueGate,
  { readonly semaphore: Semaphore.Semaphore }
>()("memory-agent/goal-board/goal-task-queue/GoalTaskQueueGate") {
  static readonly layer = Layer.effect(
    GoalTaskQueueGate,
    Effect.gen(function* () {
      const settings = yield* BoardSettings;
      const initial = (yield* settings.concurrency).effective;
      const semaphore = yield* Semaphore.make(initial);
      // Subscribed before the layer is built, so no change saved after it is missed.
      const changes = yield* settings.changes;
      yield* PubSub.take(changes).pipe(
        Effect.flatMap(({ effective }) => semaphore.resize(effective)),
        Effect.forever,
        Effect.forkScoped,
      );
      return GoalTaskQueueGate.of({ semaphore });
    }),
  );
}

/**
 * PersistedQueueFactory for the owner: the Goal task queue gets its gate and no delivery limit, other
 * queues are made as the store makes them. A handler's own failure completes the attempt instead
 * of retrying it, so only a crash, a failure to record the result and a storage failure deliver an
 * item again. A delivery after the first one was cut off goes on. A delivery again that was cut
 * off before it left a run of its agent got nowhere: the next delivery does not run the agent and
 * the attempt fails as an agent failure, which counts. One that left a run goes on only while that
 * run got somewhere (`GoalTaskAgentRun.previousRun`).
 * An item whose payload cannot be read is still dead-lettered.
 */
export const goalTaskQueueFactoryLayer = Layer.effect(
  PersistedQueue.PersistedQueueFactory,
  Effect.gen(function* () {
    const factory = yield* PersistedQueue.makeFactory;
    const gate = yield* GoalTaskQueueGate;
    return PersistedQueue.PersistedQueueFactory.of({
      make: (options) =>
        options.name === goalTaskQueueName
          ? Effect.map(
              factory.make({ ...options, maxAttempts: Number.MAX_SAFE_INTEGER }),
              (queue) => ({
                ...queue,
                take: (f) => gate.semaphore.withPermits(1)(queue.take(f)),
              }),
            )
          : factory.make(options),
    });
  }),
);

/** Agent runs of executing Goal tasks, so Goal orchestration can stop one without touching its item. */
export class ActiveGoalTaskAgents extends Context.Service<
  ActiveGoalTaskAgents,
  {
    readonly running: FiberMap.FiberMap<string, GoalTaskAgentResult>;
    /** Stops a Goal task's agent; its delivery then completes as `Stopped`. */
    readonly stop: (goalInstanceId: string, goalTaskId: string) => Effect.Effect<void>;
  }
>()("memory-agent/goal-board/goal-task-queue/ActiveGoalTaskAgents") {
  static readonly layer = Layer.effect(
    ActiveGoalTaskAgents,
    Effect.gen(function* () {
      const running = yield* FiberMap.make<string, GoalTaskAgentResult>();
      return ActiveGoalTaskAgents.of({
        running,
        stop: (goalInstanceId, goalTaskId) =>
          FiberMap.remove(running, `${goalInstanceId}:${goalTaskId}`),
      });
    }),
  );
}

const failedWith = (failure: GoalTaskFailure): GoalTaskAttemptResult =>
  GoalTaskAttemptResult.cases.Failed.make({ failure });

/** The board as a delivery finds it: its Goal task may run, or the attempt ends before its agent. */
type DeliveryStart = Data.TaggedEnum<{
  GoalTaskMayRun: {
    readonly goal: BoardGoal;
    readonly goalTask: GoalTask;
    readonly goalTasks: readonly GoalTask[];
  };
  Ended: { readonly result: GoalTaskAttemptResult };
}>;
const DeliveryStart = Data.taggedEnum<DeliveryStart>();

/** Whether the board as it is now still wants this attempt's agent to run. */
const readDeliveryStart = Effect.fnUntraced(function* (payload: GoalTaskAttemptPayload) {
  const attempts = yield* GoalTaskAttempts;
  const goalStates = yield* GoalStates;
  // A new Goal instance took over the session: an earlier instance's Goal task never runs.
  if ((yield* goalStates.goalInstanceId(payload.sessionId)) !== payload.goalInstanceId)
    return DeliveryStart.Ended({ result: GoalTaskAttemptResult.cases.Superseded.make({}) });
  const goal = yield* attempts.goal(payload.goalInstanceId);
  const state = yield* goalStates.get(payload.sessionId);
  const goalTasks = state.plan?.goalTasks ?? [];
  const goalTask = goalTasks.find((goalTask) => goalTask.id === payload.goalTaskId);
  // A paused Goal starts no Goal task's agent; its Goal task is assigned again once the Goal resumes.
  return Option.isNone(goal) ||
    !goal.value.active ||
    goalTask?.status !== "in_progress" ||
    state.goal?.status === "paused"
    ? DeliveryStart.Ended({
        result: GoalTaskAttemptResult.cases.Stopped.make({
          goalTaskStatus: goalTask?.status ?? null,
        }),
      })
    : DeliveryStart.GoalTaskMayRun({ goal: goal.value, goalTask, goalTasks });
});

/**
 * Puts the work the Goal task builds on into its leased worktree: the Goal branch once its dependencies
 * are done, else the Goal branch with the committed work of those in verify. A Goal task with work of
 * its own whose dependencies are not done goes on as it is, since the Goal branch does not hold
 * their work yet. `Missing` when a dependency's work is not there to start on.
 */
const bringDependencies = Effect.fnUntraced(function* (
  worktreeOperations: GoalTaskWorktreeOperations,
  goalTaskRef: GoalTaskRef,
  { goalTask, goalTasks }: { readonly goalTask: GoalTask; readonly goalTasks: readonly GoalTask[] },
  ranBefore: boolean,
) {
  if (dependenciesDone(goalTasks)(goalTask)) {
    const caughtUp = worktreeOperations.catchUpWithGoal(goalTaskRef);
    // A Goal task that ran before holds its dependencies' work already; a new one may not.
    yield* ranBefore
      ? caughtUp.pipe(Effect.catch(logFailure("Goal task worktree did not catch up with Goal")))
      : caughtUp;
    return DependencySeed.Seeded();
  }
  if (yield* worktreeOperations.hasOwnWork(goalTaskRef)) return DependencySeed.Seeded();
  return dependenciesCommitted(goalTasks)(goalTask)
    ? yield* worktreeOperations.seedVerifyDependencies(
        goalTaskRef,
        verifyDependencies(goalTasks)(goalTask),
      )
    : DependencySeed.Missing();
});

/**
 * Runs one delivery after the checks that keep it from replaying or running a stale Goal task. A
 * delivery again after one that was cut off before it left a run of its agent does not run the
 * agent: the attempt fails, which counts (`GoalTaskAttempts.startDelivery`).
 */
const deliver = Effect.fnUntraced(function* (payload: GoalTaskAttemptPayload) {
  const start = yield* readDeliveryStart(payload);
  return yield* DeliveryStart.$match(start, {
    Ended: ({ result }) => Effect.succeed(result),
    GoalTaskMayRun: ({ goal }) => deliverGoalTask(payload, goal),
  });
});

const deliverGoalTask = Effect.fnUntraced(function* (
  payload: GoalTaskAttemptPayload,
  goal: BoardGoal,
) {
  const attempts = yield* GoalTaskAttempts;
  const worktrees = yield* GoalTaskWorktrees;
  const agent = yield* GoalTaskAgent;
  const agents = yield* ActiveGoalTaskAgents;
  const worktreeCleanup = yield* GoalTaskWorktreeCleanup;
  const key = payload satisfies GoalTaskAttemptKey;
  const delivery = yield* attempts.startDelivery(key);
  const { generation } = yield* attempts.progress(payload.goalInstanceId, payload.goalTaskId);
  const previousRun = Option.map(
    yield* attempts.lastRun(payload.goalInstanceId, payload.goalTaskId, generation),
    ({ subagentRunId, attemptNo, generation: ran }) => ({
      subagentRunId,
      redelivered: attemptNo === payload.attemptNo,
      sameGeneration: ran === generation,
    }),
  );
  const goalTaskRef = {
    projectRoot: goal.projectRoot,
    goalInstanceId: payload.goalInstanceId,
    goalTaskId: payload.goalTaskId,
  };
  const worktreeOperations = goalTaskWorktreeOperations(worktrees, goal.mode);

  /**
   * The board as it is once the worktree is leased, with the dependencies' work brought in. The
   * lease can take minutes to install: meanwhile the Goal task may have been stopped, or a dependency
   * finished or gone back to work. A dependency that joined the Goal branch after the board was
   * read has no Goal task branch any more, so a missing one has the board read again.
   */
  const readied = Effect.gen(function* () {
    const start = yield* readDeliveryStart(payload);
    return yield* DeliveryStart.$match(start, {
      Ended: (ended) => Effect.succeed({ start: ended, seed: DependencySeed.Seeded() }),
      GoalTaskMayRun: (found) =>
        Effect.map(
          bringDependencies(worktreeOperations, goalTaskRef, found, Option.isSome(previousRun)),
          (seed) => ({ start: found, seed }),
        ),
    });
  }).pipe(Effect.repeat({ until: ({ seed }) => !DependencySeed.$is("Missing")(seed), times: 2 }));

  const runAgent = (goalTask: GoalTask, worktree: GoalTaskWorktree) =>
    Effect.gen(function* () {
      const fiber = yield* FiberMap.run(
        agents.running,
        `${payload.goalInstanceId}:${payload.goalTaskId}`,
        agent.run({
          sessionId: payload.sessionId,
          projectId: goal.projectId,
          goalInstanceId: payload.goalInstanceId,
          goalTask,
          attemptNo: payload.attemptNo,
          worktree,
          previousRun,
          notes: payload.notes,
          generation,
          register: (run) => attempts.registerRun(key, generation, run, payload.notes),
        }),
      );
      // The agent lives in the service's FiberMap; this delivery ending early stops it too.
      const exit = yield* Fiber.await(fiber).pipe(
        Effect.onInterrupt(() =>
          FiberMap.remove(agents.running, `${payload.goalInstanceId}:${payload.goalTaskId}`),
        ),
      );
      return yield* Exit.match(exit, {
        // Goal orchestration stopping the agent interrupts it; anything else that ends it is a failure.
        onFailure: (cause) =>
          Effect.succeed(
            Cause.hasInterruptsOnly(cause)
              ? GoalTaskAttemptResult.cases.Stopped.make({ goalTaskStatus: "in_progress" })
              : failedWith(GoalTaskFailure.cases.Defect.make({})),
          ),
        onSuccess: Match.valueTags({
          Failed: ({ failure }) => Effect.succeed(failedWith(failure)),
          // A decision request commits nothing: the worktree stays as it is for when the Goal task goes on.
          DecisionRequested: ({ reason }) =>
            Effect.succeed(GoalTaskAttemptResult.cases.DecisionRequested.make({ reason })),
          // The Goal task's agent may not change git state (a command of its that would is refused);
          // the owner commits its work to the Goal task branch.
          Finished: ({ report }) =>
            Effect.map(
              worktreeOperations.commitWork(
                goalTaskRef,
                `${goalTask.title}\n\nattempt ${payload.attemptNo}`,
              ),
              (commit) =>
                GoalTaskAttemptResult.cases.Completed.make({
                  report,
                  commit: Option.getOrNull(commit),
                }),
            ),
        }),
      });
    });

  const run = Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* worktreeOperations.lease(goalTaskRef);
      const { start, seed } = yield* readied;
      return yield* DeliveryStart.$match(start, {
        Ended: ({ result }) => Effect.succeed(result),
        GoalTaskMayRun: ({ goalTask }) =>
          DependencySeed.$is("Seeded")(seed)
            ? runAgent(goalTask, worktree)
            : Effect.succeed(GoalTaskAttemptResult.cases.DependenciesUnmet.make({})),
      });
    }),
  );

  return yield* Match.valueTags(delivery, {
    // A delivery again that left no run of its agent got nowhere: the failure counts.
    Stalled: () =>
      Effect.succeed(failedWith(GoalTaskFailure.cases.Agent.make({ code: "not_started" }))),
    First: () => run,
    Again: () => run,
  }).pipe(
    Effect.catchTag("GoalTaskWorktreeFailed", (failure) =>
      failure.pipe(worktreeFailure, failedWith, Effect.succeed),
    ),
    // The lease is closed: a Goal that ended while the Goal task ran left its worktree to this delivery.
    Effect.tap(() =>
      worktreeCleanup.cleanupDeliveredGoalTask(payload.goalInstanceId, payload.goalTaskId),
    ),
  );
});

/**
 * The queue handler. An item redelivered after its result was recorded returns that result; any
 * other delivery continues the Goal task in its worktree as a new run.
 */
export const handleGoalTaskAttempt = Effect.fn("GoalTaskQueue.handle")(function* (
  payload: GoalTaskAttemptPayload,
) {
  const attempts = yield* GoalTaskAttempts;
  const recorded = yield* attempts.attempt(payload);
  return yield* Option.match(
    Option.flatMapNullishOr(recorded, (attempt) => attempt.result),
    {
      onSome: Effect.succeed,
      onNone: () =>
        deliver(payload).pipe(
          Effect.catchTag("GoalStateStorageError", (cause) =>
            Effect.fail(
              BoardStorageFailed.make({
                operation: "goal_task",
                reason: BoardStorageReason.cases.Storage.make({}),
                cause,
              }),
            ),
          ),
          Effect.tap((result) => attempts.recordResult(payload, result)),
        ),
    },
  );
});

/**
 * Takers of the Goal task queue. There are as many as the largest concurrency setting; the gate's
 * permits decide how many hold an item.
 */
export const goalTaskQueueWorkerLayer = DurableQueue.worker(GoalTaskQueue, handleGoalTaskAttempt, {
  concurrency: goalTaskConcurrencyLimit,
});

/**
 * Registers the Goal task attempt workflow: name the item on the attempt, offer the item and wait for
 * its result. The item's id is the one `DurableQueue.process` gives it in this execution, so the
 * attempt names its item before the item exists.
 */
export const goalTaskAttemptExecutionLayer = GoalTaskAttemptExecution.toLayer((payload) =>
  Effect.gen(function* () {
    const attempts = yield* GoalTaskAttempts;
    const itemId = yield* Activity.idempotencyKey(
      `${goalTaskQueueName}/${goalTaskAttemptKey(payload)}`,
    );
    yield* attempts.recordQueueItem(payload, itemId);
    return yield* DurableQueue.process(GoalTaskQueue, payload);
  }),
);
