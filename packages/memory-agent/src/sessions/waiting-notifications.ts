import { Schema } from "effect";
import { BackgroundKind } from "../agent/run-state.ts";
import { KanbanAttentionReason } from "../kanban/attention.ts";
import { BackgroundEndedStatus } from "../tools/background-end.ts";
import { TaskStatusKind } from "../work-trace/task-status.ts";
import { MessageDelivery } from "./message-delivery.ts";
import { jsonTagged } from "../json-tagged-union.ts";

/**
 * The orchestrator's notifications that wait for a conversation's next answer, as the page shows
 * them above the composer. This module imports no server code, so the browser bundle can use it.
 */

/** One waiting notification. The tag says who sent it. */
export const WaitingNotification = Schema.Union([
  /** A message another conversation of the same project left. */
  Schema.TaggedStruct("Conversation", {
    id: Schema.String,
    createdAt: Schema.String,
    fromSessionId: Schema.String,
    /** The sending conversation's title; `null` when it has none or no longer exists. */
    fromTitle: Schema.NullOr(Schema.String),
    body: Schema.String,
    delivery: MessageDelivery,
  }).pipe(jsonTagged),
  /** The end of a background task the conversation started. */
  Schema.TaggedStruct("BackgroundEnd", {
    id: Schema.String,
    createdAt: Schema.String,
    title: Schema.String,
    kind: BackgroundKind,
    status: BackgroundEndedStatus,
  }).pipe(jsonTagged),
  /** The status change of a Work Trace task the conversation started. */
  Schema.TaggedStruct("TaskStatus", {
    id: Schema.String,
    createdAt: Schema.String,
    /** The task's title; `null` when the task is no longer in the conversation's Work Trace. */
    taskTitle: Schema.NullOr(Schema.String),
    kind: TaskStatusKind,
  }).pipe(jsonTagged),
  /** The call of the board the conversation runs. */
  Schema.TaggedStruct("BoardCall", {
    id: Schema.String,
    createdAt: Schema.String,
    reasons: Schema.Array(KanbanAttentionReason),
  }).pipe(jsonTagged),
]);
export type WaitingNotification = typeof WaitingNotification.Type;

/** A conversation's waiting notifications, oldest first, as `/api/sessions/:session/notifications` reads them. */
export const WaitingNotifications = Schema.Struct({ items: Schema.Array(WaitingNotification) });
export type WaitingNotifications = typeof WaitingNotifications.Type;
