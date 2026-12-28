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
import { kanbanConcurrencyLimit } from "../config/contracts.ts";
import type { GlobalConfigFailed } from "../config/global-config.ts";
import { KanbanSettings } from "../config/kanban-settings.ts";
import {
  dependenciesCommitted,
  dependenciesDone,
  verifyDependencies,
} from "../workflow/plan-schedule.ts";
import type { PlanStep } from "../workflow/contracts.ts";
import { Workflows } from "../workflow/workflow.ts";
import { CardAgent, type CardAgentOutcome } from "./card-agent.ts";
import {
  CardAttemptOutcome,
  CardAttempts,
  KanbanStorageFailed,
  KanbanStorageReason,
  type CardAttemptKey,
  type KanbanGoal,
} from "./card-attempts.ts";
import {
  cardWorkspace,
  CardWorktrees,
  DependencySeed,
  type CardRef,
  type CardWorkspace,
  type CardWorktree,
} from "./worktree.ts";
import { CardFailure, worktreeFailure } from "./failures.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { CardWorkspaceJanitor } from "./workspace-janitor.ts";

/**
 * Kanban card assignment on DurableQueue (docs/kanban-orchestration.md "큐: DurableQueue"). One
 * card attempt is one queue item keyed `goalInstanceId:cardId:attemptNo`; its
 * `KanbanCardAttempt` workflow only offers the item and waits for the worker's result. The
 * handler records the outcome itself, so the orchestrator reads results from the database and a
 * redelivered item whose outcome is already recorded returns it without running anything.
 */

export const CardRunPayload = Schema.Struct({
  sessionId: Schema.String,
  goalInstanceId: Schema.String,
  cardId: Schema.String,
  /** Chosen by the owner from stored attempts, never from a process counter. */
  attemptNo: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The Goal and Plan versions fixed when the card was assigned. */
  goalVersion: Schema.Int,
  planVersion: Schema.Int,
  /** Changes applied to the card that this attempt must follow. */
  notes: Schema.Array(Schema.String),
});
export type CardRunPayload = typeof CardRunPayload.Type;

const cardAttemptKey = (attempt: CardAttemptKey) =>
  `${attempt.goalInstanceId}:${attempt.cardId}:${attempt.attemptNo}`;

const CardQueue = DurableQueue.make({
  name: "KanbanCard",
  payload: CardRunPayload,
  success: CardAttemptOutcome,
  error: KanbanStorageFailed,
  idempotencyKey: cardAttemptKey,
});

/** The PersistedQueue name DurableQueue gives the card queue; dead letters are read by it. */
export const cardQueueName = `DurableQueue/${CardQueue.name}`;

/** The durable waiter of one card attempt. Replaying it re-offers nothing: the item id is stable. */
export const CardAttemptExecution = Workflow.make("KanbanCardAttempt", {
  payload: CardRunPayload.fields,
  success: CardAttemptOutcome,
  error: KanbanStorageFailed,
  idempotencyKey: cardAttemptKey,
});

/**
 * Cards that may run at once across every Goal. The card queue takes an item only while holding a
 * permit, so a resize changes how many run without interrupting any. Every saved concurrency
 * change resizes it.
 */
export class CardQueueGate extends Context.Service<
  CardQueueGate,
  {
    readonly semaphore: Semaphore.Semaphore;
    /** Applies the current concurrency setting to new takes. */
    readonly reconfigure: Effect.Effect<number, GlobalConfigFailed>;
  }
>()("memory-agent/kanban/card-queue/CardQueueGate") {
  static readonly layer = Layer.effect(
    CardQueueGate,
    Effect.gen(function* () {
      const settings = yield* KanbanSettings;
      const initial = (yield* settings.concurrency).effective;
      const semaphore = yield* Semaphore.make(initial);
      // Subscribed before the layer is built, so no change saved after it is missed.
      const changes = yield* settings.changes;
      yield* PubSub.take(changes).pipe(
        Effect.flatMap(({ effective }) => semaphore.resize(effective)),
        Effect.forever,
        Effect.forkScoped,
      );
      return CardQueueGate.of({
        semaphore,
        reconfigure: Effect.flatMap(settings.concurrency, ({ effective }) =>
          Effect.as(semaphore.resize(effective), effective),
        ),
      });
    }),
  );
}

