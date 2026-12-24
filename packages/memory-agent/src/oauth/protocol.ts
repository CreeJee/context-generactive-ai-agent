import { Array as EffectArray, Data, Effect, Function as EffectFunction } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { optionalProperty } from "../optional-property.ts";
import { Match, Option, Schema } from "effect";
import { JsonValue } from "../json.ts";
import { SubscriptionAccountProvider } from "../providers/contracts.ts";

export { JsonValue } from "../json.ts";

export type OAuthProvider = SubscriptionAccountProvider;

export class ProviderFeatureRejectedError extends Schema.TaggedError<
  ProviderFeatureRejectedError,
  { readonly brand: unique symbol }
>()("ProviderFeatureRejectedError", {
  provider: SubscriptionAccountProvider,
  feature: Schema.Literals(["prompt-cache", "deferred-tools", "tool-schemas"]),
  status: Schema.NullOr(Schema.Int),
}) {
  override get message() {
    return `${this.provider} rejected the ${this.feature} request feature.`;
  }
}

/** At most this much of a provider's error message is kept, as Claude Code cuts its own. */
export const providerErrorMessageLimit = 1000;

/** The provider's own words for an error: its error type and message. */
export const ProviderErrorDetail = Schema.Struct({ type: Schema.String, message: Schema.String });
export type ProviderErrorDetail = typeof ProviderErrorDetail.Type;

/** `detail` with its message cut to `providerErrorMessageLimit`. */
export const boundedErrorDetail = (detail: ProviderErrorDetail): ProviderErrorDetail => ({
  type: detail.type,
  message: Array.from(detail.message).slice(0, providerErrorMessageLimit).join(""),
});

export const ProviderStreamFailedReason = Schema.TaggedUnion({
  /** Only this reason proves the request never reached the provider (connection, DNS or TLS setup). */
  RequestNotSent: { stage: Schema.Literals(["dns", "connect", "tls"]) },
  /**
   * The provider answered with an error status. `error` is the provider's error envelope when the
   * body was one, and `requestId` the id the provider gave the request; the raw body is not kept.
   */
  ProviderStatusRejected: {
    statusClass: Schema.Literals(["client_error", "server_error"]),
    status: Schema.Int,
    error: Schema.NullOr(ProviderErrorDetail),
    requestId: Schema.NullOr(Schema.String),
  },
  /**
   * The response or its event stream had started when the connection broke. `codes` are the
   * transport codes down the dropped body read's cause chain, such as `UND_ERR_SOCKET`.
   */
  ResponseInterrupted: { codes: Schema.Array(Schema.String) },
  /** The request may have reached the provider; treated as sent. */
  RequestOutcomeUnknown: {},
});
export const RequestNotSent = ProviderStreamFailedReason.cases.RequestNotSent;
export const ProviderStatusRejected = ProviderStreamFailedReason.cases.ProviderStatusRejected;
export const ResponseInterrupted = ProviderStreamFailedReason.cases.ResponseInterrupted;
export const RequestOutcomeUnknown = ProviderStreamFailedReason.cases.RequestOutcomeUnknown;

export class ProviderStreamFailed extends Schema.TaggedError<
  ProviderStreamFailed,
  { readonly brand: unique symbol }
>()("ProviderStreamFailed", {
  provider: Schema.Literals(["openai", "anthropic"]),
  reason: ProviderStreamFailedReason,
}) {
  override get message() {
    return "Provider model stream failed.";
  }
}

export interface ProviderProtocol {
  readonly provider: OAuthProvider;
  readonly clientId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly scopes: string;
  readonly modelUrl: string;
  readonly catalogUrl: string;
  /** The internal usage endpoint the provider's own CLI reads (docs/subscription-quota-research.md). */
  readonly usageUrl: string;
  readonly callbackPath: string;
  readonly callbackPort: number | null;
  readonly callbackRedirectHost: string;
  readonly tokenEncoding: "form" | "json";
  readonly refreshStatuses: readonly number[];
  readonly modelHeaders: Readonly<Record<string, string>>;
  readonly authorizeParameters?: Readonly<Record<string, string>>;
}

