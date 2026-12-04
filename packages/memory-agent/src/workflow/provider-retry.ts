import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Function as EffectFunction,
  Layer,
  Option,
  Predicate,
  Random,
  Result,
  Schema,
} from "effect";
import { DurableClock, Workflow, WorkflowEngine } from "effect/workflow";
import { ExecutionAdmission } from "../runtime/execution-admission.ts";
import { sha256 } from "../runtime/synchronous-crypto.ts";
import type { ProviderRetryView } from "./contracts.ts";
import { ownerWorkflowEngineLayer, suspendedRetrySchedule } from "./owner-workflow-engine.ts";
import { executionSubjects } from "./execution-subjects.ts";
import { OwnerWorkflowStorage, type StoredExecution } from "./owner-workflow-storage.ts";

/**
 * How long the server waits before it runs again a run cut from outside. The wait is not what
 * stops the retries: a run that goes on with a cut run and saves no step stops them (decisions.md
 * "끊긴 실행은 사람에게 묻지 않고 이어 간다", 2026-12-04).
 */
export const providerRetryLimits = {
  initialDelayMs: 2_000,
  /** Each wait is scaled by a random factor in [1 - jitter, 1 + jitter]. */
  jitter: 0.2,
} as const;

export type { ProviderRetryView } from "./contracts.ts";

const Identifier = Schema.NonEmptyString.pipe(Schema.check(Schema.isTrimmed()));

/**
 * `retryAt` is computed once by the owner before admission and stored with the execution. Replay
 * reads it back; the workflow body never recomputes it.
 */
const ProviderRetryWaitPayload = Schema.Struct({
  sessionId: Identifier,
  /** The run that was cut; the run that goes on with it starts once the wait fires. */
  runId: Identifier,
  /** Order of this wait among every wait of the run. */
  sequence: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  retryAt: Schema.Finite,
});
type ProviderRetryWaitPayload = typeof ProviderRetryWaitPayload.Type;

const RetryKey = Schema.Tuple([Identifier, Schema.Int]);
const encodeRetryKey = EffectFunction.flow(
  Schema.encodeResult(Schema.fromJsonString(RetryKey)),
  Result.getOrThrow,
);

/**
 * Stable key of one retry wait: the cut run and the wait's order among its waits.
 * Neither time, randomness nor a process-local counter takes part.
 */
export const providerRetryIdempotencyKey: {
  (sequence: number): (runId: string) => string;
  (runId: string, sequence: number): string;
} = EffectFunction.dual(
  2,
  (runId: string, sequence: number) =>
    `provider-retry-v1-${sha256(encodeRetryKey([runId, sequence]))}`,
);

const providerRetryWorkflow = "ProviderRetryWait";
const ProviderRetryWait = Workflow.make(providerRetryWorkflow, {
  payload: ProviderRetryWaitPayload,
  idempotencyKey: ({ runId, sequence }) => providerRetryIdempotencyKey(runId, sequence),
  suspendedRetrySchedule,
});

const waitHandler = (payload: ProviderRetryWaitPayload) =>
  Effect.gen(function* () {
    // The stored clock keeps its first due time, which is `retryAt`; replay only re-arms it.
    const remaining = payload.retryAt - (yield* Clock.currentTimeMillis);
    yield* DurableClock.sleep({
      name: "ProviderRetry/Wait",
      duration: Duration.millis(Math.max(0, remaining)),
      inMemoryThreshold: Duration.zero,
    });
  });

export type ProviderRetryOutcome = Data.TaggedEnum<{
  Retry: {};
  /** The owner cancelled the wait. */
  Cancelled: {};
}>;
export const ProviderRetryOutcome = Data.taggedEnum<ProviderRetryOutcome>();

