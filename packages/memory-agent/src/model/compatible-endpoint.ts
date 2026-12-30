import { OpenAiClient } from "@effect/ai-openai-compat";
import {
  Array as Arr,
  Context,
  Effect,
  type JsonSchema,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { AiError, LanguageModel, type Prompt, type Response, Tool } from "effect/ai";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  type HttpClientResponse,
} from "effect/http";
import { JsonValue } from "../json.ts";
import { optionalProperty } from "../optional-property.ts";
import type { ShownFailure } from "../providers/contracts.ts";
import {
  reservedOutput,
  type CompatibleEndpointConfiguration,
} from "../providers/compatible-endpoint-settings.ts";
import { errorCodesOf } from "../runtime/failure-tag.ts";
import { contextLimitExceededCode, type RunFailureCode } from "../runtime/shown-failure.ts";
import { isTruthy } from "../truthy.ts";
import { providerPrompt, type ReplayTarget } from "./history.ts";
import { optionsKey, partOptions, toolResultContent, type StoredContent } from "./prompt.ts";
import { collectResponse } from "./response.ts";
import { shownReason } from "./shown-failure.ts";
import { toolParameters } from "./tool-schema.ts";

/**
 * An OpenAI-compatible Chat Completions endpoint as an Effect `LanguageModel`. The golden requests
 * under `tests/model/__golden__` keep the request body for each history, so a conversation goes on
 * with the requests it sent before. `OpenAiClient` sends the request and splits the events.
 */

/**
 * Why this engine refused or failed a compatible request, carried in the `AiError`
 * (`compatibleEndpointFailure`). The message is fixed text without URLs, headers or payloads.
 */
export const CompatibleEndpointRunRequestFailedReason = Schema.TaggedUnion({
  /** The run was released before the request went out. */
  Cancelled: {},
  KeychainUnavailable: {},
  ContextLimitExceeded: {},
  ToolCallingDisabled: {},
  /** fetch failed; `codes` are the Node/undici transport codes along its cause chain. */
  Transport: { codes: Schema.Array(Schema.String) },
  /**
   * The answer stopped before it finished and before `[DONE]`: the connection closed or dropped.
   * `codes` are the transport codes of a dropped body read, which only its log line knows.
   */
  Disconnected: { codes: Schema.Array(Schema.String) },
});
export class CompatibleEndpointRunRequestFailed extends Schema.TaggedError<
  CompatibleEndpointRunRequestFailed,
  { readonly brand: unique symbol }
