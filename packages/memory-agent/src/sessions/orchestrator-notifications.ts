import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Effect,
  HashSet,
  Layer,
  Option,
  Schema,
} from "effect";
import { SqlClient, SqlSchema, type Statement } from "effect/sql";
import { NotificationDelivery } from "../agent/notification-delivery.ts";
import { BoardCall } from "../kanban/attention.ts";
import { BackgroundTaskEnd } from "../tools/background-end.ts";
import { TaskStatusChange } from "../work-trace/task-status.ts";

/**
 * What the app's orchestrator hands a conversation's model without the user typing it: the end of a
 * task and the board's call. One table for every sender
 * (docs/decisions.md "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다"). A row waits until
 * the model answers the message that tells it; the app restarts never lose one. The user's own
 * waiting messages are not here: they stay in `queued_messages`.
 */

export class NotificationStoreFailed extends Schema.TaggedError<
  NotificationStoreFailed,
  { readonly brand: unique symbol }
>()("NotificationStoreFailed", { cause: Schema.Defect() }) {}
/** Reads the store's own table through the owner's connection as `NotificationStoreFailed`. */
const mapStoreFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, NotificationStoreFailed, R> =>
  Effect.mapError(effect, (cause) => NotificationStoreFailed.make({ cause }));

const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
  DateTime.formatIso(DateTime.makeUnsafe(millis)),
);

/**
 * Stores a waiting row unless a row with its id is there already: that row stays as it is, waiting
 * or delivered.
 */
const insertOnceWith = (sql: SqlClient.SqlClient) => {
  const insert = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      sessionId: Schema.String,
      sender: Schema.Literals(["task", "board"]),
      delivery: NotificationDelivery,
      payload: Schema.fromJsonString(Schema.Union([TaskStatusChange, BoardCall])),
      createdAt: Schema.String,
    }),
    execute: (row) => sql`
      INSERT INTO orchestrator_notifications (id, session_id, sender, delivery, payload, state,
        created_at)
      VALUES (${row.id}, ${row.sessionId}, ${row.sender}, ${row.delivery}, ${row.payload},
        'waiting', ${row.createdAt})
      ON CONFLICT(id) DO NOTHING`,
  });
  return (row: Omit<Parameters<typeof insert>[0], "createdAt">) =>
    Effect.flatMap(isoNow, (createdAt) => insert({ ...row, createdAt }));
};

/**
 * The writes the Work Trace store makes for its tasks' status changes, with its own connection, so
 * a change and its notification are stored in one transaction. They fail as the connection fails.
 */
export const taskStatusWrites = (sql: SqlClient.SqlClient) => ({
  /**
   * Stores one waiting status change under its id unless a row with that id is there already: that
   * row stays as it is, waiting or delivered.
   */
  putOnce: (change: {
    readonly id: string;
    readonly sessionId: string;
    readonly delivery: NotificationDelivery;
    readonly payload: TaskStatusChange;
  }) => insertOnceWith(sql)({ ...change, sender: "task" }),
  /**
   * Takes the words out of a deleted task's status changes: their summary and detail. The rows
   * stay, so a change the model was not told yet is still told.
   */
  redact: SqlSchema.void({
    Request: Schema.String,
    execute: (taskId) => sql`
      UPDATE orchestrator_notifications
      SET payload = json_set(payload, '$.summary', 'Deleted task lifecycle notification',
        '$.detail', json('{}'))
      WHERE sender = 'task' AND json_extract(payload, '$.type') = 'TaskStatus'
        AND json_extract(payload, '$.taskId') = ${taskId}`,
  }),
});

/**
 * The writes the kanban board makes for its calls, with its own connection, so a Goal's planner
 * state and its call are stored in one transaction. They fail as the connection fails.
 */
