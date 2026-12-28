import * as Num from "effect/Number";
import { Function as EffectFunction } from "effect";
import { isTruthy } from "../truthy.ts";
import { JsonValue } from "../json.ts";
import {
  Array as EffectArray,
  Clock,
  Context,
  Data,
  Duration,
  Equal,
  Equivalence,
  Fiber,
  HashMap,
  HashSet,
  Effect,
  Iterable,
  Layer,
  Match,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  Struct,
} from "effect";
import {
  type ChatMetadata,
  type ChatMetadataFailed,
  type SessionSummary,
  SummaryEnd,
} from "../chat-store/metadata.ts";
import { type OrchestratorNote, StoredMessage } from "../chat-store/schema.ts";
import { firstChange } from "../chat-store/thread-messages.ts";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { ignoreLogged } from "../runtime/logged-failures.ts";
import { toolParameters } from "../model/tool-schema.ts";
import { isDiscoveryCall } from "../tools/discovery.ts";
import type { RunTool } from "../tools/run-tool.ts";
import { RunStore } from "../loop/store.ts";
import type { ModelHandoffFailed } from "./model-handoff.ts";
import { isMcpToolName } from "../mcp/servers.ts";
import { textPreview } from "./text-outline.ts";
import {
  idleInputTokens,
  mcpPreviewCharacters,
  recentRawSteps,
  recentRawUserStatements,
  summaryCharacters,
  summaryFailureLimit,
  summaryInputCharacters,
  userMessageCharacters,
} from "./compaction-policy.ts";
import {
  compactionEvent,
  type CompactionReport,
  type CompactionStage,
  type CompactResult,
} from "./run-state.ts";
import { isEmptyUserText } from "../messages/empty-user.ts";
import type { NodeStoreFailed, RecordedUserMessage } from "../memory/nodes.ts";

/** A tool call as a message carries it. */
export interface ConversationToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

/** What compaction reads of a message. The app's stored messages have it. */
export interface ConversationMessage {
  readonly role: "user" | "assistant" | "tool";
  readonly id?: string | undefined;
  readonly content?:
    | string
    | null
    | ReadonlyArray<{ readonly type: string; readonly content?: string }>
    | undefined;
  readonly toolCalls?: ReadonlyArray<ConversationToolCall> | undefined;
  readonly toolCallId?: string | undefined;
  /**
   * What the model reasoned before it wrote an assistant message. Providers that keep reasoning
   * between runs (GLM on vLLM) are sent it with the message.
   */
  readonly thinking?: ReadonlyArray<{ readonly content: string }> | undefined;
  /** Present when the orchestrator sent the user message; it is no user statement and has no user node. */
  readonly orchestrator?: OrchestratorNote | undefined;
  /** Present on an assistant message whose run failed or was cancelled; no request sends it again. */
  readonly stopReason?: string | undefined;
}

/**
 * Whether a message starts a run: the user's, or the orchestrator's that starts one. Task
 * notifications the orchestrator added to the run in progress do not.
 */
export const startsRun = (message: ConversationMessage) =>
  message.role === "user" && message.orchestrator?.next !== "run";

/** A message compaction sends in place of others: a summary, a marker, a pointer or leads. */
export type CompactionMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly toolCalls?: Array<ConversationToolCall>;
    };

export const CompactionReason = Schema.TaggedUnion({
  MetadataFailed: {},
  RetrievalFailed: {},
  HistoryFailed: {},
  MemoryFailed: {},
});

export class CompactionFailed extends Schema.TaggedError<
  CompactionFailed,
  { readonly brand: unique symbol }
>()("CompactionFailed", {
  operation: Schema.Literals([
    "prepare-before",
    "read-state",
    "persist",
    "prepare-after",
    "history",
    "read-memory",
  ]),
  reason: CompactionReason,
  cause: Schema.Defect(),
}) {}

/**
 * Room a request leaves in the window when it is compacted: what t3code reserves for Claude Code's
 * own compaction, and at most a fifth of a small window. The answer, reasoning included, has to
 * fit in it.
 */
const compactionReserve = (contextWindow: number) =>
  Math.min(33_000, Math.floor(contextWindow / 5));

/** Estimated leave-out ceiling. */
export interface Budget {
  readonly leaveOutAt: number;
  /**
   * The most a request may hold in all, as the provider counts it. What the provider counted
   * beyond the messages lowers `leaveOutAt` to fit under it.
   */
  readonly inputCeiling: number;
}

/**
 * A conversation is compacted when it nearly fills its model's window, as t3code's other providers
 * are (docs/decisions.md, 2026-12-23).
 */
export const budgetFor = (contextWindow: number): Budget => {
  const compactAt = contextWindow - compactionReserve(contextWindow);
  return { leaveOutAt: compactAt, inputCeiling: compactAt };
};

/** `budget` for the first request after the provider let the latest one go ({@link idleInputTokens}). */
const idleBudget = (budget: Budget): Budget => ({
  leaveOutAt: Math.min(budget.leaveOutAt, idleInputTokens),
  inputCeiling: Math.min(budget.inputCeiling, idleInputTokens),
});

/**
 * `budget` once the provider counted `overhead` tokens beyond our estimate of the messages: the
 * system prompt, tool definitions and its own tokenizer. Messages are left out past the
 * room that leaves under the ceiling, when that is lower than `leaveOutAt`.
 */
const withOverhead = (budget: Budget, overhead: number): Budget => ({
  ...budget,
  leaveOutAt: Num.clamp(budget.leaveOutAt, {
    minimum: 1,
    maximum: Math.max(1, budget.inputCeiling - overhead),
  }),
});

/** The text of a message, without images or other parts. */
export const messageText = (message: ConversationMessage) =>
  isText(message.content)
    ? message.content
    : (message.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.content ?? ""] : []))
        .join("");
const isText = Schema.is(Schema.String);

/**
 * What an image is counted as, its size unread: the most a provider documents one costs, an
 * Anthropic high-resolution model's image at 2,576 pixels on the long edge.
 */
const imageTokens = 4_784;

const imagesIn = (message: ConversationMessage) =>
  isText(message.content)
    ? 0
    : EffectArray.countBy(message.content ?? [], (part) => part.type === "image");

/**
 * Tokens of a message, roughly: English and code take about four characters a token, Korean and
 * other scripts about one. The default estimate (characters / 4) would let Korean text grow far
 * past the budget before anything is compacted. Each image counts as {@link imageTokens}.
 *
 * Reasoning counts as text: a provider that keeps it between runs reads all of it. On a GLM
 * conversation it was 450,000 of a 597,000-token request, which the estimate did not see.
 */
export function estimateTokens(message: ConversationMessage): number {
  const calls = isTruthy(message.toolCalls?.length) ? JSON.stringify(message.toolCalls) : "";
  const thinking = (message.thinking ?? []).map(({ content }) => content).join("");
  return (
    estimateTextTokens(thinking + messageText(message) + calls) + imagesIn(message) * imageTokens
  );
}

const estimateTextTokens = (text: string) => {
  // Only the text outside ASCII is copied; counting it needs no array of its characters.
  const other = text.replace(/\p{ASCII}+/gu, "");
  // Each character outside ASCII is a token; a surrogate pair is one character.
  const pairs = other.match(/[\u{10000}-\u{10FFFF}]/gu)?.length ?? 0;
  return Math.ceil((text.length - other.length) / 4) + other.length - pairs;
};

export const estimateConversation = (messages: ReadonlyArray<ConversationMessage>) =>
  messages.reduce((sum, message) => sum + estimateTokens(message), 0);

const clearedPrefix = "[Tool output cleared.";

/**
 * What a cleared tool result says instead of its output, ending with where to read it again. A
 * long run sends one per call; at about 48 tokens each, 190 of them held 9,000 tokens of a 60,000
 * window, so it says no more than the tool and id that read it.
 */
const clearedNotice = (whereToRead: string) => `${clearedPrefix} ${whereToRead}]`;

/** What a cleared tool result of the conversation says: it is a memory node. */
export const clearedOutput = (nodeId: string) => clearedNotice(`Reread: read_evidence ${nodeId}`);

/** Tool results the model is sent in full. */
const wholeToolOutputs = (messages: ReadonlyArray<ConversationMessage>) =>
  EffectArray.countBy(
    messages,
    (message) => message.role === "tool" && !messageText(message).startsWith(clearedPrefix),
  );

/**
 * The messages with the output of tool calls the model has already answered from cleared, and the
 * reasoning of the assistant messages that answered run wrote. The
 * answered part ends at the latest assistant message that called no tools; what follows it (the
 * calls of the run in progress) stays whole, since the model is still working with it.
 *
 * `keepLatestAnswered` also keeps the run that answer belongs to whole: the next request is
 * usually about what that run just read, and re-reading it would cost a tool round trip. That
 * run is cleared once the following run has answered, so each tool result changes exactly once
 * and the request prefix before it stays cacheable. An explicit `/compact` clears everything
 * answered. Each cleared result says where it can be read again (`clearedAs`); one with nowhere
 * stays whole. Null when there is nothing to clear.
 */
function clearAnswered<M extends ConversationMessage>(
  messages: ReadonlyArray<M>,
  clearedAs: (toolCallId: string) => Option.Option<string>,
  keepLatestAnswered: boolean,
): ReadonlyArray<M> | null {
  const answered = messages.findLastIndex(
    (message) => message.role === "assistant" && (message.toolCalls ?? []).length === 0,
  );
  // Without an answer, nothing before it is cleared.
  const end = keepLatestAnswered
    ? messages.slice(0, answered + 1).findLastIndex(startsRun)
    : answered + 1;
  const next = messages.map((message, index) => {
    if (index >= end) return message;
    // The reasoning of an answered run is let go with its tool output: the model wrote its answer
    // from it, and a provider that keeps reasoning between runs would read all of it again.
    if (message.role === "assistant")
      return isTruthy(message.thinking?.length) ? { ...message, thinking: [] } : message;
    const content =
      message.role === "tool" && isTruthy(message.toolCallId)
        ? Option.getOrElse(clearedAs(message.toolCallId), () => message.content)
        : message.content;
    return content === message.content ? message : { ...message, content };
  });
  return changed(messages, next) ? next : null;
}

/** Whether a step of compaction replaced a message. */
const changed = (
  before: ReadonlyArray<ConversationMessage>,
  after: ReadonlyArray<ConversationMessage>,
) => after.length !== before.length || after.some((message, index) => message !== before[index]);

/** Where each user statement of a conversation is; the orchestrator's messages are none. */
export const userStatements = (messages: ReadonlyArray<ConversationMessage>) =>
  messages.flatMap((message, index) =>
    message.role === "user" && message.orchestrator === undefined ? [index] : [],
  );

/**
 * Whether a user message is the statement a node recorded. Memory keeps one without a pasted key,
 * so a node with a hidden secret matches whatever the message says.
 */
const sameStatementBody = (message: ConversationMessage | undefined, recorded: string | null) =>
  message?.role === "user" &&
  recorded !== null &&
  (messageText(message) === recorded || recorded.includes("[redacted:"));
const sameStatement: {
  (
    recorded: string | null,
  ): (message: ConversationMessage | undefined) => ReturnType<typeof sameStatementBody>;
} & typeof sameStatementBody = EffectFunction.dual(2, sameStatementBody);

/** Where `/compact` records how far it compacted a session's conversation. */
export const manualCompactionNamespace = "memory-agent/manual-compaction";