>()("CompatibleEndpointRunRequestFailed", {
  reason: CompatibleEndpointRunRequestFailedReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return CompatibleEndpointRunRequestFailedReason.match(this.reason, {
      Cancelled: () => "CompatibleEndpoint run cancelled",
      KeychainUnavailable: () => "CompatibleEndpoint keychain unavailable",
      ContextLimitExceeded: () => "CompatibleEndpoint context limit exceeded",
      ToolCallingDisabled: () => "CompatibleEndpoint tool calling is disabled",
      Transport: (reason) =>
        `CompatibleEndpoint API request failed: ${
          reason.codes.length > 0 ? reason.codes.join(" <- ") : "transport failure"
        }`,
      Disconnected: (reason) =>
        `CompatibleEndpoint API connection closed before the answer finished${
          reason.codes.length > 0 ? `: ${reason.codes.join(" <- ")}` : ""
        }`,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------------------------

/** Two 32-bit lanes in base 36, for ids that must be short. */
const hashToolCallId = (id: string) => {
  const seed: readonly [number, number] = [3735928559, 1103547991];
  // Each UTF-16 code unit, as `charCodeAt` reads them.
  const [lane1, lane2] = Arr.reduce(
    Arr.makeBy(id.length, (index) => id.charCodeAt(index)),
    seed,
    ([h1, h2], character) =>
      [Math.imul(h1 ^ character, 2654435761), Math.imul(h2 ^ character, 1597334677)] as const,
  );
  const h1 =
    Math.imul(lane1 ^ (lane1 >>> 16), 2246822507) ^ Math.imul(lane2 ^ (lane2 >>> 13), 3266489909);
  const h2 =
    Math.imul(lane2 ^ (lane2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
};

const idSafe = (text: string) => text.replace(/[^a-zA-Z0-9_-]/g, "_");

/** A first id: the call and item ids of `call|item`, joined while they stay short. */
const joinedToolCallId = (id: string) =>
  Option.match(
    Option.liftPredicate(id.indexOf("|"), (separator) => separator !== -1),
    {
      onNone: () => id,
      onSome: (separator) => {
        const call = idSafe(id.slice(0, separator));
        const item = idSafe(id.slice(separator + 1));
        const combined = item === "" ? call : `${call}_${item}`;
        return combined.length <= 40
          ? combined
          : `${call.slice(0, 31)}_${hashToolCallId(id).slice(0, 8)}`;
      },
    },
  );

/** The id another model's call gets: one Chat Completions endpoints accept. */
const compatibleEndpointToolCallId = (id: string, attempt: number) =>
  attempt > 0
    ? `${idSafe(id.split("|")[0] ?? "").slice(0, 31) || "call"}_${hashToolCallId(
        `${id}:${attempt}`,
      ).slice(0, 8)}`
    : joinedToolCallId(id);

/** The model a compatible request goes to; answers any other model wrote are replayed as foreign. */
export const compatibleEndpointTarget = (model: string): ReplayTarget => ({
  source: { provider: "openai-compatible", api: "openai-completions", model },
  toolCallId: compatibleEndpointToolCallId,
});

// ---------------------------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------------------------

type ChatMessage = OpenAiClient.ChatCompletionRequestMessage;
type ChatContentPart = OpenAiClient.ChatCompletionContentPart;
type ChatTool = {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string | undefined;
    readonly parameters: JsonSchema.JsonSchema;
    readonly strict: false;
  };
};

/**
 * The request as `OpenAiClient` sends it. The stream fields are already in their place, so the
 * client's own copies keep the key order.
 */
export type CompatibleEndpointPayload = {
  readonly max_tokens?: number;
  readonly model: string;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly tools?: ReadonlyArray<ChatTool>;
  readonly stream: true;
  readonly stream_options: { readonly include_usage: true };
  readonly reasoning_effort?: string;
};

const invalidRequest = (description: string) =>
  AiError.make({
    module: "CompatibleEndpointLanguageModel",
    method: "streamText",
    reason: AiError.InvalidRequestError.make({ description }),
  });

type ImageSource = Extract<
  Exclude<StoredContent, string>[number],
  { readonly type: "image" }
>["source"];

/** A stored image as an `image_url` part; base64 data becomes a data URL. */
const imageUrlPart = (source: ImageSource): ChatContentPart => ({
  type: "image_url",
  image_url: {
    url:
      source.type === "data" && !source.value.startsWith("data:")
        ? `data:${isTruthy(source.mimeType) ? source.mimeType : "application/octet-stream"};base64,${source.value}`
        : source.value,
    detail: "auto",
  },
});

/** The stored image `toPrompt` made a file part of. */
const imageSource = (part: Prompt.FilePart): ImageSource => {
  const options = partOptions(part);
  // `toPrompt` keeps image data as the stored string.
  const value = String(part.data);
  return options.url === true
    ? {
        type: "url",
        value,
        ...optionalProperty("mimeType", options.untyped === true ? undefined : part.mediaType),
      }
    : { type: "data", value, mimeType: part.mediaType };
};

/** Tool result content: text stays text, and parts go as their JSON unless one is an image. */
const toolContent = (content: StoredContent) =>
  Match.value(content).pipe(
    Match.when(Predicate.isString, (text) => text),
    Match.when(
      (parts: Exclude<StoredContent, string>) => !parts.some((part) => part.type === "image"),
      (parts) => JSON.stringify(parts),
    ),
    Match.orElse((parts) => {
      const text = parts.flatMap((part) => (part.type === "text" ? [part.content] : [])).join("");
      return text === "" ? "(see attached image)" : text;
    }),
  );

/** The images of tool result content, which go to the model in a user message after it. */
const toolImages = (content: StoredContent): Array<ChatContentPart> =>
  Predicate.isString(content)
    ? []
    : content.flatMap((part) => (part.type === "image" ? [imageUrlPart(part.source)] : []));

/** The arguments as the model sent them; the encoded parameters for a call made elsewhere. */
const callArguments = (part: Prompt.ToolCallPart) =>
  partOptions(part).arguments ?? JSON.stringify(part.params);

/**
 * What a part an image-blind model reads instead of an image: an earlier message's image becomes a
 * note, so a conversation can continue on the model without pretending it saw anything.
 * A new statement's image is refused before a run starts (`AgentChat`).
 */
const imagePlaceholder: ChatContentPart = { type: "text", text: "[image from an earlier message]" };

/** A part as the model reads it: text and images when it reads images, otherwise text only. */
const asImagePart =
  (readsImages: boolean) =>
  (part: ChatContentPart): ChatContentPart =>
    readsImages || part.type !== "image_url" ? part : imagePlaceholder;

const userMessage = (
  message: Prompt.UserMessage,
  readsImages: boolean,
): Effect.Effect<ChatMessage, AiError.AiError> =>
  Option.match(
    Option.filter(
      Arr.head(message.content),
      (part): part is Prompt.TextPart => part.type === "text" && message.content.length === 1,
    ),
    {
      // A message of one text part goes as plain text.
      onSome: (only) =>
        Effect.succeed(only.text).pipe(
          Effect.filterOrFail(
            (text) => text !== "",
            () =>
              invalidRequest(
                "User message for openai-compatible has empty text content. Empty user messages would produce a paid request with no input; provide non-empty content or omit the message.",
              ),
          ),
          Effect.map((text): ChatMessage => ({ role: "user", content: text })),
        ),
      onNone: () =>
        Effect.succeed(message.content).pipe(
          Effect.filterOrFail(
            (parts) => parts.length > 0,
            () =>
              invalidRequest(
                "User message for openai-compatible has no content parts. Empty user messages would produce a paid request with no input; provide at least one text/image/audio part or omit the message.",
              ),
          ),
          Effect.map((parts): ChatMessage => ({
            role: "user",
            content: parts.map((part) =>
              Match.value(part).pipe(
                Match.discriminatorsExhaustive("type")({
                  text: (text): ChatContentPart => ({ type: "text", text: text.text }),
                  file: (file) => asImagePart(readsImages)(imageUrlPart(imageSource(file))),
                }),
              ),
            ),
          })),
        ),
    },
  );

/**
 * An assistant message, with the reasoning it streamed sent back in `reasoning_content`: chat
 * templates that keep thinking between tool calls (GLM on vLLM) read it there. Another model's
 * reasoning is already text here (`providerPrompt`).
 */
const assistantMessage = (message: Prompt.AssistantMessage): ChatMessage => {
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  const reasoning = message.content
    .flatMap((part) => (part.type === "reasoning" ? [part.text] : []))
    .join("");
  const toolCalls = message.content.flatMap((part) =>
    part.type === "tool-call" && !part.providerExecuted
      ? [
          {
            id: part.id,
            type: "function" as const,
            function: { name: part.name, arguments: callArguments(part) },
          },
        ]
      : [],
  );
  return {
    role: "assistant",
    content: toolCalls.length > 0 && text === "" ? null : text,
    ...optionalProperty("reasoning_content", reasoning === "" ? undefined : reasoning),
    ...optionalProperty("tool_calls", toolCalls.length > 0 ? toolCalls : undefined),
  };
};

/** The images still waiting after a message, and the messages it sends. */
type Sending = readonly [
  ReadonlyArray<ChatContentPart>,
  ReadonlyArray<Effect.Effect<ChatMessage, AiError.AiError>>,
];

/**
 * The Chat Completions messages for a prompt that is already the provider prompt: the system
 * prompts joined first, and each tool result's images in a user message after the results. An
 * image-blind model reads placeholders instead of the images.
 */
const chatMessages = (prompt: Prompt.Prompt, readsImages: boolean) => {
  const system = prompt.content.flatMap((message) =>
    message.role === "system" ? [message.content] : [],
  );
  /** The images waiting for a message that is not a tool result, as a user message. */
  const imagesMessage = (images: ReadonlyArray<ChatContentPart>) =>
    images.length > 0
      ? [
          Effect.succeed<ChatMessage>({
            role: "user",
            content: images.map(asImagePart(readsImages)),
          }),
        ]
      : [];
  const [waiting, sent] = Arr.mapAccum(
    prompt.content,
    Arr.empty<ChatContentPart>(),
    (images: ReadonlyArray<ChatContentPart>, message): Sending =>
      Match.value(message).pipe(
        Match.discriminatorsExhaustive("role")({
          system: (): Sending => [images, []],
          user: (user): Sending => [[], [...imagesMessage(images), userMessage(user, readsImages)]],
          assistant: (assistant): Sending => [
            [],
            [...imagesMessage(images), Effect.succeed(assistantMessage(assistant))],
          ],
          tool: (tool): Sending => {
            const results = tool.content
              .filter((part): part is Prompt.ToolResultPart => part.type === "tool-result")
              .map((part) => [part.id, toolResultContent(part)] as const);
            return [
              [...images, ...results.flatMap(([, content]) => toolImages(content))],
              results.map(([id, content]) =>
                Effect.succeed<ChatMessage>({
                  role: "tool",
                  tool_call_id: id,
                  content: toolContent(content),
                }),
              ),
            ];
          },
        }),
      ),
  );
  return Effect.all(
    [
      ...(system.length > 0
        ? [Effect.succeed<ChatMessage>({ role: "system", content: system.join("\n") })]
        : []),
      ...sent.flat(),
      ...imagesMessage(waiting),
    ],
    { concurrency: 1 },
  );
};

/**
 * Tools go with the schema they were written with and `strict: false`. Strict mode makes optional
 * fields required and nullable, and local models then guess values.
 */
const chatTools = (tools: ReadonlyArray<Tool.Any>): Array<ChatTool> =>
  tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: Tool.getDescription(tool),
      parameters: toolParameters(tool),
      strict: false,
    },
  }));

/** What a compatible request is made of. */
export interface CompatibleEndpointRequest {
  readonly endpoint: CompatibleEndpointConfiguration;
  /** `default` sends none and leaves the server's own effort. */
  readonly reasoningEffort: string;
  /** The provider prompt (`providerPrompt` with `compatibleEndpointTarget`). */
  readonly prompt: Prompt.Prompt;
  readonly tools: ReadonlyArray<Tool.Any>;
}

/** The request body; its key order is part of what the golden requests keep. */
export const compatibleEndpointBody = Effect.fnUntraced(function* (
  request: CompatibleEndpointRequest,
) {
  const { endpoint } = request;
  const tools = endpoint.toolCalling ? chatTools(request.tools) : [];
  return {
    ...optionalProperty("max_tokens", endpoint.outputBudget ?? undefined),
    model: endpoint.model,
    messages: yield* chatMessages(request.prompt, endpoint.imageInput === true),
    ...optionalProperty("tools", tools.length > 0 ? tools : undefined),
    stream: true,
    stream_options: { include_usage: true },
    ...optionalProperty(
      "reasoning_effort",
      request.reasoningEffort === "default" ? undefined : request.reasoningEffort,
    ),
  } satisfies CompatibleEndpointPayload;
});

/**
 * The tokens one image part counts for in the local context guard, as other chat apps budget
 * images instead of counting their base64 characters.
 */
const tokensPerImage = 1_000;

/**
 * The image parts of a Chat Completions message, in user content and in tool results' trailing
 * user messages.
 */
const imagesIn = (message: ChatMessage): number =>
  Array.isArray(message.content)
    ? Arr.countBy(message.content, (part) => part.type === "image_url")
    : 0;

/** A message as the guard measures it: its image parts without their URLs, which `tokensPerImage` counts instead. */
const withoutImageData = (message: ChatMessage): ChatMessage =>
  message.role === "user" && Array.isArray(message.content)
    ? {
        ...message,
        content: message.content.map((part) =>
          part.type === "image_url" ? { ...part, image_url: { ...part.image_url, url: "" } } : part,
        ),
      }
    : message;

/**
 * The local context guard: a quarter token per ASCII character of the body, one per other
 * character, and a fixed budget per image part instead of their base64 characters. It also counts
 * the tool schemas, as the request carries them.
 *
 * When the request would not fit, the images older than the newest one leave in one generous pass,
 * each as the placeholder an image-blind model reads, so a conversation can continue instead of
 * ending at the guard; the newest image is what the request is about and never leaves. A request that
 * still does not fit is refused (`ContextLimitExceeded`), as one without images is.
 */
const withinContext = (
  payload: CompatibleEndpointPayload,
  endpoint: CompatibleEndpointConfiguration,
): Option.Option<CompatibleEndpointPayload> => {
  const measure = (messages: ReadonlyArray<ChatMessage>) => {
    // A data URL is several hundred thousand characters for one photo; counted as text, one image
    // would fill a 64k window.
    const body = JSON.stringify({ ...payload, messages: messages.map(withoutImageData) });
    // Characters are code points, as `for...of` reads them.
    const ascii = body.replace(/\P{ASCII}+/gu, "").length;
    const other = Array.from(body.replace(/\p{ASCII}+/gu, "")).length;
    const images = messages.reduce((count, message) => count + imagesIn(message), 0);
    return Math.ceil(ascii * 0.25 + other) + images * tokensPerImage;
  };
  const budget = endpoint.contextWindow - reservedOutput(endpoint.outputBudget);
  if (measure(payload.messages) <= budget) return Option.some(payload);
  // Without an image to trade away the request is refused, as it was before the guard slimmed one.
  const newest = Arr.findLastIndex(payload.messages, (message) => imagesIn(message) > 0);
  if (Option.isNone(newest)) return Option.none();
  const slimmed: CompatibleEndpointPayload = {
    ...payload,
    messages: payload.messages.map((message, index) =>
      index < newest.value && message.role === "user" && Array.isArray(message.content)
        ? {
            role: "user" as const,
            content: message.content.map((part) =>
              part.type === "image_url" ? imagePlaceholder : part,
            ),
          }
        : message,
    ),
  };
  return measure(slimmed.messages) <= budget ? Option.some(slimmed) : Option.none();
};

/**
 * The request's shape for a template's "No user query found in messages" error: counts, roles,
 * the model and what kind of user content it sent, never the content.
 */
const requestDiagnostic = (payload: CompatibleEndpointPayload) => {
  const { messages } = payload;
  const count = (role: ChatMessage["role"]) =>
    Arr.countBy(messages, (message) => message.role === role);
  const userContent = messages.flatMap((message) =>
    message.role === "user"
      ? [
          Match.value(message.content).pipe(
            Match.when(Predicate.isString, (content) => {
              const text = content.trim();
              const wrapped =
                text.startsWith("<tool_response>") && text.endsWith("</tool_response>");
              return `text:${content.length}:${wrapped ? "tool-response" : "plain"}`;
            }),
            Match.when(Match.null, () => "empty"),
            Match.orElse((parts) => `parts:${parts.length}`),
          ),
        ]
      : [],
  );
  return [
    `CompatibleEndpoint request messages: total=${messages.length}, user=${count("user")}, assistant=${count("assistant")}, tool=${count("tool")}, first=${messages[0]?.role ?? "none"}, last=${messages.at(-1)?.role ?? "none"}`,
    `model=${payload.model}, toolDefinitions=${payload.tools?.length ?? 0}, userContent=[${userContent.join(",")}]`,
  ].join(", ");
};

// ---------------------------------------------------------------------------------------------
// Response stream
// ---------------------------------------------------------------------------------------------

type Part = Response.StreamPartEncoded;

/** A field the stream reads only when it is a string; anything else counts as absent. */
const Loose = Schema.optionalKey(JsonValue);

const ToolCallDelta = Schema.Struct({
  index: Loose,
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  function: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        name: Schema.optionalKey(Schema.NullOr(Schema.String)),
        arguments: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const Chunk = Schema.Struct({
  id: Loose,
  model: Loose,
  choices: Schema.Struct({
    delta: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          content: Schema.optionalKey(Schema.NullOr(Schema.String)),
          tool_calls: ToolCallDelta.pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
          reasoning_content: Loose,
          reasoning: Loose,
          reasoning_text: Loose,
        }),
      ),
    ),
    finish_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }).pipe(Schema.Array, Schema.NullOr, Schema.optionalKey),
  usage: Loose,
  error: Loose,
});
type Chunk = typeof Chunk.Type;
const decodeChunk = Schema.decodeUnknownOption(Chunk);