/**
 * PersistedQueueFactory for the owner: the card queue gets its gate and no delivery limit, other
 * queues are made as the store makes them. A handler's own failure completes the attempt instead
 * of retrying it, so only a crash, a failure to record the result and a storage failure deliver an
 * item again. A delivery after the first one was cut off goes on. A delivery again that was cut
 * off before it left a run of its agent got nowhere: the next delivery does not run the agent and
 * the card climbs its ladder with an agent failure. One that left a run goes on only while that
 * run got somewhere (`CardAgentRun.previousRun`) (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어
 * 간다", 2026-12-04). An item whose payload cannot be read is still dead-lettered.
 */
export const cardQueueFactoryLayer = Layer.effect(
  PersistedQueue.PersistedQueueFactory,
  Effect.gen(function* () {
    const factory = yield* PersistedQueue.makeFactory;
    const gate = yield* CardQueueGate;
    return PersistedQueue.PersistedQueueFactory.of({
      make: (options) =>
        options.name === cardQueueName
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

/** Agent runs of executing cards, so the orchestrator can stop one without touching its item. */
export class CardRuns extends Context.Service<
  CardRuns,
  {
    readonly running: FiberMap.FiberMap<string, CardAgentOutcome>;
    /** Stops a card's agent; its delivery then completes as `Stopped`. */
    readonly stop: (goalInstanceId: string, cardId: string) => Effect.Effect<void>;
  }
>()("memory-agent/kanban/card-queue/CardRuns") {
  static readonly layer = Layer.effect(
    CardRuns,
    Effect.gen(function* () {
      const running = yield* FiberMap.make<string, CardAgentOutcome>();
      return CardRuns.of({
        running,
        stop: (goalInstanceId, cardId) => FiberMap.remove(running, `${goalInstanceId}:${cardId}`),
      });
    }),
  );
}

const failedWith = (failure: CardFailure): CardAttemptOutcome =>
  CardAttemptOutcome.cases.Failed.make({ failure });

/** The board as a delivery finds it: its card may run, or the attempt ends before its agent. */
type DeliveryStart = Data.TaggedEnum<{
  CardMayRun: {
    readonly goal: KanbanGoal;
    readonly card: PlanStep;
    readonly steps: readonly PlanStep[];
  };
  Ended: { readonly outcome: CardAttemptOutcome };
}>;
const DeliveryStart = Data.taggedEnum<DeliveryStart>();

/** Whether the board as it is now still wants this attempt's agent to run. */
const readDeliveryStart = Effect.fnUntraced(function* (payload: CardRunPayload) {
  const attempts = yield* CardAttempts;
  const workflows = yield* Workflows;
  // A new Goal instance took over the session: an earlier instance's card never runs.
  if ((yield* workflows.goalInstanceId(payload.sessionId)) !== payload.goalInstanceId)
    return DeliveryStart.Ended({ outcome: CardAttemptOutcome.cases.Superseded.make({}) });
  const goal = yield* attempts.goal(payload.goalInstanceId);
  const state = yield* workflows.get(payload.sessionId);
  const steps = state.plan?.steps ?? [];
  const card = steps.find((step) => step.id === payload.cardId);
  // A paused Goal starts no card's agent; its card is assigned again once the Goal resumes.
  return Option.isNone(goal) ||
    !goal.value.active ||
    card?.status !== "in_progress" ||
    state.goal?.status === "paused"
    ? DeliveryStart.Ended({
        outcome: CardAttemptOutcome.cases.Stopped.make({ cardStatus: card?.status ?? null }),
      })
    : DeliveryStart.CardMayRun({ goal: goal.value, card, steps });
});

/**
 * Puts the work the card builds on into its leased worktree: the Goal branch once its dependencies
 * are done, else the Goal branch with the committed work of those in verify. A card with work of
 * its own whose dependencies are not done goes on as it is, since the Goal branch does not hold
 * their work yet. `Missing` when a dependency's work is not there to start on.
 */
const bringDependencies = Effect.fnUntraced(function* (
  workspace: CardWorkspace,
  cardRef: CardRef,
  { card, steps }: { readonly card: PlanStep; readonly steps: readonly PlanStep[] },
  continuation: boolean,
) {
  if (dependenciesDone(steps)(card)) {
    const caughtUp = workspace.catchUpWithGoal(cardRef);
    // A card that ran before holds its dependencies' work already; a new one may not.
    yield* continuation
      ? caughtUp.pipe(Effect.catch(logFailure("Card worktree did not catch up with Goal")))
      : caughtUp;
    return DependencySeed.Seeded();
  }
  if (yield* workspace.hasOwnWork(cardRef)) return DependencySeed.Seeded();
  return dependenciesCommitted(steps)(card)
    ? yield* workspace.seedVerifyDependencies(cardRef, verifyDependencies(steps)(card))
    : DependencySeed.Missing();
});

/**
 * Runs one delivery after the checks that keep it from replaying or running a stale card. A
 * delivery again after one that was cut off before it left a run of its agent does not run the
 * agent: the card climbs its ladder (`CardAttempts.startDelivery`).
 */
const deliver = Effect.fnUntraced(function* (payload: CardRunPayload) {
  const start = yield* readDeliveryStart(payload);
  return yield* DeliveryStart.$match(start, {
    Ended: ({ outcome }) => Effect.succeed(outcome),
    CardMayRun: ({ goal }) => deliverCard(payload, goal),
  });
});

const deliverCard = Effect.fnUntraced(function* (payload: CardRunPayload, goal: KanbanGoal) {
  const attempts = yield* CardAttempts;
  const worktrees = yield* CardWorktrees;
  const agent = yield* CardAgent;
  const runs = yield* CardRuns;
  const janitor = yield* CardWorkspaceJanitor;
  const key = payload satisfies CardAttemptKey;
  const delivery = yield* attempts.startDelivery(key);
  const continuation = yield* attempts.hasRuns(payload.goalInstanceId, payload.cardId);
  const { generation } = yield* attempts.ladder(payload.goalInstanceId, payload.cardId);
  const previousRun = Option.map(
    yield* attempts.lastRun(payload.goalInstanceId, payload.cardId, generation),
    ({ runId, attemptNo, generation: ran }) => ({
      runId,
      redelivered: attemptNo === payload.attemptNo,
      sameGeneration: ran === generation,
    }),
  );
  const cardRef = {
    projectRoot: goal.projectRoot,
    goalInstanceId: payload.goalInstanceId,
    cardId: payload.cardId,
  };
  const workspace = cardWorkspace(worktrees, goal.mode);

  /**
   * The board as it is once the worktree is leased, with the dependencies' work brought in. The
   * lease can take minutes to install: meanwhile the card may have been stopped, or a dependency
   * finished or gone back to work. A dependency that joined the Goal branch after the board was
   * read has no card branch any more, so a missing one has the board read again.
   */
  const readied = Effect.gen(function* () {
    const start = yield* readDeliveryStart(payload);
    return yield* DeliveryStart.$match(start, {
      Ended: (ended) => Effect.succeed({ start: ended, seed: DependencySeed.Seeded() }),
      CardMayRun: (found) =>
        Effect.map(bringDependencies(workspace, cardRef, found, continuation), (seed) => ({
          start: found,
          seed,
        })),
    });
  }).pipe(Effect.repeat({ until: ({ seed }) => !DependencySeed.$is("Missing")(seed), times: 2 }));

  const runAgent = (card: PlanStep, worktree: CardWorktree) =>
    Effect.gen(function* () {
      const fiber = yield* FiberMap.run(
        runs.running,
        `${payload.goalInstanceId}:${payload.cardId}`,
        agent.run({
          sessionId: payload.sessionId,
          projectId: goal.projectId,
          goalInstanceId: payload.goalInstanceId,
          card,
          attemptNo: payload.attemptNo,
          worktree,
          continuation,
          previousRun,
          notes: payload.notes,
          generation,
          register: (run) => attempts.registerRun(key, generation, run, payload.notes),
        }),
      );
      // The agent lives in the service's FiberMap; this delivery ending early stops it too.
      const exit = yield* Fiber.await(fiber).pipe(
        Effect.onInterrupt(() =>
          FiberMap.remove(runs.running, `${payload.goalInstanceId}:${payload.cardId}`),
        ),
      );
      return yield* Exit.match(exit, {
        // The orchestrator stopping the agent interrupts it; anything else that ends it is a failure.
        onFailure: (cause) =>
          Effect.succeed(
            Cause.hasInterruptsOnly(cause)
              ? CardAttemptOutcome.cases.Stopped.make({ cardStatus: "in_progress" })
              : failedWith(CardFailure.cases.Defect.make({})),
          ),
        onSuccess: Match.valueTags({
          Failed: ({ failure }) => Effect.succeed(failedWith(failure)),
          // A yield commits nothing: the worktree is kept as it is for the card's resume.
          Yielded: ({ reason }) =>
            Effect.succeed(CardAttemptOutcome.cases.Yielded.make({ reason })),
          // The card's agent may not change git state (a command of its that would is refused);
          // the owner commits its work to the card branch.
          Finished: ({ report }) =>
            Effect.map(
              workspace.commitWork(cardRef, `${card.title}\n\nattempt ${payload.attemptNo}`),
              (commit) =>
                CardAttemptOutcome.cases.Completed.make({
                  report,
                  commit: Option.getOrNull(commit),
                }),
            ),
        }),
      });
    });

  const run = Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* workspace.lease(cardRef);
      const { start, seed } = yield* readied;
      return yield* DeliveryStart.$match(start, {
        Ended: ({ outcome }) => Effect.succeed(outcome),
        CardMayRun: ({ card }) =>
          DependencySeed.$is("Seeded")(seed)
            ? runAgent(card, worktree)
            : Effect.succeed(CardAttemptOutcome.cases.DependenciesUnmet.make({})),
      });
    }),
  );

  return yield* Match.valueTags(delivery, {
    // A delivery again that left no run of its agent got nowhere: the card climbs its ladder.
    Stalled: () =>
      Effect.succeed(failedWith(CardFailure.cases.Agent.make({ code: "not_started" }))),
    First: () => run,
    Again: () => run,
  }).pipe(
    Effect.catchTag("CardWorktreeFailed", (failure) =>
      failure.pipe(worktreeFailure, failedWith, Effect.succeed),
    ),
    // The lease is closed: a Goal that ended while the card ran left its worktree to this delivery.
    Effect.tap(() => janitor.cleanupDeliveredCard(payload.goalInstanceId, payload.cardId)),
  );
});

/**
 * The queue handler. An item redelivered after its outcome was recorded returns that outcome; any
 * other delivery continues the card in its worktree as a new run.
 */
export const handleCardRun = Effect.fn("CardQueue.handle")(function* (payload: CardRunPayload) {
  const attempts = yield* CardAttempts;
  const recorded = yield* attempts.attempt(payload);
  return yield* Option.match(
    Option.flatMapNullishOr(recorded, (attempt) => attempt.outcome),
    {
      onSome: Effect.succeed,
      onNone: () =>
        deliver(payload).pipe(
          Effect.catchTag("WorkflowStorageError", (cause) =>
            Effect.fail(
              KanbanStorageFailed.make({
                operation: "card",
                reason: KanbanStorageReason.cases.Storage.make({}),
                cause,
              }),
            ),
          ),
          Effect.tap((outcome) => attempts.recordOutcome(payload, outcome)),
        ),
    },
  );
});

/**
 * Takers of the card queue. There are as many as the largest concurrency setting; the gate's
 * permits decide how many hold an item.
 */
export const cardQueueWorkerLayer = DurableQueue.worker(CardQueue, handleCardRun, {
  concurrency: kanbanConcurrencyLimit,
});

/**
 * Registers the card attempt workflow: name the item on the attempt, offer the item and wait for
 * its result. The item's id is the one `DurableQueue.process` gives it in this execution, so the
 * attempt names its item before the item exists.
 */
export const cardAttemptExecutionLayer = CardAttemptExecution.toLayer((payload) =>
  Effect.gen(function* () {
    const attempts = yield* CardAttempts;
    const itemId = yield* Activity.idempotencyKey(`${cardQueueName}/${cardAttemptKey(payload)}`);
    yield* attempts.recordQueueItem(payload, itemId);
    return yield* DurableQueue.process(CardQueue, payload);
  }),
);