/**
 * After `/compact`: the answered tool output of the first `clearedThrough` messages, and the first
 * `summarizedStatements` user statements with what answered them (as their summaries), are never
 * sent as they were. The metadata stores that count under the key it had before it was renamed.
 */
const ManualCompaction = Schema.Struct({
  clearedThrough: Schema.Finite,
  summarizedStatements: Schema.Finite.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(0))),
}).pipe(Schema.encodeKeys({ summarizedStatements: "summarizedTurns" }));
export type ManualCompaction = typeof ManualCompaction.Type;
const decodeManualCompaction = Schema.decodeUnknownOption(ManualCompaction);
const encodeManualCompaction = Schema.encodeEffect(ManualCompaction);
const noManualCompaction: ManualCompaction = { clearedThrough: 0, summarizedStatements: 0 };

/** What is stored about compacting one session. */
export interface CompactionState {
  readonly manual: ManualCompaction;
  readonly summary: Option.Option<SessionSummary>;
}

const metadataFailed =
  (operation: CompactionFailed["operation"]) =>
  ({ cause }: ChatMetadataFailed) =>
    CompactionFailed.make({
      operation,
      reason: CompactionReason.cases.MetadataFailed.make({}),
      cause,
    });

export const compactionStateEffect = Effect.fnUntraced(function* (options: {
  readonly metadata: ChatMetadata;
  readonly threadId: string;
}) {
  const { metadata, threadId } = options;
  const [manual, summary] = yield* Effect.all(
    [metadata.get(manualCompactionNamespace, threadId), metadata.summary(threadId)],
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError(metadataFailed("read-state")));
  return {
    manual: Option.getOrElse(decodeManualCompaction(manual), () => noManualCompaction),
    summary,
  };
});

/** How the session's memory, or another place a history is kept, answers what compaction asks. */
export interface CompactionSources {
  /**
   * The id each of these tool calls' output is recorded under, for those that have one: the first
   * tool_result node in memory.
   */
  readonly toolResultIds: (
    toolCallIds: readonly string[],
  ) => Effect.Effect<HashMap.HashMap<string, string>, NodeStoreFailed | { readonly _tag: string }>;
  /** The recorded text of each of these nodes that exists. */
  readonly nodeTexts: (
    ids: readonly string[],
  ) => Effect.Effect<HashMap.HashMap<string, string>, NodeStoreFailed>;
  /**
   * Bounded, variable-tail leads for content this request left out. It fails closed: when
   * retrieval is unavailable it gives none, and compaction still sends the request.
   */
  readonly retrievalAppendix?: (
    sent: ReadonlyArray<ConversationMessage>,
  ) => Effect.Effect<CompactionMessage | null>;
  /**
   * The user's messages as memory recorded them, oldest first. Where a request leaves out earlier
   * messages, the user's words in them that still hold are sent in their place; without them, only
   * the pointer is.
   */
  readonly userMessages?: Effect.Effect<ReadonlyArray<RecordedUserMessage>, NodeStoreFailed>;
  /** The session's progress memo, unless it has none or `sent` shows it as it stands. */
  readonly memoNote?: (
    sent: ReadonlyArray<ConversationMessage>,
  ) => Effect.Effect<Option.Option<CompactionMessage>, { readonly _tag: string }>;
}

/** Sources answered from lookups already in memory, as evaluations and fixtures have them. */
export const lookupSources = (lookups: {
  readonly toolResultId: (toolCallId: string) => string | null;
  readonly nodeText: (id: string) => string | null;
}) => {
  const found = (ids: readonly string[], lookup: (id: string) => string | null) =>
    Effect.succeed(
      HashMap.fromIterable(
        ids.flatMap((id) =>
          Option.match(Option.fromNullishOr(lookup(id)), {
            onNone: () => [],
            onSome: (value) => [[id, value] as const],
          }),
        ),
      ),
    );
  // They never fail, so a model handoff's lookup takes them as well.
  return {
    toolResultIds: (ids: readonly string[]) => found(ids, lookups.toolResultId),
    nodeTexts: (ids: readonly string[]) => found(ids, lookups.nodeText),
  } satisfies CompactionSources;
};

/** The tool calls these messages answer. */
export const answeredToolCalls = (messages: ReadonlyArray<ConversationMessage>) =>
  EffectArray.dedupe(
    messages.flatMap((message) =>
      message.role === "tool" && isTruthy(message.toolCallId) ? [message.toolCallId] : [],
    ),
  );

const memoryReadFailed = (cause: { readonly _tag: string }) =>
  CompactionFailed.make({
    operation: "read-memory",
    reason: CompactionReason.cases.MemoryFailed.make({}),
    cause,
  });

/** The user node a summary that ends at a user statement names, to tell whether it still is it. */
const statementNodeOf = (summary: Option.Option<SessionSummary>) =>
  Option.flatMap(summary, ({ end }) =>
    SummaryEnd.match(end, {
      Statement: ({ nodeId }) => Option.some(nodeId),
      Step: () => Option.none(),
    }),
  );

/**
 * What memory recorded for these messages and the session's summary, read once so compaction can
 * decide synchronously.
 */