const Count = Schema.optionalKey(Schema.NullOr(Schema.Finite));
/** Usage as the endpoint reports it; other shapes count as no usage. */
const Usage = Schema.Struct({
  prompt_tokens: Count,
  completion_tokens: Count,
  cached_tokens: Count,
  prompt_tokens_details: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ cached_tokens: Count, cache_write_tokens: Count })),
  ),
  completion_tokens_details: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ reasoning_tokens: Count })),
  ),
});
type Usage = typeof Usage.Type;
const decodeUsage = Schema.decodeUnknownOption(Usage);

/** The finish reasons the stream accepts, as Chat Completions names them. */
const FinishReason = Schema.Literals([
  "stop",
  "length",
  "content_filter",
  "tool_calls",
  "function_call",
]);
type FinishReason = typeof FinishReason.Type;
const isFinishReason = Schema.is(FinishReason);
const finishReasons = {
  stop: "stop",
  length: "length",
  content_filter: "content-filter",
  tool_calls: "tool-calls",
  function_call: "tool-calls",
} as const satisfies { readonly [reason in FinishReason]: Response.FinishReason };

const invalidOutput = (description: string) =>
  AiError.make({
    module: "CompatibleEndpointLanguageModel",
    method: "streamText",
    reason: AiError.InvalidOutputError.make({ description }),
  });