/** Claude Code release named in the billing block of Claude subscription requests. */
export const claudeCodeVersion = "2.1.355";

export const providerProtocols: Readonly<Record<OAuthProvider, ProviderProtocol>> = {
  openai: {
    provider: "openai",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    scopes: "openid profile email offline_access api.connectors.read api.connectors.invoke",
    modelUrl: "https://chatgpt.com/backend-api/codex/responses",
    catalogUrl: "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0",
    usageUrl: "https://chatgpt.com/backend-api/wham/usage",
    callbackPath: "/auth/callback",
    callbackPort: 1455,
    // Match Codex's registered IPv4 loopback redirect; localhost may resolve to ::1 on Windows.
    callbackRedirectHost: "127.0.0.1",
    tokenEncoding: "form",
    refreshStatuses: [401],
    modelHeaders: {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      originator: "codex_cli_rs",
    },
    authorizeParameters: {
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
      prompt: "login",
    },
  },
  anthropic: {
    provider: "anthropic",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    authorizeUrl: "https://claude.com/cai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    scopes:
      "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
    modelUrl: "https://api.anthropic.com/v1/messages?beta=true",
    catalogUrl: "https://api.anthropic.com/v1/models",
    usageUrl: "https://api.anthropic.com/api/oauth/usage",
    callbackPath: "/callback",
    callbackPort: null,
    callbackRedirectHost: "localhost",
    tokenEncoding: "json",
    refreshStatuses: [401, 403],
    modelHeaders: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "context-agent",
      "anthropic-version": "2023-06-01",
      "anthropic-beta":
        "oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,advisor-tool-2026-03-01,advanced-tool-use-2025-11-20,effort-2025-11-24",
    },
    authorizeParameters: { code: "true" },
  },
};

export interface Pkce {
  readonly verifier: string;
  readonly challenge: string;
}

const base64Url = (value: Uint8Array) => Buffer.from(value).toString("base64url");

export const createPkce = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const verifier = base64Url(yield* random.randomBytes(48));
  const pkce: Pkce = {
    verifier,
    challenge: base64Url(yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier))),
  };
  return pkce;
});

export const createOAuthState = SecureRandom.SecureRandom.pipe(
  Effect.service,
  Effect.flatMap((random) => random.randomBytes(32)),
  Effect.map(base64Url),
);

export const ToolArguments = Schema.Record(Schema.String, JsonValue);
export type ToolArguments = typeof ToolArguments.Type;

/** The provider-neutral stream contract that both providers' SSE events are decoded into. */
export type NormalizedStreamEvent = Data.TaggedEnum<{
  text: { readonly text: string };
  /** A finished call: it ends the call streaming at `index`, or is the whole call if none is. */
  "tool-call": {
    readonly index: number;
    readonly id: string;
    readonly name: string;
    /** The arguments as the model sent them. */
    readonly arguments: string;
  };
  "tool-call-start": {
    readonly index: number;
    readonly id: string;
    readonly name: string;
  };
  "tool-call-arguments": {
    readonly index: number;
    readonly delta: string;
  };
  "content-block-end": { readonly index: number };
  "reasoning-start": { readonly index: number };
  "reasoning-delta": {
    readonly index: number;
    readonly delta: string;
  };
  "reasoning-signature": {
    readonly index: number;
    readonly signature: string;
  };
  reasoning: {
    readonly id: string;
    readonly encryptedContent: string;
  };
  "reasoning-summary-start": {
    readonly id: string;
    readonly summaryIndex: number;
    readonly text: string;
  };
  "reasoning-summary-delta": {
    readonly id: string;
    readonly summaryIndex: number;
    readonly delta: string;
  };
  "reasoning-summary-end": {
    readonly id: string;
    readonly summaryIndex: number;
    readonly text: string;
  };
  usage: {
    /** The whole input, cache reads and writes included. */
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly cachedPromptTokens?: number;
    readonly cacheWriteTokens?: number;
  };
  error: {
    readonly code: string;
    readonly message: string;
  };
  /** The provider's safety classifier stopped the answer; what came before it is not one. */
  refusal: {
    readonly category: string | null;
    readonly explanation: string | null;
  };
}>;
export const NormalizedStreamEvent = Data.taggedEnum<NormalizedStreamEvent>();