const memoryLookups = Effect.fnUntraced(function* (
  sources: CompactionSources,
  messages: ReadonlyArray<ConversationMessage>,
  summary: Option.Option<SessionSummary>,
) {
  const [results, texts] = yield* Effect.all(
    [
      sources.toolResultIds(answeredToolCalls(messages)),
      sources.nodeTexts(Option.toArray(statementNodeOf(summary))),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(memoryReadFailed));
  return {
    toolResultId: (toolCallId: string) => Option.getOrNull(HashMap.get(results, toolCallId)),
    nodeText: (id: string) => Option.getOrNull(HashMap.get(texts, id)),
  };
});

/** Where dropped messages went, for the model: they are in memory, not gone. */
const droppedMarker = (count: number) =>
  `[${count} earlier messages of this conversation were left out to save context. They are kept in memory: use find_memory, read_evidence and trace_evidence to recall them.]`;

const shortenBody = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… (${text.length - limit} more characters)` : text;
/** `text` cut to `limit` characters, saying how many were left out. */
const shorten: {
  (limit: number): (text: string) => string;
} & typeof shortenBody = EffectFunction.dual(2, shortenBody);

const recordedStatementsBody = (
  messages: ReadonlyArray<ConversationMessage>,
  recorded: ReadonlyArray<RecordedUserMessage>,
): ReadonlyArray<Option.Option<RecordedUserMessage>> =>
  EffectArray.mapAccum(
    userStatements(messages),
    0,
    (from, at): readonly [number, Option.Option<RecordedUserMessage>] =>
      Option.match(
        EffectArray.findFirstIndex(recorded.slice(from), (message) =>
          sameStatement(messages[at], message.text),
        ),
        {
          onNone: () => [from, Option.none()],
          onSome: (offset) => [from + offset + 1, EffectArray.get(recorded, from + offset)],
        },
      ),
  )[1];
/**
 * The node memory recorded for each user statement of `messages`, oldest first: none for one it did
 * not record, or one of a branch the user went back from. Memory records the statements in order.
 */
export const recordedStatements: {
  (
    recorded: ReadonlyArray<RecordedUserMessage>,
  ): (
    messages: ReadonlyArray<ConversationMessage>,
  ) => ReadonlyArray<Option.Option<RecordedUserMessage>>;
} & typeof recordedStatementsBody = EffectFunction.dual(2, recordedStatementsBody);

/**
 * The words of the user in these statements that no later message of theirs corrected or retracted, as
 * memory recorded them, none when there are none. Unlike a summary they are what the user decided.
 * Oldest first; when they do not all fit in the room of the session's summary, the latest are
 * kept. Each names its node, which read_evidence shows in full.
 */
const stillSaid = (
  statements: ReadonlyArray<Option.Option<RecordedUserMessage>>,
): Option.Option<string> => {
  const lines = EffectArray.getSomes(statements)
    .filter((message) => !message.changedLater)
    .map((message) => `- (node ${message.id}) ${shorten(message.text, userMessageCharacters)}`);
  const latest = EffectArray.takeWhile(
    EffectArray.scan(EffectArray.reverse(lines), 0, (length, line) => length + line.length).slice(
      1,
    ),
    (length) => length <= summaryCharacters,
  ).length;
  const listed = lines.slice(lines.length - latest);
  const unlisted = lines.length - listed.length;
  return EffectArray.match(listed, {
    onEmpty: () => Option.none(),
    onNonEmpty: (kept) =>
      Option.some(
        [
          "What the user said in what was left out, oldest first, leaving out what a later message of theirs corrected or retracted. These are the user's own words, not a summary; read_evidence shows a node in full:",
          ...(unlisted > 0
            ? [`(${unlisted} earlier messages of the user are not listed: find_memory finds them.)`]
            : []),
          ...kept,
        ].join("\n"),
      ),
  });
};

/**
 * What compaction puts in place of what it leaves out, saying where to read it again: a session's
 * tool outputs and messages are memory nodes. A tool output is named by the id
 * `CompactionSources.toolResultIds` gave it, null while it is not recorded yet. Such an output is
 * never left out, as nothing could read it again, and no pointer promises an id not recorded.
 */
const memoryPointers = {
  /** A cleared tool output; none keeps it whole. */
  cleared: (nodeId: string | null) =>
    Option.map(Option.liftPredicate(nodeId, isTruthy), clearedOutput),
  /** Where a previewed output's header says its full result is; none sends the output whole. */
  fullResult: (nodeId: string | null) =>
    Option.map(
      Option.liftPredicate(nodeId, isTruthy),
      (id) => `read_tool_result ID ${id}, page by offset or search it`,
    ),
};

/** The pointers by tool call, once the ids are read. */
interface Recall {
  readonly cleared: (toolCallId: string) => Option.Option<string>;
  readonly fullResult: (toolCallId: string) => Option.Option<string>;
}

const recallOf = (toolResultId: (toolCallId: string) => string | null): Recall => ({
  cleared: (toolCallId) => memoryPointers.cleared(toolResultId(toolCallId)),
  fullResult: (toolCallId) => memoryPointers.fullResult(toolResultId(toolCallId)),
});

const decodeToolArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Partial historical calls cannot be replayed; keep the stored transcript intact. Empty arguments
 * are a call without parameters (Anthropic streams none for `{}`), as `history.ts` replays them.
 */
export function replayableToolHistory<M extends ConversationMessage>(
  messages: ReadonlyArray<M>,
): ReadonlyArray<M> {
  const replayable = messages.map((message) => {
    const toolCalls = (message.toolCalls ?? []).filter(
      (call) =>
        call.function.arguments.trim() === "" ||
        Option.isSome(decodeToolArguments(call.function.arguments)),
    );
    return toolCalls.length === (message.toolCalls ?? []).length
      ? message
      : { ...message, toolCalls };
  });
  // A result cannot be sent without its replayable matching call.
  const callIds = HashSet.fromIterable(
    replayable.flatMap((message) => (message.toolCalls ?? []).map((call) => call.id)),
  );
  return replayable.filter(
    (message) =>
      message.role !== "tool" ||
      message.toolCallId === undefined ||
      HashSet.has(callIds, message.toolCallId),
  );
}

/** What a request sends so far, and the strongest operation that made it so. */
interface Sending<M> {
  readonly sent: ReadonlyArray<M | CompactionMessage>;
  readonly stage: CompactionStage;
}

export interface Compacted<M> {
  readonly messages: ReadonlyArray<M | CompactionMessage>;
  /** The strongest operation applied while preparing this request. */
  readonly stage: CompactionStage;
  /** The user statements the session's summary covers. */
  readonly summarizedStatements: number;
}

/**
 * Results that cannot be replayed are dropped anyway; measured with them, a request whose history
 * holds large unreplayable output would leave out messages it has room for.
 */
const paired = <M extends ConversationMessage>(sending: Sending<M>): Sending<M> => {
  const sent = replayableToolHistory(sending.sent);
  return changed(sending.sent, sent)
    ? { sent, stage: sending.stage === "none" ? "clear-answered" : sending.stage }
    : sending;
};

/**
 * Where the run in progress starts: the latest message that started a run, or past the end when
 * there is none.
 */
const runStart = (messages: ReadonlyArray<ConversationMessage>) =>
  Option.getOrElse(EffectArray.findLastIndex(messages, startsRun), () => messages.length);

/** Where the latest step starts. Its results are what the model asked for to go on. */
const latestStep = (messages: ReadonlyArray<ConversationMessage>) =>
  Option.getOrElse(
    EffectArray.findLastIndex(messages, (message) => message.role === "assistant"),
    () => 0,
  );

/**
 * Where the latest {@link recentRawSteps} steps of the run in progress start, the end when it has
 * none yet. They are never left out: leaving out the run's latest steps cost the model what it had
 * just read; it read them again, which pushed them out again, and a run went on for an hour without
 * getting anywhere (decisions.md, 2026-11-04).
 */
const recentStepsStart = (messages: ReadonlyArray<ConversationMessage>) => {
  const start = runStart(messages);
  const steps = messages.flatMap((message, index) =>
    index > start && message.role === "assistant" ? [index] : [],
  );
  return steps.at(-Math.min(recentRawSteps, steps.length)) ?? messages.length;
};

/**
 * Where the orchestrator's messages the model has not answered are: those after its latest answer
 * that did not fail. Until the model answers, the request is the only place it reads them.
 */
const unanswered = (messages: ReadonlyArray<ConversationMessage>) => {
  const lastAnswer = Option.getOrElse(
    EffectArray.findLastIndex(
      messages,
      (message) => message.role === "assistant" && message.stopReason === undefined,
    ),
    () => -1,
  );
  return messages.flatMap((message, index) =>
    index > lastAnswer && message.role === "user" && message.orchestrator !== undefined
      ? [index]
      : [],
  );
};

/**
 * Messages sent as they are wherever the conversation is cut: the one that started the run in
 * progress, the latest user statements, and the orchestrator's messages the model has not answered.
 */
const alwaysSent = (messages: ReadonlyArray<ConversationMessage>) =>
  HashSet.union(
    HashSet.add(
      HashSet.fromIterable(userStatements(messages).slice(-recentRawUserStatements)),
      runStart(messages),
    ),
    HashSet.fromIterable(unanswered(messages)),
  );

/** What giving a message way does: a tool output becomes its pointer, a step's reasoning goes. */
type Clearing = Data.TaggedEnum<{
  Output: { readonly pointer: string };
  Reasoning: {};
}>;
const Clearing = Data.taggedEnum<Clearing>();

/** A message that giving way makes smaller, and by how many tokens. */
interface Clearable {
  readonly index: number;
  readonly clearing: Clearing;
  readonly saved: number;
}

/**
 * The messages of `messages` from `from` up to `to` that giving way makes smaller, oldest first:
 * tool outputs their pointer replaces, and the reasoning of the steps that called them. In the
 * conversation the pointer is the one clearing the answered output makes after the run, and the
 * reasoning goes then too, so each message still changes only once and the request prefix before
 * it stays cacheable.
 */
const clearable = (
  messages: ReadonlyArray<ConversationMessage>,
  recall: Recall,
  [from, to]: readonly [number, number],
): ReadonlyArray<Clearable> =>
  EffectArray.getSomes(
    messages.map((message, index) =>
      Option.gen(function* () {
        yield* Option.liftPredicate(index, (at) => at >= from && at < to);
        const clearing = yield* Match.value(message).pipe(
          Match.when({ role: "tool" }, ({ toolCallId }) =>
            Option.map(
              Option.flatMap(Option.liftPredicate(toolCallId, isTruthy), recall.cleared),
              (pointer) => Clearing.Output({ pointer }),
            ),
          ),
          Match.when({ role: "assistant" }, ({ thinking }) =>
            Option.as(Option.liftPredicate(thinking?.length, isTruthy), Clearing.Reasoning()),
          ),
          Match.orElse(() => Option.none<Clearing>()),
        );
        const saved = estimateTokens(message) - estimateTokens(cleared(message, clearing));
        return yield* Option.liftPredicate({ index, clearing, saved }, (it) => it.saved > 0);
      }),
    ),
  );

/** `message` given way as `clearing` says. */
const cleared = <M extends ConversationMessage | CompactionMessage>(
  message: M,
  clearing: Clearing,
): M => ({
  ...message,
  ...Clearing.$match(clearing, {
    Output: ({ pointer }) => ({ content: pointer }),
    Reasoning: () => ({ thinking: [] }),
  }),
});

/** `messages` with each of `given` given way. */
const clearedAll = <M extends ConversationMessage>(
  messages: ReadonlyArray<M | CompactionMessage>,
  given: ReadonlyArray<Clearable>,
) => {
  const clearings = HashMap.fromIterable(
    Iterable.map(given, (output) => [output.index, output.clearing] as const),
  );
  return messages.map((message, index) =>
    Option.match(HashMap.get(clearings, index), {
      onNone: () => message,
      onSome: (clearing) => cleared(message, clearing),
    }),
  );
};

/** `messages` with the oldest of `outputs` given way until they save `over`. */
const clearedOldest = <M extends ConversationMessage>(
  messages: ReadonlyArray<M | CompactionMessage>,
  outputs: ReadonlyArray<Clearable>,
  over: number,
) =>
  clearedAll(
    messages,
    EffectArray.take(
      outputs,
      EffectArray.takeWhile(
        EffectArray.scan(outputs, 0, (freed, output) => freed + output.saved),
        (freed) => freed < over,
      ).length,
    ),
  );

/** The most a compacted request keeps of the conversation, whatever the window. */
const keptAtMost = 64_000;

/** What a request past `leaveOutAt` is brought down to. */
const keptOf = (leaveOutAt: number) => Math.min(Math.floor(leaveOutAt / 2), keptAtMost);

/** What a summary is asked to write: the summary so far and the messages that came after it. */
export interface SummaryRequest {
  readonly previous: Option.Option<string>;
  readonly messages: ReadonlyArray<ConversationMessage>;
  /** Where each tool call's output can be read again, by call id. */
  readonly rereads: HashMap.HashMap<string, string>;
}

/** The summary of the summary so far and the messages after it; none when it could not be made. */
export type Summarize = (request: SummaryRequest) => Effect.Effect<Option.Option<string>>;

/** How much of each part of a message the summarizer reads, in characters. */
const summaryReading = { text: 1_000, call: 400, result: 1_500 } as const;

const summaryLines = {
  user: (message: ConversationMessage) =>
    `[user]\n${shorten(messageText(message), userMessageCharacters)}`,
  assistant: (message: ConversationMessage) =>
    [
      "[assistant]",
      shorten(messageText(message), summaryReading.text),
      ...(message.toolCalls ?? []).map(
        (call) =>
          `[call ${call.function.name} ${call.id}] ${shorten(call.function.arguments, summaryReading.call)}`,
      ),
    ]
      .filter((line) => line.length > 0)
      .join("\n"),
  tool: (message: ConversationMessage, rereads: HashMap.HashMap<string, string>) =>
    `[result ${message.toolCallId ?? ""}; reread: ${Option.getOrElse(HashMap.get(rereads, message.toolCallId ?? ""), () => "none")}]\n${shorten(messageText(message), summaryReading.result)}`,
} satisfies Record<
  ConversationMessage["role"],
  (message: ConversationMessage, rereads: HashMap.HashMap<string, string>) => string
>;

/** The messages as the summarizer reads them, each tool output with where to read it again. */
export const summaryInput = (request: Omit<SummaryRequest, "previous">) =>
  request.messages
    .map((message) => summaryLines[message.role](message, request.rereads))
    .join("\n\n");

/** Writes the session's summary and keeps it. */
export interface SummaryWriter {
  readonly summarize: Summarize;
  /** Keeps `next` in place of `from`, unless another summary was kept meanwhile; whether it did. */
  readonly replace: (
    from: Option.Option<SessionSummary>,
    next: SessionSummary,
  ) => Effect.Effect<boolean, CompactionFailed>;
}

/** The writer of a session whose summary is kept in `metadata` under `threadId`. */
export const summaryWriter = (options: {
  readonly metadata: ChatMetadata;
  readonly threadId: string;
  readonly summarize: Summarize;
}): SummaryWriter => ({
  summarize: options.summarize,
  replace: (from, next) =>
    Effect.mapError(
      options.metadata.replaceSummary(options.threadId, from, next),
      metadataFailed("persist"),
    ),
});

/** How far a summary was written, and what is stored for the next part to replace. */
interface Written {
  readonly written: Cut;
  readonly stored: Option.Option<SessionSummary>;
  readonly stopped: boolean;
}

const firstCallOf = (message: ConversationMessage | undefined) =>
  message?.role === "assistant"
    ? Option.fromNullishOr(message.toolCalls?.[0]?.id)
    : Option.none<string>();

/**
 * Where in `messages` the summary ends, when they are the conversation it summarized. A model
 * handoff left out `statementOffset` user statements before them.
 */
const placedEnd = (
  messages: ReadonlyArray<ConversationMessage>,
  end: SummaryEnd,
  nodeText: (id: string) => string | null,
  statementOffset: number,
): Option.Option<number> =>
  SummaryEnd.match(end, {
    Statement: ({ statement, nodeId }) =>
      Option.filter(EffectArray.get(userStatements(messages), statement - statementOffset), (at) =>
        sameStatement(messages[at], nodeText(nodeId)),
      ),
    Step: ({ callId }) =>
      EffectArray.findFirstIndex(messages, (message) =>
        Option.exists(firstCallOf(message), (id) => id === callId),
      ),
  });

/**
 * The end a summary of what comes before `index` would have, if one can end there: at a step's
 * first call, or at a user statement memory recorded.
 */
const endAt = (
  messages: ReadonlyArray<ConversationMessage>,
  statementRecords: ReadonlyArray<Option.Option<RecordedUserMessage>>,
  statementOffset: number,
  index: number,
): Option.Option<SummaryEnd> =>
  Option.orElse(
    Option.map(firstCallOf(messages[index]), (callId) => SummaryEnd.cases.Step.make({ callId })),
    () =>
      Option.flatMap(
        EffectArray.findFirstIndex(userStatements(messages), (at) => at === index),
        (statement) =>
          Option.map(Option.flatten(EffectArray.get(statementRecords, statement)), ({ id }) =>
            SummaryEnd.cases.Statement.make({ statement: statement + statementOffset, nodeId: id }),
          ),
      ),
  );

/**
 * Where the first step from `from` whose output is not recorded yet starts, the end when there is
 * none. Nothing could read such an output again, so it is not left out until it is recorded. What a
 * discovery call found is never recorded, and the run keeps it for itself.
 */
const firstUnrecorded = (
  messages: ReadonlyArray<ConversationMessage>,
  from: number,
  toolResultId: (toolCallId: string) => string | null,
) =>
  Option.getOrElse(
    EffectArray.findFirstIndex(
      messages,
      (message, index) =>
        index >= from &&
        message.role === "assistant" &&
        (message.toolCalls ?? []).some(
          (call) => !isDiscoveryCall(call.function.name) && toolResultId(call.id) === null,
        ),
    ),
    () => messages.length,
  );

/** Tool outputs a left-out note lists; the rest are found with find_memory. */
const leftOutOutputs = 20;

/**
 * What stands in for messages left out with no summary of them: how many, and where the latest of
 * their tool outputs are read again.
 */
const leftOutNote = (
  left: ReadonlyArray<ConversationMessage>,
  toolResultId: (toolCallId: string) => string | null,
) => {
  const outputs = left.flatMap((message) =>
    (message.toolCalls ?? []).flatMap((call) =>
      Option.toArray(
        Option.map(
          Option.fromNullishOr(toolResultId(call.id)),
          (nodeId) => `- ${call.function.name}: read_evidence ${nodeId}`,
        ),
      ),
    ),
  );
  const listed = outputs.slice(-leftOutOutputs);
  return [
    droppedMarker(left.length),
    ...(listed.length > 0
      ? [
          `Their tool outputs, latest last${outputs.length > listed.length ? `, ${outputs.length - listed.length} earlier ones not listed` : ""}:`,
          ...listed,
        ]
      : []),
  ].join("\n");
};

const summaryMessage = (text: string): CompactionMessage => ({
  role: "assistant",
  content: `[Summary of the earlier conversation, written afterwards. What it covers was left out to save context and is kept in memory; the user messages sent after it may be older than some of what it covers. This summary is a lead, not evidence: reread an output it cites before relying on it. Only the user's own words are decisions.]\n\n${text}`,
});