/** An `error` event's message as the OpenAI SDK made it. */
const errorMessage = (error: JsonValue) =>
  Option.liftPredicate(error, Predicate.isObject).pipe(
    Option.map((object) => object["message"]),
    Option.filter((message) => isTruthy(message)),
    Option.match({
      onNone: () => JSON.stringify(error),
      onSome: (message) => (Predicate.isString(message) ? message : JSON.stringify(message)),
    }),
  );

/** An `error` event in the stream. */
const providerError = (error: JsonValue) =>
  AiError.make({
    module: "CompatibleEndpointLanguageModel",
    method: "streamText",
    reason: AiError.UnknownError.make({ description: errorMessage(error) }),
  });

const toolCallingDisabled = () =>
  CompatibleEndpointRunRequestFailed.make({
    reason: CompatibleEndpointRunRequestFailedReason.cases.ToolCallingDisabled.make({}),
  });

const decodeArguments = Schema.decodeOption(Schema.fromJsonString(JsonValue));
/** The parameters of the arguments: `{}` for none or a non-object, the text when they do not parse. */
const paramsOf = (serialized: string) =>
  serialized === ""
    ? {}
    : Option.match(decodeArguments(serialized), {
        onNone: () => serialized,
        onSome: (parsed) => (Predicate.isObject(parsed) ? parsed : {}),
      });

/** Stream part metadata this engine reads: the arguments as the model sent them. */
const argumentsMetadata = (serialized: string) => ({
  metadata: { [optionsKey]: { arguments: serialized } },
});

const finishUsage = (usage: Option.Option<Usage>) =>
  Option.match(usage, {
    onNone: () => ({ inputTokens: {}, outputTokens: {} }),
    onSome: (counted) => {
      const total = counted.prompt_tokens ?? 0;
      const cacheRead =
        counted.prompt_tokens_details?.cached_tokens || counted.cached_tokens || undefined;
      const cacheWrite = counted.prompt_tokens_details?.cache_write_tokens || undefined;
      return {
        inputTokens: {
          total,
          uncached: total - (cacheRead ?? 0) - (cacheWrite ?? 0),
          ...optionalProperty("cacheRead", cacheRead),
          ...optionalProperty("cacheWrite", cacheWrite),
        },
        outputTokens: {
          total: counted.completion_tokens ?? 0,
          ...optionalProperty(
            "reasoning",
            counted.completion_tokens_details?.reasoning_tokens || undefined,
          ),
        },
      };
    },
  });

