import { Schema } from "effect";
import {
  ProviderRetryView,
  WorkflowActions,
  WorkflowDisplay,
  WorkflowExecutionState,
  WorkflowState,
} from "../workflow/contracts.ts";

/**
 * Browser-safe shapes of the session run endpoints. This module imports no server code, so the
 * browser bundle can use it.
 */

/**
 * How a run stands, as `chat_runs.status` keeps it. `interrupted` waits for the user; the rest but
 * `running` are terminal.
 */
export const RunStatus = Schema.Literals([
  "running",
  "interrupted",
  "completed",
  "failed",
  "aborted",
]);
export type RunStatus = typeof RunStatus.Type;

/** Error code on runs that were still producing when the previous server process ended. */
export const serverRestartedCode = "server_restarted";
/** The error of those runs. */
export const serverRestartedMessage = "The server stopped before this answer finished.";

/** Error code after the user discards an approval whose continuation can no longer start. */
export const interruptContinuationLostCode = "interrupt_continuation_lost";

/** Answer to a cancel: `stopped` is false when the run had not ended by the time we answered. */
export const CancelResult = Schema.Struct({
  runId: Schema.String,
  stopped: Schema.Boolean,
  status: Schema.NullOr(RunStatus),
});
export type CancelResult = typeof CancelResult.Type;

/**
 * Answer to `/compact`: how many earlier tool outputs the model is no longer sent in full, how
 * many more user statements now go, with what answered them, as their summary, and the
 * conversation's estimated tokens before and after. `summaryFailed` when they could not be summarized; the tool output is cleared anyway.
 */
export const CompactResult = Schema.Struct({
  cleared: Schema.Finite,
  summarizedStatements: Schema.Finite,
  summaryFailed: Schema.Boolean,
  tokensBefore: Schema.Finite,
  tokensAfter: Schema.Finite,
});
export type CompactResult = typeof CompactResult.Type;

/** The strongest compaction operation applied to a model request. */
export const CompactionStage = Schema.Literals([
  "none",
  "clear-answered",
  "summarize",
  "leave-out",
]);
export type CompactionStage = typeof CompactionStage.Type;

/**
 * How much of the model's context the conversation takes. Also sent live during a run as the
 * `memory-agent.context` custom event.
 */
export const ContextView = Schema.Struct({
  /**
   * Tokens the model read in its latest request in this conversation: instructions, tools and
   * the conversation. Null before the first.
   */
  usedTokens: Schema.NullOr(Schema.Finite),
  /** Prompt tokens served from the provider cache. Null when the provider did not report it. */
  cachedTokens: Schema.NullOr(Schema.Finite),
  /** `cachedTokens / usedTokens`. Null when either value was unavailable or input was empty. */
  cacheRatio: Schema.NullOr(Schema.Finite),
  /** The strongest compaction operation applied to the latest model request. */
  compactionStage: Schema.NullOr(CompactionStage),
  /** Model-advertised input window, or a fallback used only for compaction. */
  windowTokens: Schema.Finite,
  /** Whether windowTokens came from the selected model's catalog metadata. */
  windowKnown: Schema.Boolean,
  /** Estimated conversation size past which the oldest messages are left out (`budgetFor(windowTokens).leaveOutAt`). */
  leaveOutAtTokens: Schema.Finite,
  /**
   * When the provider likely lets go of the latest request's prompt cache (ISO 8601). Told live
   * only, for a model whose provider caches.
   */
  promptCacheExpiresAt: Schema.optionalKey(Schema.String),
});
export type ContextView = typeof ContextView.Type;

/** What a background task runs: a sh skill, or a prompt to an external agent. */
export const BackgroundKind = Schema.Literals(["shell", "external_agent"]);
export type BackgroundKind = typeof BackgroundKind.Type;

/** A background task of the session that is still going. */
export const RunningBackgroundTask = Schema.Struct({
  id: Schema.String,
  kind: BackgroundKind,
  /** The command or task, with secrets hidden, on one line of at most 80 characters. */
  title: Schema.String,
  startedAt: Schema.Finite,
});
export type RunningBackgroundTask = typeof RunningBackgroundTask.Type;

/** `GET /api/sessions/:session`: run state that the transcript does not carry. */
export const SessionRunState = Schema.Struct({
  running: Schema.NullOr(Schema.Struct({ runId: Schema.String })),
  lastRun: Schema.NullOr(
    Schema.Struct({
      runId: Schema.String,
      status: RunStatus,
      error: Schema.NullOr(
        Schema.Struct({ message: Schema.String, code: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
  /**
   * The last run was cut off by this server start, and the server goes on with the conversation's
   * request in a new run by itself.
   */
  continuing: Schema.optionalKey(Schema.Boolean),
  context: ContextView,
  /** Durable Goal/Plan phase and artifacts for this conversation. */
  workflow: WorkflowState,
  /** A note beside the workflow that its state alone does not show. */
  display: Schema.optionalKey(Schema.NullOr(WorkflowDisplay)),
  execution: Schema.optionalKey(WorkflowExecutionState),
  /** The latest pending wait before resending a provider request that was never sent. */
  providerRetry: Schema.optionalKey(Schema.NullOr(ProviderRetryView)),
  /** Server decisions for this snapshot and requesting page; mutations recheck latest state. */
  actions: WorkflowActions,
  /** Background tasks still going, oldest first. */
  background: Schema.Array(RunningBackgroundTask),
});
export type SessionRunState = typeof SessionRunState.Type;

export const contextUsageEvent = "memory-agent.context";

/** A compaction of a run's conversation before a model request, told as it begins and ends. */
export const compactionEvent = "memory-agent.compaction";
export const CompactionReport = Schema.Struct({
  /** The same for one compaction's reports. */
  id: Schema.String,
  status: Schema.Literals(["in_progress", "completed", "failed"]),
});
export type CompactionReport = typeof CompactionReport.Type;