/**
 * How a request cuts the conversation: the summary covers the messages before `summarized`, those
 * from there to `cut` are left out behind a note, and from `cut` on they are sent. Before `cut`,
 * the messages always sent are sent too.
 */
interface Cut {
  readonly summary: Option.Option<SessionSummary>;
  readonly summarized: number;
  readonly cut: number;
}

/** What compaction reads of a conversation before it decides what to send. */
const prepare = Effect.fnUntraced(function* <M extends ConversationMessage>(options: {
  readonly messages: ReadonlyArray<M>;
  readonly state: CompactionState;
  readonly sources: CompactionSources;
  readonly statementOffset: number;
}) {
  const { state, sources, statementOffset } = options;
  // A record for a longer conversation was made for another one.
  const manual =
    state.manual.clearedThrough <= options.messages.length ? state.manual : noManualCompaction;
  // Calls that cannot be replayed are left out of what is sent anyway, and so of what is measured.
  const messages = replayableToolHistory(options.messages);
  const clearedThrough = replayableToolHistory(
    options.messages.slice(0, manual.clearedThrough),
  ).length;
  const { toolResultId, nodeText } = yield* memoryLookups(sources, messages, state.summary);
  const recorded = yield* Effect.mapError(
    sources.userMessages ?? Effect.succeed(EffectArray.empty<RecordedUserMessage>()),
    memoryReadFailed,
  );
  const statementIndexes = userStatements(messages);
  const statementRecords = recordedStatements(messages, recorded);
  const recall = recallOf(toolResultId);
  const kept = alwaysSent(messages);

  const clearedByHand = clearAnswered(messages.slice(0, clearedThrough), recall.cleared, false);
  const byHand =
    clearedByHand === null ? messages : [...clearedByHand, ...messages.slice(clearedThrough)];
  // An answered run's tool payload is cleared once the run after it has answered too. This
  // transition happens once; clearAnswered leaves pointers unchanged and never touches the run
  // still in progress.
  const cleared = clearAnswered(byHand, recall.cleared, true);
  const placed = Option.flatMap(state.summary, (summary) =>
    Option.map(placedEnd(messages, summary.end, nodeText, statementOffset), (at): Cut => ({
      summary: Option.some(summary),
      summarized: at,
      cut: at,
    })),
  );

  /** The user statements before `cut` that are not sent. */
  const leftOutStatements = (cut: number) =>
    statementRecords.filter((_, statement) => {
      const at = statementIndexes[statement] ?? messages.length;
      return at < cut && !HashSet.has(kept, at);
    });

  /** Whether cutting from `from` to `to` leaves out a message that is not always sent. */
  const leavesOut = (from: number, to: number) =>
    messages.slice(from, to).some((_, offset) => !HashSet.has(kept, from + offset));

  /** What is sent of `outgoing`, the messages as cleared so far, cut as `at` says. */
  const sending = (outgoing: ReadonlyArray<M | CompactionMessage>, at: Cut) => {
    const left = messages
      .slice(at.summarized, at.cut)
      .filter((_, index) => !HashSet.has(kept, at.summarized + index));
    const notes = [
      ...(left.length > 0 ? [leftOutNote(left, toolResultId)] : []),
      ...Option.toArray(stillSaid(leftOutStatements(at.cut))),
    ];
    return [
      ...Option.toArray(Option.map(at.summary, ({ text }) => summaryMessage(text))),
      ...(notes.length > 0 ? [{ role: "user" as const, content: notes.join("\n\n") }] : []),
      ...outgoing.slice(0, at.cut).filter((_, index) => HashSet.has(kept, index)),
      ...outgoing.slice(at.cut),
    ];
  };

  return {
    messages,
    current: cleared ?? byHand,
    answered: clearedByHand !== null || cleared !== null || changed(options.messages, messages),
    stored: state.summary,
    start: Option.getOrElse(placed, (): Cut => ({ summary: Option.none(), summarized: 0, cut: 0 })),
    placed: Option.isSome(placed),
    statementIndexes,
    recall,
    toolResultId,
    endAt: (index: number) => endAt(messages, statementRecords, statementOffset, index),
    leavesOut,
    sending,
  };
});

/**
 * Writes the summary on from where `from` ends through `to`, a part at a time, each part at most
 * {@link summaryInputCharacters} as the summarizer reads it, and keeps each as it is written. It
 * stops at one that could not be written or kept. `to` is where a summary can end. Where the summary then ends, and the summary.
 */
const summarizedThrough = Effect.fnUntraced(function* (input: {
  readonly messages: ReadonlyArray<ConversationMessage>;
  /** The summary as stored, which the first part replaces. */
  readonly stored: Option.Option<SessionSummary>;
  readonly from: Cut;
  readonly to: number;
  readonly endAt: (index: number) => Option.Option<SummaryEnd>;
  readonly toolResultId: (toolCallId: string) => string | null;
  readonly writer: SummaryWriter;
}) {
  const { messages, from, to, writer } = input;
  const rereads = HashMap.fromIterable(
    Iterable.flatMap(answeredToolCalls(messages.slice(from.summarized, to)), (id) =>
      Option.toArray(
        Option.map(
          Option.fromNullishOr(input.toolResultId(id)),
          (nodeId): readonly [string, string] => [id, `read_evidence ${nodeId}`],
        ),
      ),
    ),
  );
  // Pieces run from one place a summary can end to the next; a part holds whole pieces.
  const bounds = [
    from.summarized,
    ...messages
      .slice(from.summarized + 1, to)
      .flatMap((_, offset) =>
        Option.isSome(input.endAt(from.summarized + 1 + offset))
          ? [from.summarized + 1 + offset]
          : [],
      ),
    to,
  ];
  const [, partEnds] = EffectArray.mapAccum(
    EffectArray.zip(bounds.slice(0, -1), bounds.slice(1)),
    0,
    (read, [start, end]): readonly [number, Option.Option<number>] => {
      const piece = summaryInput({ messages: messages.slice(start, end), rereads }).length;
      return read > 0 && read + piece > summaryInputCharacters
        ? [piece, Option.some(start)]
        : [read + piece, Option.none()];
    },
  );
  const ends = [...EffectArray.getSomes(partEnds), to];
  const parts = EffectArray.zip([from.summarized, ...ends], ends);
  const initial: Written = { written: from, stored: input.stored, stopped: false };
  return yield* Effect.reduce(
    parts,
    () => initial,
    (done, [start, end]): Effect.Effect<Written, CompactionFailed> =>
      done.stopped
        ? Effect.succeed(done)
        : Effect.gen(function* () {
            const text = yield* writer.summarize({
              previous: Option.map(done.written.summary, ({ text }) => text),
              messages: messages.slice(start, end),
              rereads,
            });
            const next = Option.flatMap(text, (summary) =>
              Option.map(input.endAt(end), (summaryEnd): SessionSummary => ({
                text: summary,
                end: summaryEnd,
              })),
            );
            const kept = yield* Option.match(next, {
              onNone: () => Effect.succeed(false),
              onSome: (summary) => writer.replace(done.stored, summary),
            });
            const written: Written = kept
              ? {
                  written: { summary: next, summarized: end, cut: Math.max(end, done.written.cut) },
                  stored: next,
                  stopped: false,
                }
              : { ...done, stopped: true };
            return written;
          }),
  ).pipe(Effect.map(({ written }) => written));
});

/**
 * Do not perturb an intact prefix with retrieval. Once this request did omit original content, an
 * optional appendix belongs at its variable tail, immediately before the message that started the
 * run in progress, so providers that require user-last requests still accept it.
 */
const withAppendix = <M extends ConversationMessage>(
  sources: CompactionSources,
  sending: Sending<M>,
): Effect.Effect<Sending<M>> =>
  Option.match(
    Option.filter(Option.fromNullishOr(sources.retrievalAppendix), () => sending.stage !== "none"),
    {
      onNone: () => Effect.succeed(sending),
      onSome: (retrieve) =>
        Effect.map(retrieve(sending.sent), (appendix) => {
          const lastUser = sending.sent.findLastIndex(startsRun);
          return appendix === null
            ? sending
            : {
                ...sending,
                sent:
                  lastUser < 0
                    ? [...sending.sent, appendix]
                    : [
                        ...sending.sent.slice(0, lastUser),
                        appendix,
                        ...sending.sent.slice(lastUser),
                      ],
              };
        }),
    },
  );

/**
 * The conversation as the model is sent it. Answered tool outputs become pointers after a run, and
 * the session's summary stands in for what it covers, whatever the size. Past `leaveOutAt` it is
 * brought down to the latest half, by one rule whatever the run boundary: the reasoning before the
 * run's latest steps goes, and their tool outputs give way to their pointers, oldest first; then the oldest messages
 * are left out, except the one that started the run in progress, the latest user statements, the
 * orchestrator's messages the model has not answered and the run's latest steps; then the latest
 * steps' outputs give way, all but the last step's. What is
 * left out is summarized into the session's summary as it goes (`writer`), and a note stands in for
 * what could not be: how many messages, and where their tool outputs are read again. The user's
 * words in what is left out are sent as memory recorded them. An output not recorded yet is never
 * left out. The saved conversation is never changed.
 */