/** The slot a call's deltas go to, and the id and name the call has so far. */
interface CallSlot {
  readonly index: number;
  readonly id: string;
  readonly name: string;
}

/** A call the stream is sending. */
interface StreamingCall extends CallSlot {
  readonly arguments: string;
  /** Whether its start went out; that waits for its id and name. */
  readonly started: boolean;
}

/**
 * What the stream has sent so far: one reasoning block until the text starts, one text block until
 * the finish reason, and calls that start once their id and name are known and end at the finish
 * reason. A call that never got both is dropped.
 */
interface Translation {
  readonly chunks: number;
  readonly textId: Option.Option<string>;
  readonly texts: number;
  readonly reasoningId: Option.Option<string>;
  readonly reasonings: number;
  readonly responseId: Option.Option<string>;
  readonly modelId: Option.Option<string>;
  readonly usage: Option.Option<Usage>;
  /** Whether the last chunk carried usage and no choice. */
  readonly endsWithUsage: boolean;
  readonly finishReason: Option.Option<string>;
  /** Whether the server sent `[DONE]`: an unfinished stream that ends before it was cut. */
  readonly doneReceived: boolean;
  readonly endedCalls: number;
  /** The open calls, in the order their slots came. */
  readonly calls: ReadonlyArray<StreamingCall>;
  /** The call the last delta went to; it stays after the calls end. */
  readonly latest: Option.Option<CallSlot>;
}

const initialTranslation: Translation = {
  chunks: 0,
  textId: Option.none(),
  texts: 0,
  reasoningId: Option.none(),
  reasonings: 0,
  responseId: Option.none(),
  modelId: Option.none(),
  usage: Option.none(),
  endsWithUsage: false,
  finishReason: Option.none(),
  doneReceived: false,
  endedCalls: 0,
  calls: [],
  latest: Option.none(),
};

/** The state after a step, and the parts it sends. */
type Translated = readonly [Translation, ReadonlyArray<Part>];
type Translating = Result.Result<Translated, AiError.AiError | CompatibleEndpointRunRequestFailed>;
type Step = (state: Translation) => Translating;

const emit = (state: Translation, parts: ReadonlyArray<Part> = []): Translating =>
  Result.succeed<Translated>([state, parts]);

/** Runs `steps` in order, each on the state the one before left; their parts go out in order. */
const translateAll = (state: Translation, steps: ReadonlyArray<Step>) =>
  Arr.reduce(steps, emit(state), (done, step) =>
    Result.flatMap(done, ([current, parts]) =>
      Result.map(step(current), ([after, added]): Translated => [after, [...parts, ...added]]),
    ),
  );

/** A field's text, when it is a string that is not empty. */
const nonEmptyText = (value: JsonValue | undefined) =>
  Option.filter(Option.liftPredicate(value, Predicate.isString), (text) => text !== "");

const closeText: Step = (state) =>
  Option.match(state.textId, {
    onNone: () => emit(state),
    onSome: (id) => emit({ ...state, textId: Option.none() }, [{ type: "text-end", id }]),
  });

const closeReasoning: Step = (state) =>
  Option.match(state.reasoningId, {
    onNone: () => emit(state),
    onSome: (id) => emit({ ...state, reasoningId: Option.none() }, [{ type: "reasoning-end", id }]),
  });

const endCalls: Step = (state) => {
  const started = state.calls.filter((call) => call.started);
  return emit(
    { ...state, calls: [], endedCalls: state.endedCalls + started.length },
    started.flatMap((call): ReadonlyArray<Part> => [
      { type: "tool-params-end", id: call.id },
      {
        type: "tool-call",
        id: call.id,
        name: call.name,
        params: paramsOf(call.arguments),
        ...argumentsMetadata(call.arguments),
      },
    ]),
  );
};

const reasoningDelta =
  (delta: string): Step =>
  (state) =>
    Option.match(state.reasoningId, {
      onSome: (id) => emit(state, [{ type: "reasoning-delta", id, delta }]),
      onNone: () => {
        const id = `reasoning-${state.reasonings}`;
        return emit({ ...state, reasoningId: Option.some(id), reasonings: state.reasonings + 1 }, [
          { type: "reasoning-start", id },
          { type: "reasoning-delta", id, delta },
        ]);
      },
    });

const textDelta =
  (delta: string): Step =>
  (state) =>
    Option.match(state.textId, {
      onSome: (id) => emit(state, [{ type: "text-delta", id, delta }]),
      onNone: () => {
        const id = `text-${state.texts}`;
        return emit({ ...state, textId: Option.some(id), texts: state.texts + 1 }, [
          { type: "text-start", id },
          { type: "text-delta", id, delta },
        ]);
      },
    });

type CallDelta = (typeof ToolCallDelta)["Type"];

/** Whether a delta with `id` and `name` starts the call after `latest`. */
const startsNext = (latest: CallSlot, id: string, name: string) =>
  (id !== "" && latest.id !== "" && id !== latest.id) ||
  (id !== "" && latest.id === "" && name !== "" && latest.name !== "" && name !== latest.name) ||
  (id === "" && name !== "" && latest.name !== "" && name !== latest.name);

/** The first slot from `index` that no open call takes. */
const freeIndex = (calls: ReadonlyArray<StreamingCall>, index: number): number =>
  calls.some((call) => call.index === index) ? freeIndex(calls, index + 1) : index;

/** The slot a call delta belongs to; some servers send deltas without an index. */
const callIndex = (state: Translation, delta: CallDelta) =>
  Option.liftPredicate(delta.index, Predicate.isNumber).pipe(
    Option.orElse(() =>
      Option.map(state.latest, (latest) =>
        startsNext(latest, delta.id ?? "", delta.function?.name ?? "")
          ? freeIndex(state.calls, latest.index + 1)
          : latest.index,
      ),
    ),
    Option.getOrElse(() => 0),
  );

