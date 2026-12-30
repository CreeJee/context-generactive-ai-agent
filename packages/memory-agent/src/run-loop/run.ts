import {
  Array as Arr,
  Cause,
  Chunk,
  Clock,
  Data,
  DateTime,
  Effect,
  Equal,
  Exit,
  Fiber,
  Function as EffectFunction,
  HashMap,
  HashSet,
  Iterable,
  Match,
  Option,
  Predicate,
  Queue,
  Ref,
  Schema,
  SchemaIssue,
  Stream,
  SynchronizedRef,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { AiError, type LanguageModel, Prompt, type Response, type Tool, Toolkit } from "effect/ai";
import {
  ContentParts,
  contentText,
  type MessageSource,
  type StoredInterruptPayload,
  type StoredMessage,
  type StoredUsage,
} from "../chat-store/schema.ts";
import { JsonValue } from "../json.ts";
import { fromPrompt, optionsKey, PartOptions, toPrompt } from "../model/prompt.ts";
import { toolParameters } from "../model/tool-schema.ts";
import { optionalProperty } from "../optional-property.ts";
import { userDenied } from "../approvals/refusals.ts";
import { DeferredTool, deferredToolsFor, type OfferedTools } from "../tools/deferred.ts";
import { ToolFailed } from "../tools/failure.ts";
import { callOutputEvent, latestOutput } from "./call-output.ts";
import { prepareRepaired } from "../tools/input-repair.ts";
import { CallPlan, type RunTool } from "../tools/run-tool.ts";
import { serverRestartedCode, serverRestartedMessage } from "../agent/run-state.ts";
import { abortedByShutdown } from "../runtime/run-cancellation.ts";
import { contextLimitExceededCode } from "../runtime/shown-failure.ts";
import { type AgUiEvent, reasoningMessageId } from "./chunks.ts";
import { type ResumeEntry, type ResumeRejected, type Resumed, resumeAnswers } from "./resume.ts";
import {
  type Admission,
  type CallAnswer,
  answerResult,
  CallResult,
  Run,
  type StepCall,
  stepScheduler,
} from "./tool-call-order.ts";
import {
  type CheckedDisconnectedCall,
  type DisconnectedCall,
  DisconnectedCallCheck,
  InterruptAnswer,
  RunEnd,
  RunStore,
} from "./store.ts";

/**
 * One chat run on Effect AI: model steps until the model stops calling tools, each step's calls run
 * by the scheduler, the user asked where a call needs it, and the run's rows kept in `RunStore`.
 * What the engine adds to a run (queued messages, auto review, memory records, compaction, …)
 * comes in as hooks, which run in the order they are listed.
 */

type AssistantMessage = Extract<StoredMessage, { readonly role: "assistant" }>;
type ToolMessage = Extract<StoredMessage, { readonly role: "tool" }>;
type Source = typeof MessageSource.Type;

/** A run that cannot go on; `message` is what the user sees and the run row keeps. */
export class RunFailed extends Schema.TaggedError<RunFailed, { readonly brand: unique symbol }>()(
  "RunFailed",
  {
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}

/** The run a hook works for. */
export interface RunScope {
  readonly threadId: string;
  readonly runId: string;
  /** Streams an event of the engine's own, such as a `CUSTOM` one, to the page. */
  readonly emit: (event: AgUiEvent) => Effect.Effect<void>;
  /**
   * Runs `write` without holding the run up, after the run's earlier background writes, so they
   * land in the order they were asked for. The run waits for all of them before it saves its end,
   * and a failure fails the run at its next step or at its end. For writes that what the run does
   * next does not read, such as memory entries.
   */
  readonly inBackground: (write: Effect.Effect<void, RunFailed>) => Effect.Effect<void>;
}

/**
 * What one model step is asked with. Its `tools` are the run's, with the deferred ones it known so
 * far unless those are deferred.
 */
export interface StepRequest extends OfferedTools {
  readonly system: ReadonlyArray<string>;
  readonly history: ReadonlyArray<StoredMessage>;
}

/** A call and the answer it got. */
export interface AnsweredCall {
  readonly call: StepCall;
  readonly answer: CallAnswer;
}

/** A step that ended, with the message whose calls it ran and the calls that got answers. */
export type StepEnded = Data.TaggedEnum<{
  /** The model wrote `message` in this step. */
  Model: { readonly message: AssistantMessage; readonly answered: ReadonlyArray<AnsweredCall> };
  /** A resume run answered calls that `message`, written by an earlier run, made. */
  Resume: { readonly message: AssistantMessage; readonly answered: ReadonlyArray<AnsweredCall> };
}>;
export const StepEnded = Data.taggedEnum<StepEnded>();

/** A tool call after its tool's `CallPlan` inspected (and optionally rewrote) its arguments. */
export interface PlannedCall {
  readonly call: StepCall;
  /** Arguments JSON as the model wrote them, or as `CallPlan.Rewritten` rewrote them. */
  readonly written: string;
  /**
   * `false` when the tool's `CallPlan` exempted these arguments from approval (such as a
   * read-only `run_command` or a `run_code` program calling only free tools); `true` otherwise.
   */
  readonly requiresApproval: boolean;
}

/** What the engine adds to a run. Every member is optional; hooks run in the order they are listed. */
export interface RunHook<R = never> {
  /** Before the first step; `resumed` holds the answers a resume run brings, else nothing. */
  readonly started?: (
    scope: RunScope,
    resumed: ReadonlyArray<Resumed>,
  ) => Effect.Effect<void, RunFailed, R>;
  /**
   * Before each model step: messages that join the conversation, such as queued user messages.
   * Every joining hook sees the conversation as the step found it; what they give joins it in hook
   * order.
   */
  readonly joining?: (
    scope: RunScope,
    conversation: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<ReadonlyArray<StoredMessage>, RunFailed, R>;
  /** The request of a model step, from what the hooks before this one made of it. */
  readonly request?: (
    scope: RunScope,
    request: StepRequest,
  ) => Effect.Effect<StepRequest, RunFailed, R>;
  /**
   * The model did not take the step's request because it is longer than the model reads. The
   * request is then made and asked once more, so a hook that shapes it makes it shorter.
   */
  readonly tooLong?: (scope: RunScope) => Effect.Effect<void, RunFailed, R>;
  /**
   * Refuses a planned call before any approval prompt or auto review asks the user: its
   * failure, or none to continue.
   */
  readonly refuse?: (
    scope: RunScope,
    planned: PlannedCall,
  ) => Effect.Effect<Option.Option<ToolFailed>, RunFailed, R>;
  /**
   * An admission check for a planned call after static tool approval: its decision, or none to let
   * the next hook decide. A call that every hook lets through runs.
   */
  readonly admit?: (
    scope: RunScope,
    planned: PlannedCall,
  ) => Effect.Effect<Option.Option<Admission<StoredInterruptPayload>>, RunFailed, R>;
  /** A call got its answer, as soon as it did. */
  readonly answered?: (
    scope: RunScope,
    call: StepCall,
    answer: CallAnswer,
  ) => Effect.Effect<void, RunFailed, R>;
  /**
   * What a model call used, as the provider reported it: a count it did not report is absent, not
   * zero.
   */
  readonly usage?: (
    scope: RunScope,
    usage: Response.Usage,
    source: Source,
  ) => Effect.Effect<void, RunFailed, R>;
  /** A step ended and its calls that do not wait for the user got their answers. */
  readonly stepEnded?: (scope: RunScope, step: StepEnded) => Effect.Effect<void, RunFailed, R>;
  /** The run goes on to another model step; a failure stops it instead. */
  readonly continues?: (
    scope: RunScope,
    conversation: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<void, RunFailed, R>;
  /**
   * Asked after a step whose calls were all answered, before the run goes on: `true` ends the run
   * completed there, with no further model step.
   */
  readonly finishes?: (
    scope: RunScope,
    conversation: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<boolean, RunFailed, R>;
  /** The run ended, or waits for the user, with its conversation as saved. */
  readonly ended?: (
    scope: RunScope,
    end: RunEnd,
    conversation: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<void, never, R>;
}

/** How a run works: the model and tools it uses and what the engine adds. */
export interface RunSpec<R> {
  readonly model: LanguageModel.LanguageModel;
  /** Written on every message the model writes; replay compares it with the model it sends to. */
  readonly source: Source;
  readonly system: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<RunTool>;
  readonly hooks: ReadonlyArray<RunHook<R>>;
  /** A failed model call as the user sees it, which never shows a provider's text. */
  readonly modelFailure: (error: AiError.AiError | Schema.SchemaError) => RunFailed;
  /** Whether the model takes deferred tools it holds back until found (`RunModel.defersTools`). */
  readonly defersTools?: boolean;
  /** The message that tells the model the tool calls of a step an earlier run was cut in. */
  readonly disconnectedCallsMessage: (
    calls: ReadonlyArray<CheckedDisconnectedCall>,
  ) => (id: string) => Effect.Effect<StoredMessage>;
  /**
   * What the server can see of a disconnected call that left no end, by reading records and files only. A
   * failed check leaves the call told as unknown.
   */
  readonly checkDisconnectedCall: (
    call: DisconnectedCall,
  ) => Effect.Effect<DisconnectedCallCheck, Cause.YieldableError>;
}

/** What a run is for. */
export interface RunInput {
  readonly threadId: string;
  readonly runId: string;
  /** The conversation so far with the user's new messages, merged by the caller. */
  readonly conversation: ReadonlyArray<StoredMessage>;
  /** The answers to the interrupts the thread waits on; empty when it waits on none. */
  readonly resume: ReadonlyArray<ResumeEntry>;
  /** Completes when the user cancels the run. */
  readonly cancel: Effect.Effect<void>;
  /**
   * Aborts with the run. When it aborted because its service shut down, the run is left running
   * for the next start to close and go on with, as after a crash.
   */
  readonly signal?: AbortSignal;
  /** The server started the run by itself to go on with a run cut from outside or by a restart. */
  readonly resumesDisconnected?: boolean;
}

/** The user's decision on a call that needed approval. */
type Approval = Data.TaggedEnum<{
  /** `approvedArgs`: the arguments the approval showed. The call runs only with exactly these. */
  Approved: {
    readonly approvedArgs: JsonValue;
  };
  Declined: {};
  Cancelled: {};
}>;
const Approval = Data.taggedEnum<Approval>();

/** The answer to an approval that showed the arguments `shown`. */
const approvalOf = (shown: JsonValue) =>
  InterruptAnswer.$match({
    Resolved: ({ response }) =>
      response.approved ? Approval.Approved({ approvedArgs: shown }) : Approval.Declined(),
    Cancelled: () => Approval.Cancelled(),
  });

/** Each approval the resume answers, by the call it is for. */
const approvalsOf = (resumed: ReadonlyArray<Resumed>) =>
  HashMap.fromIterable(
    resumed.flatMap(({ interrupt: { payload }, answer }) =>
      payload.reason === "tool_call"
        ? [[payload.toolCallId, approvalOf(payload.metadata.input)(answer)] as const]
        : [],
    ),
  );

/** A auto review the user answered: the arguments text it asked about, and the answer. */
interface ReviewAnswer {
  readonly written: string;
  readonly approved: boolean;
}

/**
 * Each auto review the resume answers, by the call it is for. The review keeps the user's
 * answer under the arguments text it asked about, so the call runs only with exactly that text.
 */
const reviewsOf = (resumed: ReadonlyArray<Resumed>) =>
  HashMap.fromIterable(
    resumed.flatMap(({ interrupt: { payload }, answer }) =>
      payload.reason === "approval_request"
        ? [
            [
              payload.metadata.payload.toolCallId,
              {
                written: payload.metadata.payload.arguments,
                approved: InterruptAnswer.$match(answer, {
                  Resolved: ({ response }) => response.approved,
                  Cancelled: () => false,
                }),
              } satisfies ReviewAnswer,
            ] as const,
          ]
        : [],
    ),
  );

/**
 * What the model reads when a call the user answered would now run with other arguments than the
 * user saw, as when a folder in its path now leads somewhere else. It does not run.
 */
const changedSinceAsked =
  "The user answered this call when its arguments were different from what it would run with now (a path in it may now lead to another place). It did not run. Make the call again if it is still needed.";

/** What comes after a step. */
type Next = Data.TaggedEnum<{
  /** Calls wait for the user; the run waits with them. */
  Interrupt: { readonly waiting: Arr.NonEmptyReadonlyArray<StoredInterruptPayload> };
  Continue: {};
  Finish: {};
}>;
const Next = Data.taggedEnum<Next>();

interface StepResult {
  readonly conversation: ReadonlyArray<StoredMessage>;
  readonly next: Next;
}

/** A call answered before its tool runs: the answer short-circuits the rest of its admission. */
class Decided extends Schema.TaggedError<Decided, { readonly brand: unique symbol }>()("Decided", {
  admission: Schema.declare((value): value is Admission<StoredInterruptPayload> =>
    Predicate.hasProperty(value, "_tag"),
  ),
}) {}

const decided = (admission: Admission<StoredInterruptPayload>) =>
  Effect.fail(Decided.make({ admission }));

/** Why a call never reaches its tool: its code, with the tag the model reads beside it. */
const refusalTags = {
  unknown_tool: "UnknownTool",
  tool_call_cancelled: "ToolCallCancelled",
  invalid_arguments_json: "InvalidArgumentsJson",
  user_declined: "UserDeclined",
  invalid_input: "InvalidToolInput",
  changed_since_asked: "ChangedSinceAsked",
  call_not_recorded: "CallNotRecorded",
} as const;

/** A call refused before its tool ran, so nothing changed. */
const refusedWith = (failure: ToolFailed) => decided(CallResult.Refused({ failure }));

const refused = (code: keyof typeof refusalTags, detail: string) =>
  refusedWith(ToolFailed.make({ code, tag: refusalTags[code], detail, refused: true }));

/** The arguments of a call as the model sent them. */
interface SentArguments {
  /** Trimmed, and `{}` for none. */
  readonly text: string;
  readonly parsed: boolean;
}

/** A call as the scheduler gets it, with what its admission needs to know. */
interface OfferedCall {
  readonly call: StepCall;
  /** The arguments as the model wrote them. */
  readonly written: string;
  readonly sent: SentArguments;
}

const decodeJson = Schema.decodeOption(Schema.fromJsonString(JsonValue));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(JsonValue));
const encodeParams = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodePartOptions = Schema.decodeUnknownOption(PartOptions);

/** At most this many problems of a call's arguments are listed. */
const listedIssues = 10;

const readIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** Each problem the decoder found, after the field it is in: `edit.entry.fromOverlay: …`. */
const issueList = (error: Schema.SchemaError) => {
  const issues = readIssues(error.issue).issues.map(({ path = [], message }) => {
    const field = path.map((key) => String(Predicate.isObject(key) ? key.key : key)).join(".");
    return field === "" ? message : `${field}: ${message}`;
  });
  return [
    ...issues.slice(0, listedIssues),
    ...(issues.length > listedIssues ? [`and ${issues.length - listedIssues} more`] : []),
  ].join(", ");
};

/**
 * What the model reads for arguments that do not match their tool's schema. It may have called a
 * `deferred` tool by name without reading its schema, which no later request shows either, so the
 * schema goes along.
 */
const invalidInput = (
  tool: RunTool,
  { call, sent }: OfferedCall,
  error: Schema.SchemaError,
  deferred: boolean,
) =>
  [
    `Input validation failed for tool ${call.name}: ${issueList(error)}`,
    `Received arguments: ${sent.text}`,
    ...(deferred ? [`Input schema: ${JSON.stringify(toolParameters(tool.tool))}`] : []),
  ].join("\n");

/** The interrupt that asks the user to approve a call of a tool that needs it. */
const approvalRequest = (call: StepCall): StoredInterruptPayload => ({
  id: `approval_${call.id}`,
  reason: "tool_call",
  message: `Approval required to run ${call.name}`,
  toolCallId: call.id,
  responseSchema: {
    oneOf: [
      {
        type: "object",
        properties: { approved: { const: true } },
        required: ["approved"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { approved: { const: false } },
        required: ["approved"],
        additionalProperties: false,
      },
    ],
  },
  metadata: { kind: "approval", toolName: call.name, input: call.params },
});

const isContentParts = Schema.is(ContentParts);

/**
 * A result as a tool message carries it: text, and text and images (`keptImages`), as they are;
 * anything else as JSON.
 */
const contentOf = (result: JsonValue): Effect.Effect<ToolMessage["content"], Schema.SchemaError> =>
  Predicate.isString(result) ||
  (isContentParts(result) && result.some((part) => part.type === "image"))
    ? Effect.succeed(result)
    : encodeJson(result);

/** The code a failed or refused call keeps as its tool message's error. */
const errorCodeOf = (answer: CallAnswer) =>
  Match.valueTags(answer, {
    Returned: () => undefined,
    Failed: ({ failure }) => failure.code,
    Refused: ({ failure }) => failure.code,
  });

const toolMessage = ({ call, answer }: AnsweredCall) =>
  Effect.map(contentOf(answerResult(answer)), (content): ToolMessage => ({
    role: "tool",
    toolCallId: call.id,
    content,
    ...optionalProperty("error", errorCodeOf(answer)),
  }));

/** Calls in the order the model made them, split into those answered and those that wait. */
const answeredAndWaiting = (
  calls: ReadonlyArray<StepCall>,
  results: ReadonlyArray<CallResult<StoredInterruptPayload>>,
) => {
  const pairs = Arr.zip(calls, results);
  return {
    answered: pairs.flatMap(([call, result]) =>
      Match.valueTags(result, {
        Waiting: (): ReadonlyArray<AnsweredCall> => [],
        Returned: (answer) => [{ call, answer }],
        Failed: (answer) => [{ call, answer }],
        Refused: (answer) => [{ call, answer }],
      }),
    ),
    waiting: pairs.flatMap(([, result]) =>
      CallResult.$is("Waiting")(result) ? [result.request] : [],
    ),
  };
};

/** Finish reasons a stored message keeps, by the name Effect AI gives them. */
const storedFinishReasons = {
  stop: "stop",
  length: "length",
  "content-filter": "content_filter",
  "tool-calls": "tool_calls",
} as const;
const isStoredFinishReason = Schema.is(
  Schema.Literals(["stop", "length", "content-filter", "tool-calls"]),
);

/** The finish reason a stored message keeps, if it keeps this one. */
const storedFinishReason = ({ reason }: Response.FinishPart) =>
  Option.map(
    Option.liftPredicate(reason, isStoredFinishReason),
    (kept) => storedFinishReasons[kept],
  );

/** A finish after which the response is whole, so its writes may run. */
const isComplete = Schema.is(Schema.Literals(["stop", "tool-calls", "pause"]));

/** What a model call used, with every count filled in; none when the provider reported none. */
const usageOf = ({ inputTokens, outputTokens }: Response.Usage): Option.Option<StoredUsage> =>
  inputTokens.total === undefined && outputTokens.total === undefined
    ? Option.none()
    : Option.some({
        inputTokens: inputTokens.total ?? 0,
        outputTokens: outputTokens.total ?? 0,
        totalTokens: (inputTokens.total ?? 0) + (outputTokens.total ?? 0),
        cachedInputTokens: inputTokens.cacheRead ?? 0,
        cacheWriteInputTokens: inputTokens.cacheWrite ?? 0,
        reasoningTokens: outputTokens.reasoning ?? 0,
      });

const countedKeys = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "reasoningTokens",
] as const;

/** The run's usage with a model call's added. */
const addUsage = (total: Option.Option<StoredUsage>, step: StoredUsage): StoredUsage =>
  Option.match(total, {
    onNone: () => step,
    onSome: (counted) =>
      Object.fromEntries(
        countedKeys.map((key) => [key, (counted[key] ?? 0) + (step[key] ?? 0)] as const),
      ),
  });

/** What a step's stream gave so far. */
interface Streamed {
  /** Appended to once per delta: copying an array each time would grow with the answer's square. */
  readonly parts: Chunk.Chunk<Response.AnyPart>;
  /** The text streamed so far, which a disconnected step keeps as its partial answer. */
  readonly text: string;
  /** The calls offered to the scheduler, in the order the model made them. */
  readonly calls: ReadonlyArray<StepCall>;
  /** Calls whose arguments streamed as they were written. */
  readonly streamedArguments: HashSet.HashSet<string>;
  readonly lastSnapshot: Option.Option<number>;
}

const nothingStreamed: Streamed = {
  parts: Chunk.empty(),
  text: "",
  calls: [],
  streamedArguments: HashSet.empty(),
  lastSnapshot: Option.none(),
};

/** A streamed answer is saved at most this often while it is written. */
const snapshotIntervalMs = 1_000;

const isAssistant = (message: StoredMessage): message is AssistantMessage =>
  message.role === "assistant";
const isToolMessage = (
  message: StoredMessage,
): message is Extract<StoredMessage, { readonly role: "tool" }> => message.role === "tool";

/**
 * The conversation with `added` tool messages joined to those that follow `assistant`, all of them
 * in the order of its calls.
 */
const withToolResults = (
  conversation: ReadonlyArray<StoredMessage>,
  assistant: AssistantMessage,
  added: ReadonlyArray<StoredMessage>,
) => {
  const at = conversation.indexOf(assistant) + 1;
  const [results, rest] = Arr.span(conversation.slice(at), isToolMessage);
  const all = [...results, ...added.filter(isToolMessage)];
  return [
    ...conversation.slice(0, at),
    ...(assistant.toolCalls ?? []).flatMap((call) =>
      all.filter((message) => message.toolCallId === call.id),
    ),
    ...rest,
  ];
};

/** A tool as a step lists it to the provider, which needs no services to describe it. */
type ListedTool = Tool.Tool<
  string,
  {
    readonly parameters: typeof Schema.Unknown;
    readonly success: typeof Schema.Unknown;
    readonly failure: typeof Schema.Unknown;
    readonly failureMode: Tool.FailureMode;
  }
>;

/**
 * The toolkit a step offers. It only lists the tools to the provider: the loop resolves no call
 * through it, so none of the services `Tool.Any` leaves open is ever asked for.
 */
const toolkitOf = ({ tools, deferredTools = [] }: OfferedTools) =>
  Toolkit.make(
    // SAFETY: with `disableToolCallResolution` no handler runs and no arguments are encoded.
    ...[
      ...tools.map(({ tool }) => tool),
      ...deferredTools.map(({ tool }) => tool.annotate(DeferredTool, true)),
    ].map((tool) => tool as ListedTool),
  );

const isRunFailed = Schema.is(RunFailed);

/** A failure as the run fails with it: its own message, which the run row keeps. */
export const asRunFailed = (error: { readonly message: string }) =>
  isRunFailed(error) ? error : RunFailed.make({ message: error.message });

/**
 * {@link RunSpec.modelFailure} from the text a model shows for its failures; an answer that could
 * not be read shows none of its own.
 */
export const modelFailureOf =
  (shown: (error: AiError.AiError) => { readonly message: string; readonly code?: string }) =>
  (error: AiError.AiError | Schema.SchemaError) =>
    AiError.isAiError(error)
      ? RunFailed.make(shown(error))
      : RunFailed.make({ message: "The model's answer could not be read." });

/** The run after its resume was accepted: it starts, goes on until it ends, and keeps its rows. */
const runAccepted = Effect.fnUntraced(function* <R>(
  spec: RunSpec<R>,
  input: RunInput,
  emit: (event: AgUiEvent) => Effect.Effect<void>,
  resumed: ReadonlyArray<Resumed>,
) {
  const store = yield* RunStore;
  const crypto = yield* SecureRandom.SecureRandom;
  const { threadId, runId } = input;
  const run = { threadId, runId };
  yield* store.holdThread(threadId);
  const hooks = spec.hooks;
  const tools = yield* deferredToolsFor(spec.tools, input.conversation, spec.defersTools);
  const approvals = approvalsOf(resumed);
  const reviews = reviewsOf(resumed);
  const conversation = yield* Ref.make(input.conversation);
  /** The answer being written, which a disconnected run keeps. */
  const partial = yield* Ref.make(Option.none<AssistantMessage>());
  const usage = yield* Ref.make(Option.none<StoredUsage>());
  /**
   * The calls of a disconnected step this run told its model, and those whose result the conversation
   * already holds. Their rows are deleted with the next save, which keeps the message telling them.
   */
  const toldDisconnectedCalls = yield* Ref.make(HashSet.empty<string>());
  // Background writes belong to the run, not to the fiber that runs its steps: a cancel interrupts
  // the steps, and the run still waits for its writes before it saves where it stopped.
  const runScope = yield* Effect.scope;
  /** The run's background writes, which one writer runs in order; a failed one stops it. */
  const writes = yield* Queue.unbounded<Effect.Effect<void, RunFailed>, Cause.Done>();
  const failedWrite = yield* Ref.make(Option.none<RunFailed>());
  const writer = yield* Stream.fromQueue(writes).pipe(
    Stream.runForEach(EffectFunction.identity),
    Effect.tapError((failure) => Ref.set(failedWrite, Option.some(failure))),
    Effect.forkIn(runScope),
  );
  // Once the run took its last background write, one asked for later (an `ended` hook's) runs here.
  const inBackground = (write: Effect.Effect<void, RunFailed>) =>
    Effect.flatMap(Queue.offer(writes, write), (taken) =>
      Effect.when(write.pipe(Effect.ignore({ log: "Warn" })), Effect.succeed(!taken)),
    ).pipe(Effect.asVoid);
  const scope: RunScope = { threadId, runId, emit, inBackground };
  /** Takes no more background writes and waits for those taken; fails with the one that failed. */
  const backgroundWritesDone = Effect.andThen(Queue.end(writes), Fiber.join(writer));
  /** Fails with a background write that already failed, without waiting for those still going. */
  const failIfBackgroundWriteFailed = Effect.flatMap(
    Ref.get(failedWrite),
    Option.match({ onNone: () => Effect.void, onSome: Effect.fail }),
  );

  /** A call's result streams as soon as it has one, without waiting for the step's other calls. */
  const answered = (call: StepCall, answer: CallAnswer) =>
    Effect.gen(function* () {
      const message = yield* toolMessage({ call, answer });
      // A call whose end is not written stays without one, and the thread's next run tells its
      // model that the result is unknown.
      const ended = (status: "returned" | "failed") =>
        store
          .callEnded({
            threadId,
            toolCallId: call.id,
            status,
            result: contentText(message.content),
          })
          .pipe(Effect.ignore({ log: "Warn" }));
      yield* Match.valueTags(answer, {
        Returned: () => ended("returned"),
        Failed: () => ended("failed"),
        // Refused before its tool ran, so no row was written for it.
        Refused: () => Effect.void,
      });
      yield* emit({
        type: "TOOL_CALL_RESULT",
        messageId: yield* crypto.uuidV7(),
        toolCallId: message.toolCallId,
        content: contentText(message.content),
        role: "tool",
      });
      yield* Effect.forEach(
        hooks.flatMap((hook) => hook.answered ?? []),
        (hook) => hook(scope, call, answer),
        { discard: true, concurrency: 1 },
      );
    }).pipe(Effect.mapError(asRunFailed));

  const stepEnded = (step: StepEnded) =>
    Effect.forEach(
      hooks.flatMap((hook) => hook.stepEnded ?? []),
      (hook) => hook(scope, step),
      { discard: true, concurrency: 1 },
    );

  const ended = (end: RunEnd, saved: ReadonlyArray<StoredMessage>) =>
    Effect.forEach(
      hooks.flatMap((hook) => hook.ended ?? []),
      (hook) => hook(scope, end, saved),
      { discard: true, concurrency: 1 },
    );

  /** The call the model made, with its arguments as a JSON value. */
  const offeredCall = (id: string, name: string, written: string): OfferedCall => {
    const text = written.trim() || "{}";
    const parsed = decodeJson(text);
    const sentParams = Option.match(parsed, {
      onNone: (): JsonValue => ({}),
      onSome: (params) => (Predicate.isObject(params) ? params : {}),
    });
    return {
      call: { id, name, params: sentParams },
      written,
      sent: { text, parsed: Option.isSome(parsed) },
    };
  };

  /** Whether the call runs: the loop's own checks, then the hooks'. */
  const admission = (offered: OfferedCall) => {
    const { call, written, sent } = offered;
    const approval = HashMap.get(approvals, call.id);
    return Effect.gen(function* () {
      const tool = yield* Effect.flatMap(
        tools.find(call.name),
        Option.match({
          onNone: () => refused("unknown_tool", `Unknown tool: ${call.name}`),
          onSome: Effect.succeed,
        }),
      );
      yield* Effect.when(
        refused("tool_call_cancelled", "Tool execution cancelled"),
        Effect.succeed(Option.exists(approval, Approval.$is("Cancelled"))),
      );
      yield* Effect.when(
        refused("invalid_arguments_json", `Failed to parse tool arguments as JSON: ${sent.text}`),
        Effect.succeed(!sent.parsed),
      );
      yield* Effect.when(
        refused("user_declined", "User declined tool execution"),
        Effect.succeed(Option.exists(approval, Approval.$is("Declined"))),
      );
      const prepared = yield* prepareRepaired(tool)(call.params).pipe(
        Effect.catch((error) =>
          refused(
            "invalid_input",
            invalidInput(tool, offered, error, tool.deferred && spec.defersTools === true),
          ),
        ),
      );
      // The call as the approval and the hooks see it, and as it runs.
      const planned = yield* Option.match(Option.fromNullishOr(tool.plan), {
        onNone: () => Effect.succeed({ call, written, requiresApproval: true, run: prepared }),
        onSome: (plan) =>
          Effect.flatMap(
            plan(call.params),
            CallPlan.$match({
              AsGiven: () =>
                Effect.succeed({ call, written, requiresApproval: true, run: prepared }),
              WithoutApproval: ({ params }) =>
                Effect.map(prepareRepaired(tool)(params), (run) => ({
                  call: { ...call, params },
                  written,
                  requiresApproval: false,
                  run,
                })),
              Rewritten: ({ params }) =>
                Effect.zipWith(prepareRepaired(tool)(params), encodeJson(params), (run, text) => ({
                  call: { ...call, params },
                  written: text,
                  requiresApproval: true,
                  run,
                })),
            }),
          ).pipe(
            Effect.catch((error) =>
              refused(
                "invalid_input",
                invalidInput(tool, offered, error, tool.deferred && spec.defersTools === true),
              ),
            ),
          ),
      });
      // A resumed call runs only with the arguments the user answered about. When its plan now
      // gives other ones (a folder in a path moved, or the path policy refuses them now), nothing
      // runs: a declined call stays declined, and an approved one is to be made again.
      const approvedArgs = Option.flatMap(
        approval,
        Approval.$match({
          Approved: ({ approvedArgs }) => Option.some(approvedArgs),
          Declined: Option.none<JsonValue>,
          Cancelled: Option.none<JsonValue>,
        }),
      );
      const review = HashMap.get(reviews, call.id);
      yield* Effect.when(
        Option.exists(review, ({ approved }) => !approved)
          ? refusedWith(userDenied)
          : refused("changed_since_asked", changedSinceAsked),
        Effect.succeed(
          Option.exists(approvedArgs, (shown) => !Equal.equals(shown, planned.call.params)) ||
            Option.exists(review, ({ written }) => written !== planned.written),
        ),
      );
      const plannedCall: PlannedCall = {
        call: planned.call,
        written: planned.written,
        requiresApproval: planned.requiresApproval,
      };
      const refuseFromHook = (hook: RunHook<R>) =>
        Option.match(Option.fromNullishOr(hook.refuse), {
          onNone: () => Effect.void,
          onSome: (refuse) =>
            refuse(scope, plannedCall).pipe(
              Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: refusedWith })),
            ),
        });
      const admitFromHook = (hook: RunHook<R>) =>
        Option.match(Option.fromNullishOr(hook.admit), {
          onNone: () => Effect.void,
          onSome: (admit) =>
            admit(scope, plannedCall).pipe(
              Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: decided })),
            ),
        });
      yield* Effect.forEach(hooks, refuseFromHook, { discard: true, concurrency: 1 });
      yield* Effect.when(
        decided(CallResult.Waiting({ request: approvalRequest(planned.call) })),
        Effect.succeed(
          tool.tool.needsApproval === true && planned.requiresApproval && Option.isNone(approval),
        ),
      );
      yield* Effect.forEach(hooks, admitFromHook, { discard: true, concurrency: 1 });
      // Written before the tool runs, so a step cut from here on can tell what it was running. A
      // call that cannot be written does not run.
      yield* store
        .callStarted({
          threadId,
          runId,
          toolCallId: call.id,
          name: planned.call.name,
          arguments: planned.written,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.andThen(
              Effect.logError("A tool call could not be recorded before it ran", error),
              refused(
                "call_not_recorded",
                "The call could not be recorded before it ran, so it did not run.",
              ),
            ),
          ),
        );
      return Run(
        planned.run({
          toolCallId: call.id,
          showOutput: (text) =>
            scope.emit({
              type: "CUSTOM",
              name: callOutputEvent,
              value: { toolCallId: call.id, text: latestOutput(text) },
            }),
        }),
      );
    }).pipe(
      Effect.catchTag("Decided", ({ admission }) =>
        Effect.succeed<Admission<StoredInterruptPayload>>(admission),
      ),
      Effect.mapError(asRunFailed),
    );
  };

  /**
   * The conversation saved at a step's end, without the rows of the calls it now holds: the step's
   * own, and the cut ones a message of it tells. The step counts as the run's progress.
   */
  const savedStep = (saved: ReadonlyArray<StoredMessage>, calls: ReadonlyArray<AnsweredCall>) =>
    Effect.flatMap(Ref.get(toldDisconnectedCalls), (told) =>
      store.saveEndedStep(run, saved, [...calls.map(({ call }) => call.id), ...told]),
    ).pipe(Effect.mapError(asRunFailed));

  /** The tool messages of the answered calls, in call order; `answered` already streamed them. */
  const results = (calls: ReadonlyArray<AnsweredCall>) =>
    Effect.forEach(calls, toolMessage, { concurrency: 1 });

  /**
   * A resume run first gives an answer to each call of the last assistant message that has none:
   * the user's answers decide those that waited, and the hooks see them again.
   */
  const resumeStep = Effect.fnUntraced(
    function* (current: ReadonlyArray<StoredMessage>) {
      const last = Arr.findLast(current, isAssistant);
      const answeredIds = HashSet.fromIterable(
        current.flatMap((message) => (isToolMessage(message) ? [message.toolCallId] : [])),
      );
      const offered = Option.match(last, {
        onNone: () => [],
        onSome: (assistant) => assistant.toolCalls ?? [],
      })
        .filter((call) => !HashSet.has(answeredIds, call.id))
        .map((call) => offeredCall(call.id, call.function.name, call.function.arguments));
      const scheduler = yield* stepScheduler<StoredInterruptPayload, RunFailed, R>({ answered });
      yield* Effect.forEach(offered, (call) => scheduler.offer(call.call, admission(call)), {
        discard: true,
        concurrency: 1,
      });
      // The response that made these calls finished long ago.
      const calls = answeredAndWaiting(
        offered.map(({ call }) => call),
        yield* scheduler.responseEnded(true),
      );
      const added = yield* results(calls.answered);
      const next = Option.match(last, {
        onNone: () => [...current, ...added],
        onSome: (assistant) => withToolResults(current, assistant, added),
      });
      yield* Ref.set(conversation, next);
      // Saved at each step's end, so a process that dies loses only the step it was cut in.
      yield* inBackground(savedStep(next, calls.answered));
      yield* Effect.transposeOption(
        Option.map(last, (message) =>
          stepEnded(StepEnded.Resume({ message, answered: calls.answered })),
        ),
      );
      return {
        conversation: next,
        next: Arr.match(calls.waiting, {
          onEmpty: () => Next.Continue(),
          onNonEmpty: (waiting) => Next.Interrupt({ waiting }),
        }),
      } satisfies StepResult;
    },
    Effect.scoped,
    Effect.mapError(asRunFailed),
  );

  /** A disconnected call with what the server sees of it; a call with a recorded end needs no check. */
  const checkedDisconnectedCall = (
    call: DisconnectedCall,
  ): Effect.Effect<CheckedDisconnectedCall> =>
    Option.match(call.end, {
      onSome: () => Effect.succeed<DisconnectedCallCheck>(DisconnectedCallCheck.NotChecked()),
      onNone: () =>
        spec
          .checkDisconnectedCall(call)
          .pipe(
            Effect.catch((error) =>
              Effect.as(
                Effect.logWarning("A disconnected tool call could not be checked", error),
                DisconnectedCallCheck.NotChecked(),
              ),
            ),
          ),
    }).pipe(Effect.map((check) => ({ call, check })));

  /** One model step: its events streamed, its calls run, its message and results kept. */
  const modelStep = Effect.fnUntraced(
    function* (before: ReadonlyArray<StoredMessage>) {
      yield* failIfBackgroundWriteFailed;
      // The calls of a step an earlier run was cut in, told once: their rows stay until the save of
      // this step, which runs in the background and may come after a later step looks.
      const told = yield* Ref.get(toldDisconnectedCalls);
      const rows = (yield* store.disconnectedCalls(threadId, runId)).filter(
        (call) => !HashSet.has(told, call.toolCallId),
      );
      // A run that stopped after its step's results were in the conversation but before the save
      // that deletes their rows left them; the model already reads those calls.
      const answeredIds = HashSet.fromIterable(
        before.flatMap((message) => (isToolMessage(message) ? [message.toolCallId] : [])),
      );
      const disconnected = rows.filter((call) => !HashSet.has(answeredIds, call.toolCallId));
      const disconnectedMessage = yield* Arr.match(disconnected, {
        onEmpty: () => Effect.succeed<ReadonlyArray<StoredMessage>>([]),
        onNonEmpty: (calls) =>
          Effect.forEach(calls, checkedDisconnectedCall, { concurrency: 1 }).pipe(
            Effect.flatMap((checked) =>
              Effect.flatMap(crypto.uuidV7(), spec.disconnectedCallsMessage(checked)),
            ),
            Effect.map(Arr.of),
          ),
      });
      const joined = yield* Effect.forEach(
        hooks.flatMap((hook) => hook.joining ?? []),
        (joining) => joining(scope, before),
        { concurrency: 1 },
      ).pipe(Effect.withSpan("RunLoop.joining"));
      const current = [...before, ...disconnectedMessage, ...joined.flat()];
      // Together: a run stopped between the two would delete the rows of calls whose message it
      // never saved.
      yield* Ref.set(conversation, current).pipe(
        Effect.andThen(
          Ref.set(
            toldDisconnectedCalls,
            HashSet.union(
              told,
              HashSet.fromIterable(Iterable.map(rows, (call) => call.toolCallId)),
            ),
          ),
        ),
        Effect.uninterruptible,
      );
      const stepTools = yield* tools.offered;
      // The time from here to the model call is the hooks' (related memories, compaction, images).
      const makeRequest = Effect.reduce(
        hooks.flatMap((hook) => hook.request ?? []),
        (): StepRequest => ({ system: spec.system, history: current, ...stepTools }),
        (sent, hook) => hook(scope, sent),
      ).pipe(Effect.withSpan("RunLoop.request"));
      const firstRequest = yield* makeRequest;
      const messageId = yield* crypto.uuidV7();
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const scheduler = yield* stepScheduler<StoredInterruptPayload, RunFailed, R>({ answered });
      const streamed = yield* SynchronizedRef.make(nothingStreamed);

      const writing = (state: Streamed, delta: string) =>
        Effect.gen(function* () {
          const text = state.text + delta;
          yield* emit({ type: "TEXT_MESSAGE_CONTENT", messageId, delta });
          const answer: AssistantMessage = {
            role: "assistant",
            id: messageId,
            createdAt,
            content: text,
            source: spec.source,
          };
          yield* Ref.set(partial, Option.some(answer));
          const now = yield* Clock.currentTimeMillis;
          const due = Option.match(state.lastSnapshot, {
            onNone: () => true,
            onSome: (at) => now - at >= snapshotIntervalMs,
          });
          // A reload while the answer is written shows what was written so far. The run's end waits
          // for it before saving, so it never lands over the final conversation. It keeps the
          // message telling disconnected calls, so it deletes their rows: a process that dies after it must
          // not tell them again.
          yield* toldDisconnectedCalls.pipe(
            Ref.get,
            Effect.flatMap((told) => store.saveStep(threadId, [...current, answer], [...told])),
            Effect.ignore({ log: "Warn" }),
            inBackground,
            Effect.when(Effect.succeed(due)),
          );
          return { ...state, text, lastSnapshot: due ? Option.some(now) : state.lastSnapshot };
        });

      const called = (state: Streamed, part: Response.ToolCallPart<string, unknown>) =>
        Effect.gen(function* () {
          const written = Option.getOrElse(
            Option.flatMap(decodePartOptions(part.metadata[optionsKey]), (options) =>
              Option.fromNullishOr(options.arguments),
            ),
            () => Option.getOrElse(encodeParams(part.params), () => "{}"),
          );
          // A provider that sends the arguments whole streams them here as one piece.
          yield* Effect.when(
            Effect.forEach(
              [
                {
                  type: "TOOL_CALL_START",
                  toolCallId: part.id,
                  toolCallName: part.name,
                  parentMessageId: messageId,
                },
                { type: "TOOL_CALL_ARGS", toolCallId: part.id, delta: written },
                { type: "TOOL_CALL_END", toolCallId: part.id },
              ] as const,
              emit,
              { discard: true, concurrency: 1 },
            ),
            Effect.succeed(!HashSet.has(state.streamedArguments, part.id)),
          );
          const offered = offeredCall(part.id, part.name, written);
          yield* scheduler.offer(offered.call, admission(offered));
          return { ...state, calls: [...state.calls, offered.call] };
        });

      const reasoningId = (block: string) => reasoningMessageId({ message: messageId, block });
      const onPart = (state: Streamed, part: Response.AnyPart) => {
        const kept: Streamed = { ...state, parts: Chunk.append(state.parts, part) };
        const emitted = (...events: ReadonlyArray<AgUiEvent>) =>
          Effect.as(Effect.forEach(events, emit, { discard: true, concurrency: 1 }), kept);
        return Match.value(part).pipe(
          Match.discriminators("type")({
            "text-start": () =>
              emitted({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" }),
            "text-delta": ({ delta }) => writing(kept, delta),
            "text-end": () => emitted({ type: "TEXT_MESSAGE_END", messageId }),
            "reasoning-start": ({ id }) =>
              emitted(
                { type: "REASONING_START", messageId: reasoningId(id) },
                { type: "REASONING_MESSAGE_START", messageId: reasoningId(id), role: "reasoning" },
              ),
            "reasoning-delta": ({ id, delta }) =>
              emitted({ type: "REASONING_MESSAGE_CONTENT", messageId: reasoningId(id), delta }),
            "reasoning-end": ({ id }) =>
              emitted(
                { type: "REASONING_MESSAGE_END", messageId: reasoningId(id) },
                { type: "REASONING_END", messageId: reasoningId(id) },
              ),
            "tool-params-start": ({ id, name }) =>
              Effect.as(
                emit({
                  type: "TOOL_CALL_START",
                  toolCallId: id,
                  toolCallName: name,
                  parentMessageId: messageId,
                }),
                { ...kept, streamedArguments: HashSet.add(kept.streamedArguments, id) },
              ),
            "tool-params-delta": ({ id, delta }) =>
              emitted({ type: "TOOL_CALL_ARGS", toolCallId: id, delta }),
            "tool-params-end": ({ id }) => emitted({ type: "TOOL_CALL_END", toolCallId: id }),
            // A call the provider ran is part of the message only.
            "tool-call": (call) =>
              call.providerExecuted ? Effect.succeed(kept) : called(kept, call),
          }),
          Match.orElse(() => Effect.succeed(kept)),
        );
      };

      const ask = (request: StepRequest) =>
        spec.model
          .streamText({
            prompt: toPrompt(request.history, request.system),
            toolkit: toolkitOf(request),
            disableToolCallResolution: true,
            toolCallValidation: "deferred",
          })
          .pipe(
            Stream.mapError(spec.modelFailure),
            Stream.runForEach((part) =>
              SynchronizedRef.updateEffect(streamed, (state) => onPart(state, part)),
            ),
          );
      const shortenRequest = hooks.flatMap((hook) => hook.tooLong ?? []);
      yield* ask(firstRequest).pipe(
        Effect.catch((failure) =>
          Effect.gen(function* () {
            const { parts } = yield* SynchronizedRef.get(streamed);
            const unanswered = Chunk.every(parts, ({ type }) => type === "response-metadata");
            if (
              failure.code !== contextLimitExceededCode ||
              !unanswered ||
              shortenRequest.length === 0
            ) {
              return yield* failure;
            }
            yield* Effect.logWarning(
              "The model's window is too small for a request; it is shortened",
            );
            yield* Effect.forEach(shortenRequest, (tooLong) => tooLong(scope), {
              discard: true,
              concurrency: 1,
            });
            yield* ask(yield* makeRequest);
          }),
        ),
      );

      const done = yield* SynchronizedRef.get(streamed);
      const parts = Chunk.toReadonlyArray(done.parts);
      const finish = Arr.findFirst(
        parts,
        (part): part is Response.FinishPart => part.type === "finish",
      );
      const model = Arr.findFirst(parts, (part) =>
        part.type === "response-metadata" ? Option.fromNullishOr(part.modelId) : Option.none(),
      );
      const calls = answeredAndWaiting(
        done.calls,
        yield* scheduler.responseEnded(Option.exists(finish, ({ reason }) => isComplete(reason))),
      );
      const message = Option.map(
        Arr.findFirst(fromPrompt(Prompt.fromResponseParts(parts)).history, isAssistant),
        ({ content, thinking, ...written }): AssistantMessage => {
          // A provider may open a thinking block it never writes; replay has nothing to send.
          const kept = (thinking ?? []).filter(
            (block) => block.content !== "" || block.signature !== undefined,
          );
          return {
            ...written,
            id: messageId,
            createdAt,
            content: content ?? null,
            ...optionalProperty("thinking", Arr.isReadonlyArrayNonEmpty(kept) ? kept : undefined),
            model: Option.getOrElse(model, () => spec.source.model),
            source: spec.source,
            ...optionalProperty(
              "finishReason",
              Option.getOrUndefined(Option.flatMap(finish, storedFinishReason)),
            ),
          };
        },
      );
      const added = yield* results(calls.answered);
      const next = [...current, ...Option.toArray(message), ...added];
      yield* Ref.set(conversation, next);
      yield* Ref.set(partial, Option.none());
      // Saved at each step's end, so a process that dies loses only the step it was cut in. It goes
      // after the answer's snapshots, which would otherwise land over it.
      yield* inBackground(savedStep(next, calls.answered));

      yield* Effect.transposeOption(
        Option.flatMap(finish, (part) =>
          Option.map(usageOf(part.usage), (used) =>
            Ref.update(usage, (total) => Option.some(addUsage(total, used))).pipe(
              Effect.andThen(
                Effect.forEach(
                  hooks.flatMap((hook) => hook.usage ?? []),
                  (hook) => hook(scope, part.usage, spec.source),
                  { discard: true, concurrency: 1 },
                ),
              ),
            ),
          ),
        ),
      );
      yield* Effect.transposeOption(
        Option.map(message, (written) =>
          stepEnded(StepEnded.Model({ message: written, answered: calls.answered })),
        ),
      );
      return {
        conversation: next,
        next: Arr.match(calls.waiting, {
          onEmpty: () =>
            Option.exists(finish, ({ reason }) => reason === "tool-calls")
              ? Next.Continue()
              : Next.Finish(),
          onNonEmpty: (waiting) => Next.Interrupt({ waiting }),
        }),
      } satisfies StepResult;
    },
    Effect.scoped,
    Effect.mapError(asRunFailed),
  );

  const commitResumes = store.commitInterrupts(resumed.map(({ answer }) => answer));

  /** The run waits for the user: its interrupts are asked and its rows saved. */
  const interrupted = (
    saved: ReadonlyArray<StoredMessage>,
    waiting: Arr.NonEmptyReadonlyArray<StoredInterruptPayload>,
  ) =>
    Effect.gen(function* () {
      yield* backgroundWritesDone;
      yield* commitResumes;
      yield* store.createInterrupts(run, waiting);
      yield* store.endRun(runId, RunEnd.Interrupted(), yield* Ref.get(usage));
      yield* store.saveThread(threadId, saved);
      yield* ended(RunEnd.Interrupted(), saved);
      yield* emit({
        type: "RUN_FINISHED",
        threadId,
        runId,
        outcome: { type: "interrupt", interrupts: waiting },
      });
    }).pipe(Effect.mapError(asRunFailed), Effect.uninterruptible);

  const finished = (saved: ReadonlyArray<StoredMessage>) =>
    Effect.gen(function* () {
      yield* backgroundWritesDone;
      yield* store.saveThread(threadId, saved);
      yield* commitResumes;
      yield* store.endRun(runId, RunEnd.Completed(), yield* Ref.get(usage));
      yield* ended(RunEnd.Completed(), saved);
      yield* emit({ type: "RUN_FINISHED", threadId, runId });
    }).pipe(Effect.mapError(asRunFailed), Effect.uninterruptible);

  const after = (step: StepResult): Effect.Effect<void, RunFailed, R> =>
    Next.$match(step.next, {
      Interrupt: ({ waiting }) => interrupted(step.conversation, waiting),
      Continue: () =>
        Effect.forEach(
          hooks.flatMap((hook) => hook.finishes ?? []),
          (hook) => hook(scope, step.conversation),
          { concurrency: 1 },
        ).pipe(
          Effect.map((answers) => answers.includes(true)),
          Effect.flatMap((finish) =>
            finish
              ? finished(step.conversation)
              : Effect.forEach(
                  hooks.flatMap((hook) => hook.continues ?? []),
                  (hook) => hook(scope, step.conversation),
                  { discard: true, concurrency: 1 },
                ).pipe(Effect.andThen(modelStep(step.conversation)), Effect.flatMap(after)),
          ),
        ),
      Finish: () => finished(step.conversation),
    });

  /** Saves the conversation as it was when the run stopped, with the answer it was writing. */
  const savedAt = (stopReason: "error" | "aborted") =>
    Effect.gen(function* () {
      // A failed background write is the reason the run stopped, or it stops it anyway.
      yield* backgroundWritesDone.pipe(Effect.ignore({ log: "Warn" }));
      const saved = [
        ...(yield* Ref.get(conversation)),
        ...Option.toArray(
          Option.map(yield* Ref.get(partial), (answer): AssistantMessage => ({
            ...answer,
            stopReason,
          })),
        ),
      ];
      // The disconnected calls this run told go with the message that tells them. The calls of the step the
      // run stopped in stay, for the thread's next run to tell.
      yield* store.saveStep(threadId, saved, [...(yield* Ref.get(toldDisconnectedCalls))]);
      return saved;
    });

  const stoppedAt = (stopReason: "error" | "aborted", end: RunEnd) =>
    Effect.gen(function* () {
      const saved = yield* savedAt(stopReason);
      yield* store.endRun(runId, end, yield* Ref.get(usage));
      yield* ended(end, saved);
    }).pipe(Effect.ignore({ log: "Warn" }));

  /**
   * The service shut down: the run stays running, as a crash leaves it, so the next start closes
   * it and goes on with its conversation. Its end, hooks and events are that start's.
   */
  const leftOpen = savedAt("aborted").pipe(Effect.asVoid, Effect.ignore({ log: "Warn" }));

  const failedWith = (failure: RunFailed) =>
    Effect.gen(function* () {
      yield* stoppedAt(
        "error",
        RunEnd.Failed({ message: failure.message, code: Option.fromNullishOr(failure.code) }),
      );
      yield* emit({
        type: "RUN_ERROR",
        message: failure.message,
        ...optionalProperty("code", failure.code),
      });
    });

  const aborted = stoppedAt("aborted", RunEnd.Aborted()).pipe(
    Effect.andThen(emit({ type: "RUN_FINISHED", threadId, runId, outcome: { type: "cancelled" } })),
  );

  /**
   * The user cancelled the run. A run interrupted without it was stopped by the server: by its
   * service's shutdown when the run's signal says so, or else for another reason.
   */
  const cancelled = yield* Ref.make(false);
  const byShutdown = () => input.signal !== undefined && abortedByShutdown(input.signal);

  const stopped = (cause: Cause.Cause<RunFailed>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.flatMap(Ref.get(cancelled), (byUser) =>
          byUser
            ? aborted
            : byShutdown()
              ? leftOpen
              : failedWith(
                  RunFailed.make({ message: serverRestartedMessage, code: serverRestartedCode }),
                ),
        )
      : cause.pipe(
          Cause.findErrorOption,
          Option.getOrElse(() => RunFailed.make({ message: "The run stopped unexpectedly." })),
          failedWith,
        );

  const running = Effect.gen(function* () {
    yield* Ref.set(
      usage,
      yield* store.startRun({ ...run, resumesDisconnected: input.resumesDisconnected ?? false }),
    );
    yield* emit({
      type: "RUN_STARTED",
      threadId,
      runId,
      ...optionalProperty(
        "parentRunId",
        Option.getOrUndefined(Option.map(Arr.head(resumed), ({ interrupt }) => interrupt.runId)),
      ),
    });
    yield* store.saveThread(threadId, input.conversation);
    yield* Effect.forEach(
      hooks.flatMap((hook) => hook.started ?? []),
      (hook) => hook(scope, resumed),
      { discard: true, concurrency: 1 },
    ).pipe(Effect.withSpan("RunLoop.started"));
    const first = Arr.isReadonlyArrayNonEmpty(resumed)
      ? yield* resumeStep(input.conversation)
      : yield* modelStep(input.conversation);
    yield* after(first);
  }).pipe(
    Effect.mapError(asRunFailed),
    Effect.onExit(Exit.match({ onSuccess: () => Effect.void, onFailure: stopped })),
  );

  const fiber = yield* Effect.forkChild(running);
  yield* Effect.forkChild(
    input.cancel.pipe(
      Effect.andThen(Ref.set(cancelled, true)),
      Effect.andThen(Fiber.interrupt(fiber)),
    ),
  );
  yield* Fiber.await(fiber);
});

/**
 * The events of a run, which keeps its rows as it goes. A resume the pending interrupts refuse
 * streams only its `RUN_ERROR` and starts no run.
 */
export const runChat: {
  (
    input: RunInput,
  ): <R>(
    spec: RunSpec<R>,
  ) => Stream.Stream<AgUiEvent, never, R | RunStore | SecureRandom.SecureRandom>;
  <R>(
    spec: RunSpec<R>,
    input: RunInput,
  ): Stream.Stream<AgUiEvent, never, R | RunStore | SecureRandom.SecureRandom>;
} = EffectFunction.dual(2, runChatBody);
function runChatBody<R>(
  spec: RunSpec<R>,
  input: RunInput,
): Stream.Stream<AgUiEvent, never, R | RunStore | SecureRandom.SecureRandom> {
  return Stream.callback<AgUiEvent, never, R | RunStore | SecureRandom.SecureRandom>((queue) => {
    // Every event says when it was sent, as AG-UI's `timestamp` allows.
    const emit = (event: AgUiEvent) =>
      Effect.flatMap(Clock.currentTimeMillis, (timestamp) =>
        Effect.asVoid(Queue.offer(queue, { ...event, timestamp })),
      );
    const refuse = ({ message, code }: ResumeRejected | RunFailed) =>
      emit({ type: "RUN_ERROR", message, ...optionalProperty("code", code) });
    return RunStore.use((store) => store.pendingInterrupts(input.threadId)).pipe(
      Effect.mapError(asRunFailed),
      Effect.flatMap((pending) => resumeAnswers(pending, input.resume)),
      Effect.matchEffect({
        onFailure: refuse,
        onSuccess: (resumed) => runAccepted(spec, input, emit, resumed),
      }),
      Effect.ensuring(Queue.end(queue)),
    );
  });
}