export type StreamTextEvent = Data.TaggedEnum.Value<NormalizedStreamEvent, "text">;
export type StreamToolCallEvent = Data.TaggedEnum.Value<NormalizedStreamEvent, "tool-call">;
export type StreamToolCallStartEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "tool-call-start"
>;
export type StreamToolCallArgumentsEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "tool-call-arguments"
>;
export type StreamContentBlockEndEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "content-block-end"
>;
export type StreamReasoningStartEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-start"
>;
export type StreamReasoningDeltaEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-delta"
>;
export type StreamReasoningSignatureEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-signature"
>;
export type StreamReasoningSummaryStartEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-summary-start"
>;
export type StreamReasoningSummaryDeltaEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-summary-delta"
>;
export type StreamReasoningSummaryEndEvent = Data.TaggedEnum.Value<
  NormalizedStreamEvent,
  "reasoning-summary-end"
>;
export type StreamReasoningEvent = Data.TaggedEnum.Value<NormalizedStreamEvent, "reasoning">;
export type StreamUsageEvent = Data.TaggedEnum.Value<NormalizedStreamEvent, "usage">;
export type StreamErrorEvent = Data.TaggedEnum.Value<NormalizedStreamEvent, "error">;

export const ReasoningSummaryProtocolFailedReason = Schema.TaggedUnion({
  InterleavedItems: {},
  ConflictingSummary: {},
  AlreadyEnded: {},
  ResourceLimit: {},
  IncompleteSummary: {},
});

export class ReasoningSummaryProtocolFailed extends Schema.TaggedError<
  ReasoningSummaryProtocolFailed,
  { readonly brand: unique symbol }
>()("ReasoningSummaryProtocolFailed", { reason: ReasoningSummaryProtocolFailedReason }) {
  override get message() {
    return "Public reasoning summary protocol failed.";
  }
}

export interface StreamReasoningItemEndEvent {
  readonly type: "reasoning-item-end";
  readonly id: string;
}

const SummaryIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const OpenAiWireEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("response.reasoning_summary_part.added"),
    item_id: Schema.NonEmptyString,
    output_index: SummaryIndex,
    summary_index: SummaryIndex,
    part: Schema.Struct({ type: Schema.Literal("summary_text"), text: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.reasoning_summary_text.delta"),
    item_id: Schema.NonEmptyString,
    output_index: SummaryIndex,
    summary_index: SummaryIndex,
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("response.reasoning_summary_part.done"),
    item_id: Schema.NonEmptyString,
    output_index: SummaryIndex,
    summary_index: SummaryIndex,
    part: Schema.Struct({ type: Schema.Literal("summary_text"), text: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.output_text.delta"),
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("response.output_item.added"),
    output_index: Schema.Finite,
    item: Schema.Struct({
      type: Schema.Literal("function_call"),
      call_id: Schema.String,
      name: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.function_call_arguments.delta"),
    output_index: Schema.Finite,
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("response.output_item.done"),
    output_index: Schema.Finite,
    item: Schema.Struct({
      type: Schema.Literal("function_call"),
      call_id: Schema.String,
      name: Schema.String,
      arguments: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.output_item.done"),
    output_index: Schema.Finite,
    item: Schema.Struct({
      type: Schema.Literal("reasoning"),
      id: Schema.String,
      encrypted_content: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.completed"),
    response: Schema.Struct({
      usage: Schema.Struct({
        input_tokens: Schema.Finite,
        output_tokens: Schema.Finite,
        input_tokens_details: Schema.optional(
          Schema.Struct({ cached_tokens: Schema.optional(Schema.Finite) }),
        ),
      }),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("response.failed"),
    response: Schema.Struct({
      error: Schema.Struct({
        code: Schema.optional(Schema.String),
        message: Schema.String,
      }),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: Schema.optional(Schema.String),
    message: Schema.String,
  }),
]);

/** A `message_delta` that says a safety classifier stopped the answer, and why when it tells. */
const AnthropicRefusal = Schema.Struct({
  type: Schema.Literal("message_delta"),
  delta: Schema.Struct({
    stop_reason: Schema.Literal("refusal"),
    stop_details: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          category: Schema.optional(Schema.NullOr(Schema.String)),
          explanation: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
});
const isAnthropicRefusal = Schema.is(AnthropicRefusal);

const AnthropicWireEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("content_block_delta"),
    index: Schema.Finite,
    delta: Schema.Struct({ type: Schema.Literal("text_delta"), text: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_start"),
    index: Schema.Finite,
    content_block: Schema.Struct({
      type: Schema.Literal("tool_use"),
      id: Schema.String,
      name: Schema.String,
      input: ToolArguments,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_start"),
    index: Schema.Finite,
    content_block: Schema.Struct({
      type: Schema.Literal("thinking"),
      thinking: Schema.String,
      signature: Schema.optional(Schema.String),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_delta"),
    index: Schema.Finite,
    delta: Schema.Struct({
      type: Schema.Literal("input_json_delta"),
      partial_json: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_delta"),
    index: Schema.Finite,
    delta: Schema.Struct({
      type: Schema.Literal("thinking_delta"),
      thinking: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_delta"),
    index: Schema.Finite,
    delta: Schema.Struct({
      type: Schema.Literal("signature_delta"),
      signature: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("content_block_stop"),
    index: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("message_start"),
    message: Schema.Struct({
      usage: Schema.Struct({
        input_tokens: Schema.Finite,
        cache_read_input_tokens: Schema.optional(Schema.Finite),
        cache_creation_input_tokens: Schema.optional(Schema.Finite),
      }),
    }),
  }),
  // Before the other `message_delta`, which would read a refusal as its token count alone.
  AnthropicRefusal,
  Schema.Struct({
    type: Schema.Literal("message_delta"),
    usage: Schema.Struct({ output_tokens: Schema.Finite }),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    error: Schema.Struct({ type: Schema.String, message: Schema.String }),
  }),
]);

/** The events after which a provider sends nothing more of an answer. */
const lastEventTypes = {
  anthropic: ["message_stop", "error"],
  openai: ["response.completed", "response.incomplete", "response.failed", "error"],
} as const satisfies Record<OAuthProvider, ReadonlyArray<string>>;
const decodeEventType = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

/** Whether an SSE data value is the last of an answer. A stream that ends without one was cut. */
export const endsAnswer = (provider: OAuthProvider) => (data: string) =>
  data === "[DONE]" ||
  Option.exists(decodeEventType(data), ({ type }) =>
    EffectArray.contains(lastEventTypes[provider], type),
  );

/** Parses one provider SSE data value into the provider-neutral stream contract. */
export const decodeProviderEvent: {
  (data: string): (provider: OAuthProvider) => ReturnType<typeof decodeProviderEventBody>;
} & typeof decodeProviderEventBody = EffectFunction.dual(2, decodeProviderEventBody);
function decodeProviderEventBody(
  provider: OAuthProvider,
  data: string,
): NormalizedStreamEvent | null {
  try {
    const json = JSON.parse(data);
    if (provider === "openai") {
      return Option.match(Schema.decodeUnknownOption(OpenAiWireEvent)(json), {
        onNone: () => null,
        onSome: (event): NormalizedStreamEvent | null =>
          Match.value(event).pipe(
            Match.when({ type: "response.reasoning_summary_part.added" }, (e) =>
              NormalizedStreamEvent["reasoning-summary-start"]({
                id: e.item_id,
                summaryIndex: e.summary_index,
                text: e.part.text,
              }),
            ),
            Match.when({ type: "response.reasoning_summary_text.delta" }, (e) =>
              NormalizedStreamEvent["reasoning-summary-delta"]({
                id: e.item_id,
                summaryIndex: e.summary_index,
                delta: e.delta,
              }),
            ),
            Match.when({ type: "response.reasoning_summary_part.done" }, (e) =>
              NormalizedStreamEvent["reasoning-summary-end"]({
                id: e.item_id,
                summaryIndex: e.summary_index,
                text: e.part.text,
              }),
            ),
            Match.when({ type: "response.output_text.delta" }, (e) =>
              NormalizedStreamEvent.text({ text: e.delta }),
            ),
            Match.when({ type: "response.completed" }, (e) =>
              NormalizedStreamEvent.usage({
                promptTokens: e.response.usage.input_tokens,
                completionTokens: e.response.usage.output_tokens,
                ...optionalProperty(
                  "cachedPromptTokens",
                  e.response.usage.input_tokens_details?.cached_tokens,
                ),
              }),
            ),
            Match.when({ type: "response.failed" }, (e) =>
              NormalizedStreamEvent.error({
                code: e.response.error.code ?? "response_failed",
                message: e.response.error.message,
              }),
            ),
            Match.when({ type: "error" }, (e) =>
              NormalizedStreamEvent.error({
                code: e.code ?? "provider_error",
                message: e.message,
              }),
            ),
            Match.when({ type: "response.output_item.added" }, (e) =>
              NormalizedStreamEvent["tool-call-start"]({
                index: e.output_index,
                id: e.item.call_id,
                name: e.item.name,
              }),
            ),
            Match.when({ type: "response.function_call_arguments.delta" }, (e) =>
              NormalizedStreamEvent["tool-call-arguments"]({
                index: e.output_index,
                delta: e.delta,
              }),
            ),
            Match.orElse((e) =>
              e.item.type === "reasoning"
                ? NormalizedStreamEvent.reasoning({
                    id: e.item.id,
                    encryptedContent: e.item.encrypted_content,
                  })
                : NormalizedStreamEvent["tool-call"]({
                    index: e.output_index,
                    id: e.item.call_id,
                    name: e.item.name,
                    arguments: e.item.arguments,
                  }),
            ),
          ),
      });
    }
    return Option.match(Schema.decodeUnknownOption(AnthropicWireEvent)(json), {
      onNone: () => null,
      onSome: (event): NormalizedStreamEvent | null => {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta")
          return NormalizedStreamEvent.text({ text: event.delta.text });
        if (event.type === "message_start") {
          const usage = event.message.usage;
          // Anthropic's `input_tokens` counts only the uncached part of the input.
          return NormalizedStreamEvent.usage({
            promptTokens:
              usage.input_tokens +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0),
            ...optionalProperty("cachedPromptTokens", usage.cache_read_input_tokens),
            ...optionalProperty("cacheWriteTokens", usage.cache_creation_input_tokens),
          });
        }
        if (isAnthropicRefusal(event))
          return NormalizedStreamEvent.refusal({
            category: event.delta.stop_details?.category ?? null,
            explanation: event.delta.stop_details?.explanation ?? null,
          });
        if (event.type === "message_delta")
          return NormalizedStreamEvent.usage({ completionTokens: event.usage.output_tokens });
        if (event.type === "error")
          return NormalizedStreamEvent.error({
            code: event.error.type,
            message: event.error.message,
          });
        if (event.type === "content_block_start" && event.content_block.type === "tool_use")
          return NormalizedStreamEvent["tool-call-start"]({
            index: event.index,
            id: event.content_block.id,
            name: event.content_block.name,
          });
        if (event.type === "content_block_start" && event.content_block.type === "thinking")
          return NormalizedStreamEvent["reasoning-start"]({ index: event.index });
        if (event.type === "content_block_delta" && event.delta.type === "input_json_delta")
          return NormalizedStreamEvent["tool-call-arguments"]({
            index: event.index,
            delta: event.delta.partial_json,
          });
        if (event.type === "content_block_delta" && event.delta.type === "thinking_delta")
          return NormalizedStreamEvent["reasoning-delta"]({
            index: event.index,
            delta: event.delta.thinking,
          });
        if (event.type === "content_block_delta" && event.delta.type === "signature_delta")
          return NormalizedStreamEvent["reasoning-signature"]({
            index: event.index,
            signature: event.delta.signature,
          });
        if (event.type === "content_block_stop")
          return NormalizedStreamEvent["content-block-end"]({ index: event.index });
        return null;
      },
    });
  } catch {
    return null;
  }
}
