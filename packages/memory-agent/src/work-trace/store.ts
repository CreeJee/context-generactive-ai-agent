import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Array as EffectArray } from "effect";
import { isTruthy } from "../truthy.ts";

import { deliveryFor, NotificationDelivery } from "../agent/notification-delivery.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { DateTime, Clock, Context, Data, Effect, Layer, Match, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema, type Statement } from "effect/sql";
import type { JsonValue } from "../json.ts";
import { taskStatusWrites } from "../sessions/orchestrator-notifications.ts";
import type { TaskStatusKind } from "./task-status.ts";
import {
  AttemptFailure,
  AttemptFailureReason,
  type AttemptFailureStage,
  AttemptStatus,
  HeartbeatState,
  type LifecycleIntent,
  type ResumeBlocker,
  type RunEventKind,
  TaskStatus,
  canTransitionAttempt,
} from "./contracts.ts";

/** How often a live attempt beats, and how long without a beat makes it lost. */
export const heartbeatIntervalMs = 10_000;
export const heartbeatLostMs = 60_000;

/** A Work Trace write the store refused; `message` is safe to show the model. */
export class WorkTraceRejected extends Schema.TaggedError<
  WorkTraceRejected,
  { readonly brand: unique symbol }
>()("WorkTraceRejected", {
  reason: Schema.Literals(["origin_missing", "invalid_transition", "attempt_not_found"]),
  message: Schema.String,
}) {}
const rejected = (reason: WorkTraceRejected["reason"], message: string) =>
  WorkTraceRejected.make({ reason, message });

const AttemptRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.String,
  invocation_id: Schema.String,
  attempt_number: Schema.Finite,
  chat_run_id: Schema.String,
  thread_id: Schema.String,
  status: AttemptStatus,
});
const RecoveryRow = Schema.Struct({
  attemptId: Schema.String,
  taskId: Schema.String,
  chatRunId: Schema.String,
  parentRunId: Schema.String,
  delivery: NotificationDelivery,
  continuedSessionId: Schema.OptionFromNullOr(Schema.String),
  notifiedSessionId: Schema.OptionFromNullOr(Schema.String),
  summary: Schema.String,
});

const LostAttemptRow = Schema.Struct({
  id: Schema.String,
  task_id: Schema.String,
  invocation_id: Schema.String,
  attempt_number: Schema.Finite,
  chat_run_id: Schema.String,
  thread_id: Schema.String,
  status: AttemptStatus,
  origin_session_id: Schema.NullOr(Schema.String),
});
const NotificationTaskRow = Schema.Struct({
  origin_session_id: Schema.NullOr(Schema.String),
  parent_run_id: Schema.String,
  delivery: NotificationDelivery,
});
const IdRow = Schema.Struct({ id: Schema.String });
const LifecycleOperationRow = Schema.Struct({
  id: Schema.String,
  project_id: Schema.String,
  origin_session_id: Schema.NullOr(Schema.String),
  target_kind: Schema.Literals(["task", "session"]),
  target_id: Schema.String,
  intent: Schema.Literals(["archive", "restore", "delete"]),
  status: Schema.Literals([
    "requested",
    "cancelling",
    "waiting_for_stop",
    "purging",
    "completed",
    "blocked",
    "failed",
  ]),
  idempotency_key: Schema.String,
  blocker: Schema.NullOr(Schema.String),
  requested_at: Schema.Finite,
  updated_at: Schema.Finite,
  completed_at: Schema.NullOr(Schema.Finite),
});
const LifecycleTaskRow = Schema.Struct({
  project_id: Schema.String,
  origin_session_id: Schema.NullOr(Schema.String),
  agent_id: Schema.NullOr(Schema.String),
  parent_run_id: Schema.String,
  active_attempt_id: Schema.NullOr(Schema.String),
  archived_at: Schema.NullOr(Schema.Finite),
  delete_requested_at: Schema.NullOr(Schema.Finite),
  deleted_at: Schema.NullOr(Schema.Finite),
  purge_receipt_id: Schema.NullOr(Schema.String),
});
const StoredFailure = Schema.fromJsonString(AttemptFailure);
/** One task of a conversation. */
const TraceTask = Schema.Struct({
  id: Schema.String,
  parentRunId: Schema.String,
  parentToolCallId: Schema.String,
  status: TaskStatus,
  /** Why the latest attempt failed, if it did. */
  latestFailure: Schema.NullOr(StoredFailure),
  deletedAt: Schema.NullOr(Schema.Finite),
  updatedAt: Schema.Finite,
});
/** How one attempt stands, with the assistant message its answer event names, if any. */
const AttemptReport = Schema.Struct({
  agentId: Schema.NullOr(Schema.String),
  threadId: Schema.String,
  status: AttemptStatus,
  failure: Schema.NullOr(StoredFailure),
  answerMessageId: Schema.OptionFromNullOr(Schema.String),
});
const ResumeTaskRow = Schema.Struct({
  id: Schema.String,
  origin_session_id: Schema.NullOr(Schema.String),
  agent_id: Schema.NullOr(Schema.String),
  request: Schema.String,
  status: Schema.String,
  active_attempt_id: Schema.NullOr(Schema.String),
  archived_at: Schema.NullOr(Schema.Finite),
  delete_requested_at: Schema.NullOr(Schema.Finite),
  deleted_at: Schema.NullOr(Schema.Finite),
  previous_attempt_id: Schema.String,
  previous_attempt_number: Schema.Finite,
  previous_status: AttemptStatus,
  thread_id: Schema.String,
  origin_archived_at: Schema.NullOr(Schema.String),
});
const SessionLifecycleRow = Schema.Struct({
  project_id: Schema.String,
  archived_at: Schema.NullOr(Schema.String),
});
const PendingLifecycleRow = Schema.Struct({
  id: Schema.String,
  target_kind: Schema.Literals(["task", "session"]),
  target_id: Schema.String,
  intent: Schema.Literals(["archive", "restore", "delete"]),
});
const decodeAttempt = Schema.decodeUnknownEffect(AttemptRow);
const decodeRecoveryRows = Schema.decodeUnknownEffect(Schema.Array(RecoveryRow));
const decodeLostAttemptRows = Schema.decodeUnknownEffect(Schema.Array(LostAttemptRow));
const encodeFailure = Schema.encodeEffect(StoredFailure);
/** A failure as the JSON of an event or a notification carries it. */
const encodeFailureDetail = Schema.encodeEffect(AttemptFailure);

/** A chat's subagent attempt this start found cut off by the restart; the server continues it. */
export interface RecoveredAttempt {
  readonly sessionId: string;
  readonly taskId: string;
  readonly attemptId: string;
  /** The attempt's model run, whose record says whether it got anywhere. */
  readonly chatRunId: string;
  readonly failure: AttemptFailure;
}
/** What the parent is told of a subagent the restart cut off. */
export const restartedSubagentSummary =
  "Subagent execution was interrupted by a server restart and can be retried.";
/** The id of the notification that tells the parent a restart cut its attempt off, once. */
export const restartNotificationId = (attemptId: string) => `recovery:${attemptId}:interrupted`;
const decodeNotificationTask = Schema.decodeUnknownEffect(NotificationTaskRow);
const decodeId = Schema.decodeUnknownEffect(IdRow);
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(IdRow));
const decodeLifecycleOperation = Schema.decodeUnknownEffect(LifecycleOperationRow);
const decodeLifecycleTask = Schema.decodeUnknownEffect(LifecycleTaskRow);
const decodeResumeTask = Schema.decodeUnknownEffect(ResumeTaskRow);
const decodeSessionLifecycle = Schema.decodeUnknownEffect(Schema.UndefinedOr(SessionLifecycleRow));