/** The run a wait is for. */
export interface ProviderRetryRequest {
  readonly sessionId: string;
  readonly runId: string;
}

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const storage = yield* OwnerWorkflowStorage;
  const admission = yield* ExecutionAdmission;
  const subjects = yield* executionSubjects;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

  /** The waits these executions hold; unreadable payloads are skipped. */
  const waitsOf = <E>(read: Effect.Effect<ReadonlyArray<StoredExecution>, E>) =>
    Effect.map(read, (executions) =>
      executions.flatMap((entry) => {
        const decoded = Schema.decodeUnknownResult(ProviderRetryWaitPayload)(entry.payload);
        return Result.isSuccess(decoded) ? [decoded.success] : [];
      }),
    );
  const pendingWaits = waitsOf(storage.pendingExecutions(providerRetryWorkflow));

  /** Joins a wait; an interrupted wait reports cancellation instead of a durable failure. */
  const join = (payload: ProviderRetryWaitPayload) =>
    provideEngine(ProviderRetryWait.execute(payload)).pipe(
      Effect.as<ProviderRetryOutcome>(ProviderRetryOutcome.Retry()),
      Effect.catchCauseIf(Cause.hasInterrupts, () =>
        Effect.succeed<ProviderRetryOutcome>(ProviderRetryOutcome.Cancelled()),
      ),
    );

  const interrupt = (payload: ProviderRetryWaitPayload) =>
    ProviderRetryWait.executionId(payload).pipe(
      Effect.flatMap((executionId) => provideEngine(ProviderRetryWait.interrupt(executionId))),
    );

  return {
    /**
     * Persists a wait before a run cut from outside runs again and waits for it. The wait is
     * admitted through the workflow gate like a Goal execution; it holds no model permit.
     * `cancelSession` interrupts it and removes its timer.
     */
    wait: (request: ProviderRetryRequest, changed: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const factor = 1 + ((yield* Random.next) * 2 - 1) * providerRetryLimits.jitter;
        const retryAt = now + Math.round(providerRetryLimits.initialDelayMs * factor);
        const runWaits = yield* waitsOf(
          storage.executionsWith(providerRetryWorkflow, { runId: request.runId }),
        );
        const payload: ProviderRetryWaitPayload = {
          sessionId: request.sessionId,
          runId: request.runId,
          sequence: runWaits.length,
          retryAt,
        };
        yield* subjects.record(yield* ProviderRetryWait.executionId(payload), {
          sessionId: payload.sessionId,
          runId: null,
        });
        yield* admission.run(
          "workflow",
          provideEngine(ProviderRetryWait.execute(payload, { discard: true })),
        );
        yield* changed;
        return yield* join(payload).pipe(Effect.ensuring(changed));
      }),

    /** Waits still pending in a session, oldest first. */
    pending: (sessionId: string) =>
      pendingWaits.pipe(
        Effect.map((waits) =>
          waits
            .filter((entry) => entry.sessionId === sessionId)
            .sort((left, right) => left.retryAt - right.retryAt)
            .map((entry): ProviderRetryView => ({ runId: entry.runId, retryAt: entry.retryAt })),
        ),
      ),

    /** The runs with a wait still pending, in every session. */
    pendingRuns: pendingWaits.pipe(
      Effect.map((waits) => waits.map(({ sessionId, runId }) => ({ sessionId, runId }))),
    ),

    /**
     * After a restart, waits until the run's pending wait fires. Returns at once when none is
     * pending, and reports cancellation when the owner interrupts it meanwhile.
     */
    awaitRun: (runId: string) =>
      pendingWaits.pipe(
        Effect.flatMap((waits) =>
          Effect.findFirst(
            waits.filter((entry) => entry.runId === runId),
            (payload) => Effect.map(join(payload), Predicate.isTagged("Cancelled")),
          ),
        ),
        Effect.map((cancelled) =>
          Option.isSome(cancelled)
            ? ProviderRetryOutcome.Cancelled()
            : ProviderRetryOutcome.Retry(),
        ),
      ),

    /** Owner cancellation of every pending wait in the session; never a durable failure. */
    cancelSession: (sessionId: string) =>
      pendingWaits.pipe(
        Effect.flatMap((waits) =>
          Effect.forEach(
            waits.filter((entry) => entry.sessionId === sessionId),
            interrupt,
            { discard: true },
          ),
        ),
      ),
  };
});

/** Durable waits before the server runs again a run cut from outside. */
export class ProviderRetries extends Context.Service<
  ProviderRetries,
  Effect.Success<typeof make>
>()("memory-agent/workflow/provider-retry/ProviderRetries") {}

export const providerRetryLayer = Layer.merge(
  Layer.effect(ProviderRetries, make),
  ProviderRetryWait.toLayer(waitHandler),
).pipe(Layer.provideMerge(ownerWorkflowEngineLayer));