export const boardCallWrites = (sql: SqlClient.SqlClient) => {
  const insertOnce = insertOnceWith(sql);
  const dropWaiting = SqlSchema.void({
    Request: Schema.Struct({ sessionId: Schema.String, goalInstanceId: Schema.String }),
    execute: ({ sessionId, goalInstanceId }) => sql`
      DELETE FROM orchestrator_notifications
      WHERE session_id = ${sessionId} AND sender = 'board' AND state = 'waiting'
        AND json_extract(payload, '$.goalInstanceId') = ${goalInstanceId}`,
  });
  return {
    /**
     * Makes `call` the one call of its Goal's board that waits. The Goal's calls that still wait
     * told an earlier situation and are dropped; `call` waits under `id` when it has reasons. A
     * call the model answered stays as it is.
     */
    replace: ({
      id,
      sessionId,
      call,
    }: {
      readonly id: string;
      readonly sessionId: string;
      readonly call: BoardCall;
    }) =>
      Effect.andThen(
        dropWaiting({ sessionId, goalInstanceId: call.goalInstanceId }),
        Effect.when(
          insertOnce({ id, sessionId, sender: "board", delivery: "wake", payload: call }),
          Effect.succeed(call.reasons.length > 0),
        ),
      ),
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /**
   * The rows `among` a conversation's that wait, oldest first. A conversation whose user stopped
   * the notifications (`parent_notification_holds`) is given none: its rows keep waiting for a
   * later run.
   */
  const waitingAmong = (sessionId: string, among: Statement.Fragment) => sql`
    SELECT n.id, n.payload, n.created_at AS "createdAt" FROM orchestrator_notifications n
    WHERE n.session_id = ${sessionId} AND n.state = 'waiting' AND ${among}
      AND NOT EXISTS (
        SELECT 1 FROM parent_notification_holds h WHERE h.session_id = n.session_id
      )
    ORDER BY n.created_at, n.id`;
  const waitingRow = <Payload extends Schema.Top>(payload: Payload) =>
    Schema.Struct({
      id: Schema.String,
      payload: Schema.fromJsonString(payload),
      createdAt: Schema.String,
    });
  const waitingTaskNotifications = SqlSchema.findAll({
    Request: Schema.String,
    Result: waitingRow(Schema.Union([BackgroundTaskEnd, TaskStatusChange])),
    execute: (sessionId) => waitingAmong(sessionId, sql`n.sender = 'task'`),
  });
  // Only the Goal's rows are read, so a row of another Goal that cannot be read stops nothing.
  const waitingBoardCalls = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, goalInstanceId: Schema.String }),
    Result: waitingRow(BoardCall),
    execute: ({ sessionId, goalInstanceId }) =>
      waitingAmong(
        sessionId,
        sql`n.sender = 'board' AND json_extract(n.payload, '$.goalInstanceId') = ${goalInstanceId}`,
      ),
  });
  /**
   * A task's waiting row that wakes its conversation, unless the user stopped its notifications.
   * The board's call is not counted: the gate that starts its run reads it by itself
   * (`nextAutomatic`, agent/chat.ts), so a call that cannot be taken yet starts no other run.
   */
  const wakingRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, since: Schema.String }),
    Result: Schema.Struct({ waking: Schema.Finite }),
    execute: ({ sessionId, since }) => sql`
      SELECT 1 AS waking FROM orchestrator_notifications n
      WHERE n.session_id = ${sessionId} AND n.state = 'waiting'
        AND n.delivery = 'wake' AND n.sender = 'task' AND n.created_at > ${since}
        AND NOT EXISTS (
          SELECT 1 FROM parent_notification_holds h WHERE h.session_id = n.session_id
        )
      LIMIT 1`,
  });
  const wakesSince = (sessionId: string, since: string) =>
    Effect.map(wakingRow({ sessionId, since }), Option.isSome).pipe(mapStoreFailure);
  const boardCallSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ sessionId: Schema.String }),
    execute: () => sql`
      SELECT DISTINCT session_id AS "sessionId" FROM orchestrator_notifications
      WHERE sender = 'board' AND state = 'waiting'
      ORDER BY session_id`,
  });
  const markDelivered = SqlSchema.void({
    Request: Schema.Struct({
      sessionId: Schema.String,
      ids: Schema.Array(Schema.String),
      runId: Schema.String,
      deliveredAt: Schema.String,
    }),
    execute: ({ sessionId, ids, runId, deliveredAt }) => sql`
      UPDATE orchestrator_notifications
      SET state = 'delivered', delivered_run_id = ${runId}, delivered_at = ${deliveredAt}
      WHERE session_id = ${sessionId} AND state = 'waiting' AND id IN ${sql.in(ids)}`,
  });

  return {
    /** The board's calls of the Goal `goalInstanceId` that wait in a conversation, oldest first. */
    boardCallsFor: (sessionId: string, goalInstanceId: string) =>
      waitingBoardCalls({ sessionId, goalInstanceId }).pipe(mapStoreFailure),

    /** The conversations a board's call waits in. */
    sessionsWithBoardCalls: Effect.map(
      boardCallSessionRows(undefined),
      Arr.map((row) => row.sessionId),
    ).pipe(mapStoreFailure),

    /**
     * Whether the conversation has a task's waiting row that wakes it (`wake` delivery). It stays
     * true until the model answers the row. A conversation whose user stopped the notifications is
     * not woken.
     */
    wakes: (sessionId: string) => wakesSince(sessionId, ""),

    /** As `wakes`, counting only rows stored after `since`, an ISO time. */
    wakesSince,

    /**
     * The waiting rows of the conversation's tasks that its messages do not tell yet, oldest first.
     * `told` holds the ids they tell (`toldIn`, agent/orchestrator-message.ts). Nothing is
     * written: a row is told by the message that carries its id being saved in the conversation, so
     * a run that never saves that message leaves the row for the next run.
     */
    untoldTaskNotifications: (sessionId: string, told: HashSet.HashSet<string>) =>
      Effect.map(
        waitingTaskNotifications(sessionId),
        Arr.filter(({ id }) => !HashSet.has(told, id)),
      ).pipe(mapStoreFailure),

    /**
     * Marks delivered by the run `runId` the conversation's waiting rows the run delivered,
     * whoever sent them: `delivered` holds their ids, read from the run's saved conversation
     * (`heardBy`, agent/orchestrator-message.ts). A row already delivered stays as it is.
     */
    heard: (sessionId: string, runId: string, delivered: HashSet.HashSet<string>) =>
      Effect.when(
        Effect.flatMap(isoNow, (deliveredAt) =>
          markDelivered({ sessionId, ids: Arr.fromIterable(delivered), runId, deliveredAt }),
        ),
        Effect.succeed(HashSet.size(delivered) > 0),
      ).pipe(mapStoreFailure),
  };
});

/**
 * The persistent orchestrator notifications of every conversation. Reads and writes go through the
 * owner's own `SqlClient`, so a row written survives the process and the writer's scope.
 */
export class OrchestratorNotifications extends Context.Service<
  OrchestratorNotifications,
  Effect.Success<typeof make>
>()("memory-agent/sessions/orchestrator-notifications/OrchestratorNotifications") {
  static readonly layer = Layer.effect(OrchestratorNotifications, make);
}