export const compactEffect = Effect.fnUntraced(function* <M extends ConversationMessage>(options: {
  readonly messages: ReadonlyArray<M>;
  readonly state: CompactionState;
  readonly sources: CompactionSources;
  readonly budget: Budget;
  /**
   * The request is made again because it would pass `leaveOutAt`. It comes down to the latest half
   * however much the summary took off: just under `leaveOutAt`, it would pass again a few steps
   * later and be written to the provider's cache again.
   */
  readonly overBudget?: boolean;
  /**
   * The run summarized earlier messages as it went. A request over budget that the summary brings
   * halfway from `leaveOutAt` to the latest half is sent so, without waiting for another summary.
   */
  readonly prepared?: boolean;
  /** User statements a model handoff left out before `messages`. */
  readonly statementOffset?: number;
  /**
   * Summarizes what the request leaves out before it is sent; without it, a note stands in for
   * it.
   */
  readonly writer?: SummaryWriter | undefined;
}): Effect.fn.Return<Compacted<M>, CompactionFailed> {
  const { sources, budget, overBudget = false, prepared = false } = options;
  const at = yield* prepare({
    messages: options.messages,
    state: options.state,
    sources,
    statementOffset: options.statementOffset ?? 0,
  });
  const { messages, current, start, sending, recall } = at;
  const keep = keptOf(budget.leaveOutAt);
  const over = (sent: ReadonlyArray<ConversationMessage>) => estimateConversation(sent) - keep;
  const recent = recentStepsStart(messages);
  const latest = latestStep(messages);
  const first = sending(current, start);
  const enough = prepared ? (keep + budget.leaveOutAt) / 2 : keep;

  const brought = yield* Effect.gen(function* () {
    // The reasoning before the run's latest steps goes all at once. The provider writes its cache
    // again from the oldest message that gives way anyway, and without it what is kept lasts longer
    // before the request is made again.
    const earlier = [start.cut, Math.min(recent, latest)] as const;
    const reasoned = clearedAll(
      current,
      clearable(current, recall, earlier).filter(({ clearing }) =>
        Clearing.$is("Reasoning")(clearing),
      ),
    );
    // Then the outputs before the run's latest steps give way.
    const outputs = clearedOldest(
      reasoned,
      clearable(reasoned, recall, earlier),
      over(sending(reasoned, start)),
    );
    if (over(sending(outputs, start)) <= 0) return { outgoing: outputs, cut: start };
    // Then the oldest messages, as far as the latest that fit in what is kept. A cut never comes
    // between a call and its result.
    const bound = Math.min(recent, firstUnrecorded(messages, start.cut, at.toolResultId));
    const after = (from: number, to: number, keep: (index: number) => boolean) =>
      messages.slice(from + 1, to + 1).flatMap((_, offset) => {
        const index = from + 1 + offset;
        return keep(index) ? [index] : [];
      });
    const cuts = after(
      start.cut,
      bound,
      (index) => messages[index]?.role !== "tool" && at.leavesOut(start.cut, index),
    );
    const target = Option.orElse(
      EffectArray.findFirst(cuts, (cut) => over(sending(outputs, { ...start, cut })) <= 0),
      () => EffectArray.last(cuts),
    );
    const cut = yield* Option.match(target, {
      onNone: () => Effect.succeed(start),
      onSome: (to) =>
        Option.match(
          Option.all({
            writer: Option.fromNullishOr(options.writer),
            // The summary ends where one can, at or before the cut; a note stands in for the rest.
            end: EffectArray.last(
              after(
                start.summarized,
                to,
                (index) => Option.isSome(at.endAt(index)) && at.leavesOut(start.summarized, index),
              ),
            ),
          }),
          {
            onNone: () => Effect.succeed({ ...start, cut: to }),
            onSome: ({ writer, end }) =>
              Effect.map(
                summarizedThrough({
                  messages,
                  stored: at.stored,
                  from: start,
                  to: end,
                  endAt: at.endAt,
                  toolResultId: at.toolResultId,
                  writer,
                }),
                (written): Cut => ({ ...written, cut: to }),
              ),
          },
        ),
    });
    // Last, the latest steps' outputs, all but the last step's.
    const inRun = clearedOldest(
      outputs,
      clearable(outputs, recall, [cut.cut, latest]),
      over(sending(outputs, cut)),
    );
    return { outgoing: inRun, cut };
  }).pipe(
    Effect.when(
      Effect.succeed(estimateConversation(first) > (overBudget ? enough : budget.leaveOutAt)),
    ),
  );

  const made: Sending<M> = Option.match(brought, {
    onNone: () => ({
      sent: first,
      stage: at.placed ? "summarize" : at.answered ? "clear-answered" : "none",
    }),
    onSome: ({ outgoing, cut }) => ({ sent: sending(outgoing, cut), stage: "leave-out" }),
  });
  const summarized = Option.match(brought, {
    onNone: () => start.summarized,
    onSome: ({ cut }) => cut.summarized,
  });
  const { sent, stage } = paired(yield* withAppendix(sources, paired(made)));
  return {
    messages: sent,
    stage,
    summarizedStatements: EffectArray.countBy(at.statementIndexes, (index) => index < summarized),
  };
});

/**
 * Writes the session's summary on up to the latest few user statements, which are always sent
 * as they are, a part at a time. With `threshold`, only once what the conversation sends without
 * a summary passes it; once it has one it keeps it, so the request prefix stays stable. Whether it
 * got there.
 */
export const summarizeEarlierConversation = Effect.fnUntraced(function* (options: {
  readonly messages: ReadonlyArray<ConversationMessage>;
  readonly state: CompactionState;
  readonly sources: CompactionSources;
  readonly writer: SummaryWriter;
  readonly threshold: Option.Option<number>;
}) {
  const at = yield* prepare({ ...options, statementOffset: 0 });
  const { messages, start } = at;
  const small = Option.exists(
    options.threshold,
    (threshold) => !at.placed && estimateConversation(at.sending(at.current, start)) <= threshold,
  );
  const target = Option.filter(
    EffectArray.get(at.statementIndexes, at.statementIndexes.length - recentRawUserStatements),
    (to) =>
      !small &&
      to > start.summarized &&
      to <= firstUnrecorded(messages, start.summarized, at.toolResultId) &&
      Option.isSome(at.endAt(to)),
  );
  return yield* Option.match(target, {
    onNone: () => Effect.succeed(true),
    onSome: (to) =>
      Effect.map(
        summarizedThrough({
          messages,
          stored: at.stored,
          from: start,
          to,
          endAt: at.endAt,
          toolResultId: at.toolResultId,
          writer: options.writer,
        }),
        (written) => written.summarized === to,
      ),
  });
});

const largeShellResult = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    exitCode: Schema.NullOr(Schema.Finite),
    signal: Schema.NullOr(Schema.String),
    durationMs: Schema.Finite,
    stdoutTruncated: Schema.Boolean,
    stderrTruncated: Schema.Boolean,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
);
const largeListResult = Schema.fromJsonString(
  Schema.Struct({
    total: Schema.Finite,
    paths: Schema.Array(Schema.String),
    nextOffset: Schema.NullOr(Schema.Finite),
    snapshot: Schema.String,
    truncated: Schema.Boolean,
    excludedCredentialFiles: Schema.Finite,
  }),
);
const largeSearchResult = Schema.fromJsonString(
  Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({ path: Schema.String, line: Schema.Finite, text: Schema.String }),
    ),
    skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
    filesInView: Schema.Finite,
    nextCursor: Schema.NullOr(Schema.String),
    complete: Schema.Boolean,
  }),
);
const largeReportResult = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    subagentId: Schema.String,
    taskId: Schema.String,
    attemptId: Schema.String,
    agent: Schema.NullOr(Schema.String),
    answer: Schema.String,
    error: Schema.NullOr(Schema.String),
  }),
);

const preview = (text: string, length = 800) =>
  text.length <= length
    ? text
    : `${text.slice(0, Math.ceil(length / 2))}… (${text.length - length} omitted characters; full result available by ID) …${text.slice(-Math.floor(length / 2))}`;

const shellPreview = (content: string) =>
  Option.map(Schema.decodeOption(largeShellResult)(content), (result) => ({
    // The command is already present in the tool call. Avoid echoing it (and the shell path)
    // on every model request; the recorded original remains available by ID.
    status: result.status,
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    // Successful commands mainly need their outcome; failures retain more diagnostics.
    stdout: preview(result.stdout, result.status === "succeeded" ? 600 : 1_000),
    stderr: preview(result.stderr, result.status === "succeeded" ? 600 : 1_500),
  }));

/** How run_code's program ended, as `tools/code.ts` reports it. */
const ProgramLogs = Schema.Array(Schema.String);
const largeProgramResult = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("returned"), value: JsonValue, logs: ProgramLogs }),
    Schema.Struct({ status: Schema.Literal("threw"), error: Schema.String, logs: ProgramLogs }),
    Schema.Struct({ status: Schema.Literal("timed_out"), logs: ProgramLogs }),
  ]),
);

/** The logged lines as they are when they fit, otherwise as shortened text. */
const logsPreview = (logs: readonly string[], length: number) => {
  const text = logs.join("\n");
  return text.length <= length ? logs : preview(text, length);
};

/** The returned value as it is when its JSON text fits, otherwise that text shortened. */
const valuePreview = (value: JsonValue, length: number) => {
  const text = JSON.stringify(value);
  return text.length <= length ? value : preview(text, length);
};

/** A returned program mainly needs its value; one that threw or timed out keeps more logs. */
const programOutcome = Match.type<typeof largeProgramResult.Type>().pipe(
  Match.discriminatorsExhaustive("status")({
    returned: ({ status, value, logs }) => ({
      status,
      value: valuePreview(value, 1_200),
      logs: logsPreview(logs, 600),
    }),
    threw: ({ status, error, logs }) => ({
      status,
      error: preview(error, 1_500),
      logs: logsPreview(logs, 1_000),
    }),
    timed_out: ({ status, logs }) => ({ status, logs: logsPreview(logs, 1_000) }),
  }),
);

const programPreview = (content: string) =>
  Option.map(Schema.decodeOption(largeProgramResult)(content), programOutcome);

const reportPreview = (content: string) =>
  Option.map(Schema.decodeOption(largeReportResult)(content), (result) => ({
    ...result,
    answer: preview(result.answer, 1_200),
    error: result.error === null ? null : preview(result.error, 1_500),
  }));

/**
 * The tools whose large results are sent as previews. A preview can be the first the model sees of
 * a result, as soon as memory recorded it, so run_command is not one of them: its output is what
 * the model ran it for.
 */
const PreviewedTool = Schema.Literals([
  "run_code",
  "list_files",
  "search_files",
  "get_subagent_reports",
  // Only in conversations kept from before these tools were removed.
  "run_skill",
  "run_shell",
  "get_subagent_report",
]);

/** How each previewed tool's result is shortened, or none when it does not have its shape. */
const previews: Record<typeof PreviewedTool.Type, (content: string) => Option.Option<object>> = {
  run_code: programPreview,
  list_files: (content) =>
    Option.map(Schema.decodeOption(largeListResult)(content), (result) => ({
      ...result,
      paths: result.paths.slice(0, 20),
      shown: Math.min(20, result.paths.length),
    })),
  search_files: (content) =>
    Option.map(Schema.decodeOption(largeSearchResult)(content), (result) => ({
      ...result,
      matches: result.matches.slice(0, 8).map((match) => ({
        ...match,
        text: preview(match.text, 180),
      })),
      shown: Math.min(8, result.matches.length),
      skipped: result.skipped.slice(0, 5),
    })),
  get_subagent_reports: reportPreview,
  // A sh skill reported its process; a ts skill, its program.
  run_skill: (content) => Option.orElse(shellPreview(content), () => programPreview(content)),
  run_shell: shellPreview,
  get_subagent_report: reportPreview,
};

