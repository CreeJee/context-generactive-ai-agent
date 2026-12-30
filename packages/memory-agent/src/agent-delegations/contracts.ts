import { Function as EffectFunction, Schema } from "effect";
import { RunFailureCode } from "../runtime/shown-failure.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** Logical state shown for a Task across all of its physical attempts. */
export const DelegationStatus = Schema.Literals([
  "queued",
  "running",
  "waiting",
  "blocked",
  "interrupted",
  "resumable",
  "resuming",
  "completed",
  "failed",
  "cancelled",
  "archived",
  "deleted",
]);
export type DelegationStatus = typeof DelegationStatus.Type;

/** Physical lifecycle of one provider run. */
export const AttemptStatus = Schema.Literals([
  "queued",
  "running",
  "waiting",
  "blocked",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
]);
export type AttemptStatus = typeof AttemptStatus.Type;

/** Lifecycle changes only. Where an attempt is right now lives in its heartbeat, not in events. */
export type RunEventKind =
  | "attempt_queued"
  | "attempt_started"
  | "approval_waiting"
  | "approval_resolved"
  | "attempt_interrupted"
  | "attempt_completed"
  | "attempt_failed"
  | "attempt_cancelled"
  | "resume_requested";

/** What a live attempt is doing, as its last heartbeat said. */
export const HeartbeatState = Schema.Literals(["working", "idle", "waiting"]);
export type HeartbeatState = typeof HeartbeatState.Type;

/** Where an attempt was when it failed. */
export const AttemptFailureStage = Schema.Literals([
  "start",
  "model",
  "tool",
  "approval",
  "restart",
]);
export type AttemptFailureStage = typeof AttemptFailureStage.Type;

/**
 * Why an attempt failed. Only these codes and safe fields are stored and shown; provider bodies,
 * command output and paths never are.
 */
export const AttemptFailureReason = JsonTaggedUnion({
  /** The model stream reported an error. */
  ModelRunError: {},
  /** The model stream itself failed. */
  ModelStreamFailed: {},
  /**
   * Something outside the run cut it off (`disconnectedFromOutside`): the provider was not reached, cut
   * its answer off, failed or limited requests. `code` is the run's `RUN_ERROR` code.
   */
  ProviderUnavailable: { code: RunFailureCode },
  /** The model kept repeating a tool call whose result could not change. */
  RepeatedToolCall: {},
  /** The run's request did not fit the model's context window, even compacted. */
  ContextLimitExceeded: {},
  /** The child's own runtime died: a defect, or a store write it could not finish. */
  AgentCrashed: {},
  /** The attempt stopped beating without recording its end. */
  HeartbeatLost: {},
  /** The server stopped while the attempt was live. */
  ServerRestarted: {},
});
export type AttemptFailureReason = typeof AttemptFailureReason.Type;

/** The reason's code as reports show it: the case name, never its fields. */
export const attemptFailureCode = AttemptFailureReason.match({
  ModelRunError: () => "ModelRunError",
  ModelStreamFailed: () => "ModelStreamFailed",
  ProviderUnavailable: () => "ProviderUnavailable",
  RepeatedToolCall: () => "RepeatedToolCall",
  ContextLimitExceeded: () => "ContextLimitExceeded",
  AgentCrashed: () => "AgentCrashed",
  HeartbeatLost: () => "HeartbeatLost",
  ServerRestarted: () => "ServerRestarted",
});

export const AttemptFailure = Schema.Struct({
  reason: AttemptFailureReason,
  stage: AttemptFailureStage,
});
export type AttemptFailure = typeof AttemptFailure.Type;

/** Where an attempt may go from each status besides staying; a terminal status goes nowhere. */
const attemptTransitions: Record<AttemptStatus, ReadonlyArray<AttemptStatus>> = {
  queued: ["running", "cancelled", "failed"],
  running: ["waiting", "blocked", "interrupted", "completed", "failed", "cancelled"],
  waiting: ["running", "interrupted", "failed", "cancelled"],
  blocked: ["running", "interrupted", "failed", "cancelled"],
  interrupted: [],
  completed: [],
  failed: [],
  cancelled: [],
};

const canTransitionAttemptBody = (from: AttemptStatus, to: AttemptStatus) =>
  from === to || attemptTransitions[from].includes(to);
export const canTransitionAttempt: {
  (to: AttemptStatus): (from: AttemptStatus) => ReturnType<typeof canTransitionAttemptBody>;
} & typeof canTransitionAttemptBody = EffectFunction.dual(2, canTransitionAttemptBody);

export const LifecycleIntent = Schema.Literals(["archive", "restore", "delete"]);
export type LifecycleIntent = typeof LifecycleIntent.Type;

/**
 * Where finishing an archive, restore or delete left it, as the page reads it: done, waiting for a
 * live attempt to stop (finishing it again completes it), or blocked with why.
 */
export const LifecycleResult = JsonTaggedUnion({
  completed: {
    operationId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    targetId: Schema.String,
    intent: Schema.optionalKey(LifecycleIntent),
    receiptId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  },
  waiting_for_stop: { operationId: Schema.String, targetId: Schema.String },
  blocked: { blocker: Schema.String },
});
export type LifecycleResult = typeof LifecycleResult.Type;

/** Why a delegation's retry cannot start. */
export type ResumeBlocker =
  | "delegation_not_found"
  | "delegation_archived"
  | "delegation_deleted"
  | "attempt_alive"
  | "delegation_terminal"
  | "stale_attempt"
  | "origin_deleted"
  | "origin_archived"
  | "agent_deleted";
