/** Browser-safe shapes of the message queue (R03: follow-up messages while a run answers). */
import { Data, Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * When a user's waiting message is handed to the conversation: `interrupt` cuts into the run in
 * progress, `wake` waits for it. Both start a run when the conversation is idle: the user is
 * waiting for an answer, so the message never waits for a run that starts anyway.
 */
export const UserMessageDelivery = Schema.Literals(["interrupt", "wake"]);
export type UserMessageDelivery = typeof UserMessageDelivery.Type;

/** Custom stream event telling the page that queued messages reached the agent in this run. */
export const queueDeliveredEvent = "memory-agent.queue.delivered";

/**
 * How a queued message reached the agent: `tool_boundary` added to the conversation when a tool
 * call returned, `next_run` started the next run after the run completed. Stored rows and answers
 * say `next_turn`, the name 0.11.4 gave the second.
 */
export const DeliveryVia = Schema.Union([
  Schema.Literal("tool_boundary"),
  Schema.Literal("next_turn").transform("next_run"),
]);
export type DeliveryVia = typeof DeliveryVia.Type;

const ItemState = JsonTaggedUnion({
  /**
   * Goes out at the next tool-call boundary, or in the next run the server starts when the run
   * completes. `delivery` says whether the message also cut the answer being written
   * (`interrupt`) or waited for it (`wake`).
   */
  waiting: { delivery: UserMessageDelivery },
  /** Being edited; `draft` is the unsaved text. It and every message after it wait. */
  editing: { draft: Schema.String },
  /**
   * Restored after a restart, a cancel, a failed run or the page leaving. Never sent until the user
   * confirms. `draft` is unsaved edit text that was restored with it.
   */
  held: { draft: Schema.NullOr(Schema.String) },
  /** In the model's request: it has read the message, though that does not say it acted on it. */
  delivered: { via: DeliveryVia, runId: Schema.NullOr(Schema.String) },
  failed: { reason: Schema.String },
});
export type QueueItemState = typeof ItemState.Type;
export const QueueItemState = Data.taggedEnum<QueueItemState>();

export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  text: Schema.String,
  attachmentIds: Schema.Array(Schema.String),
  state: ItemState,
  createdAt: Schema.Finite,
});
export type QueuedMessage = typeof QueuedMessage.Type;

/** Where the next delivery happens, as `QueueSnapshot.nextDelivery` names it. */
const Delivery = JsonTaggedUnion({
  /** The head waits: the server starts the next run with it once nothing runs (2026-11-02). */
  server: {},
  blocked: { messageId: Schema.String, reason: Schema.Literals(["editing", "held"]) },
  empty: {},
});
export type NextDelivery = typeof Delivery.Type;
export const NextDelivery = Data.taggedEnum<NextDelivery>();

/** The server's advisory view of the next delivery point. Delivery reselects current state. */
export const QueueSnapshot = Schema.Struct({
  items: Schema.Array(QueuedMessage),
  nextDelivery: Delivery,
});
export type QueueSnapshot = typeof QueueSnapshot.Type;

/** A message written while a run answers, as `/api/sessions/:session/queue` reads it. */
export const QueueRequest = Schema.Struct({
  text: Schema.String,
  attachmentIds: Schema.Array(Schema.String),
  /**
   * wake: the next tool-call boundary, or the next run once the run completes. interrupt: also
   * cuts the answer being written. The server starts the next run either way, with no page needed.
   */
  delivery: UserMessageDelivery,
});
export type QueueRequest = typeof QueueRequest.Type;

/** A change a page asks for on one queued message. */
const Edit = JsonTaggedUnion({
  /** Opens (or keeps) the message for editing and stores the unsaved text. */
  edit: { draft: Schema.String },
  /** Saves the edit: the message keeps its place and waits again (or stays held). */
  save: { text: Schema.String },
  remove: {},
  /** Sends a held or failed message after all: it waits for the next delivery point. */
  confirm: {},
});
export type QueueEdit = typeof Edit.Type;
export const QueueEdit = Data.taggedEnum<QueueEdit>();
/** A `QueueEdit` as `/api/sessions/:session/queue/:message` reads it. */
export const QueueEditRequest = Edit;