/**
 * How a tool's result is shortened, or none when it is not: the previewed tools' by their shape,
 * and an MCP server's past {@link mcpPreviewCharacters} as its start, end and outline. Servers
 * return what they like, so an MCP result is shortened as text.
 */
const previewOf = (name: string, content: string): Option.Option<string> =>
  Schema.is(PreviewedTool)(name)
    ? Option.map(previews[name](content), JSON.stringify)
    : isMcpToolName(name) && content.length > mcpPreviewCharacters
      ? Option.some(textPreview(content))
      : Option.none();

/** Purpose-specific provider previews for recorded results; original history stays unchanged. */
export const lightweightToolResults: {
  (
    toolResultId: (toolCallId: string) => string | null,
  ): <M extends ConversationMessage>(
    messages: ReadonlyArray<M>,
  ) => ReturnType<typeof lightweightToolResultsBody<M>>;
} & typeof lightweightToolResultsBody = EffectFunction.dual(2, lightweightToolResultsBody);
function lightweightToolResultsBody<M extends ConversationMessage>(
  messages: ReadonlyArray<M>,
  toolResultId: (toolCallId: string) => string | null,
): ReadonlyArray<M> {
  return previewedResults(messages, toolResultId);
}

/** {@link lightweightToolResults}, each preview naming its full result in memory. */
function previewedResults<M extends ConversationMessage>(
  messages: ReadonlyArray<M>,
  toolResultId: (toolCallId: string) => string | null,
): ReadonlyArray<M> {
  const names = HashMap.fromIterable(
    messages.flatMap((message) =>
      (message.toolCalls ?? []).map((call) => [call.id, call.function.name] as const),
    ),
  );
  const shortened = (message: M) =>
    Option.gen(function* () {
      const toolCallId = yield* Option.fromNullishOr(
        message.role === "tool" ? message.toolCallId : undefined,
      );
      const content = yield* Option.liftPredicate(message.content, isText);
      const name = yield* HashMap.get(names, toolCallId);
      const shown = yield* previewOf(name, content);
      const full = yield* memoryPointers.fullResult(toolResultId(toolCallId));
      const text = `[${name} preview; full result: ${full}. Check omitted entries before relying on them.]\n${shown}`;
      return yield* Option.liftPredicate(
        text,
        () => shown.length < content.length && text.length < content.length,
      );
    });
  return messages.map((message) =>
    Option.match(shortened(message), {
      onNone: () => message,
      onSome: (content) => ({ ...message, content }),
    }),
  );
}

/** What {@link requestHistory} compacts, with the session's compaction state read. */
interface HistoryRequest<M> {
  readonly state: CompactionState;
  readonly messages: ReadonlyArray<M>;
  readonly restored: ReadonlyArray<M | CompactionMessage> | null;
  readonly sources: CompactionSources;
  readonly budget: Budget;
  /** Summarizes what the request leaves out (see {@link compactEffect}). */
  readonly writer?: SummaryWriter | undefined;
  /** The request would pass `leaveOutAt` (see {@link compactEffect}). */
  readonly overBudget?: boolean;
  /** The run summarized earlier messages as it went (see {@link compactEffect}). */
  readonly prepared?: boolean;
}

const compactedRequest = Effect.fnUntraced(function* <M extends ConversationMessage>(
  options: HistoryRequest<M>,
): Effect.fn.Return<
  { readonly messages: ReadonlyArray<M | CompactionMessage>; readonly stage: CompactionStage },
  CompactionFailed
> {
  const { state, messages, restored, sources, budget, writer } = options;
  const removedStatements =
    restored === null ? 0 : userStatements(messages).length - userStatements(restored).length;
  const restoredContext = restored?.[0];
  const compacted = yield* compactEffect({
    messages: restored === null ? messages : restored.slice(1),
    state: restored === null ? state : { ...state, manual: noManualCompaction },
    statementOffset: removedStatements,
    writer,
    sources,
    budget:
      restoredContext === undefined
        ? budget
        : {
            ...budget,
            leaveOutAt: Math.max(1, budget.leaveOutAt - estimateTokens(restoredContext)),
          },
    overBudget: options.overBudget ?? false,
    prepared: options.prepared ?? false,
  });
  const question = restored?.findLast(
    (message) => startsRun(message) && messageText(message).trim(),
  );
  const retained =
    question !== undefined && !compacted.messages.includes(question)
      ? [question, ...compacted.messages]
      : compacted.messages;
  const outgoing =
    restoredContext === undefined ? compacted.messages : [restoredContext, ...retained];
  const { toolResultId } = yield* memoryLookups(sources, outgoing, Option.none());
  return {
    messages: previewedResults(outgoing, toolResultId).filter(
      (message) => !isEmptyUserText(message),
    ),
    stage: restored !== null && compacted.stage === "none" ? "summarize" : compacted.stage,
  };
});

/**
 * What one model request of a session sends of its conversation, and the stage that made it so
 * (see {@link compactEffect}). `restored` is the history a model handoff put in place of
 * `messages`, headed by its notice.
 */
export const requestHistory = <M extends ConversationMessage>(
  options: Omit<HistoryRequest<M>, "state"> & {
    readonly metadata: ChatMetadata;
    readonly threadId: string;
  },
) =>
  Effect.flatMap(
    compactionStateEffect({ metadata: options.metadata, threadId: options.threadId }),
    (state) => compactedRequest({ ...options, state }),
  );

/**
 * Why a request was made from the conversation again rather than from the previous request: none
 * is kept that the provider likely still caches (`no-previous`), `/compact` ran (`manual-compact`),
 * the conversation is not the previous one with messages after it (`conversation-changed`), the
 * tool definitions or the system prompt are not the previous request's (`tools-changed`,
 * `system-changed`), or the new messages would pass `leaveOutAt` (`over-budget`).
 */
export type RebuildReason =
  | "no-previous"
  | "manual-compact"
  | "conversation-changed"
  | "tools-changed"
  | "system-changed"
  | "over-budget";

/** What a request was made from. */
export type RequestBasis = Data.TaggedEnum<{
  /** The previous request, with the messages that came after it. */
  Appended: {};
  /** The conversation, compacted again. */
  Rebuilt: { readonly reason: RebuildReason };
}>;
export const RequestBasis = Data.taggedEnum<RequestBasis>();

/**
 * What a request sends before its messages: the tool definitions, then the system prompt. The
 * provider caches a request from its start, so once either differs it reads none of the messages
 * from its cache.
 */
export interface RequestPrefix {
  /** Each offered tool's name and its definition as the model reads it, in the order offered. */
  readonly tools: ReadonlyArray<readonly [name: string, definition: string]>;
  readonly system: ReadonlyArray<string>;
}

/** The prefix of a step's request (see {@link RequestPrefix}). */
const requestPrefix = (request: {
  readonly tools: ReadonlyArray<RunTool>;
  readonly system: ReadonlyArray<string>;
}): RequestPrefix => ({
  tools: request.tools.map(({ tool }) => [
    tool.name,
    JSON.stringify({ description: tool.description ?? "", parameters: toolParameters(tool) }),
  ]),
  system: request.system,
});

/** Our estimate of what a request sends before its messages. */
const estimatePrefix = ({ tools, system }: RequestPrefix) =>
  estimateTextTokens([...system, ...tools.flat()].join("\n"));

/** The part of a request the provider refused as too long that the next one may hold. */
const keptOfRefused = 0.75;

/** A request as it was sent, and the conversation it was made from. */
export interface SentRequest {
  /** The stored conversation, or the one a model handoff put in its place. */
  readonly from: ReadonlyArray<StoredMessage>;
  readonly messages: ReadonlyArray<StoredMessage | CompactionMessage>;
  readonly stage: CompactionStage;
  /** How far `/compact` had compacted the conversation. */
  readonly manual: ManualCompaction;
  readonly prefix: RequestPrefix;
}

/** A request kept until the provider likely no longer caches it (epoch milliseconds). */
interface KeptRequest {
  readonly sent: SentRequest;
  readonly until: number;
}

/** How often requests the provider no longer caches are let go while no request comes. */
const lastRequestsSweep = Duration.minutes(5);

/** Requests kept in memory: after a restart, the next request is made from the conversation. */
const makeLastRequests = Effect.gen(function* () {
  const kept = yield* Ref.make(HashMap.empty<string, KeptRequest>());
  const cached =
    (now: number) =>
    ({ until }: KeptRequest) =>
      now < until;
  const get = (threadId: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return (yield* Ref.get(kept)).pipe(
        HashMap.get(threadId),
        Option.filter(cached(now)),
        Option.map(({ sent }) => sent),
      );
    });
  const set = (threadId: string, sent: SentRequest, cachedFor: Duration.Duration) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Ref.update(kept, (entries) =>
        HashMap.set(HashMap.filter(entries, cached(now)), threadId, {
          sent,
          until: now + Duration.toMillis(cachedFor),
        }),
      ),
    );
  const sweep = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Ref.update(kept, HashMap.filter(cached(now))),
  );
  return { get, set, sweep };
});

/** The latest request of each conversation, while the provider likely still caches it. */
export class LastRequests extends Context.Service<
  LastRequests,
  {
    readonly get: (threadId: string) => Effect.Effect<Option.Option<SentRequest>>;
    /** Keeps `sent` for as long as the provider likely caches it after it was sent. */
    readonly set: (
      threadId: string,
      sent: SentRequest,
      cachedFor: Duration.Duration,
    ) => Effect.Effect<void>;
  }
>()("memory-agent/agent/compaction/LastRequests") {
  static readonly layer = Layer.effect(
    LastRequests,
    Effect.tap(makeLastRequests, ({ sweep }) =>
      Effect.forkScoped(Effect.repeat(sweep, Schedule.spaced(lastRequestsSweep))),
    ),
  );
}

const sameMessage = Schema.toEquivalence(StoredMessage);

/** How many of `previous`'s messages `next` begins with. */
const keptMessages = (previous: ReadonlyArray<StoredMessage>, next: ReadonlyArray<StoredMessage>) =>
  firstChange(next, previous);

const sameTool = Equivalence.Tuple([Equivalence.String, Equivalence.String]);
const sameTools = EffectArray.makeEquivalence(sameTool);
const sameSystem = EffectArray.makeEquivalence(Equivalence.String);

/**
 * The tools whose definition `after` does not share with `before`: added, removed or changed.
 * None when only their order changed.
 */
const changedTools = (before: RequestPrefix["tools"], after: RequestPrefix["tools"]) => {
  const unshared = (tools: RequestPrefix["tools"], others: RequestPrefix["tools"]) =>
    tools.filter((tool) => !others.some((other) => sameTool(tool, other)));
  return EffectArray.dedupe(
    [...unshared(before, after), ...unshared(after, before)].map(([name]) => name),
  );
};

/** Why `previous` cannot take the new messages after it, before reading what they are. */
const unappendable = (
  previous: SentRequest,
  now: {
    readonly from: ReadonlyArray<StoredMessage>;
    readonly manual: ManualCompaction;
    readonly prefix: RequestPrefix;
  },
): Option.Option<RebuildReason> =>
  Option.map(
    EffectArray.findFirst(
      [
        [
          "manual-compact",
          () =>
            previous.manual.clearedThrough !== now.manual.clearedThrough ||
            previous.manual.summarizedStatements !== now.manual.summarizedStatements,
        ],
        [
          "conversation-changed",
          () => keptMessages(previous.from, now.from) < previous.from.length,
        ],
        ["tools-changed", () => !sameTools(previous.prefix.tools, now.prefix.tools)],
        ["system-changed", () => !sameSystem(previous.prefix.system, now.prefix.system)],
      ] satisfies ReadonlyArray<readonly [RebuildReason, () => boolean]>,
      ([, applies]) => applies(),
    ),
    ([reason]) => reason,
  );