const decodePendingLifecycleRows = Schema.decodeUnknownEffect(Schema.Array(PendingLifecycleRow));
const decodeRunResult = Schema.decodeUnknownEffect(
  Schema.Struct({
    changes: Schema.Finite,
    lastInsertRowid: Schema.Union([Schema.Finite, Schema.BigInt]),
  }),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** What a retry tells the new attempt. The child's own transcript shows what already ran. */
export interface ResumeContext {
  readonly originalRequest: string;
}

export type ResumeClaim = Data.TaggedEnum<{
  started: {
    readonly handle: AttemptHandle;
    readonly agentId: string;
    readonly context: ResumeContext;
  };
  blocked: { readonly reason: ResumeBlocker };
}>;
export const ResumeClaim = Data.taggedEnum<ResumeClaim>();

/** A lifecycle operation as its row records it. */
export interface LifecycleOperationView {
  readonly operationId: string;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly targetKind: "task" | "session";
  readonly targetId: string;
  readonly intent: LifecycleIntent;
  readonly blocker: string | null;
  readonly requestedAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

/** An operation still to finish. A new task operation names the child to stop first. */
type PendingOperation = LifecycleOperationView & {
  readonly agentId?: string | null;
  readonly activeAttemptId?: string | null;
};

/**
 * What asking for an archive, restore or delete gives: the recorded operation under its row's
 * status, or, when none was recorded, `completed` for a target already in the asked state and
 * `blocked` with why it cannot change.
 */
export type LifecycleRequest = Data.TaggedEnum<{
  requested: PendingOperation;
  cancelling: PendingOperation;
  waiting_for_stop: PendingOperation;
  purging: PendingOperation;
  failed: PendingOperation;
  completed: Omit<Partial<LifecycleOperationView>, "operationId"> & {
    readonly operationId?: string | null;
    readonly targetId: string;
    readonly intent: LifecycleIntent;
    readonly receiptId?: string | null;
  };
  blocked: Omit<Partial<LifecycleOperationView>, "operationId" | "blocker"> & {
    readonly blocker: string | null;
    readonly operationId?: string | null;
  };
}>;
export const LifecycleRequest = Data.taggedEnum<LifecycleRequest>();

/** Where finishing a lifecycle operation left it. */
export type LifecycleOutcome = Data.TaggedEnum<{
  completed: {
    readonly operationId: string;
    readonly targetId: string;
    readonly intent?: LifecycleIntent;
    readonly receiptId?: string | null;
  };
  /** A live attempt must stop first; finishing again completes it. */
  waiting_for_stop: { readonly operationId: string; readonly targetId: string };
  blocked: { readonly blocker: string; readonly operationId?: string };
}>;
export const LifecycleOutcome = Data.taggedEnum<LifecycleOutcome>();

export interface AttemptHandle {
  readonly id: string;
  readonly taskId: string;
  readonly invocationId: string;
  readonly chatRunId: string;
  readonly threadId: string;
  readonly attemptNumber: number;
}

export interface StartAttemptInput {
  readonly sessionId: string;
  readonly parentRunId: string;
  readonly parentToolCallId: string;
  readonly agentId: string;
  readonly title: string;
  readonly request: string;
  /** Whether the task opens its agent's conversation or goes on with it. */
  readonly kind: "start" | "continue";
  readonly threadId: string;
}

/** The status a task takes when its attempt reaches a status. */
const taskStatusForAttempt = {
  queued: "queued",
  running: "running",
  waiting: "waiting",
  blocked: "blocked",
  interrupted: "resumable",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
} as const satisfies Record<AttemptStatus, TaskStatus>;

/** What a heartbeat says once an attempt reaches a status by transition. */
const heartbeatStateForAttempt = {
  queued: "idle",
  running: "working",
  waiting: "waiting",
  blocked: "waiting",
  interrupted: "idle",
  completed: "idle",
  failed: "idle",
  cancelled: "idle",
} as const satisfies Record<AttemptStatus, HeartbeatState>;

/** The status an attempt's invocation takes when the attempt reaches a status. */
const invocationStatusForAttempt = {
  queued: "running",
  running: "running",
  waiting: "running",
  blocked: "running",
  interrupted: "failed",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
} as const satisfies Record<AttemptStatus, string>;

/** What the parent hears when an attempt reaches a status; `resumed` only for a retry. */
const notificationForAttempt = {
  queued: null,
  running: "resumed",
  waiting: null,
  blocked: null,
  interrupted: "interrupted",
  completed: "completed",
  failed: "failed",
  cancelled: "stopped",
} as const satisfies Record<AttemptStatus, string | null>;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  /** The first row a query returns, if any. */
  const first = <A, E>(rows: Effect.Effect<ReadonlyArray<A>, E>) =>
    Effect.map(rows, (found) => found.at(0));
  /** What a write changed, as the connection reports it. */
  const run = <A>(statement: Statement.Statement<A>) =>
    Effect.flatMap(statement.raw, decodeRunResult);
  const taskStatus = taskStatusWrites(sql);

  const handleOf = (attempt: typeof AttemptRow.Type): AttemptHandle => ({
    id: attempt.id,
    taskId: attempt.task_id,
    invocationId: attempt.invocation_id,
    chatRunId: attempt.chat_run_id,
    threadId: attempt.thread_id,
    attemptNumber: attempt.attempt_number,
  });
  /** Where an attempt was, read from its heartbeat, for a failure its caller cannot place. */
  const stageOf = Effect.fnUntraced(function* (attemptId: string) {
    const row = yield* first(sql`SELECT heartbeat_state, status,
        coalesce(heartbeat_step LIKE 'Running %', 0) AS in_tool
      FROM agent_run_attempts WHERE id = ${attemptId}`);
    const live = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        heartbeat_state: Schema.NullOr(HeartbeatState),
        status: AttemptStatus,
        in_tool: Schema.Finite,
      }),
    )(row);
    const stage: AttemptFailureStage =
      live.status === "queued"
        ? "start"
        : live.in_tool === 1
          ? "tool"
          : live.heartbeat_state === "waiting"
            ? "approval"
            : "model";
    return stage;
  });

  // Attempts the previous process left live failed with it. A chat's subagent is continued by
  // the server at this start, so its task stays resumable and its parent hears nothing yet; the
  // others are told to their parent.
  const recoveredAttempts = yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    // A board run (`isBoardRun`) is the board's to run again; one without a conversation or an
    // agent cannot be continued.
    const outcome = sql`CASE
        WHEN task.parent_run_id GLOB 'kanban:*' THEN 'board'
        WHEN task.origin_session_id IS NULL OR task.agent_id IS NULL THEN 'stopped'
        ELSE 'continued'
      END`;
    const attempts = yield* decodeRecoveryRows(
      yield* sql`SELECT attempt.id AS "attemptId", attempt.task_id AS "taskId",
          attempt.chat_run_id AS "chatRunId", task.parent_run_id AS "parentRunId",
          task.delivery AS "delivery",
          CASE ${outcome} WHEN 'continued' THEN task.origin_session_id END AS "continuedSessionId",
          CASE ${outcome} WHEN 'continued' THEN NULL ELSE task.origin_session_id END
            AS "notifiedSessionId",
          CASE ${outcome}
            WHEN 'board' THEN ${"Board execution was interrupted by a server restart; the board decides whether to run it again."}
            ELSE ${"Execution was interrupted by a server restart."}
          END AS "summary"
        FROM agent_run_attempts attempt JOIN work_tasks task ON task.id = attempt.task_id
        WHERE attempt.status IN ('queued', 'running', 'waiting', 'blocked')
        ORDER BY attempt.created_at, attempt.attempt_number`,
    );
    const failure: AttemptFailure = {
      reason: AttemptFailureReason.cases.ServerRestarted.make({}),
      stage: "restart",
    };
    const encodedFailure = yield* encodeFailure(failure);
    const failureDetail = yield* encodeFailureDetail(failure);
    yield* run(sql`UPDATE work_tasks AS task
      SET status = CASE ${outcome}
          WHEN 'board' THEN 'failed' WHEN 'stopped' THEN 'interrupted' ELSE 'resumable'
        END,
        active_attempt_id = NULL, updated_at = ${now}
      WHERE task.id IN (SELECT task_id FROM agent_run_attempts
        WHERE status IN ('queued', 'running', 'waiting', 'blocked'))`);
    yield* run(sql`UPDATE agent_run_attempts
      SET status = 'interrupted', resume_reason = 'server_restarted', failure = ${encodedFailure},
          heartbeat_state = 'idle', heartbeat_step = 'Stopped by a server restart',
          finished_at = ${now}, updated_at = ${now}
      WHERE status IN ('queued', 'running', 'waiting', 'blocked')`);
    yield* Effect.forEach(
      attempts,
      (attempt) =>
        Option.match(attempt.notifiedSessionId, {
          onNone: () => Effect.void,
          onSome: (sessionId) =>
            taskStatus.putOnce({
              id: restartNotificationId(attempt.attemptId),
              sessionId,
              delivery: attempt.delivery,
              payload: {
                _tag: "TaskStatus",
                taskId: attempt.taskId,
                parentRunId: attempt.parentRunId,
                kind: "interrupted",
                summary: attempt.summary,
                detail: { attemptId: attempt.attemptId, failure: failureDetail },
              },
            }),
        }),
      { discard: true, concurrency: 1 },
    );
    return EffectArray.getSomes(
      attempts.map((attempt) =>
        Option.map(attempt.continuedSessionId, (sessionId): RecoveredAttempt => ({
          sessionId,
          taskId: attempt.taskId,
          attemptId: attempt.attemptId,
          chatRunId: attempt.chatRunId,
          failure,
        })),
      ),
    );
  }).pipe(sql.withTransaction);

  /** Adds a lifecycle change to the attempt's events. */
  const appendEvent = Effect.fnUntraced(function* (input: {
    readonly handle: AttemptHandle;
    readonly sessionId: string;
    readonly kind: RunEventKind;
    readonly summary: string;
    readonly payload?: Readonly<Record<string, JsonValue>>;
    readonly occurredAt: number;
  }) {
    const payload = yield* encodeJson(input.payload ?? {});
    yield* run(sql`INSERT INTO run_events
      (id, origin_session_id, task_id, invocation_id, attempt_id, attempt_sequence, kind,
       visibility, redaction, summary, payload, occurred_at)
      SELECT ${yield* crypto.uuidV4()}, ${input.sessionId}, ${input.handle.taskId},
        ${input.handle.invocationId}, ${input.handle.id}, coalesce(max(attempt_sequence), 0) + 1,
        ${input.kind}, 'summary', 'clear', ${input.summary}, ${payload}, ${input.occurredAt}
      FROM run_events WHERE attempt_id = ${input.handle.id}`);
  });

  const liveStatuses = sql.literal("('queued', 'running', 'waiting', 'blocked')");

  /** Records what a live attempt is doing now. An attempt that already ended keeps its last beat. */
  const beat = (
    handle: AttemptHandle,
    update: { readonly state: HeartbeatState; readonly step: string },
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      run(sql`UPDATE agent_run_attempts
      SET heartbeat_state = ${update.state}, heartbeat_step = ${update.step}, heartbeat_at = ${now}
      WHERE id = ${handle.id} AND status IN ${liveStatuses}`),
    );

  /**
   * Beats for a live attempt until interrupted. The owner forks it into the attempt's own scope,
   * so the beats stop exactly when the attempt's fiber does. A failed write is logged; missing
   * beats then let the watchdog judge the attempt lost.
   */
  const keepAlive = (handle: AttemptHandle) =>
    Effect.forever(
      Effect.sleep(heartbeatIntervalMs).pipe(
        // Each beat reads the clock; a statement built once would write its first time forever.
        Effect.andThen(Clock.currentTimeMillis),
        Effect.flatMap((now) =>
          run(sql`UPDATE agent_run_attempts SET heartbeat_at = ${now}
            WHERE id = ${handle.id} AND status IN ${liveStatuses}`),
        ),
        Effect.catch(logFailure("work_trace_heartbeat_not_recorded")),
      ),
    );

  /**
   * Leaves a task's status change for its conversation's model in the orchestrator's notifications,
   * once per `idempotencyKey`: the key is the notification's id, and a key left before stays as it
   * is. A task whose conversation is gone has no one to tell. Returns the id, or null when the
   * conversation is gone.
   */
  const notifyParent = (input: {
    readonly taskId: string;
    readonly kind: TaskStatusKind;
    readonly summary: string;
    readonly idempotencyKey: string;
    readonly payload?: Readonly<Record<string, JsonValue>>;
  }) =>
    Effect.gen(function* () {
      const task = yield* decodeNotificationTask(
        yield* first(sql`SELECT origin_session_id, parent_run_id, delivery FROM work_tasks
          WHERE id = ${input.taskId}`),
      );
      return yield* Option.match(Option.fromNullishOr(task.origin_session_id), {
        onNone: () => Effect.succeed(null),
        onSome: (sessionId) =>
          Effect.as(
            taskStatus.putOnce({
              id: input.idempotencyKey,
              sessionId,
              delivery: task.delivery,
              payload: {
                _tag: "TaskStatus",
                taskId: input.taskId,
                parentRunId: task.parent_run_id,
                kind: input.kind,
                summary: input.summary,
                detail: input.payload ?? {},
              },
            }),
            input.idempotencyKey,
          ),
      });
    }).pipe(sql.withTransaction);

  const startAttempt = (input: StartAttemptInput) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const taskId = yield* crypto.uuidV4();
      const invocationId = yield* crypto.uuidV4();
      const attemptId = yield* crypto.uuidV4();
      const chatRunId = yield* crypto.uuidV4();
      const insertedTask = yield* run(sql`INSERT INTO work_tasks
        (id, project_id, origin_session_id, parent_run_id, parent_tool_call_id, agent_id,
         agent_name, status, title, request, active_attempt_id, created_at, updated_at, delivery)
        SELECT ${taskId}, s.project_id, s.id, ${input.parentRunId}, ${input.parentToolCallId}, a.id,
          coalesce(a.name, 'subagent'), 'queued', ${input.title}, ${input.request}, NULL, ${now},
          ${now}, ${deliveryFor(input.parentRunId)}
        FROM sessions s JOIN subagents a ON a.session_id = s.id
        WHERE s.id = ${input.sessionId} AND a.id = ${input.agentId}`);
      yield* Effect.when(
        Effect.fail(
          rejected("origin_missing", "Work Trace origin session or subagent no longer exists"),
        ),
        Effect.succeed(insertedTask.changes !== 1),
      );
      const idempotencyKey = `${input.parentRunId}:${input.parentToolCallId}`;
      yield* run(sql`INSERT INTO agent_invocations
        (id, task_id, parent_run_id, parent_tool_call_id, kind, status, message,
         idempotency_key, created_at)
        VALUES (${invocationId}, ${taskId}, ${input.parentRunId}, ${input.parentToolCallId},
          ${input.kind}, 'accepted', ${input.request}, ${idempotencyKey}, ${now})`);
      yield* run(sql`INSERT INTO agent_run_attempts
        (id, task_id, invocation_id, attempt_number, chat_run_id, thread_id, status,
         heartbeat_state, heartbeat_step, heartbeat_at, created_at, updated_at)
        VALUES (${attemptId}, ${taskId}, ${invocationId}, 1, ${chatRunId}, ${input.threadId},
          'queued', 'idle', 'Queued', ${now}, ${now}, ${now})`);
      yield* run(sql`UPDATE work_tasks SET active_attempt_id = ${attemptId} WHERE id = ${taskId}`);
      const handle: AttemptHandle = {
        id: attemptId,
        taskId,
        invocationId,
        chatRunId,
        threadId: input.threadId,
        attemptNumber: 1,
      };
      yield* appendEvent({
        handle,
        sessionId: input.sessionId,
        kind: "attempt_queued",
        summary: "Task queued",
        occurredAt: now,
      });
      return handle;
    }).pipe(sql.withTransaction);

  const transitionAttempt = (
    handle: AttemptHandle,
    sessionId: string,
    status: AttemptStatus,
    event: RunEventKind,
    summary: string,
    failure?: {
      readonly reason: AttemptFailureReason;
      readonly stage?: AttemptFailureStage;
    } | null,
    /**
     * Whether the tool result of the call that made the change tells the parent already. Then no
     * notification is left for it.
     */
    deliveredImmediately = true,
    detail: Readonly<Record<string, JsonValue>> = {},
  ) =>
    Effect.gen(function* () {
      const current = yield* decodeAttempt(
        yield* first(sql`SELECT * FROM agent_run_attempts WHERE id = ${handle.id}`),
      );
      const from = current.status;
      yield* Effect.when(
        Effect.fail(
          rejected("invalid_transition", `Invalid attempt transition ${from} -> ${status}`),
        ),
        Effect.succeed(!canTransitionAttempt(from, status)),
      );
      const now = yield* Clock.currentTimeMillis;
      const terminal = ["interrupted", "completed", "failed", "cancelled"].includes(status);
      const recorded: AttemptFailure | null = isTruthy(failure)
        ? { reason: failure.reason, stage: failure.stage ?? (yield* stageOf(handle.id)) }
        : null;
      const recordedDetail = recorded === null ? null : yield* encodeFailureDetail(recorded);
      yield* run(sql`UPDATE agent_run_attempts
        SET status = ${status}, started_at = coalesce(started_at, ${now}),
            finished_at = ${terminal ? now : null}, updated_at = ${now},
            failure = ${recorded === null ? null : yield* encodeFailure(recorded)},
            heartbeat_state = ${heartbeatStateForAttempt[status]}, heartbeat_step = ${summary},
            heartbeat_at = ${now}
        WHERE id = ${handle.id}`);
      yield* run(sql`UPDATE work_tasks SET status = ${taskStatusForAttempt[status]},
          active_attempt_id = ${terminal ? null : handle.id}, updated_at = ${now}
        WHERE id = ${handle.taskId}`);
      yield* run(sql`UPDATE agent_invocations SET status = ${invocationStatusForAttempt[status]},
          finished_at = ${terminal ? now : null}
        WHERE id = ${handle.invocationId}`);
      yield* appendEvent({
        handle,
        sessionId,
        kind: event,
        summary,
        payload: recordedDetail === null ? detail : { ...detail, failure: recordedDetail },
        occurredAt: now,
      });
      const notificationKind = Option.filter(
        Option.fromNullishOr(notificationForAttempt[status]),
        (kind) => !deliveredImmediately && (kind !== "resumed" || handle.attemptNumber > 1),
      );
      yield* Option.match(notificationKind, {
        onNone: () => Effect.void,
        onSome: (kind) =>
          notifyParent({
            taskId: handle.taskId,
            kind,
            summary,
            idempotencyKey: `attempt:${handle.id}:${kind}`,
            payload:
              recordedDetail === null
                ? { attemptId: handle.id }
                : { attemptId: handle.id, failure: recordedDetail },
          }),
      });
    }).pipe(sql.withTransaction);

  /** A task's status as its readers see it: deleted and archived come before how it ended. */
  const shownStatus = sql`CASE
      WHEN task.deleted_at IS NOT NULL THEN 'deleted'
      WHEN task.archived_at IS NOT NULL THEN 'archived'
      ELSE task.status
    END`;

  /** The session's tasks, oldest first. */
  const tasks = SqlSchema.findAll({
    Request: Schema.String,
    Result: TraceTask,
    execute: (sessionId) => sql`SELECT task.id, task.parent_run_id AS "parentRunId",
        task.parent_tool_call_id AS "parentToolCallId", ${shownStatus} AS status,
        (SELECT latest.failure FROM agent_run_attempts latest
          WHERE latest.task_id = task.id ORDER BY latest.attempt_number DESC LIMIT 1)
          AS "latestFailure",
        task.deleted_at AS "deletedAt", task.updated_at AS "updatedAt"
      FROM work_tasks task
      WHERE task.origin_session_id = ${sessionId} ORDER BY task.created_at, task.id`,
  });

  /** One task's status, if the session has it. */
  const statusOfTask = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, taskId: Schema.String }),
    Result: Schema.Struct({ status: TaskStatus }),
    execute: ({ sessionId, taskId }) => sql`SELECT ${shownStatus} AS status FROM work_tasks task
      WHERE task.id = ${taskId} AND task.origin_session_id = ${sessionId}`,
  });

  /** The session's tasks with an attempt running or waiting to run, oldest first. */
  const activeTaskIds = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ id: Schema.String }),
    execute: (sessionId) => sql`SELECT id FROM work_tasks
      WHERE origin_session_id = ${sessionId} AND active_attempt_id IS NOT NULL
      ORDER BY created_at, id`,
  });

  /** One attempt of a live task of the session. */
  const attemptReport = SqlSchema.findOneOption({
    Request: Schema.Struct({
      sessionId: Schema.String,
      taskId: Schema.String,
      attemptId: Schema.String,
    }),
    Result: AttemptReport,
    execute: ({ sessionId, taskId, attemptId }) => sql`
      SELECT task.agent_id AS "agentId", attempt.thread_id AS "threadId", attempt.status,
        attempt.failure,
        (SELECT event.payload ->> '$.messageId' FROM run_events event
          WHERE event.attempt_id = attempt.id AND json_type(event.payload, '$.messageId') = 'text'
          ORDER BY event.attempt_sequence DESC LIMIT 1) AS "answerMessageId"
      FROM agent_run_attempts attempt JOIN work_tasks task ON task.id = attempt.task_id
      WHERE attempt.id = ${attemptId} AND task.id = ${taskId}
        AND task.origin_session_id = ${sessionId}
        AND task.deleted_at IS NULL AND task.delete_requested_at IS NULL`,
  });

  const resumeBlocked = (reason: ResumeBlocker): ResumeClaim => ResumeClaim.blocked({ reason });

  const claimResume = (input: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly expectedAttemptId: string;
    readonly parentRunId: string;
    readonly parentToolCallId: string;
  }) =>
    Effect.gen(function* () {
      const candidate = yield* first(sql`SELECT t.id, t.origin_session_id, t.agent_id, t.request,
          t.status, t.active_attempt_id, t.archived_at, t.delete_requested_at, t.deleted_at,
          a.id AS previous_attempt_id, a.attempt_number AS previous_attempt_number,
          a.status AS previous_status, a.thread_id,
          (SELECT s.archived_at FROM sessions s WHERE s.id = t.origin_session_id)
            AS origin_archived_at
        FROM work_tasks t
        JOIN agent_run_attempts a ON a.task_id = t.id
        WHERE t.id = ${input.taskId} AND t.origin_session_id = ${input.sessionId}
        ORDER BY a.attempt_number DESC LIMIT 1`);
      if (!isTruthy(candidate)) return resumeBlocked("task_not_found");
      const task = yield* decodeResumeTask(candidate);
      if (task.deleted_at !== null || task.delete_requested_at !== null)
        return resumeBlocked("task_deleted");
      if (task.archived_at !== null) return resumeBlocked("task_archived");
      if (task.origin_session_id === null) return resumeBlocked("origin_deleted");
      // An archived conversation runs nothing; archiving waits only for attempts already live.
      if (task.origin_archived_at !== null) return resumeBlocked("origin_archived");
      if (task.agent_id === null) return resumeBlocked("agent_deleted");
      if (isTruthy(task.active_attempt_id)) return resumeBlocked("attempt_alive");
      if (task.status === "completed") return resumeBlocked("task_terminal");
      if (task.previous_attempt_id !== input.expectedAttemptId)
        return resumeBlocked("stale_attempt");

      const now = yield* Clock.currentTimeMillis;
      const invocationId = yield* crypto.uuidV4();
      const attemptId = yield* crypto.uuidV4();
      const chatRunId = yield* crypto.uuidV4();
      const attemptNumber = task.previous_attempt_number + 1;
      const resumeReason =
        task.previous_status === "interrupted" ? "server_restarted" : "provider_failed";
      yield* run(sql`INSERT INTO agent_invocations
        (id, task_id, parent_run_id, parent_tool_call_id, kind, status, message,
         target_attempt_id, idempotency_key, created_at)
        VALUES (${invocationId}, ${task.id}, ${input.parentRunId}, ${input.parentToolCallId},
          'resume', 'accepted', ${task.request}, ${task.previous_attempt_id},
          ${`${input.parentRunId}:${input.parentToolCallId}`}, ${now})`);
      yield* run(sql`INSERT INTO agent_run_attempts
        (id, task_id, invocation_id, attempt_number, chat_run_id, thread_id, status,
         resumed_from_attempt_id, resume_reason, heartbeat_state, heartbeat_step, heartbeat_at,
         created_at, updated_at)
        VALUES (${attemptId}, ${task.id}, ${invocationId}, ${attemptNumber}, ${chatRunId},
          ${task.thread_id}, 'queued', ${task.previous_attempt_id}, ${resumeReason}, 'idle',
          'Queued for retry', ${now}, ${now}, ${now})`);
      yield* run(sql`UPDATE agent_run_attempts SET superseded_by_attempt_id = ${attemptId},
          updated_at = ${now}
        WHERE id = ${task.previous_attempt_id}`);
      yield* run(sql`UPDATE work_tasks SET status = 'resuming', active_attempt_id = ${attemptId},
          updated_at = ${now}
        WHERE id = ${task.id}`);
      const handle: AttemptHandle = {
        id: attemptId,
        taskId: task.id,
        invocationId,
        chatRunId,
        threadId: task.thread_id,
        attemptNumber,
      };
      yield* appendEvent({
        handle,
        sessionId: input.sessionId,
        kind: "resume_requested",
        summary: "Retry requested",
        occurredAt: now,
      });
      return ResumeClaim.started({
        handle,
        agentId: task.agent_id,
        context: { originalRequest: task.request },
      });
    }).pipe(sql.withTransaction);

  /** A retried request answers with the operation it recorded, under that row's status. */
  const lifecycleOperationView = (row: typeof LifecycleOperationRow.Type): LifecycleRequest =>
    LifecycleRequest[row.status]({
      operationId: row.id,
      projectId: row.project_id,
      sessionId: row.origin_session_id,
      targetKind: row.target_kind,
      targetId: row.target_id,
      intent: row.intent,
      blocker: row.blocker,
      requestedAt: row.requested_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    });

  /**
   * Whether a running board of another conversation's Goal waits for one of this conversation's
   * Goals to merge. Deleting this conversation would end that wait without the merge.
   */
  const goalDependentsOf = (sessionId: Statement.Fragment) =>
    sql`SELECT 1 FROM kanban_goal_dependencies dependency
        JOIN workflow_goal_instances goal ON goal.goal_instance_id = dependency.depends_on
        JOIN kanban_goals board ON board.goal_instance_id = dependency.goal_instance_id
        JOIN workflow_goal_instances waiting
          ON waiting.goal_instance_id = dependency.goal_instance_id
        WHERE goal.session_id = ${sessionId} AND waiting.session_id <> ${sessionId}
          AND board.status = 'active'`;
  const goalDependents = (sessionId: string) =>
    Effect.map(first(sql`${goalDependentsOf(sql`${sessionId}`)} LIMIT 1`), isTruthy);

  const requestSessionLifecycle = (input: {
    readonly sessionId: string;
    readonly intent: LifecycleIntent;
    readonly idempotencyKey: string;
  }) =>
    Effect.gen(function* () {
      const retried = yield* first(sql`SELECT * FROM lifecycle_operations
        WHERE idempotency_key = ${input.idempotencyKey}`);
      if (isTruthy(retried))
        return lifecycleOperationView(yield* decodeLifecycleOperation(retried));
      const session = yield* decodeSessionLifecycle(
        yield* first(
          sql`SELECT project_id, archived_at FROM sessions WHERE id = ${input.sessionId}`,
        ),
      );
      if (session === undefined) return LifecycleRequest.blocked({ blocker: "session_not_found" });
      // Refused before anything stops or any task is deleted.
      if (input.intent === "delete" && (yield* goalDependents(input.sessionId)))
        return LifecycleRequest.blocked({ blocker: "goal_dependents" });
      if (input.intent === "restore" && session.archived_at === null)
        return LifecycleRequest.blocked({ blocker: "session_not_archived" });
      if (input.intent === "archive" && session.archived_at !== null)
        return LifecycleRequest.completed({ targetId: input.sessionId, intent: input.intent });
      const now = yield* Clock.currentTimeMillis;
      const operationId = yield* crypto.uuidV4();
      yield* run(sql`INSERT INTO lifecycle_operations
        (id, project_id, origin_session_id, target_kind, target_id, intent, status,
         idempotency_key, requested_at, updated_at)
        VALUES (${operationId}, ${session.project_id}, ${input.sessionId}, 'session',
          ${input.sessionId}, ${input.intent}, 'cancelling', ${input.idempotencyKey}, ${now}, ${now})`);
      return LifecycleRequest.cancelling({
        operationId,
        projectId: session.project_id,
        sessionId: input.sessionId,
        targetKind: "session",
        targetId: input.sessionId,
        intent: input.intent,
        blocker: null,
        requestedAt: now,
        updatedAt: now,
        completedAt: null,
      });
    }).pipe(sql.withTransaction);

  /**
   * Deletes the Goal history of a conversation being deleted: run bindings, the Goal catalog, and
   * what its boards and durable executions kept. Its permit lets only this
   * transaction delete the rows that stay immutable otherwise. Gives how many Goals went.
   */
  const purgeGoalHistory = Effect.fnUntraced(function* (sessionId: string) {
    const goals = sql`SELECT goal_instance_id FROM workflow_goal_instances
      WHERE session_id = ${sessionId}`;
    const executions = sql`SELECT execution_id FROM workflow_execution_subjects
      WHERE session_id = ${sessionId}`;
    yield* run(sql`INSERT INTO goal_history_purges (session_id) VALUES (${sessionId})`);
    yield* run(sql`DELETE FROM workflow_new_goal_requests WHERE session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM workflow_run_bindings WHERE session_id = ${sessionId}`);
    yield* run(
      sql`DELETE FROM workflow_goal_worker_generations WHERE goal_instance_id IN (${goals})`,
    );
    yield* run(
      sql`DELETE FROM workflow_goal_native_artifacts WHERE goal_instance_id IN (${goals})`,
    );
    yield* run(sql`DELETE FROM kanban_cards WHERE goal_instance_id IN (${goals})`);
    yield* run(sql`DELETE FROM persisted_queue_items WHERE id IN
      (SELECT queue_item_id FROM kanban_card_attempts WHERE goal_instance_id IN (${goals}))`);
    yield* run(sql`DELETE FROM kanban_card_attempts WHERE goal_instance_id IN (${goals})`);
    yield* run(sql`DELETE FROM kanban_card_runs WHERE goal_instance_id IN (${goals})`);
    yield* run(sql`DELETE FROM kanban_decision_followups WHERE goal_instance_id IN (${goals})`);
    yield* run(sql`DELETE FROM kanban_goal_schedules WHERE goal_instance_id IN (${goals})`);
    yield* run(sql`DELETE FROM kanban_goal_dependencies
      WHERE goal_instance_id IN (${goals}) OR depends_on IN (${goals})`);
    yield* run(sql`DELETE FROM kanban_goal_ranks WHERE session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM human_decision_closures WHERE execution_id IN (${executions})`);
    yield* run(sql`DELETE FROM owner_workflow_executions WHERE execution_id IN (${executions})`);
    yield* run(sql`DELETE FROM workflow_execution_subjects WHERE session_id = ${sessionId}`);
    const purged = (yield* run(sql`DELETE FROM workflow_goal_instances
      WHERE session_id = ${sessionId}`)).changes;
    yield* run(sql`DELETE FROM goal_history_purges WHERE session_id = ${sessionId}`);
    return purged;
  });

  const purgeSession = Effect.fnUntraced(function* (
    operation: typeof LifecycleOperationRow.Type,
    now: number,
  ) {
    const sessionId = operation.target_id;
    // The session and its subagents' sessions, whose records go with it.
    const tree = sql`SELECT ${sessionId} UNION ALL
      SELECT id FROM sessions WHERE parent_session_id = ${sessionId}`;
    // One statement per table over all of the session's nodes: a statement per node kept the write
    // lock for minutes on a long conversation.
    const ids = sql`SELECT id FROM nodes WHERE session_id IN (${tree})`;
    const seqs = sql`SELECT seq FROM nodes WHERE session_id IN (${tree})`;
    yield* run(sql`DELETE FROM interpretations WHERE node_id IN (${ids}) OR target_id IN (${ids})`);
    yield* run(sql`DELETE FROM edges WHERE from_id IN (${ids}) OR to_id IN (${ids})`);
    yield* run(sql`DELETE FROM node_refs WHERE node_id IN (${ids})`);
    yield* run(sql`DELETE FROM node_attachments WHERE node_id IN (${ids})`);
    yield* run(sql`DELETE FROM imported_nodes WHERE node_id IN (${ids})`);
    yield* run(sql`DELETE FROM interpret_jobs WHERE node_id IN (${ids})`);
    yield* run(sql`DELETE FROM node_vectors WHERE node_seq IN (${seqs})`);
    yield* run(sql`DELETE FROM memory_graph_suppressed_nodes WHERE node_seq IN (${seqs})`);
    const nodes = (yield* run(sql`DELETE FROM nodes WHERE session_id IN (${tree})`)).changes;
    yield* run(sql`DELETE FROM background_tasks WHERE session_id = ${sessionId}`);
    // Its Work Trace goes with it, also the tombstones of the tasks deleted above: no page shows a
    // deleted conversation's tasks. Their attempts, events and artifacts cascade, and so do the
    // receipts of their lifecycle operations. Their notifications go with the session's row.
    const tasks = (yield* run(sql`DELETE FROM work_tasks WHERE origin_session_id = ${sessionId}`))
      .changes;
    yield* run(sql`DELETE FROM lifecycle_operations
      WHERE target_kind = 'task' AND origin_session_id = ${sessionId}`);
    const threads = sql`SELECT ${sessionId} UNION ALL
      SELECT 'subagent-' || id FROM subagents WHERE session_id = ${sessionId}`;
    yield* run(sql`DELETE FROM chat_interrupts WHERE thread_id IN (${threads})
      OR run_id IN (SELECT run_id FROM chat_runs WHERE thread_id IN (${threads}))`);
    yield* run(sql`DELETE FROM chat_runs WHERE thread_id IN (${threads})`);
    yield* run(sql`DELETE FROM chat_metadata WHERE key IN (${threads})`);
    yield* run(sql`DELETE FROM run_tool_calls WHERE thread_id IN (${threads})`);
    yield* run(sql`DELETE FROM chat_threads WHERE thread_id IN (${threads})`);
    yield* run(sql`DELETE FROM permission_reviews WHERE session_id = ${sessionId}`);
    // Its subagents' sessions hold the messages a person sent them.
    yield* run(sql`DELETE FROM queued_message_attachments
      WHERE message_id IN (SELECT id FROM queued_messages WHERE session_id IN (${tree}))`);
    yield* run(sql`DELETE FROM queued_messages WHERE session_id IN (${tree})`);
    yield* run(sql`DELETE FROM imported_sessions WHERE session_id = ${sessionId}`);
    const goals = yield* purgeGoalHistory(sessionId);
    yield* run(sql`DELETE FROM session_workflows WHERE session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM workflow_blocker_evidence WHERE session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM workflow_executions WHERE session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM session_summaries WHERE session_id IN (${tree})`);
    // A conversation forked from this one carried its messages from the conversation this one was
    // forked from in turn; it keeps carrying those, up to the earlier of the two points. One forked
    // from a conversation that came from none carries nothing any more.
    yield* run(sql`UPDATE session_forks AS f
      SET source_session_id = s.source_session_id, through_seq = min(f.through_seq, s.through_seq)
      FROM session_forks AS s
      WHERE s.session_id = ${sessionId} AND f.source_session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM session_forks
      WHERE session_id = ${sessionId} OR source_session_id = ${sessionId}`);
    const subagents = (yield* run(sql`DELETE FROM subagents WHERE session_id = ${sessionId}`))
      .changes;
    yield* run(sql`DELETE FROM sessions WHERE parent_session_id = ${sessionId}`);
    yield* run(sql`DELETE FROM sessions WHERE id = ${sessionId}`);
    const purgedCounts = yield* encodeJson({
      nodes,
      subagents,
      goals,
      tasks,
    });
    const retainedKinds = yield* encodeJson(["purge_receipts"]);
    yield* run(sql`INSERT INTO purge_receipts
      (id, operation_id, project_id, target_kind, target_id, policy_version,
       purged_counts, retained_kinds, completed_at)
      VALUES (${yield* crypto.uuidV4()}, ${operation.id}, ${operation.project_id}, 'session',
        ${sessionId}, 1, ${purgedCounts}, ${retainedKinds}, ${now})`);
  });

  /**
   * Purges a conversation being deleted, unless something keeps it: then the operation records
   * that blocker and stays unfinished.
   */
  const deleteSession = Effect.fnUntraced(function* (
    operation: typeof LifecycleOperationRow.Type,
    now: number,
  ) {
    const blockedBy = (blocker: "goal_dependents" | "task_purge_required") =>
      Effect.as(
        run(sql`UPDATE lifecycle_operations SET status = 'blocked',
            blocker = ${blocker}, updated_at = ${now}
          WHERE id = ${operation.id}`),
        Option.some(LifecycleOutcome.blocked({ blocker, operationId: operation.id })),
      );
    // A request recorded before another Goal came to wait for this conversation's Goal.
    if (yield* goalDependents(operation.target_id)) return yield* blockedBy("goal_dependents");
    const remaining = (yield* decodeId(
      yield* first(sql`SELECT coalesce(max(id), '') AS id FROM work_tasks
        WHERE origin_session_id = ${operation.target_id} AND deleted_at IS NULL`),
    )).id;
    if (remaining !== "") return yield* blockedBy("task_purge_required");
    yield* run(sql`UPDATE lifecycle_operations SET status = 'purging', updated_at = ${now}
      WHERE id = ${operation.id}`);
    yield* purgeSession(operation, now);
    return Option.none();
  });

  const finalizeSessionLifecycle = (operationId: string) =>
    Effect.gen(function* () {
      const found = yield* first(sql`SELECT * FROM lifecycle_operations WHERE id = ${operationId}`);
      if (!isTruthy(found)) return LifecycleOutcome.blocked({ blocker: "operation_not_found" });
      const operation = yield* decodeLifecycleOperation(found);
      if (operation.status === "completed")
        return LifecycleOutcome.completed({ operationId, targetId: operation.target_id });
      const now = yield* Clock.currentTimeMillis;
      const active = (yield* decodeId(
        yield* first(sql`SELECT coalesce(max(active_attempt_id), '') AS id FROM work_tasks
          WHERE origin_session_id = ${operation.target_id} AND active_attempt_id IS NOT NULL`),
      )).id;
      if (active !== "") {
        yield* run(sql`UPDATE lifecycle_operations SET status = 'waiting_for_stop', updated_at = ${now}
          WHERE id = ${operationId}`);
        return LifecycleOutcome.waiting_for_stop({ operationId, targetId: operation.target_id });
      }
      const kept = yield* Match.value(operation.intent).pipe(
        Match.when("restore", () =>
          Effect.as(
            run(sql`UPDATE sessions SET archived_at = NULL WHERE id = ${operation.target_id}`),
            Option.none(),
          ),
        ),
        Match.when("archive", () =>
          Effect.as(
            run(sql`UPDATE sessions
              SET archived_at = ${DateTime.formatIso(DateTime.makeUnsafe(now))}
              WHERE id = ${operation.target_id}`),
            Option.none(),
          ),
        ),
        Match.when("delete", () => deleteSession(operation, now)),
        Match.exhaustive,
      );
      return yield* Option.match(kept, {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.as(
            run(sql`UPDATE lifecycle_operations SET status = 'completed', blocker = NULL,
                updated_at = ${now}, completed_at = ${now}
              WHERE id = ${operationId}`),
            LifecycleOutcome.completed({
              operationId,
              targetId: operation.target_id,
              intent: operation.intent,
            }),
          ),
      });
    }).pipe(sql.withTransaction);

  /**
   * Persist a task archive/delete request before touching the live child. The unique active-target
   * index serializes archive/delete/resume races; retries with the same key return the same row.
   */
  const requestTaskLifecycle = (input: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly intent: LifecycleIntent;
    readonly idempotencyKey: string;
  }) =>
    Effect.gen(function* () {
      const retried = yield* first(sql`SELECT * FROM lifecycle_operations
        WHERE idempotency_key = ${input.idempotencyKey}`);
      if (isTruthy(retried))
        return lifecycleOperationView(yield* decodeLifecycleOperation(retried));
      const found = yield* first(sql`SELECT project_id, origin_session_id, agent_id, parent_run_id,
          active_attempt_id, archived_at, delete_requested_at, deleted_at, purge_receipt_id
        FROM work_tasks WHERE id = ${input.taskId} AND origin_session_id = ${input.sessionId}`);
      if (!isTruthy(found))
        return LifecycleRequest.blocked({ blocker: "task_not_found", operationId: null });
      const task = yield* decodeLifecycleTask(found);
      if (task.deleted_at !== null)
        return LifecycleRequest.completed({
          targetId: input.taskId,
          intent: "delete",
          receiptId: task.purge_receipt_id,
          operationId: null,
        });
      if (input.intent === "restore" && task.archived_at === null)
        return LifecycleRequest.blocked({ blocker: "task_not_archived", operationId: null });
      if (input.intent === "archive" && task.archived_at !== null)
        return LifecycleRequest.completed({
          targetId: input.taskId,
          intent: input.intent,
          operationId: null,
        });
      const now = yield* Clock.currentTimeMillis;
      const id = yield* crypto.uuidV4();
      const status = task.active_attempt_id === null ? "requested" : "cancelling";
      yield* run(sql`INSERT INTO lifecycle_operations
        (id, project_id, origin_session_id, target_kind, target_id, intent, status,
         idempotency_key, requested_at, updated_at)
        VALUES (${id}, ${task.project_id}, ${task.origin_session_id}, 'task', ${input.taskId},
          ${input.intent}, ${status}, ${input.idempotencyKey}, ${now}, ${now})`);
      yield* Effect.when(
        run(sql`UPDATE work_tasks SET delete_requested_at = ${now}, updated_at = ${now}
          WHERE id = ${input.taskId}`),
        Effect.succeed(input.intent === "delete"),
      );
      return LifecycleRequest[status]({
        operationId: id,
        projectId: task.project_id,
        sessionId: task.origin_session_id,
        targetKind: "task",
        targetId: input.taskId,
        intent: input.intent,
        blocker: null,
        requestedAt: now,
        updatedAt: now,
        completedAt: null,
        agentId: task.agent_id,
        activeAttemptId: task.active_attempt_id,
      });
    }).pipe(sql.withTransaction);

  const lifecycleTaskOf = (taskId: string) =>
    first(sql`SELECT project_id, origin_session_id, agent_id, parent_run_id, active_attempt_id,
        archived_at, delete_requested_at, deleted_at, purge_receipt_id
      FROM work_tasks WHERE id = ${taskId}`).pipe(Effect.flatMap(decodeLifecycleTask));

  const notifyLifecycle = (
    operation: typeof LifecycleOperationRow.Type,
    receiptId: string | null,
  ) =>
    operation.intent === "restore"
      ? Effect.void
      : Effect.asVoid(
          notifyParent({
            taskId: operation.target_id,
            kind: operation.intent === "delete" ? "deleted" : "archived",
            summary:
              operation.intent === "delete" ? "Subagent task deleted" : "Subagent task archived",
            idempotencyKey: `lifecycle:${operation.id}:${operation.intent}`,
            payload: { operationId: operation.id, receiptId },
          }),
        );

  const purgeTask = Effect.fnUntraced(function* (
    operation: typeof LifecycleOperationRow.Type,
    now: number,
  ) {
    const taskId = operation.target_id;
    yield* run(sql`UPDATE lifecycle_operations SET status = 'purging', updated_at = ${now}
      WHERE id = ${operation.id}`);
    const artifacts = (yield* run(sql`UPDATE work_artifacts SET locator = NULL, media_type = NULL,
        verification = 'source_deleted', source_deleted_at = ${now}, updated_at = ${now}
      WHERE task_id = ${taskId}`)).changes;
    const events = (yield* run(sql`DELETE FROM run_events WHERE task_id = ${taskId}`)).changes;
    yield* run(sql`UPDATE agent_invocations SET message = '' WHERE task_id = ${taskId}`);
    yield* taskStatus.redact(taskId);
    const receiptId = yield* crypto.uuidV4();
    const purgedCounts = yield* encodeJson({ artifacts, events });
    const retainedKinds = yield* encodeJson(["task_tombstone", "attempt_lineage"]);
    yield* run(sql`INSERT INTO purge_receipts
      (id, operation_id, project_id, target_kind, target_id, policy_version,
       purged_counts, retained_kinds, completed_at)
      VALUES (${receiptId}, ${operation.id}, ${operation.project_id}, 'task', ${taskId}, 1,
        ${purgedCounts}, ${retainedKinds}, ${now})`);
    yield* run(sql`UPDATE work_tasks SET title = 'Deleted task', request = '',
        agent_name = 'deleted subagent', archived_at = NULL, deleted_at = ${now},
        purge_receipt_id = ${receiptId}, updated_at = ${now}
      WHERE id = ${taskId}`);
    return receiptId;
  });

  const finalizeTaskLifecycle = (operationId: string) =>
    Effect.gen(function* () {
      const found = yield* first(sql`SELECT * FROM lifecycle_operations WHERE id = ${operationId}`);
      if (!isTruthy(found)) return LifecycleOutcome.blocked({ blocker: "operation_not_found" });
      const operation = yield* decodeLifecycleOperation(found);
      if (operation.status === "completed") {
        yield* notifyLifecycle(operation, null);
        return LifecycleOutcome.completed({ operationId, targetId: operation.target_id });
      }
      const task = yield* lifecycleTaskOf(operation.target_id);
      const now = yield* Clock.currentTimeMillis;
      if (task.active_attempt_id !== null) {
        yield* run(sql`UPDATE lifecycle_operations SET status = 'waiting_for_stop', updated_at = ${now}
          WHERE id = ${operationId}`);
        return LifecycleOutcome.waiting_for_stop({ operationId, targetId: operation.target_id });
      }
      const receiptId = yield* Match.value(operation.intent).pipe(
        Match.when("restore", () =>
          Effect.as(
            run(sql`UPDATE work_tasks SET archived_at = NULL, updated_at = ${now}
              WHERE id = ${operation.target_id}`),
            null,
          ),
        ),
        Match.when("archive", () =>
          Effect.as(
            run(sql`UPDATE work_tasks SET archived_at = ${now}, updated_at = ${now}
              WHERE id = ${operation.target_id}`),
            null,
          ),
        ),
        Match.when("delete", () => purgeTask(operation, now)),
        Match.exhaustive,
      );
      yield* run(sql`UPDATE lifecycle_operations SET status = 'completed', blocker = NULL,
          updated_at = ${now}, completed_at = ${now}
        WHERE id = ${operationId}`);
      yield* notifyLifecycle(operation, receiptId);
      return LifecycleOutcome.completed({
        operationId,
        targetId: operation.target_id,
        intent: operation.intent,
        receiptId,
      });
    }).pipe(sql.withTransaction);

  /** Finishes one lifecycle operation a crash left between request and completion. */
  const recoverLifecycleOperation = Effect.fnUntraced(function* (
    operation: typeof PendingLifecycleRow.Type,
  ) {
    if (operation.target_kind === "task") return yield* finalizeTaskLifecycle(operation.id);
    // A conversation another Goal waits for keeps its tasks; its finalize records why it stays.
    if (operation.intent === "delete" && !(yield* goalDependents(operation.target_id))) {
      const tasks = yield* decodeIds(
        yield* sql`SELECT id FROM work_tasks
          WHERE origin_session_id = ${operation.target_id} AND deleted_at IS NULL
          ORDER BY created_at, id`,
      );
      yield* Effect.forEach(
        tasks,
        (task) =>
          Effect.gen(function* () {
            const requested = yield* requestTaskLifecycle({
              sessionId: operation.target_id,
              taskId: task.id,
              intent: "delete",
              idempotencyKey: `session:${operation.id}:task:${task.id}`,
            });
            if (!LifecycleRequest.$is("completed")(requested) && isTruthy(requested.operationId))
              yield* finalizeTaskLifecycle(requested.operationId);
          }),
        { discard: true, concurrency: 1 },
      );
    }
    return yield* finalizeSessionLifecycle(operation.id);
  });

  /** Lifecycle operations still between request and completion. */
  const unfinishedLifecycle = sql`status IN
    ('requested', 'cancelling', 'waiting_for_stop', 'purging', 'blocked')`;

  /**
   * Conversations whose unfinished delete recovery takes on. One another Goal still waits for is
   * left out: its delete stays blocked, and its own board keeps running.
   */
  const pendingSessionDeletes = Effect.map(
    Effect.flatMap(
      sql`SELECT DISTINCT operation.target_id AS id FROM lifecycle_operations operation
        WHERE operation.target_kind = 'session' AND operation.intent = 'delete'
          AND ${unfinishedLifecycle}
          AND NOT EXISTS (${goalDependentsOf(sql`operation.target_id`)})`,
      decodeIds,
    ),
    (rows) => rows.map((row) => row.id),
  );

  /**
   * Finishes lifecycle operations a crash left between request and completion. One that fails is
   * tried again on the next start; it must not stop the others or the service starting this.
   */
  const recoverLifecycleOperations = Effect.fnUntraced(function* () {
    const pending = yield* decodePendingLifecycleRows(
      yield* sql`SELECT id, target_kind, target_id, intent FROM lifecycle_operations
        WHERE ${unfinishedLifecycle}
        ORDER BY CASE target_kind WHEN 'task' THEN 0 ELSE 1 END, requested_at, id`,
    );
    yield* Effect.forEach(
      pending,
      (operation) =>
        recoverLifecycleOperation(operation).pipe(
          Effect.catch(
            logFailure("work_trace_lifecycle_not_recovered", { operationId: operation.id }),
          ),
        ),
      { discard: true, concurrency: 1 },
    );
  });

  /** Fails live attempts whose beats stopped: their fiber ended without recording it, or hangs. */
  const failLostAttempts = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const lost = yield* decodeLostAttemptRows(
      yield* sql`SELECT a.id, a.task_id, a.invocation_id, a.attempt_number, a.chat_run_id,
          a.thread_id, a.status, t.origin_session_id
        FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
        WHERE a.status IN ${liveStatuses} AND t.origin_session_id IS NOT NULL
          AND coalesce(a.heartbeat_at, a.created_at)
            < ${now - heartbeatLostMs}`,
    );
    yield* Effect.forEach(
      lost,
      (attempt) =>
        transitionAttempt(
          handleOf(attempt),
          attempt.origin_session_id ?? "",
          "failed",
          "attempt_failed",
          "Stopped responding",
          { reason: AttemptFailureReason.cases.HeartbeatLost.make({}) },
          false,
        ).pipe(Effect.catch(logFailure("work_trace_lost_attempt_not_recorded"))),
      { discard: true, concurrency: 1 },
    );
  });
  yield* Effect.forever(
    Effect.sleep(heartbeatIntervalMs).pipe(
      Effect.andThen(failLostAttempts),
      Effect.catch(logFailure("work_trace_watchdog_failed")),
    ),
  ).pipe(Effect.forkScoped);

  return {
    recoveredAttempts,
    startAttempt,
    notifyParent,
    holdParentNotifications: (sessionId: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        run(sql`INSERT INTO parent_notification_holds (session_id, held_at)
          SELECT id, ${now} FROM sessions WHERE id = ${sessionId}
          ON CONFLICT(session_id) DO UPDATE SET held_at = excluded.held_at`),
      ).pipe(Effect.asVoid),
    resumeParentNotifications: (sessionId: string) =>
      Effect.asVoid(
        run(sql`DELETE FROM parent_notification_holds WHERE session_id = ${sessionId}`),
      ),
    parentNotificationsHeld: (sessionId: string) =>
      Effect.map(
        first(sql`SELECT 1 FROM parent_notification_holds WHERE session_id = ${sessionId}`),
        (row) => row !== undefined,
      ),
    transitionAttempt,
    beat,
    keepAlive,
    tasks,
    activeTasks: (sessionId: string) =>
      Effect.map(activeTaskIds(sessionId), (active) => active.map((task) => task.id)),
    statusOfTask: (sessionId: string, taskId: string) =>
      Effect.map(
        statusOfTask({ sessionId, taskId }),
        Option.map((task) => task.status),
      ),
    attemptReport,
    claimResume,
    requestSessionLifecycle,
    finalizeSessionLifecycle,
    requestTaskLifecycle,
    finalizeTaskLifecycle,
    pendingSessionDeletes,
    recoverLifecycleOperations,
  };
});

export class WorkTraceStore extends Context.Service<WorkTraceStore, Effect.Success<typeof make>>()(
  "memory-agent/work-trace/store/WorkTraceStore",
) {
  static readonly layer = Layer.effect(WorkTraceStore, make).pipe(Layer.provide(NodeCrypto.layer));
}
