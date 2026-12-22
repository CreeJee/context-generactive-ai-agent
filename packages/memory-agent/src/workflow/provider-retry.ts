import {
  type Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Function as EffectFunction,
  Layer,
  Match,
  Option,
  Random,
  Result,
  Schema,
} from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { ExecutionAdmission } from "../runtime/execution-admission.ts";
import { sha256 } from "../runtime/synchronous-crypto.ts";
import type { ProviderRetryView } from "./contracts.ts";
import { ownerWorkflowEngineLayer, suspendedRetrySchedule } from "./owner-workflow-engine.ts";
import { executionSubjects } from "./execution-subjects.ts";
import { OwnerWorkflowStorageError } from "./owner-workflow-storage.ts";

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

const ProviderRetryViewRow = Schema.Struct({ runId: Identifier, retryAt: Schema.Finite });

/** A stored wait whose payload a wait reads; a payload it cannot read is no wait. */
const readableWait = `workflow_name = '${providerRetryWorkflow}'
  AND json_valid(payload_json) AND json_type(payload_json) = 'object'
  AND json_type(payload_json, '$.sessionId') = 'text'
  AND trim(json_extract(payload_json, '$.sessionId')) = json_extract(payload_json, '$.sessionId')
  AND json_extract(payload_json, '$.sessionId') <> ''
  AND json_type(payload_json, '$.runId') = 'text'
  AND trim(json_extract(payload_json, '$.runId')) = json_extract(payload_json, '$.runId')
  AND json_extract(payload_json, '$.runId') <> ''
  AND json_type(payload_json, '$.sequence') = 'integer'
  AND json_extract(payload_json, '$.sequence') >= 0
  AND json_type(payload_json, '$.retryAt') IN ('integer', 'real')`;

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine;
  const sql = yield* SqlClient.SqlClient;
  const admission = yield* ExecutionAdmission;
  const subjects = yield* executionSubjects;
  const provideEngine = <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    Effect.provideService(effect, WorkflowEngine.WorkflowEngine, engine);

  const readable = sql.literal(readableWait);
  const pendingStatus = sql.literal("status IN ('running', 'suspended')");
  const waitColumns = sql.literal(`json_extract(payload_json, '$.sessionId') AS "sessionId",
    json_extract(payload_json, '$.runId') AS "runId",
    json_extract(payload_json, '$.sequence') AS "sequence",
    json_extract(payload_json, '$.retryAt') AS "retryAt"`);
  const viewColumns = sql.literal(`json_extract(payload_json, '$.runId') AS "runId",
    json_extract(payload_json, '$.retryAt') AS "retryAt"`);
  const ofRun = (runId: string) => sql`json_extract(payload_json, '$.runId') = ${runId}`;
  const ofSession = (sessionId: string) =>
    sql`json_extract(payload_json, '$.sessionId') = ${sessionId}`;

  const storedWaitCount = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ count: Schema.Int }),
    execute: (runId) => sql`SELECT count(*) AS "count" FROM owner_workflow_executions
      WHERE ${readable} AND ${ofRun(runId)}`,
  });
  const storedViews = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProviderRetryViewRow,
    execute: (runId) => sql`SELECT ${viewColumns} FROM owner_workflow_executions
      WHERE ${readable} AND ${ofRun(runId)}
      ORDER BY json_extract(payload_json, '$.sequence')`,
  });
  const pendingOfRun = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProviderRetryWaitPayload,
    execute: (runId) => sql`SELECT ${waitColumns} FROM owner_workflow_executions
      WHERE ${readable} AND ${pendingStatus} AND ${ofRun(runId)}
      ORDER BY json_extract(payload_json, '$.sequence')`,
  });
  const latestPendingOfRun = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ProviderRetryViewRow,
    execute: (runId) => sql`SELECT ${viewColumns} FROM owner_workflow_executions
      WHERE ${readable} AND ${pendingStatus} AND ${ofRun(runId)}
      ORDER BY json_extract(payload_json, '$.retryAt') DESC,
        json_extract(payload_json, '$.sequence') DESC
      LIMIT 1`,
  });
  const runIsPending = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ pending: Schema.BooleanFromBit }),
    execute: (runId) => sql`SELECT EXISTS (SELECT 1 FROM owner_workflow_executions
      WHERE ${readable} AND ${pendingStatus} AND ${ofRun(runId)}) AS "pending"`,
  });
  const runHasWaits = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ stored: Schema.BooleanFromBit }),
    execute: (runId) => sql`SELECT EXISTS (SELECT 1 FROM owner_workflow_executions
      WHERE ${readable} AND ${ofRun(runId)}) AS "stored"`,
  });
  const pendingInSession = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProviderRetryWaitPayload,
    execute: (sessionId) => sql`SELECT ${waitColumns} FROM owner_workflow_executions
      WHERE ${readable} AND ${pendingStatus} AND ${ofSession(sessionId)}
      ORDER BY execution_id`,
  });
  const pendingViewsInSession = SqlSchema.findAll({
    Request: Schema.String,
    Result: ProviderRetryViewRow,
    execute: (sessionId) => sql`SELECT ${viewColumns} FROM owner_workflow_executions
      WHERE ${readable} AND ${pendingStatus} AND ${ofSession(sessionId)}
      ORDER BY json_extract(payload_json, '$.retryAt')`,
  });
  const pendingRunRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ sessionId: Identifier, runId: Identifier }),
    execute: () => sql`SELECT json_extract(payload_json, '$.sessionId') AS "sessionId",
        json_extract(payload_json, '$.runId') AS "runId"
      FROM owner_workflow_executions WHERE ${readable} AND ${pendingStatus}
      ORDER BY execution_id`,
  });

  const stored =
    (operation: string) =>
    <A>(
      effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError | Cause.NoSuchElementError>,
    ) =>
      Effect.mapError(effect, (cause) =>
        Match.valueTags(cause, {
          SqlError: (cause) =>
            OwnerWorkflowStorageError.make({ operation, reason: "database", cause }),
          SchemaError: (cause) =>
            OwnerWorkflowStorageError.make({ operation, reason: "invalid_state", cause }),
          NoSuchElementError: (cause) =>
            OwnerWorkflowStorageError.make({ operation, reason: "invalid_state", cause }),
        }),
      );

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
        const { count } = yield* stored("provider-retry.count")(storedWaitCount(request.runId));
        const payload: ProviderRetryWaitPayload = {
          sessionId: request.sessionId,
          runId: request.runId,
          sequence: count,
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
        return { runId: payload.runId, retryAt: payload.retryAt } satisfies ProviderRetryView;
      }),

    /**
     * Sleeps until the run's latest pending wait is due, and tells whether a wait of the run is
     * still pending then. False at once when none is.
     */
    due: (runId: string) =>
      Effect.gen(function* () {
        const latest = yield* stored("provider-retry.latest")(latestPendingOfRun(runId));
        if (Option.isNone(latest)) return false;
        const remaining = latest.value.retryAt - (yield* Clock.currentTimeMillis);
        yield* Effect.sleep(Duration.millis(Math.max(0, remaining)));
        return (yield* stored("provider-retry.pending")(runIsPending(runId))).pending;
      }),

    /** Waits still pending in a session, oldest first. */
    pending: (
      sessionId: string,
    ): Effect.Effect<readonly ProviderRetryView[], OwnerWorkflowStorageError> =>
      stored("provider-retry.session")(pendingViewsInSession(sessionId)),

    /** The run's pending wait that is due last, if a wait of the run is pending. */
    latestPending: (runId: string) => stored("provider-retry.latest")(latestPendingOfRun(runId)),

    /** Whether a wait of the run is still pending. */
    isPending: (runId: string) =>
      Effect.map(stored("provider-retry.pending")(runIsPending(runId)), (row) => row.pending),

    /** Whether any wait, pending or ended, was ever stored for the run. */
    hasWaits: (runId: string) =>
      Effect.map(stored("provider-retry.stored")(runHasWaits(runId)), (row) => row.stored),

    /** Every wait stored for the run, pending or ended, oldest first. */
    waitsFor: (
      runId: string,
    ): Effect.Effect<readonly ProviderRetryView[], OwnerWorkflowStorageError> =>
      stored("provider-retry.run")(storedViews(runId)),

    /** The runs with a wait still pending, in every session. */
    pendingRuns: stored("provider-retry.runs")(pendingRunRows()),

    /** Ends the run's pending waits: its retry is spent, or no longer wanted. */
    spend: (runId: string) =>
      Effect.flatMap(stored("provider-retry.spend")(pendingOfRun(runId)), (waits) =>
        Effect.forEach(waits, interrupt, { discard: true, concurrency: 1 }),
      ),

    /** Owner cancellation of every pending wait in the session; never a durable failure. */
    cancelSession: (sessionId: string) =>
      Effect.flatMap(stored("provider-retry.cancel")(pendingInSession(sessionId)), (waits) =>
        Effect.forEach(waits, interrupt, { discard: true, concurrency: 1 }),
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
