import {
  Clock,
  Context,
  Duration,
  Effect,
  Function as EffectFunction,
  Layer,
  Random,
  Result,
  Schema,
} from "effect";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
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

/** One wait before a retry: the initial delay scaled by a random factor within the jitter. */
export const providerRetryDelay = Effect.map(Random.next, (random) =>
  Duration.millis(
    Math.round(
      providerRetryLimits.initialDelayMs * (1 + (random * 2 - 1) * providerRetryLimits.jitter),
    ),
  ),
);

export type { ProviderRetryView } from "./contracts.ts";

const Identifier = Schema.NonEmptyString.pipe(Schema.check(Schema.isTrimmed()));

/**
 * `retryAt` is computed once by the owner before admission and stored with the execution. A wait
 * stays pending past `retryAt` until the run that goes on with the cut run has started and ended,
 * or the retry is no longer wanted: a restart in between finds the retry still due.
 */
const ProviderRetryWaitPayload = Schema.Struct({
  sessionId: Identifier,
  /** The run that was cut; the run that goes on with it starts once `retryAt` passed. */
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

/** Never resolved: a wait ends only when the owner interrupts it, spent or cancelled. */
const WaitEnded = DurableDeferred.make("ProviderRetry/Ended");
const waitHandler = () => DurableDeferred.await(WaitEnded);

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

  const view = (wait: ProviderRetryWaitPayload): ProviderRetryView => ({
    runId: wait.runId,
    retryAt: wait.retryAt,
  });
  const pendingOf = (runId: string) =>
    Effect.map(pendingWaits, (waits) => waits.filter((wait) => wait.runId === runId));

  const interrupt = (payload: ProviderRetryWaitPayload) =>
    ProviderRetryWait.executionId(payload).pipe(
      Effect.flatMap((executionId) => provideEngine(ProviderRetryWait.interrupt(executionId))),
    );

  return {
    /**
     * Persists a wait before a run cut from outside runs again. The wait is admitted through the
     * workflow gate like a Goal execution; it holds no model permit. It stays pending until
     * `spend` or `cancelSession` ends it.
     */
    wait: (request: ProviderRetryRequest, changed: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const retryAt = now + Duration.toMillis(yield* providerRetryDelay);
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
        return view(payload);
      }),

    /**
     * Sleeps until the run's latest pending wait is due, and tells whether a wait of the run is
     * still pending then. False at once when none is.
     */
    due: (runId: string) =>
      Effect.gen(function* () {
        const latest = (yield* pendingOf(runId)).at(-1);
        if (latest === undefined) return false;
        const remaining = latest.retryAt - (yield* Clock.currentTimeMillis);
        yield* Effect.sleep(Duration.millis(Math.max(0, remaining)));
        return (yield* pendingOf(runId)).length > 0;
      }),

    /** Waits still pending in a session, oldest first. */
    pending: (sessionId: string) =>
      pendingWaits.pipe(
        Effect.map((waits) =>
          waits
            .filter((entry) => entry.sessionId === sessionId)
            .toSorted((left, right) => left.retryAt - right.retryAt)
            .map(view),
        ),
      ),

    /** Every wait stored for the run, pending or ended, oldest first. */
    waitsFor: (runId: string) =>
      Effect.map(waitsOf(storage.executionsWith(providerRetryWorkflow, { runId })), (waits) =>
        waits.toSorted((left, right) => left.sequence - right.sequence).map(view),
      ),

    /** The runs with a wait still pending, in every session. */
    pendingRuns: pendingWaits.pipe(
      Effect.map((waits) => waits.map(({ sessionId, runId }) => ({ sessionId, runId }))),
    ),

    /** Ends the run's pending waits: its retry is spent, or no longer wanted. */
    spend: (runId: string) =>
      Effect.flatMap(pendingOf(runId), (waits) =>
        Effect.forEach(waits, interrupt, { discard: true, concurrency: 1 }),
      ),

    /** Owner cancellation of every pending wait in the session; never a durable failure. */
    cancelSession: (sessionId: string) =>
      pendingWaits.pipe(
        Effect.flatMap((waits) =>
          Effect.forEach(
            waits.filter((entry) => entry.sessionId === sessionId),
            interrupt,
            { discard: true, concurrency: 1 },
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
