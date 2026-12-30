import { Schema } from "effect";

/**
 * The invalidation events a page follows, as the server sends them over SSE. This module imports
 * no server code, so the browser bundle can use it.
 */

export const SessionEventTopic = Schema.Literals([
  "all",
  "run-state",
  "queued-messages",
  "subagents",
  /**
   * A running subagent saved steps of its conversation; its list entry did not change. Sent at
   * most about once a second per subagent.
   */
  "subagent-progress",
  "subagent-approval-requests",
]);
export type SessionEventTopic = typeof SessionEventTopic.Type;

export const ProjectEventTopic = Schema.Literals(["all", "sessions"]);
export type ProjectEventTopic = typeof ProjectEventTopic.Type;

export const GlobalEventTopic = Schema.Literals([
  "all",
  "auth",
  "conversation-imports",
  "embedding",
  "downloads",
  "interpretation",
  "projects",
  "boardSettings",
  "skillSelection",
  "improvementModel",
  /** A provider's models, a compatible endpoint, a subscription account or the selection changed. */
  "models",
]);
export type GlobalEventTopic = typeof GlobalEventTopic.Type;

const Revision = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

/** Something the page shows changed; the page reloads the queries of its scope and topic. */
export const ChangeEvent = Schema.Union([
  Schema.Struct({
    scope: Schema.Literal("session"),
    projectId: Schema.String,
    sessionId: Schema.String,
    topic: SessionEventTopic,
    revision: Revision,
  }),
  Schema.Struct({
    scope: Schema.Literal("project"),
    projectId: Schema.String,
    topic: ProjectEventTopic,
    revision: Revision,
  }),
  Schema.Struct({
    scope: Schema.Literal("global"),
    topic: GlobalEventTopic,
    revision: Revision,
  }),
]);
export type ChangeEvent = typeof ChangeEvent.Type;

/** The revision a stream starts after: the page reloads what it read before it. */
const ChangeStreamReady = Schema.Struct({ revision: Revision });
type ChangeStreamReady = typeof ChangeStreamReady.Type;

/** Nothing changed for a while; keeps the connection open. */
const ChangeStreamHeartbeat = Schema.Struct({
  at: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});
type ChangeStreamHeartbeat = typeof ChangeStreamHeartbeat.Type;

/** One SSE event of an invalidation stream: `ready` first, then `changed` and `heartbeat`. */
export const ChangeStreamFrame = Schema.Union([
  Schema.Struct({ event: Schema.Literal("ready"), data: Schema.fromJsonString(ChangeStreamReady) }),
  Schema.Struct({
    /** The change's revision. */
    id: Schema.String,
    event: Schema.Literal("changed"),
    data: Schema.fromJsonString(ChangeEvent),
  }),
  Schema.Struct({
    event: Schema.Literal("heartbeat"),
    data: Schema.fromJsonString(ChangeStreamHeartbeat),
  }),
]);
export type ChangeStreamFrame = typeof ChangeStreamFrame.Type;
