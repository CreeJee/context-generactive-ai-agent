import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  Layer,
  HashMap,
  Match,
  Option,
  Ref,
  Schema,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlError, SqlSchema } from "effect/sql";
import {
  DeliveryVia,
  NextDelivery,
  QueuedMessageState,
  type QueuedMessage,
  type QueuedMessagesSnapshot,
  UserMessageDelivery,
} from "./queue-state.ts";

const Row = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  text: Schema.String,
  attachment_ids: Schema.fromJsonString(Schema.Array(Schema.String)),
  state: Schema.Literals(["waiting", "editing", "suspended", "delivered", "failed"]),
  draft: Schema.NullOr(Schema.String),
  delivered_via: Schema.NullOr(DeliveryVia),
  run_id: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  delivery: UserMessageDelivery,
  created_at: Schema.Finite,
});

function toMessage(row: typeof Row.Type): QueuedMessage {
  const state = Match.value(row.state).pipe(
    Match.when("waiting", () => QueuedMessageState.waiting({ delivery: row.delivery })),
    Match.when("editing", () => QueuedMessageState.editing({ draft: row.draft ?? row.text })),
    Match.when("suspended", () => QueuedMessageState.suspended({ draft: row.draft })),
    // The table checks that a delivered row names how it was delivered.
    Match.when("delivered", () =>
      QueuedMessageState.delivered({ via: row.delivered_via ?? "next_run", runId: row.run_id }),
    ),
    Match.when("failed", () => QueuedMessageState.failed({ reason: row.failure ?? "" })),
    Match.exhaustive,
  );
  return {
    id: row.id,
    seq: row.seq,
    text: row.text,
    attachmentIds: row.attachment_ids,
    state,
    createdAt: row.created_at,
  };
}

/** The message is gone, already delivered, or not in a state that allows the change. */
export class QueuedMessageChangeRefused extends Schema.TaggedError<
  QueuedMessageChangeRefused,
  { readonly brand: unique symbol }
>()("QueuedMessageChangeRefused", {
  id: Schema.String,
  reason: Schema.Literals(["not_found", "delivered", "not_suspended", "reserved"]),
}) {}

const SessionMessage = Schema.Struct({ sessionId: Schema.String, id: Schema.String });

/** The message each session has selected for its next run, by session id. */
type Reservations = HashMap.HashMap<
  string,
  { readonly id: string; readonly suspendOnRelease: boolean }