const callDelta =
  (toolCalling: boolean, delta: CallDelta): Step =>
  (state) => {
    const index = callIndex(state, delta);
    const known = Arr.findFirst(state.calls, (call) => call.index === index);
    const prior = Option.getOrElse(known, (): StreamingCall => ({
      index,
      id: "",
      name: "",
      arguments: "",
      started: false,
    }));
    const added = delta.function?.arguments ?? "";
    const id = delta.id || prior.id;
    const name = delta.function?.name || prior.name;
    const starts = !prior.started && id !== "" && name !== "";
    const call: StreamingCall = {
      index,
      id,
      name,
      arguments: prior.arguments + added,
      started: prior.started || starts,
    };
    const parts: ReadonlyArray<Part> = [
      ...(starts ? [{ type: "tool-params-start", id, name } as const] : []),
      // Arguments that came before the id and name are sent with the start.
      ...(starts && prior.arguments !== ""
        ? [{ type: "tool-params-delta", id, delta: prior.arguments } as const]
        : []),
      ...(call.started && added !== ""
        ? [{ type: "tool-params-delta", id, delta: added } as const]
        : []),
    ];
    return starts && !toolCalling
      ? Result.fail(toolCallingDisabled())
      : emit(
          {
            ...state,
            calls: Option.match(known, {
              onNone: () => [...state.calls, call],
              onSome: () => state.calls.map((open) => (open.index === index ? call : open)),
            }),
            latest: Option.some(call),
          },
          parts,
        );
  };

/** A chunk's steps: its fields, reasoning, text, call deltas, and the finish reason's ends. */
const chunkSteps = (toolCalling: boolean, chunk: Chunk): ReadonlyArray<Step> => {
  const choices = chunk.choices ?? [];
  const delta = choices[0]?.delta ?? {};
  const counted: Step = (state) =>
    emit({
      ...state,
      chunks: state.chunks + 1,
      endsWithUsage: choices.length === 0 && chunk.usage !== undefined && chunk.usage !== null,
      usage: Option.orElse(decodeUsage(chunk.usage), () => state.usage),
      responseId: Option.orElse(nonEmptyText(chunk.id), () => state.responseId),
      modelId: Option.orElse(nonEmptyText(chunk.model), () => state.modelId),
    });
  const reasoning = Option.map(
    nonEmptyText(delta.reasoning_content ?? delta.reasoning ?? delta.reasoning_text),
    reasoningDelta,
  );
  return [
    counted,
    ...Option.toArray(reasoning),
    ...Option.match(Arr.head(choices), {
      onNone: (): ReadonlyArray<Step> => [],
      onSome: (choice): ReadonlyArray<Step> => [
        ...Option.match(nonEmptyText(delta.content), {
          onNone: (): ReadonlyArray<Step> => [],
          onSome: (content) => [closeReasoning, textDelta(content)],
        }),
        ...(delta.tool_calls ?? []).map((call) => callDelta(toolCalling, call)),
        ...Option.match(nonEmptyText(choice.finish_reason), {
          onNone: (): ReadonlyArray<Step> => [],
          onSome: (reason): ReadonlyArray<Step> => [
            endCalls,
            closeText,
            (state) => emit({ ...state, finishReason: Option.some(reason) }),
          ],
        }),
      ],
    }),
  ];
};

const translateChunk = (
  toolCalling: boolean,
  state: Translation,
  decoded: Option.Option<Chunk>,
): Translating =>
  Option.match(decoded, {
    onNone: () => Result.fail(invalidOutput("Invalid Chat Completions chunk")),
    onSome: (chunk) =>
      Option.match(
        Option.filter(Option.fromNullishOr(chunk.error), (error) => isTruthy(error)),
        {
          onSome: (error) => Result.fail(providerError(error)),
          onNone: () => translateAll(state, chunkSteps(toolCalling, chunk)),
        },
      ),
  });

/** One stream event's parts; `[DONE]` has none. */
const translateEvent = (
  toolCalling: boolean,
  state: Translation,
  event: OpenAiClient.ChatCompletionStreamEvent,
): Translating =>
  Match.value(event).pipe(
    Match.when("[DONE]", () => emit({ ...state, doneReceived: true })),
    // Servers vary: whatever parsed is read for the fields this module knows.
    Match.when({ _tag: "UnknownChatCompletionEvent" }, (unknown) =>
      translateChunk(toolCalling, state, decodeChunk(unknown.data)),
    ),
    Match.orElse((chunk) => translateChunk(toolCalling, state, decodeChunk(chunk))),
  );

/** The response's finish reason: a call that ended makes it `tool_calls`. */
const responseFinishReason = (state: Translation): FinishReason => {
  const reason = Option.filter(state.finishReason, isFinishReason);
  return Option.filter(reason, (known) => known === "length").pipe(
    Option.orElse(() =>
      Option.filter(Option.some<FinishReason>("tool_calls"), () => state.endedCalls > 0),
    ),
    Option.orElse(() => Option.filter(reason, (known) => known !== "tool_calls")),
    Option.getOrElse((): FinishReason => "stop"),
  );
};

/**
 * The end of the stream: what is open closes and the response finishes. An unfinished stream fails as
 * cut (`Disconnected`, with the transport codes its body `dropped` with) when it ended before
 * `[DONE]`, and as unreadable when the server ended it.
 */