/**
 * `added` with search leads before the message among them that starts a run, when the request
 * leaves content out: a new run may ask about what is no longer sent. Placed among the new
 * messages, the leads leave what was sent before as it was. Leads already sent, as for a message
 * that joins the run, are not sent twice.
 */
const withRunStartLeads = (
  sources: CompactionSources,
  previous: SentRequest,
  added: ReadonlyArray<StoredMessage>,
) =>
  Option.match(
    Option.all({
      retrieve: Option.filter(
        Option.fromNullishOr(sources.retrievalAppendix),
        () => previous.stage !== "none",
      ),
      runStart: EffectArray.findLastIndex(added, startsRun),
    }),
    {
      onNone: () => Effect.succeed<ReadonlyArray<StoredMessage | CompactionMessage>>(added),
      onSome: ({ retrieve, runStart }) =>
        Effect.map(
          retrieve([...previous.messages, ...added]),
          (appendix): ReadonlyArray<StoredMessage | CompactionMessage> =>
            appendix === null || previous.messages.some((message) => sameMessage(appendix, message))
              ? added
              : [...added.slice(0, runStart), appendix, ...added.slice(runStart)],
        ),
    },
  );

/**
 * `sent` with the `added` messages after it, and the session's progress memo among those unless the
 * request shows it already. The memo then stays where it went in, as the requests after this one
 * append to it: a memo that moved to the end of each request changed what came before the model's
 * latest reasoning, and Anthropic drops reasoning whose earlier messages changed. It goes before a
 * message that starts a run, which the model is to answer rather than its own notes.
 */
const withMemo = (
  sources: CompactionSources,
  sent: ReadonlyArray<StoredMessage | CompactionMessage>,
  added: ReadonlyArray<StoredMessage | CompactionMessage>,
): Effect.Effect<ReadonlyArray<StoredMessage | CompactionMessage>, CompactionFailed> => {
  const messages = [...sent, ...added];
  return Option.match(Option.fromNullishOr(sources.memoNote), {
    onNone: () => Effect.succeed(messages),
    onSome: (memoNote) =>
      memoNote(messages).pipe(
        Effect.mapBoth({
          onSuccess: Option.match({
            onNone: () => messages,
            onSome: (memo) => {
              const runStart = added.findLastIndex(startsRun);
              const at = runStart < 0 ? added.length : runStart;
              return [...sent, ...added.slice(0, at), memo, ...added.slice(at)];
            },
          }),
          onFailure: memoryReadFailed,
        }),
      ),
  });
};

/**
 * `previous` with the messages added to the conversation since, each as {@link requestHistory}
 * would send it, or why the conversation is compacted again instead.
 */
const appendedTo = Effect.fnUntraced(function* (
  previous: SentRequest,
  now: {
    readonly from: ReadonlyArray<StoredMessage>;
    readonly manual: ManualCompaction;
    readonly prefix: RequestPrefix;
    readonly sources: CompactionSources;
    readonly budget: Budget;
  },
): Effect.fn.Return<
  Result.Result<{ readonly sent: SentRequest; readonly tokens: number }, RebuildReason>,
  CompactionFailed
> {
  const { from, manual, prefix, sources, budget } = now;
  const added = from.slice(previous.from.length);
  const { toolResultId } = yield* memoryLookups(sources, added, Option.none());
  const shown = previewedResults(added, toolResultId).filter(
    (message) => !isEmptyUserText(message),
  );
  // What was sent is replayable already, so pairing calls with results keeps all of it.
  const messages = replayableToolHistory(
    yield* withMemo(sources, previous.messages, yield* withRunStartLeads(sources, previous, shown)),
  );
  const tokens = estimateConversation(messages);
  return tokens > budget.leaveOutAt
    ? Result.fail("over-budget")
    : Result.succeed({ sent: { from, messages, stage: previous.stage, manual, prefix }, tokens });
});

/** What one model request sends, what it was made from, and the request to append to next. */
export interface NextRequest {
  readonly messages: ReadonlyArray<StoredMessage | CompactionMessage>;
  readonly stage: CompactionStage;
  readonly basis: RequestBasis;
  readonly sent: SentRequest;
  /** Our estimate of {@link messages}. */
  readonly estimatedTokens: number;
}

/**
 * What one model request of a session sends, made so the provider reads most of it from its
 * prompt cache, where a request that changes earlier messages is written to it anew at twice the
 * input price. While the conversation only grows, a request is `previous` with the new messages
 * after it. The conversation is compacted again ({@link requestHistory}) only when that would pass
 * `leaveOutAt`, after `/compact`, when the conversation changed, once the provider likely let
 * `previous` go, or when `prefix` is not `previous`'s and the provider would write all of it to its
 * cache anyway; answered tool outputs are cleared then too, and new summaries are first sent then.
 */
export const nextRequestHistory = Effect.fnUntraced(function* (options: {
  readonly metadata: ChatMetadata;
  readonly threadId: string;
  readonly messages: ReadonlyArray<StoredMessage>;
  readonly restored: ReadonlyArray<StoredMessage> | null;
  readonly sources: CompactionSources;
  readonly budget: Budget;
  readonly writer?: SummaryWriter | undefined;
  readonly previous: Option.Option<SentRequest>;
  /** What the request sends before its messages. */
  readonly prefix: RequestPrefix;
  /**
   * Waits for the summary the run is writing as it goes; whether the run wrote one. A request over
   * budget is made from it.
   */
  readonly prepared?: Effect.Effect<boolean>;
}): Effect.fn.Return<NextRequest, CompactionFailed> {
  const { metadata, threadId, sources, budget, prefix } = options;
  const from = options.restored ?? options.messages;
  const stored = compactionStateEffect({ metadata, threadId });
  const { manual } = yield* stored;
  const appended = yield* Option.match(options.previous, {
    onNone: () => Effect.succeed(Result.fail<RebuildReason>("no-previous")),
    onSome: (previous) =>
      Option.match(unappendable(previous, { from, manual, prefix }), {
        onSome: (reason) => Effect.succeed(Result.fail(reason)),
        onNone: () => appendedTo(previous, { from, manual, prefix, sources, budget }),
      }),
  });
  return yield* Result.match(appended, {
    onSuccess: ({ sent, tokens }) =>
      Effect.succeed<NextRequest>({
        messages: sent.messages,
        stage: sent.stage,
        basis: RequestBasis.Appended(),
        sent,
        estimatedTokens: tokens,
      }),
    onFailure: (reason) =>
      Effect.gen(function* () {
        const passed = reason === "over-budget";
        const prepared = passed && (yield* options.prepared ?? Effect.succeed(false));
        // Read again: a summary may have been written since.
        const state = yield* stored;
        const made = yield* compactedRequest({ ...options, state, overBudget: passed, prepared });
        const answered = made.messages.findLastIndex((message) => message.role !== "user") + 1;
        const messages = yield* withMemo(
          sources,
          made.messages.slice(0, answered),
          made.messages.slice(answered),
        );
        return {
          messages,
          stage: made.stage,
          basis: RequestBasis.Rebuilt({ reason }),
          sent: {
            from,
            messages,
            stage: made.stage,
            manual: state.manual,
            prefix,
          },
          estimatedTokens: estimateConversation(messages),
        } satisfies NextRequest;
      }),
  });
});

const toolsChanged = RequestBasis.Rebuilt({ reason: "tools-changed" });
const overBudget = RequestBasis.Rebuilt({ reason: "over-budget" });

/** How a request was made and how much of the previous one it kept, to find what breaks caching. */
const logRequestBasis = (
  threadId: string,
  previous: Option.Option<SentRequest>,
  next: NextRequest,
) =>
  Effect.logInfo("model request history").pipe(
    Effect.annotateLogs({
      threadId,
      basis: RequestBasis.$match(next.basis, {
        Appended: () => "appended",
        Rebuilt: ({ reason }) => reason,
      }),
      messages: next.messages.length,
      keptMessages: Option.match(previous, {
        onNone: () => 0,
        onSome: (sent) =>
          RequestBasis.$match(next.basis, {
            Appended: () => sent.messages.length,
            Rebuilt: () => keptMessages(sent.messages, next.messages),
          }),
      }),
      estimatedTokens: next.estimatedTokens,
      stage: next.stage,
      // Which tools broke the cache, when they did.
      ...Option.match(
        Option.filter(previous, () => Equal.equals(next.basis, toolsChanged)),
        {
          onNone: () => ({}),
          onSome: (sent) => ({
            changedTools: changedTools(sent.prefix.tools, next.sent.prefix.tools),
          }),
        },
      ),
    }),
  );

/** A summary a run writes as it goes on, and the size of the request it was started after. */
interface Preparation {
  readonly fiber: Fiber.Fiber<void>;
  readonly startedAt: number;
}

const isWriting = ({ fiber }: Preparation) => fiber.pollUnsafe() === undefined;

/**
 * How much a conversation grows, in estimated tokens, before a run summarizes on: about what one
 * summary reads, or less where little fits between what is kept and `leaveOutAt`.
 */
const preparedEvery = ({ leaveOutAt }: Budget) =>
  Math.min(summaryInputCharacters / 4, (leaveOutAt - keptOf(leaveOutAt)) / 4);

/**
 * Compaction in the Effect AI loop: what each model step sends of its conversation. Goes last
 * among the hooks that shape the request, before local images are inlined. `stage` is the stage
 * the latest request reached and `sentEstimate` our estimate of its messages, for its usage record.
 *
 * Our estimate counts the messages alone. What the provider counted beyond it holds requests under
 * `budget.inputCeiling`: the conversation's latest count before the run (`overhead`) for its first
 * step, then each step's as its usage comes back. Without either, a step goes by our estimate of
 * its system prompt and tool definitions. A request the provider refuses as too long is made once
 * more at {@link keptOfRefused} of its size.
 *
 * A request that leaves messages out waits for them to be summarized into the session's summary
 * ({@link compactEffect}). Once summaries fail {@link summaryFailureLimit} times
 * in a row, the run asks for none again and a note stands in for what it leaves out.
 *
 * From `prepareAt` on, what a request would leave out is summarized while the run goes on, so the
 * request that passes `leaveOutAt` finds its summary written. What is sent until then stays as it
 * was: a new summary would be written to the provider's cache.
 *
 * Each request appends to the previous one ({@link nextRequestHistory}). Search leads are looked up
 * once a run, so a run's requests send the same ones.
 *
 * Each compaction is told to the page as it begins and ends ({@link compactionEvent}).
 */