>;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const now = Clock.currentTimeMillis;
  // Reservations are checked and changed in one Ref.modify, so no two fibres claim one.
  const reservations = yield* Ref.make<Reservations>(HashMap.empty());
  /** A message's columns, with the images it carries in order as `attachment_ids`. */
  const columns = sql.literal(`q.id, q.seq, q.text, q.state, q.draft, q.delivered_via, q.run_id,
    q.failure, q.delivery, q.created_at,
    (SELECT json_group_array(a.attachment_id ORDER BY a.position)
      FROM queued_message_attachments a WHERE a.message_id = q.id) AS attachment_ids`);
  const findOne = SqlSchema.findOneOption({
    Request: SessionMessage,
    Result: Row,
    execute: ({ sessionId, id }) =>
      sql`SELECT ${columns} FROM queued_messages q WHERE q.session_id = ${sessionId} AND q.id = ${id}`,
  });
  const get = (sessionId: string, id: string) =>
    findOne({ sessionId, id }).pipe(
      Effect.map(Option.match({ onNone: () => null, onSome: toMessage })),
    );
  /** The message, if it may still change (not delivered). */
  const pending = Effect.fnUntraced(function* (sessionId: string, id: string) {
    const message = yield* findOne({ sessionId, id }).pipe(
      Effect.flatMap((row) =>
        Effect.fromOption(row, () => QueuedMessageChangeRefused.make({ id, reason: "not_found" })),
      ),
      Effect.map(toMessage),
    );
    yield* Effect.when(
      Effect.fail(QueuedMessageChangeRefused.make({ id, reason: "reserved" })),
      Effect.map(Ref.get(reservations), (reserving) =>
        Option.exists(HashMap.get(reserving, sessionId), (reserved) => reserved.id === id),
      ),
    );
    yield* Effect.when(
      Effect.fail(QueuedMessageChangeRefused.make({ id, reason: "delivered" })),
      Effect.succeed(QueuedMessageState.$is("delivered")(message.state)),
    );
    return message;
  });
  // Every change of state, editing included, makes a message one that waits for the answer.
  const setState = (
    id: string,
    state: "waiting" | "editing" | "suspended",
    fields: { text?: string; draft?: string | null } = {},
  ) =>
    Effect.flatMap(
      now,
      (at) => sql`
        UPDATE queued_messages SET state = ${state}, text = coalesce(${fields.text ?? null}, text),
          draft = ${fields.draft ?? null}, failure = NULL, delivery = 'wake', updated_at = ${at}
        WHERE id = ${id}`,
    );
  /** Checks the message and changes it in one transaction, then reads it back. */
  const change = <A, E>(
    sessionId: string,
    id: string,
    apply: (message: QueuedMessage) => Effect.Effect<A, E>,
  ) =>
    sql.withTransaction(
      pending(sessionId, id).pipe(Effect.flatMap(apply), Effect.andThen(get(sessionId, id))),
    );
  const list = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, recentRunId: Schema.NullOr(Schema.String) }),
    Result: Row,
    execute: ({ sessionId, recentRunId }) => sql`
      SELECT ${columns} FROM queued_messages q
      WHERE q.session_id = ${sessionId} AND (q.state != 'delivered' OR q.run_id = ${recentRunId})
      ORDER BY q.seq`,
  });
  // The waiting prefix: waiting rows before the first message being edited or suspended.
  const deliverable = SqlSchema.findAll({
    Request: Schema.String,
    Result: Row,
    execute: (sessionId) => sql`
      SELECT ${columns} FROM queued_messages q
      WHERE q.session_id = ${sessionId} AND q.state = 'waiting' AND q.seq < coalesce(
        (SELECT min(seq) FROM queued_messages
         WHERE session_id = ${sessionId} AND state IN ('editing', 'suspended')),
        9007199254740991)
      ORDER BY q.seq`,
  });
  // Only one row is needed for a next run; do not materialize the whole waiting prefix.
  const head = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Row,
    execute: (sessionId) => sql`
      SELECT ${columns} FROM queued_messages q
      WHERE q.session_id = ${sessionId} AND q.state IN ('waiting', 'editing', 'suspended')
      ORDER BY q.seq LIMIT 1`,
  });
  const insert = SqlSchema.findOne({
    Request: Schema.Struct({
      id: Schema.String,
      sessionId: Schema.String,
      text: Schema.String,
      attachmentIds: Schema.Array(Schema.String),
      delivery: UserMessageDelivery,
      at: Schema.Finite,
    }),
    Result: Row,
    execute: (row) =>
      sql`
      INSERT INTO queued_messages (id, session_id, seq, text, state, delivery, created_at, updated_at)
      VALUES (${row.id}, ${row.sessionId},
        (SELECT coalesce(max(seq), 0) + 1 FROM queued_messages WHERE session_id = ${row.sessionId}),
        ${row.text}, 'waiting', ${row.delivery}, ${row.at}, ${row.at})`.pipe(
        Effect.andThen(
          Effect.forEach(
            row.attachmentIds,
            (attachmentId, position) => sql`
              INSERT INTO queued_message_attachments (message_id, position, attachment_id)
              VALUES (${row.id}, ${position}, ${attachmentId})`,
            { discard: true, concurrency: 1 },
          ),
        ),
        Effect.andThen(sql`SELECT ${columns} FROM queued_messages q WHERE q.id = ${row.id}`),
      ),
  });

  const storeDelivery = SqlSchema.void({
    Request: Schema.Struct({
      id: Schema.String,
      via: DeliveryVia,
      runId: Schema.NullOr(Schema.String),
      at: Schema.Finite,
    }),
    execute: ({ id, via, runId, at }) => sql`
      UPDATE queued_messages SET state = 'delivered', delivered_via = ${via}, run_id = ${runId},
        draft = NULL, updated_at = ${at}
      WHERE id = ${id}`,
  });

  // A new process has no page editing and no run to deliver into: what was still on its way is
  // restored for the user to confirm, with any unsaved edit kept as a draft.
  yield* sql`
    UPDATE queued_messages SET state = 'suspended', delivery = 'wake', updated_at = ${yield* now}
    WHERE state IN ('waiting', 'editing')`;

  const listMessages = (sessionId: string, recentRunId: string | null) =>
    Effect.map(list({ sessionId, recentRunId }), (rows) => rows.map(toMessage));

  return {
    /**
     * Messages still to deliver, plus those delivered by `recentRunId` so a page can show them as
     * delivered until its transcript catches up.
     */
    list: listMessages,

    /** Advisory snapshot; the delivery path always selects again from current queue state. */
    snapshot: (sessionId: string, recentRunId: string | null = null) =>
      Effect.map(listMessages(sessionId, recentRunId), (items): QueuedMessagesSnapshot => {
        // Only the first nonterminal entry determines whether the server starts the next run.
        // Batch selection for a tool boundary happens separately against the latest queue state.
        const first = Arr.findFirst(items, (item) =>
          QueuedMessageState.$match(item.state, {
            failed: () => Option.none(),
            delivered: () => Option.none(),
            waiting: () => Option.some(NextDelivery.server()),
            editing: () =>
              Option.some(NextDelivery.blocked({ messageId: item.id, reason: "editing" })),
            suspended: () =>
              Option.some(NextDelivery.blocked({ messageId: item.id, reason: "suspended" })),
          }),
        );
        return { items, nextDelivery: Option.getOrElse(first, () => NextDelivery.empty()) };
      }),

    /**
     * Adds a message at the end. One that steers takes the waiting messages before it along,
     * since it cannot reach the model ahead of them.
     */
    add: (
      sessionId: string,
      text: string,
      attachmentIds: readonly string[],
      delivery: UserMessageDelivery,
    ) =>
      Effect.gen(function* () {
        const id = yield* crypto.uuidV4();
        const at = yield* now;
        yield* Effect.when(
          sql`
            UPDATE queued_messages SET delivery = 'steer'
            WHERE session_id = ${sessionId} AND state = 'waiting'`,
          Effect.succeed(delivery === "steer"),
        );
        const row = yield* insert({ id, sessionId, text, attachmentIds, delivery, at });
        return toMessage(row);
      }).pipe(sql.withTransaction),

    get,

    /** Stores unsaved edit text. A waiting message becomes editing; a suspended one stays suspended. */
    edit: (sessionId: string, id: string, draft: string) =>
      change(sessionId, id, (message) =>
        setState(id, QueuedMessageState.$is("suspended")(message.state) ? "suspended" : "editing", {
          draft,
        }),
      ),

    save: (sessionId: string, id: string, text: string) =>
      change(sessionId, id, (message) =>
        setState(id, QueuedMessageState.$is("suspended")(message.state) ? "suspended" : "waiting", {
          text,
        }),
      ),

    remove: (sessionId: string, id: string) =>
      sql.withTransaction(
        pending(sessionId, id).pipe(
          Effect.andThen(sql`DELETE FROM queued_messages WHERE id = ${id}`),
          Effect.as(null),
        ),
      ),

    confirm: (sessionId: string, id: string) =>
      change(
        sessionId,
        id,
        (message): Effect.Effect<void, QueuedMessageChangeRefused | SqlError.SqlError> => {
          const send = () => Effect.asVoid(setState(id, "waiting"));
          const refuse = () =>
            Effect.fail(QueuedMessageChangeRefused.make({ id, reason: "not_suspended" }));
          return QueuedMessageState.$match(message.state, {
            suspended: send,
            failed: send,
            waiting: refuse,
            editing: refuse,
            delivered: refuse,
          });
        },
      ),

    /**
     * The messages that may go out now: the waiting ones at the front of the queue. An edited or
     * suspended message stops delivery at its place, so the order is never changed.
     */
    deliverable: (sessionId: string) =>
      Effect.map(deliverable(sessionId), (rows): ReadonlyArray<QueuedMessage> =>
        rows.map(toMessage),
      ),

    /** Atomically select and reserve the current head until delivery or explicit release. */
    claimNext: (sessionId: string) =>
      Effect.gen(function* () {
        if (HashMap.has(yield* Ref.get(reservations), sessionId)) return null;
        const row = yield* head(sessionId);
        return yield* Ref.modify(
          reservations,
          (reserving): readonly [QueuedMessage | null, Reservations] =>
            Option.match(
              Option.filter(
                row,
                // Checked again after the read: another fibre may have claimed the head meanwhile.
                (found) => found.state === "waiting" && !HashMap.has(reserving, sessionId),
              ),
              {
                onNone: () => [null, reserving],
                onSome: (found) => {
                  const message = toMessage(found);
                  return [
                    message,
                    HashMap.set(reserving, sessionId, { id: message.id, suspendOnRelease: false }),
                  ];
                },
              },
            ),
        );
      }),

    releaseNext: (sessionId: string, id: string) =>
      Ref.modify(reservations, (reserving): readonly [boolean, Reservations] =>
        reserving.pipe(
          HashMap.get(sessionId),
          Option.filter((reservation) => reservation.id === id),
          Option.match({
            onNone: () => [false, reserving],
            onSome: (reservation) => [
              reservation.suspendOnRelease,
              HashMap.remove(reserving, sessionId),
            ],
          }),
        ),
      ).pipe(
        Effect.flatMap((hold) => Effect.when(setState(id, "suspended"), Effect.succeed(hold))),
        Effect.asVoid,
      ),

    markDelivered: (id: string, via: DeliveryVia, runId: string | null) =>
      Effect.gen(function* () {
        yield* storeDelivery({ id, via, runId, at: yield* now });
        yield* Ref.update(
          reservations,
          HashMap.filter((reservation) => reservation.id !== id),
        );
      }),

    /**
     * Fails every message of the session that has not reached the model, when nothing will read
     * them any more, such as after a subagent's run ended.
     */
    failUndelivered: (sessionId: string, reason: string) =>
      Effect.flatMap(
        now,
        (at) => sql`
          UPDATE queued_messages SET state = 'failed', failure = ${reason}, draft = NULL,
            delivery = 'wake', updated_at = ${at}
          WHERE session_id = ${sessionId} AND state IN ('waiting', 'editing', 'suspended')`,
      ).pipe(Effect.asVoid),

    /**
     * After a cancel or a failed run, waiting messages are not sent on their own any more: they
     * wait for the user to confirm them.
     */
    suspendWaiting: (sessionId: string) =>
      Effect.gen(function* () {
        // A message selected for the next run is locked until committed or released. Holding it here would allow
        // a different state to be delivered from the content already selected for this request.
        const reserved = yield* Ref.modify(reservations, (reserving) => [
          HashMap.get(reserving, sessionId),
          HashMap.modify(reserving, sessionId, (reservation) => ({
            ...reservation,
            suspendOnRelease: true,
          })),
        ]);
        const reservedId = Option.match(reserved, {
          onNone: () => "",
          onSome: (reservation) => reservation.id,
        });
        yield* sql`
          UPDATE queued_messages SET state = 'suspended', delivery = 'wake', updated_at = ${yield* now}
          WHERE session_id = ${sessionId} AND state = 'waiting' AND id != ${reservedId}`;
      }),
  };
});

/** Follow-up messages sent while a run answers, kept in order until they reach the agent. */
export class QueuedMessages extends Context.Service<QueuedMessages, Effect.Success<typeof make>>()(
  "memory-agent/queued-messages/queue/QueuedMessages",
) {
  static readonly layer = Layer.effect(QueuedMessages, make).pipe(Layer.provide(NodeCrypto.layer));
}