const finished =
  (dropped: readonly string[]): Step =>
  (state) =>
    translateAll(state, [endCalls, closeText, closeReasoning]).pipe(
      Result.filterOrFail(
        ([done]) => done.chunks > 0 && (Option.isSome(done.finishReason) || done.endsWithUsage),
        ([done]): AiError.AiError | CompatibleEndpointRunRequestFailed =>
          done.doneReceived
            ? invalidOutput(
                "Chat Completions stream ended without a finish_reason or usage-only tail",
              )
            : CompatibleEndpointRunRequestFailed.make({
                reason: CompatibleEndpointRunRequestFailedReason.cases.Disconnected.make({
                  codes: dropped,
                }),
              }),
      ),
      Result.flatMap(([done, ended]) =>
        Option.match(
          Option.filter(done.finishReason, (reason) => !isFinishReason(reason)),
          {
            onSome: (reason) => Result.fail(invalidOutput(`Provider finish_reason: ${reason}`)),
            onNone: () =>
              emit(done, [
                ...ended,
                {
                  type: "response-metadata",
                  ...optionalProperty("id", Option.getOrUndefined(done.responseId)),
                  ...optionalProperty("modelId", Option.getOrUndefined(done.modelId)),
                },
                {
                  type: "finish",
                  reason: finishReasons[responseFinishReason(done)],
                  usage: finishUsage(done.usage),
                },
              ]),
          },
        ),
      ),
    );

// ---------------------------------------------------------------------------------------------
// Language model
// ---------------------------------------------------------------------------------------------

const decodeFailure = Schema.decodeUnknownOption(CompatibleEndpointRunRequestFailed);

/** Fails with the `AiError` that carries `failure`. */
const failWith = (failure: CompatibleEndpointRunRequestFailed) =>
  Schema.encodeEffect(CompatibleEndpointRunRequestFailed)(failure).pipe(
    Effect.orDie,
    Effect.flatMap((encoded) =>
      Effect.fail(
        AiError.make({
          module: "CompatibleEndpointLanguageModel",
          method: "streamText",
          reason: AiError.UnknownError.make({
            description: failure.message,
            metadata: { [optionsKey]: encoded },
          }),
        }),
      ),
    ),
  );

/** The request the model sends, or the context guard's refusal before anything is sent. */
export const compatibleEndpointRequest = (request: CompatibleEndpointRequest) =>
  compatibleEndpointBody(request).pipe(
    Effect.flatMap((payload) =>
      Option.match(withinContext(payload, request.endpoint), {
        onSome: Effect.succeed,
        onNone: () =>
          failWith(
            CompatibleEndpointRunRequestFailed.make({
              reason: CompatibleEndpointRunRequestFailedReason.cases.ContextLimitExceeded.make({}),
            }),
          ),
      }),
    ),
  );

/** The engine failure an `AiError` from a compatible model carries. */
export const compatibleEndpointFailure = (
  error: AiError.AiError,
): Option.Option<CompatibleEndpointRunRequestFailed> =>
  Predicate.isTagged(error.reason, "UnknownError")
    ? decodeFailure(error.reason.metadata[optionsKey])
    : Option.none();

const templateError = "No user query found in messages";
const encodeReason = Schema.encodeUnknownOption(AiError.AiErrorReason);
const decodeReason = Schema.decodeUnknownOption(AiError.AiErrorReason);

/**
 * The error with `diagnostic` after its description when a chat template rejected the request;
 * the error keeps its reason.
 */
const withDiagnostic = (error: AiError.AiError, diagnostic: string): AiError.AiError =>
  !error.message.includes(templateError)
    ? error
    : Option.getOrElse(
        encodeReason(error.reason).pipe(
          Option.flatMap((encoded) =>
            Predicate.hasProperty(encoded, "description") && Predicate.isString(encoded.description)
              ? decodeReason({ ...encoded, description: `${encoded.description}\n${diagnostic}` })
              : Option.none(),
          ),
          Option.map((reason) =>
            AiError.make({ module: error.module, method: error.method, reason }),
          ),
        ),
        () => error,
      );

/**
 * The code a request's failure is worded with. The two of the network are the codes a subscription
 * model's have, so the server also runs such a run again by itself (`disconnectedFromOutside`).
 */
const requestFailureCode = CompatibleEndpointRunRequestFailedReason.match({
  Cancelled: (): RunFailureCode | undefined => undefined,
  KeychainUnavailable: () => undefined,
  ContextLimitExceeded: () => contextLimitExceededCode,
  ToolCallingDisabled: () => undefined,
  Transport: () => "provider_unreachable",
  Disconnected: () => "provider_interrupted",
});

/**
 * A compatible model's failure as the user sees it. A chat template's refusal keeps its text and
 * the request's role counts after it; the rest of the provider's
 * description, with the URL in it, is left out. A request the guard refused for the context window,
 * or the network cut off, says so in its code, so the page, the editor and a subagent's report can
 * tell it from other failures.
 */
export const shownCompatibleEndpointFailure = (error: AiError.AiError): ShownFailure =>
  Option.match(compatibleEndpointFailure(error), {
    onSome: (failure) => ({
      message: failure.message,
      ...optionalProperty("code", requestFailureCode(failure.reason)),
    }),
    onNone: () =>
      error.message.includes(templateError)
        ? { message: `${templateError}\n${Arr.lastNonEmpty(Str.split(error.message, "\n"))}` }
        : shownReason(error),
  });

/** A model whose every request fails with `failure`, for a run that cannot reach its endpoint. */
export const failingCompatibleEndpointModel = (failure: CompatibleEndpointRunRequestFailed) =>
  LanguageModel.make({
    streamText: () => Stream.fromEffect(failWith(failure)),
    generateText: () => failWith(failure),
  });

/** What the error log says about a failure: its reason, never provider text. */
const failureCode = (error: AiError.AiError) =>
  Option.match(compatibleEndpointFailure(error), {
    onNone: () => error.reason._tag,
    onSome: (failure) => failure.reason._tag,
  });

/**
 * The Node/undici transport codes (`ECONNRESET`, `ETIMEDOUT`, ...) along the cause chain of a
 * failed fetch or body read; never URLs, headers or payloads.
 */
const transportCodes = (reason: HttpClientError.TransportError | HttpClientError.DecodeError) =>
  errorCodesOf(reason.cause);

/**
 * Where a streamed request's body puts the transport codes of its dropped connection, so the call's
 * `Disconnected` failure carries them to the run's error and a report. Each streamed request
 * provides its own; without one the codes are only logged.
 */
const DroppedCodes = Context.Reference<Option.Option<Ref.Ref<readonly string[]>>>(
  "memory-agent/model/compatible-endpoint/DroppedCodes",
  { defaultValue: () => Option.none() },
);

