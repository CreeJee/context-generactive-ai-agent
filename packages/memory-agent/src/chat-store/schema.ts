import { Predicate, Schema } from "effect";
import { RunStatus } from "../agent/run-state.ts";
import { JsonValue } from "../json.ts";
import { ApprovalRequestPayload } from "../tools/definitions.ts";

/**
 * Chat rows as the engine stores them: TanStack's shapes without its metadata.
 * `tanstack-migration.ts` moves the rows TanStack stored to these shapes.
 */

/** An ISO 8601 time, as `JSON.stringify` writes a `Date`. */
const IsoTime = Schema.String;

export const TextPart = Schema.Struct({ type: Schema.Literal("text"), content: Schema.String });
export const ImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  source: Schema.Union([
    Schema.Struct({ type: Schema.Literal("data"), value: Schema.String, mimeType: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("url"),
      value: Schema.String,
      mimeType: Schema.optionalKey(Schema.String),
    }),
  ]),
});
/** Content as parts: what a user message or a tool result with an image holds. */
export const ContentParts = Schema.Array(Schema.Union([TextPart, ImagePart]));
const Content = Schema.Union([Schema.String, ContentParts]);

/** The text of `content`, a part that is not text shown as its kind (`[image]`). */
export const contentText = (content: typeof Content.Type) =>
  Predicate.isString(content)
    ? content
    : content.map((part) => (part.type === "text" ? part.content : `[${part.type}]`)).join("");

export const StoredToolCall = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("function"),
  /** `arguments` is the JSON text the model sent, which may not parse. */
  function: Schema.Struct({ name: Schema.String, arguments: Schema.String }),
});

/** Provider, wire API and model of the call that wrote an assistant message. */
export const MessageSource = Schema.Struct({
  provider: Schema.String,
  /** Absent on messages a Goal worker wrote: its adapter stand-in had no `api` or `kind`. */
  api: Schema.optionalKey(Schema.String),
  model: Schema.String,
});

/** Why the engine, not the user, sent a message: to start a run, or into one. */
export const EngineMessageToModelNote = Schema.Struct({
  /**
   * What the run goes on with: the ended agent delegations' results, the approved Plan, the Goal board, or
   * the user's request a restart cut off (`restarted`), for a message that starts a run; its own
   * work (`run`), for delegation notices that joined the run in progress.
   */
  next: Schema.Literals(["results", "plan", "board", "run", "restarted"]),
  /** The background tasks and subagents whose end the message reports. */
  ended: Schema.Struct({ background: Schema.Int, subagent: Schema.Int }),
  /**
   * The skills it suggested for the user's message before it, by name. Only messages stored while
   * the engine suggested skills after every message (2026-11-13) have it; none is made any more.
   */
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How many tool calls of a disconnected step the message tells; absent on a message that tells none. */
  disconnectedCalls: Schema.optionalKey(Schema.Int),
});
export type EngineMessageToModelNote = typeof EngineMessageToModelNote.Type;

export const StoredUserMessage = Schema.Struct({
  role: Schema.Literal("user"),
  id: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(IsoTime),
  content: Content,
  /** The engine sent it. The model still reads it as a user message; the page shows who sent it. */
  modelNotice: Schema.optionalKey(EngineMessageToModelNote),
  /**
   * The engine's notices (`model_notices.id`) the message tells the model. Absent on a
   * message that tells none.
   */
  toldNotices: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const StoredAssistantMessage = Schema.Struct({
  role: Schema.Literal("assistant"),
  id: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(IsoTime),
  /** Absent or null when the message is only tool calls or thinking. */
  content: Schema.optionalKey(Schema.NullOr(Schema.String)),
  toolCalls: Schema.optionalKey(Schema.Array(StoredToolCall)),
  thinking: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.String,
        signature: Schema.optionalKey(Schema.String),
        /** The provider encrypted the block: `content` is empty and `signature` holds it. */
        redacted: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  /** The model the user had selected. Model handoff finds the earlier model here. */
  model: Schema.optionalKey(Schema.String),
  /** Replay treats a message from another source as another model's and sends it as plain text. */
  source: Schema.optionalKey(MessageSource),
  /** `length`: the output limit cut the message, so its tool call arguments may not parse. */
  finishReason: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["stop", "length", "content_filter", "tool_calls"])),
  ),
  /** The run failed or was cancelled; replay leaves it and its tool results out. */
  stopReason: Schema.optionalKey(Schema.Literals(["error", "aborted"])),
});

export const StoredToolMessage = Schema.Struct({
  role: Schema.Literal("tool"),
  id: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(IsoTime),
  toolCallId: Schema.String,
  content: Content,
  error: Schema.optionalKey(Schema.String),
});

/** `chat_thread_messages.message`. */
export const StoredMessage = Schema.Union([
  StoredUserMessage,
  StoredAssistantMessage,
  StoredToolMessage,
]);
export type StoredMessage = typeof StoredMessage.Type;

/** The thread's messages one shown message holds, in order, as a page reads them. */
export const StoredShownMessages = Schema.NonEmptyArray(StoredMessage);

/** `chat_runs.status`. */
export const StoredRunStatus = RunStatus;

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * `chat_runs.usage`: AG-UI 1.0 `TokenUsage`, the accounting of the stream's `RUN_FINISHED` usage.
 * `inputTokens` counts cache reads and writes; `cachedInputTokens`, `cacheWriteInputTokens` and
 * `reasoningTokens` are parts of a total, never additions to it.
 */
export const StoredUsage = Schema.Struct({
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  inputTokens: Schema.optionalKey(TokenCount),
  outputTokens: Schema.optionalKey(TokenCount),
  totalTokens: Schema.optionalKey(TokenCount),
  reasoningTokens: Schema.optionalKey(TokenCount),
  cachedInputTokens: Schema.optionalKey(TokenCount),
  cacheWriteInputTokens: Schema.optionalKey(TokenCount),
});
export type StoredUsage = typeof StoredUsage.Type;

/** `chat_interrupts.payload`: an AG-UI 1.0 `Interrupt`, discriminated by `reason`. */
export const StoredInterruptPayload = Schema.Union([
  /** A tool that needs approval in `ask` mode. */
  Schema.Struct({
    id: Schema.String,
    reason: Schema.Literal("tool_call"),
    message: Schema.String,
    toolCallId: Schema.String,
    responseSchema: JsonValue,
    metadata: Schema.Struct({
      kind: Schema.Literal("approval"),
      toolName: Schema.String,
      input: JsonValue,
    }),
  }),
  /** The auto review or an every-call tool asks the user. */
  Schema.Struct({
    id: Schema.String,
    reason: Schema.Literal("approval_request"),
    message: Schema.String,
    responseSchema: JsonValue,
    metadata: Schema.Struct({ payload: ApprovalRequestPayload }),
  }),
]);
export type StoredInterruptPayload = typeof StoredInterruptPayload.Type;

/**
 * `chat_interrupts.response`: whether the user approved. Its own interrupt's `responseSchema` checks
 * it first.
 */
export const StoredInterruptResponse = Schema.Union([
  Schema.Struct({ approved: Schema.Literal(true) }),
  Schema.Struct({ approved: Schema.Literal(false) }),
]);