export const compactionHook = Effect.fnUntraced(function* (options: {
  readonly sources: CompactionSources;
  readonly budget: Budget;
  /** Where each conversation's latest request is kept across runs; without it, for this run only. */
  readonly lastRequests?: LastRequests["Service"];
  /** How long the provider likely caches a request after it was sent: the run model's. */
  readonly promptCacheFor: Duration.Duration;
  /**
   * Whether the provider likely let the conversation's latest request go before this run. Its first
   * request is then held under {@link idleInputTokens}.
   */
  readonly promptCacheExpired?: boolean;
  /**
   * What the provider counted of the conversation's latest request before this run beyond our
   * estimate of its messages, if that was kept.
   */
  readonly overhead?: Option.Option<number>;
  /** The history a model handoff puts in place of the conversation, or null to keep it. */
  readonly restore: (
    messages: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<ReadonlyArray<StoredMessage> | null, ModelHandoffFailed>;
  /** Summarizes what a request leaves out; without it, a note stands in for what it leaves out. */
  readonly summarize?: Summarize;
  /**
   * The size of a request, in estimated tokens, from which its earlier messages are summarized while
   * the run goes on; none to summarize only what a request leaves out.
   */
  readonly prepareAt?: Option.Option<number>;
}) {
  const scope = yield* Effect.scope;
  const preparation = yield* Ref.make(Option.none<Preparation>());
  /** Whether the run wrote a summary as it went. */
  const prepared = yield* Ref.make(false);
  const stage = yield* Ref.make<CompactionStage>("none");
  /** Requests the run made, which tell its compactions apart. */
  const requests = yield* Ref.make(0);
  /** Our estimate of the messages the latest request sent. */
  const sentEstimate = yield* Ref.make(Option.none<number>());
  /** What the provider counted of the latest request it reported beyond {@link sentEstimate}. */
  const overhead = yield* Ref.make(options.overhead ?? Option.none<number>());
  /**
   * Summaries that could not be made in a row. Past {@link summaryFailureLimit} the run stops
   * asking: one that keeps failing would likely fail again, every request.
   */
  const failures = yield* Ref.make(0);
  const summarize = Option.map(
    Option.fromNullishOr(options.summarize),
    (write): Summarize =>
      (request) =>
        Effect.flatMap(Ref.get(failures), (failed) =>
          failed >= summaryFailureLimit
            ? Effect.succeedNone
            : Effect.tap(
                write(request),
                Option.match({
                  onNone: () => Ref.update(failures, Num.increment),
                  onSome: () => Ref.set(failures, 0),
                }),
              ),
        ),
  );
  const lastRequests = yield* Option.match(Option.fromNullishOr(options.lastRequests), {
    onSome: Effect.succeed,
    onNone: () => makeLastRequests,
  });
  /**
   * The run's search leads, once found. Finding none, or failing to search, is not kept: the next
   * new statement or compacted request looks again.
   */
  const leads = yield* Ref.make(Option.none<CompactionMessage>());
  const sources: CompactionSources = Option.match(
    Option.fromNullishOr(options.sources.retrievalAppendix),
    {
      onNone: () => options.sources,
      onSome: (retrieve) => ({
        ...options.sources,
        retrievalAppendix: (sent) =>
          Effect.flatMap(
            Ref.get(leads),
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                Effect.tap(retrieve(sent), (found) => Ref.set(leads, Option.fromNullishOr(found))),
            }),
          ),
      }),
    },
  );

  /** Summarizes on in the background what `sent` would leave out, once it grew enough. */
  const prepare = (
    sent: NextRequest,
    now: {
      readonly metadata: ChatMetadata;
      readonly threadId: string;
      readonly messages: ReadonlyArray<StoredMessage>;
      readonly budget: Budget;
    },
  ) =>
    Option.match(
      Option.all({
        write: summarize,
        from: Option.filter(
          options.prepareAt ?? Option.none(),
          (from) => sent.estimatedTokens >= from,
        ),
      }),
      {
        onNone: () => Effect.void,
        onSome: ({ write }) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.flatMap(compactionStateEffect(now), (state) =>
              compactEffect({
                messages: now.messages,
                state,
                // Its request is not sent, so it needs no search leads.
                sources: Struct.omit(sources, ["retrievalAppendix"]),
                budget: now.budget,
                overBudget: true,
                writer: summaryWriter({
                  ...now,
                  summarize: (asked) =>
                    Effect.tap(write(asked), (text) =>
                      Effect.when(Ref.set(prepared, true), Effect.succeed(Option.isSome(text))),
                    ),
                }),
              }),
            ).pipe(
              ignoreLogged("Summary prepared during the run stopped"),
              Effect.asVoid,
              Effect.forkIn(scope),
            );
            yield* Ref.set(preparation, Option.some({ fiber, startedAt: sent.estimatedTokens }));
          }).pipe(
            Effect.when(
              Effect.map(
                Ref.get(preparation),
                Option.match({
                  onNone: () => true,
                  onSome: (last) =>
                    !isWriting(last) &&
                    (sent.estimatedTokens < last.startedAt ||
                      sent.estimatedTokens >= last.startedAt + preparedEvery(now.budget)),
                }),
              ),
            ),
            Effect.asVoid,
          ),
      },
    );

  const hook: RunHook<RunStore> = {
    // The conversation's summary after a run is StatementSummaries' to write.
    ended: () =>
      Effect.flatMap(
        Ref.get(preparation),
        Option.match({
          onNone: () => Effect.void,
          onSome: ({ fiber }) => Fiber.interrupt(fiber),
        }),
      ),
    request: ({ threadId, runId, emit }, request) =>
      Effect.gen(function* () {
        const store = yield* RunStore;
        const id = `${runId}:${yield* Ref.getAndUpdate(requests, Num.increment)}`;
        const report = (status: CompactionReport["status"]) =>
          emit({ type: "CUSTOM", name: compactionEvent, value: { id, status } });
        /** Whether this request's compaction was told to have begun. */
        const begun = yield* Ref.make(false);
        const begin = Effect.flatMap(Ref.getAndSet(begun, true), (already) =>
          already ? Effect.void : report("in_progress"),
        );
        const restored = yield* options.restore(request.history).pipe(
          Effect.mapError((cause) =>
            CompactionFailed.make({
              operation: "history",
              reason: CompactionReason.cases.HistoryFailed.make({}),
              cause,
            }),
          ),
        );
        const previous = yield* lastRequests.get(threadId);
        const whole =
          options.promptCacheExpired === true && Option.isNone(previous)
            ? idleBudget(options.budget)
            : options.budget;
        const prefix = requestPrefix(request);
        const budget = withOverhead(
          whole,
          Option.getOrElse(yield* Ref.get(overhead), () => estimatePrefix(prefix)),
        );
        const sent = yield* nextRequestHistory({
          metadata: store.chatMetadata,
          threadId,
          messages: request.history,
          restored,
          sources,
          budget,
          writer: Option.getOrUndefined(
            Option.map(summarize, (write) =>
              summaryWriter({
                metadata: store.chatMetadata,
                threadId,
                summarize: (asked) => Effect.andThen(begin, write(asked)),
              }),
            ),
          ),
          previous,
          prefix,
          prepared: Ref.get(preparation).pipe(
            Effect.map(Option.filter(isWriting)),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: ({ fiber }) => Effect.andThen(begin, Fiber.await(fiber)),
              }),
            ),
            Effect.andThen(Ref.get(prepared)),
          ),
        }).pipe(
          Effect.onError(() => Effect.when(report("failed"), Ref.get(begun)).pipe(Effect.asVoid)),
        );
        // One that asks for no summary leaves out what it can without one, or has it written already. Where the
        // latest steps alone fill the budget nothing gives way, at every step: that is no compaction.
        yield* Effect.when(
          report("completed"),
          Effect.map(
            Ref.get(begun),
            (already) =>
              already ||
              ((sent.stage === "leave-out" || sent.stage === "summarize") &&
                Equal.equals(sent.basis, overBudget) &&
                sent.estimatedTokens <= budget.leaveOutAt),
          ),
        );
        yield* lastRequests.set(threadId, sent.sent, options.promptCacheFor);
        // A handoff's history is not the conversation the summary is of.
        yield* Effect.when(
          prepare(sent, {
            metadata: store.chatMetadata,
            threadId,
            messages: request.history,
            budget,
          }),
          Effect.succeed(restored === null),
        );
        yield* logRequestBasis(threadId, previous, sent);
        yield* Ref.set(stage, sent.stage);
        yield* Ref.set(sentEstimate, Option.some(sent.estimatedTokens));
        return { ...request, history: sent.messages };
      }).pipe(Effect.mapError(asRunFailed)),
    tooLong: () =>
      Effect.flatMap(
        Ref.get(sentEstimate),
        Option.match({
          onNone: () => Effect.void,
          onSome: (refused) =>
            Ref.set(
              overhead,
              Option.some(options.budget.inputCeiling - Math.floor(refused * keptOfRefused)),
            ),
        }),
      ),
    // A response that reported no input count keeps the overhead the one before it measured.
    usage: (_scope, { inputTokens }) =>
      Effect.flatMap(Ref.get(sentEstimate), (estimate) =>
        Option.match(
          Option.zipWith(
            Option.fromNullishOr(inputTokens.total),
            estimate,
            (measured, sent) => measured - sent,
          ),
          { onNone: () => Effect.void, onSome: (tokens) => Ref.set(overhead, Option.some(tokens)) },
        ),
      ),
  };
  return { hook, stage: Ref.get(stage), sentEstimate: Ref.get(sentEstimate) };
});

/** How summarizing went before `/compact`. */
export type SummaryOutcome = "done" | "failed" | "unavailable";

/**
 * `/compact`: summarizes what has not been yet (`summarize`), then clears the output of every tool
 * call the model has answered from, for this and every later run. The session's summary stands in
 * for all before the latest few user statements whatever the budget.
 */
const compactByHandBody = <E>(
  metadata: ChatMetadata,
  threadId: string,
  messages: ReadonlyArray<ConversationMessage>,
  sources: CompactionSources,
  budget: Budget,
  summarize: () => Effect.Effect<SummaryOutcome, E>,
): Effect.Effect<CompactResult, CompactionFailed | E> =>
  Effect.gen(function* () {
    const initial = yield* compactionStateEffect({ metadata, threadId });
    const before = yield* compactEffect({ messages, state: initial, sources, budget });
    const outcome = yield* summarize();
    const state = yield* compactionStateEffect({ metadata, threadId });
    const after = yield* compactEffect({
      messages,
      state: { ...state, manual: { clearedThrough: messages.length, summarizedStatements: 0 } },
      sources,
      budget,
    }).pipe(
      Effect.mapError((error) =>
        CompactionFailed.make({
          reason: error.reason,
          cause: error.cause,
          operation: "prepare-after",
        }),
      ),
    );
    // Two counts always encode.
    const manual = yield* encodeManualCompaction({
      clearedThrough: messages.length,
      summarizedStatements: after.summarizedStatements,
    }).pipe(Effect.orDie);
    yield* metadata
      .set(manualCompactionNamespace, threadId, manual)
      .pipe(Effect.mapError(metadataFailed("persist")));
    return {
      cleared: Math.max(0, wholeToolOutputs(before.messages) - wholeToolOutputs(after.messages)),
      summarizedStatements: Math.max(0, after.summarizedStatements - before.summarizedStatements),
      summaryFailed: outcome !== "done",
      tokensBefore: estimateConversation(before.messages),
      tokensAfter: estimateConversation(after.messages),
    };
  });
export const compactByHand: {
  <E>(
    threadId: string,
    messages: ReadonlyArray<ConversationMessage>,
    sources: CompactionSources,
    budget: Budget,
    summarize: () => Effect.Effect<SummaryOutcome, E>,
  ): (metadata: ChatMetadata) => ReturnType<typeof compactByHandBody<E>>;
} & typeof compactByHandBody = EffectFunction.dual(6, compactByHandBody);