/**
 * The response with a body that ends where its connection dropped, after logging the drop's
 * transport codes and putting them in `dropped`. Left as it was, the drop reaches the client as a
 * `DecodeError`, which it words as an unreadable answer; ended, the stream stops before `[DONE]`
 * and fails as `Disconnected`. A body read failure without transport codes stays as it was.
 */
const endingAtDrop = (
  response: HttpClientResponse.HttpClientResponse,
  dropped: Option.Option<Ref.Ref<readonly string[]>>,
): HttpClientResponse.HttpClientResponse =>
  // SAFETY: the copy reads every other member from `response` through its prototype, and its
  // `stream` has the same element and error types as the one it replaces.
  Object.create(response, {
    stream: {
      value: response.stream.pipe(
        Stream.catch((error) =>
          Arr.match(error.reason._tag === "DecodeError" ? transportCodes(error.reason) : [], {
            onEmpty: () => Stream.fail(error),
            onNonEmpty: (codes) =>
              Stream.fromEffectDrain(
                Effect.gen(function* () {
                  yield* Effect.logError(
                    CompatibleEndpointRunRequestFailed.make({
                      reason: CompatibleEndpointRunRequestFailedReason.cases.Disconnected.make({
                        codes,
                      }),
                    }).message,
                  );
                  yield* Option.match(dropped, {
                    onNone: () => Effect.void,
                    onSome: (ref) => Ref.set(ref, codes),
                  });
                }),
              ),
          }),
        ),
      ),
    },
  }) as HttpClientResponse.HttpClientResponse;

/** One run's compatible model: its endpoint, effort and key stay fixed for every step. */
export interface CompatibleEndpointModelOptions {
  readonly endpoint: CompatibleEndpointConfiguration;
  readonly reasoningEffort: string;
  /** Read by the caller for this endpoint; none sends no authorization. */
  readonly key: string | null;
  readonly fetcher: typeof globalThis.fetch;
}

export const compatibleEndpointLanguageModel = Effect.fnUntraced(function* (
  options: CompatibleEndpointModelOptions,
) {
  const { endpoint, reasoningEffort, fetcher } = options;
  // The fetch client has no resources; its scope only builds it.
  const http = yield* Effect.scoped(Layer.build(FetchHttpClient.layer)).pipe(
    Effect.map((services) => Context.get(services, HttpClient.HttpClient)),
  );
  const client = yield* OpenAiClient.make({
    apiUrl: endpoint.baseUrl,
    apiKey: isTruthy(options.key) ? Redacted.make(options.key) : undefined,
    transformClient: (base) =>
      base.pipe(
        HttpClient.tapError((error) =>
          Match.value(error.reason).pipe(
            Match.tag("TransportError", (reason) =>
              // Do not log URLs, headers or payloads: the transport codes say what failed.
              Effect.logError(
                CompatibleEndpointRunRequestFailed.make({
                  reason: CompatibleEndpointRunRequestFailedReason.cases.Transport.make({
                    codes: transportCodes(reason),
                  }),
                }).message,
              ),
            ),
            Match.orElse(() => Effect.void),
          ),
        ),
        HttpClient.transformResponse((response) =>
          Effect.gen(function* () {
            return endingAtDrop(yield* response, yield* DroppedCodes);
          }),
        ),
      ),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

  const streamText = (request: LanguageModel.ProviderOptions) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.when(
          Effect.fail(
            invalidRequest("CompatibleEndpoint models do not support structured output."),
          ),
          Effect.succeed(request.responseFormat.type === "json"),
        );
        const payload = yield* compatibleEndpointRequest({
          endpoint,
          reasoningEffort,
          prompt: providerPrompt(request.prompt, compatibleEndpointTarget(endpoint.model)),
          tools: request.tools,
        });
        const diagnostic = requestDiagnostic(payload);
        yield* Effect.logDebug("compatible model request").pipe(
          Effect.annotateLogs({
            model: endpoint.model,
            messages: payload.messages.length,
            tools: payload.tools?.length ?? 0,
          }),
        );
        const dropped = yield* Ref.make<readonly string[]>([]);
        const [, events] = yield* client.createResponseStream(payload).pipe(
          Effect.provideService(DroppedCodes, Option.some(dropped)),
          Effect.mapError((error) => withDiagnostic(error, diagnostic)),
        );
        return events.pipe(
          // None marks the end of the stream, where the response finishes.
          Stream.map(Option.some),
          Stream.concat(Stream.succeed(Option.none<OpenAiClient.ChatCompletionStreamEvent>())),
          Stream.mapAccumEffect(
            () => initialTranslation,
            (
              state,
              event,
            ): Effect.Effect<Translated, AiError.AiError | CompatibleEndpointRunRequestFailed> =>
              Option.match(event, {
                onSome: (received) =>
                  Effect.fromResult(translateEvent(endpoint.toolCalling, state, received)),
                onNone: () =>
                  Ref.get(dropped).pipe(
                    Effect.flatMap((codes) => Effect.fromResult(finished(codes)(state))),
                    Effect.tap(([done]) =>
                      // One provider response's result as counts only: no prompt, reply, model, endpoint or key.
                      Effect.logInfo("CompatibleEndpoint model response finished", {
                        finishReason: responseFinishReason(done),
                        toolDefinitions: payload.tools?.length ?? 0,
                        toolCalls: done.endedCalls,
                      }),
                    ),
                  ),
              }),
          ),
          Stream.catchTag("CompatibleEndpointRunRequestFailed", (failure) =>
            Stream.fromEffect(failWith(failure)),
          ),
          Stream.mapError((error) => withDiagnostic(error, diagnostic)),
        );
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetcher),
        // Never redirect credentials to another server.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      ),
    ).pipe(
      Stream.tapError((error) =>
        Effect.logError("compatible model request failed").pipe(
          Effect.annotateLogs({ code: failureCode(error) }),
        ),
      ),
    );

  return yield* LanguageModel.make({
    streamText,
    generateText: (request) => collectResponse(streamText(request)),
  });
});
