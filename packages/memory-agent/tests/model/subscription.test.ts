import { it } from "@effect/vitest";
// Stream fakes implement the subscription client contract.
import {
  Array as Arr,
  Effect,
  Logger,
  MutableRef,
  Option,
  References,
  Schema,
  Stream,
} from "effect";
import { Prompt, Tool, Toolkit } from "effect/ai";
import { describe, expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import {
  subscriptionModel,
  publicReasoningLimits,
  shownSubscriptionFailure,
  subscriptionBody,
  subscriptionFailure,
  SubscriptionStreamFailed,
  SubscriptionStreamFailedReason,
  type StreamingOAuthClient,
} from "../../src/model/subscription.ts";
import { toPrompt } from "../../src/model/prompt.ts";
import { DeferredTool, discoveryToolName } from "../../src/tools/discovery.ts";
import {
  decodeProviderEvent,
  NormalizedStreamEvent,
  ProviderFeatureRejectedError,
  ProviderStatusRejected,
  ProviderStreamFailed,
  ReasoningSummaryProtocolFailed,
  ReasoningSummaryProtocolFailedReason,
  RequestNotSent,
  ResponseInterrupted,
} from "../../src/oauth/protocol.ts";
import {
  OAuthHarnessError,
  type SubscriptionClientFailure,
} from "../../src/oauth/validation-harness.ts";
import type { SubscriptionAccountProvider } from "../../src/providers/contracts.ts";
import { cutFromOutside } from "../../src/runtime/shown-failure.ts";

/**
 * The subscription model's stream contract (docs/effect-ai-migration.md step 2): what it emits for
 * the provider's events, which failures its `AiError` carries, and what it never logs. The request
 * bodies are compared with TanStack's in requests.test.ts.
 */

const prompt = Prompt.make([
  { role: "system", content: "Follow the rules." },
  { role: "user", content: "private question" },
]);

const Path = Schema.Struct({ path: Schema.String });
const readFile = Tool.make("read_file", { parameters: Path });
const deleteFile = Tool.make("delete_file", { parameters: Path }).annotate(DeferredTool, true);
const issueProperties = {
  type: "object",
  properties: { id: { type: "string" }, url: { type: "string" } },
};
const issueSchema = {
  ...issueProperties,
  anyOf: [{ required: ["id"] }, { required: ["url"] }],
};
/** An MCP server's tool, whose schema Anthropic would refuse the whole request for. */
const findIssue = Tool.dynamic("find_issue", {
  description: "Finds an issue.",
  parameters: issueSchema,
}).annotate(DeferredTool, true);

const OfferedTools = Schema.fromJsonString(
  Schema.Struct({
    tools: Schema.Array(
      Schema.StructWithRest(Schema.Struct({ name: Schema.String }), [
        Schema.Record(Schema.String, Schema.Json),
      ]),
    ),
  }),
);

/** A client that yields `events`, then fails with `failure` as the client would. */
const clientOf = (
  events: ReadonlyArray<NormalizedStreamEvent>,
  failure?: SubscriptionClientFailure,
): StreamingOAuthClient => ({
  stream: () =>
    Stream.concat(
      Stream.fromIterable(events, { chunkSize: 1 }),
      failure === undefined ? Stream.empty : Stream.fail(failure),
    ),
});

const modelOf = (provider: SubscriptionAccountProvider, client: StreamingOAuthClient) =>
  subscriptionModel({
    client,
    selection: { provider, model: "model-1", reasoningEffort: "medium" },
    promptCache: { retention: "short", key: "thread" },
  });

/** The parts the model streams, with tool calls left for the caller as the agent loop leaves them. */
const partsOf = Effect.fnUntraced(function* (
  provider: SubscriptionAccountProvider,
  client: StreamingOAuthClient,
) {
  const model = yield* modelOf(provider, client);
  return yield* Stream.runCollect(
    model.streamText({ prompt, disableToolCallResolution: true, toolCallValidation: "deferred" }),
  );
});

/** The subscription failure the stream fails with. */
const failureOf = (provider: SubscriptionAccountProvider, client: StreamingOAuthClient) =>
  Effect.map(Effect.flip(partsOf(provider, client)), subscriptionFailure);

const failed = (
  reason: SubscriptionStreamFailed["reason"],
  provider: SubscriptionAccountProvider = "openai",
) => Option.some(SubscriptionStreamFailed.make({ provider, reason }));
const summaryFailed = (reason: ReasoningSummaryProtocolFailed["reason"]) =>
  Option.some(ReasoningSummaryProtocolFailed.make({ reason }));
const resourceLimit = summaryFailed(
  ReasoningSummaryProtocolFailedReason.cases.ResourceLimit.make({}),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const start = NormalizedStreamEvent["reasoning-summary-start"]({
  id: "summary",
  summaryIndex: 0,
  text: "",
});
const end = NormalizedStreamEvent["reasoning-summary-end"]({
  id: "summary",
  summaryIndex: 0,
  text: "",
});

describe("subscription language model", () => {
  it.effect("streams OpenAI summaries, encrypted reasoning, tool calls and text in order", () =>
    Effect.gen(function* () {
      const wire = [
        {
          type: "response.reasoning_summary_part.added",
          item_id: "rs-1",
          output_index: 0,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "rs-1",
          output_index: 0,
          summary_index: 0,
          delta: "Checking",
        },
        {
          type: "response.reasoning_summary_part.done",
          item_id: "rs-1",
          output_index: 0,
          summary_index: 0,
          part: { type: "summary_text", text: "Checking details." },
        },
        {
          type: "response.reasoning_summary_part.added",
          item_id: "rs-1",
          output_index: 0,
          summary_index: 1,
          part: { type: "summary_text", text: "Next step." },
        },
        {
          type: "response.reasoning_summary_part.done",
          item_id: "rs-1",
          output_index: 0,
          summary_index: 1,
          part: { type: "summary_text", text: "Next step." },
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: { type: "reasoning", id: "rs-1", encrypted_content: "encrypted-value" },
        },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "function_call", call_id: "call-1", name: "lookup", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"query":' },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: '"x"}' },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            call_id: "call-1",
            name: "lookup",
            arguments: '{"query":"x"}',
          },
        },
        { type: "response.output_text.delta", delta: "Answer." },
      ];
      const events = wire.flatMap((event) => {
        const decoded = decodeProviderEvent("openai", JSON.stringify(event));
        return decoded === null ? [] : [decoded];
      });
      expect(events).toHaveLength(wire.length);
      const parts = yield* partsOf("openai", clientOf(events));
      expect(parts.map((part) => part.type)).toEqual([
        "reasoning-start",
        "reasoning-delta",
        "reasoning-delta",
        "reasoning-end",
        "reasoning-start",
        "reasoning-delta",
        "reasoning-end",
        "tool-params-start",
        "tool-params-delta",
        "tool-params-delta",
        "tool-params-end",
        "tool-call",
        "text-start",
        "text-delta",
        "text-end",
        "finish",
      ]);
      expect(
        parts.flatMap((part) => (part.type === "reasoning-delta" ? [part.delta] : [])),
      ).toEqual(["Checking", " details.", "Next step."]);
      // The encrypted reasoning signs the summary it follows, as TanStack stored it.
      expect(parts.filter((part) => part.type === "reasoning-end")).toMatchObject([
        { id: "reasoning-summary-rs-1-0", metadata: { "memory-agent": {} } },
        {
          id: "reasoning-summary-rs-1-1",
          metadata: { "memory-agent": { signature: expect.stringMatching(/^openai-reasoning:/) } },
        },
      ]);
      expect(parts.find((part) => part.type === "tool-call")).toMatchObject({
        id: "call-1",
        name: "lookup",
        params: { query: "x" },
      });
      expect(parts.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" });
    }),
  );

  it.effect("takes an OpenAI call whose arguments never streamed from its finished item", () =>
    Effect.gen(function* () {
      const parts = yield* partsOf(
        "openai",
        clientOf([
          NormalizedStreamEvent["tool-call"]({
            index: 0,
            id: "call-1",
            name: "lookup",
            arguments: '{"query":"x"}',
          }),
        ]),
      );
      expect(parts.map((part) => part.type)).toEqual([
        "tool-params-start",
        "tool-params-delta",
        "tool-params-end",
        "tool-call",
        "finish",
      ]);
      expect(parts.find((part) => part.type === "tool-call")).toMatchObject({
        params: { query: "x" },
        metadata: { "memory-agent": { arguments: '{"query":"x"}' } },
      });
    }),
  );

  it.effect("ends Anthropic text at its content block end", () =>
    Effect.gen(function* () {
      const parts = yield* partsOf(
        "anthropic",
        clientOf([
          NormalizedStreamEvent.text({ text: "Which option?" }),
          NormalizedStreamEvent["content-block-end"]({ index: 0 }),
        ]),
      );
      expect(parts.map((part) => part.type)).toEqual([
        "text-start",
        "text-delta",
        "text-end",
        "finish",
      ]);
      expect(parts.at(-1)).toMatchObject({ reason: "stop" });
    }),
  );

  it.effect("streams tool arguments and reports usage with its cache reads", () =>
    Effect.gen(function* () {
      const parts = yield* partsOf(
        "anthropic",
        clientOf([
          NormalizedStreamEvent.usage({ promptTokens: 10, cachedPromptTokens: 4 }),
          NormalizedStreamEvent.text({ text: "hello" }),
          NormalizedStreamEvent["tool-call-start"]({ index: 1, id: "call-2", name: "nested" }),
          NormalizedStreamEvent["tool-call-arguments"]({
            index: 1,
            delta: '{"value":{"nested":true}}',
          }),
          NormalizedStreamEvent["content-block-end"]({ index: 1 }),
          NormalizedStreamEvent.usage({ completionTokens: 3 }),
        ]),
      );
      expect(parts.map((part) => part.type)).toEqual([
        "text-start",
        "text-delta",
        "text-end",
        "tool-params-start",
        "tool-params-delta",
        "tool-params-end",
        "tool-call",
        "finish",
      ]);
      expect(parts.find((part) => part.type === "tool-call")).toMatchObject({
        id: "call-2",
        params: { value: { nested: true } },
        // The arguments as the model sent them, which the next request sends back.
        metadata: { "memory-agent": { arguments: '{"value":{"nested":true}}' } },
      });
      expect(parts.at(-1)).toMatchObject({
        reason: "tool-calls",
        usage: {
          inputTokens: { total: 10, uncached: 6, cacheRead: 4 },
          outputTokens: { total: 3 },
        },
      });
    }),
  );

  it.effect("collects the stream into one response for generateText", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(
        "anthropic",
        clientOf([
          NormalizedStreamEvent["reasoning-start"]({ index: 0 }),
          NormalizedStreamEvent["reasoning-delta"]({ index: 0, delta: "Think" }),
          NormalizedStreamEvent["reasoning-delta"]({ index: 0, delta: "ing." }),
          NormalizedStreamEvent["reasoning-signature"]({ index: 0, signature: "signed" }),
          NormalizedStreamEvent["content-block-end"]({ index: 0 }),
          NormalizedStreamEvent.text({ text: "Ans" }),
          NormalizedStreamEvent.text({ text: "wer." }),
        ]),
      );
      const response = yield* model.generateText({ prompt });
      expect(response.text).toBe("Answer.");
      expect(response.reasoningText).toBe("Thinking.");
      expect(response.finishReason).toBe("stop");
    }),
  );

  it.effect("refuses structured output", () =>
    Effect.gen(function* () {
      const model = yield* modelOf("openai", clientOf([]));
      const error = yield* Effect.flip(
        model.generateObject({ prompt, schema: Schema.Struct({ answer: Schema.String }) }),
      );
      expect(error.reason._tag).toBe("InvalidRequestError");
    }),
  );

  it.effect("sends the request once more without caching when Anthropic rejects the cache", () =>
    Effect.gen(function* () {
      const bodies: string[] = [];
      const client: StreamingOAuthClient = {
        stream: (body) => {
          bodies.push(body);
          return bodies.length === 1
            ? Stream.fail(
                ProviderFeatureRejectedError.make({
                  provider: "anthropic",
                  feature: "prompt-cache",
                  status: 400,
                }),
              )
            : Stream.make(NormalizedStreamEvent.text({ text: "fallback worked" }));
        },
      };
      const parts = yield* partsOf("anthropic", client);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain("cache_control");
      expect(bodies[1]).not.toContain("cache_control");
      expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))).toEqual([
        "fallback worked",
      ]);
    }),
  );

  it.effect("lists deferred tools like the others once Anthropic rejects them", () =>
    Effect.gen(function* () {
      const bodies: string[] = [];
      const model = yield* modelOf("anthropic", {
        stream: (body) => {
          bodies.push(body);
          return bodies.length === 1
            ? Stream.fail(
                ProviderFeatureRejectedError.make({
                  provider: "anthropic",
                  feature: "deferred-tools",
                  status: 400,
                }),
              )
            : Stream.make(NormalizedStreamEvent.text({ text: "answered" }));
        },
      });
      const step = Stream.runDrain(
        model.streamText({
          prompt,
          toolkit: Toolkit.make(readFile, deleteFile),
          disableToolCallResolution: true,
        }),
      );
      yield* step;
      yield* step;
      expect(bodies.map((body) => body.includes("defer_loading"))).toEqual([true, false, false]);
      expect(bodies[1]).toContain("delete_file");
      expect(bodies[2]).toBe(bodies[1]);
    }),
  );

  it("has the models that bind their thinking to the request drop it instead of refusing", () => {
    const dropsThinking = (model: string) =>
      subscriptionBody({
        provider: "anthropic",
        selection: { provider: "anthropic", model, reasoningEffort: "medium" },
        prompt,
        tools: [],
        promptCache: undefined,
      }).includes('"block_binding":{"prefix_mismatch_behavior":"drop_block"}');
    expect(
      ["claude-opus-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-5"].map(
        dropsThinking,
      ),
    ).toEqual([true, true, true, false]);
  });

  it.effect("goes without each feature Anthropic rejects, one after the other", () =>
    Effect.gen(function* () {
      const bodies: string[] = [];
      const refusals = ["tool-schemas", "deferred-tools"] as const;
      const model = yield* modelOf("anthropic", {
        stream: (body) => {
          bodies.push(body);
          return Option.match(Arr.get(refusals, bodies.length - 1), {
            onNone: () => Stream.make(NormalizedStreamEvent.text({ text: "answered" })),
            onSome: (feature) =>
              Stream.fail(
                ProviderFeatureRejectedError.make({ provider: "anthropic", feature, status: 400 }),
              ),
          });
        },
      });
      const step = Stream.runDrain(
        model.streamText({
          prompt,
          toolkit: Toolkit.make(readFile, findIssue),
          disableToolCallResolution: true,
        }),
      );
      yield* step;
      yield* step;
      const issue = {
        name: "find_issue",
        description:
          'Finds an issue.\n\nThe arguments must also match this JSON Schema: {"anyOf":[{"required":["id"]},{"required":["url"]}]}',
        input_schema: issueProperties,
        eager_input_streaming: true,
        defer_loading: true,
      };
      const told = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(issueSchema);
      const issueInWords = {
        name: "find_issue",
        description: `Finds an issue.\n\nThe arguments must also match this JSON Schema: ${told}`,
        input_schema: { type: "object", properties: {} },
        eager_input_streaming: true,
      };
      const offered = yield* Effect.forEach(
        bodies,
        (body) => Schema.decodeEffect(OfferedTools)(body),
        { concurrency: 1 },
      );
      expect(
        offered.map(({ tools }) => Arr.findFirst(tools, ({ name }) => name === "find_issue")),
      ).toEqual(
        [issue, { ...issueInWords, defer_loading: true }, issueInWords, issueInWords].map(
          Option.some,
        ),
      );
      expect(bodies[3]).toBe(bodies[2]);
    }),
  );

  it.effect("does not retry other provider failures", () =>
    Effect.gen(function* () {
      const attempts = MutableRef.make(0);
      const client: StreamingOAuthClient = {
        stream: () => {
          MutableRef.increment(attempts);
          return Stream.make(
            NormalizedStreamEvent.error({ code: "overloaded_error", message: "busy" }),
          );
        },
      };
      expect(yield* failureOf("anthropic", client)).toEqual(
        failed(
          SubscriptionStreamFailedReason.cases.ProviderRejected.make({
            error: { type: "overloaded_error", message: "busy" },
          }),
          "anthropic",
        ),
      );
      expect(MutableRef.get(attempts)).toBe(1);
    }),
  );

  it.effect("classifies transport failures by delivery and stream position", () =>
    Effect.gen(function* () {
      const notSent = ProviderStreamFailed.make({
        provider: "openai",
        reason: RequestNotSent.make({ stage: "connect" }),
      });
      expect(yield* failureOf("openai", clientOf([], notSent))).toEqual(
        failed(SubscriptionStreamFailedReason.cases.RequestNotSent.make({ stage: "connect" })),
      );
      expect(
        yield* failureOf(
          "openai",
          clientOf(
            [NormalizedStreamEvent.text({ text: "partial" })],
            OAuthHarnessError.fromCode("transport_unavailable"),
          ),
        ),
      ).toEqual(
        failed(SubscriptionStreamFailedReason.cases.ResponseInterrupted.make({ codes: [] })),
      );
      const dropped = ProviderStreamFailed.make({
        provider: "anthropic",
        reason: ResponseInterrupted.make({ codes: ["UND_ERR_SOCKET"] }),
      });
      const droppedFailure = yield* failureOf(
        "anthropic",
        clientOf([NormalizedStreamEvent.text({ text: "partial" })], dropped),
      );
      expect(droppedFailure).toEqual(
        failed(
          SubscriptionStreamFailedReason.cases.ResponseInterrupted.make({
            codes: ["UND_ERR_SOCKET"],
          }),
          "anthropic",
        ),
      );
      expect(Option.map(droppedFailure, (failure) => failure.message)).toEqual(
        Option.some("Anthropic API connection closed before the answer finished: UND_ERR_SOCKET"),
      );
      expect(
        yield* failureOf(
          "openai",
          clientOf([], OAuthHarnessError.fromCode("transport_unavailable")),
        ),
      ).toEqual(failed(SubscriptionStreamFailedReason.cases.RequestOutcomeUnknown.make({})));
    }),
  );

  it.effect("fails public summaries at their text, part and id limits", () =>
    Effect.gen(function* () {
      const tooLong = "x".repeat(publicReasoningLimits.characters + 1);
      expect(yield* failureOf("openai", clientOf([{ ...start, text: tooLong }]))).toEqual(
        resourceLimit,
      );
      expect(
        yield* failureOf(
          "openai",
          clientOf([
            start,
            NormalizedStreamEvent["reasoning-summary-delta"]({
              id: "summary",
              summaryIndex: 0,
              delta: tooLong,
            }),
          ]),
        ),
      ).toEqual(resourceLimit);
      expect(yield* failureOf("openai", clientOf([start, { ...end, text: tooLong }]))).toEqual(
        resourceLimit,
      );
      expect(
        yield* failureOf(
          "openai",
          clientOf([{ ...start, id: "x".repeat(publicReasoningLimits.idCharacters + 1) }]),
        ),
      ).toEqual(resourceLimit);
      const parts = Array.from(
        { length: publicReasoningLimits.parts + 1 },
        (_, index): NormalizedStreamEvent[] => [
          { ...start, summaryIndex: index },
          { ...end, summaryIndex: index },
        ],
      ).flat();
      expect(yield* failureOf("openai", clientOf(parts))).toEqual(resourceLimit);
    }),
  );

  it.effect("fails conflicting, duplicate and late summaries", () =>
    Effect.forEach(
      [
        [start, start],
        [
          start,
          { ...end, text: "ok" },
          NormalizedStreamEvent["reasoning-summary-delta"]({
            id: "summary",
            summaryIndex: 0,
            delta: "late",
          }),
        ],
        [
          { ...start, text: "prefix" },
          { ...end, text: "different" },
        ],
      ] satisfies NormalizedStreamEvent[][],
      (events) =>
        Effect.map(failureOf("openai", clientOf(events)), (failure) =>
          expect(Option.getOrUndefined(failure)).toBeInstanceOf(ReasoningSummaryProtocolFailed),
        ),
      { discard: true, concurrency: 1 },
    ),
  );

  it.effect("fails instead of finishing with an open summary, tool call or reasoning", () =>
    Effect.gen(function* () {
      expect(yield* failureOf("openai", clientOf([start]))).toEqual(
        summaryFailed(ReasoningSummaryProtocolFailedReason.cases.IncompleteSummary.make({})),
      );
      yield* Effect.forEach(
        [
          NormalizedStreamEvent["tool-call-start"]({ index: 0, id: "call", name: "fixture" }),
          NormalizedStreamEvent["reasoning-start"]({ index: 0 }),
        ],
        (event) =>
          Effect.map(failureOf("openai", clientOf([event])), (failure) =>
            expect(failure).toEqual(
              failed(SubscriptionStreamFailedReason.cases.IncompleteBlocks.make({})),
            ),
          ),
        { discard: true, concurrency: 1 },
      );
    }),
  );

  it.effect("fails a block that would take over another tool call's index", () =>
    Effect.gen(function* () {
      expect(
        yield* failureOf(
          "openai",
          clientOf([
            NormalizedStreamEvent["tool-call-start"]({ index: 0, id: "first", name: "fixture" }),
            NormalizedStreamEvent["tool-call-start"]({ index: 0, id: "second", name: "fixture" }),
          ]),
        ),
      ).toEqual(failed(SubscriptionStreamFailedReason.cases.InvalidToolCall.make({})));
    }),
  );

  it.effect("words an answer cut on the way as a lost provider connection", () =>
    Effect.gen(function* () {
      const cut = (failure: SubscriptionClientFailure) =>
        Effect.map(
          Effect.flip(
            partsOf("openai", clientOf([NormalizedStreamEvent.text({ text: "a" })], failure)),
          ),
          (error) => shownSubscriptionFailure(error).code,
        );
      expect(
        yield* cut(
          ProviderStreamFailed.make({
            provider: "openai",
            reason: ResponseInterrupted.make({ codes: ["UND_ERR_SOCKET"] }),
          }),
        ),
      ).toBe("provider_interrupted");
      expect(yield* cut(OAuthHarnessError.fromCode("transport_unavailable"))).toBe(
        "provider_interrupted",
      );
    }),
  );

  it.effect("tells a request longer than the model reads from other refusals", () =>
    Effect.gen(function* () {
      const codeOf = (message: string) =>
        Effect.map(
          Effect.flip(
            partsOf(
              "anthropic",
              clientOf(
                [],
                ProviderStreamFailed.make({
                  provider: "anthropic",
                  reason: ProviderStatusRejected.make({
                    statusClass: "client_error",
                    status: 400,
                    error: { type: "invalid_request_error", message },
                    requestId: null,
                  }),
                }),
              ),
            ),
          ),
          (error) => shownSubscriptionFailure(error).code,
        );
      const tooLong = [
        "prompt is too long: 205000 tokens > 200000 maximum",
        "input length and `max_tokens` exceed context limit: 180000 + 32000 > 200000",
        "Your input exceeds the context window of this model.",
      ];
      expect(yield* Effect.forEach(tooLong, codeOf, { concurrency: 1 })).toEqual(
        tooLong.map(() => "context_limit_exceeded"),
      );
      expect(yield* codeOf("messages: text content blocks must be non-empty")).toBeUndefined();
    }),
  );

  it.effect("words a login it could not use as the user's to fix, never as a cut", () =>
    Effect.gen(function* () {
      const shown = (failure: SubscriptionClientFailure) =>
        Effect.map(Effect.flip(partsOf("openai", clientOf([], failure))), shownSubscriptionFailure);
      const refresh = { provider: "openai", operation: "token_refresh" } as const;
      for (const failure of [
        OAuthHarnessError.fromCode("not_connected", null, refresh),
        OAuthHarnessError.fromCode("provider_rejected", 401, refresh),
        OAuthHarnessError.fromCode("provider_rejected", 400, {
          ...refresh,
          providerCode: "invalid_grant",
        }),
        OAuthHarnessError.fromCode("credential_store_unavailable", null, {
          operation: "credential_store",
        }),
      ]) {
        const { code, message } = yield* shown(failure);
        expect(code).toBe("provider_auth_failed");
        expect(message).toBe(`OpenAI login could not be used: ${failure.code}`);
        expect(cutFromOutside(code)).toBe(false);
      }
      const unreached = yield* shown(OAuthHarnessError.fromCode("transport_unavailable"));
      expect(unreached.code).toBe("provider_interrupted");
      expect(cutFromOutside(unreached.code)).toBe(true);
    }),
  );

  it.effect("carries the provider's error text, not the prompt, into errors and logs", () =>
    Effect.gen(function* () {
      const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = [];
      const capture = Logger.make((options) => {
        logs.push(Logger.formatStructured.log(options));
      });
      const error = yield* Effect.flip(
        partsOf(
          "openai",
          clientOf([
            NormalizedStreamEvent.error({ code: "secret-code", message: "secret-response" }),
          ]),
        ),
      ).pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([capture])),
        Effect.provideService(References.MinimumLogLevel, "Trace"),
      );
      expect(Option.getOrUndefined(subscriptionFailure(error))).toBeInstanceOf(
        SubscriptionStreamFailed,
      );
      expect(shownSubscriptionFailure(error).message).toBe(
        "OpenAI API error: secret-code: secret-response",
      );
      expect(logs).not.toHaveLength(0);
      expect(yield* encodeJson([error, logs])).not.toContain("private question");
    }),
  );
});

describe("subscription request body", () => {
  it.effect("ends an Anthropic conversation that ends on an answer with a user turn", () =>
    Effect.gen(function* () {
      const body = subscriptionBody({
        provider: "anthropic",
        selection: { provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high" },
        prompt: toPrompt(
          [
            { role: "user", content: "Run the tests in the background." },
            { role: "assistant", content: "Started them." },
          ],
          [],
        ),
        tools: [],
        promptCache: undefined,
      });
      const { messages } = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String })) }),
        ),
      )(body);
      expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    }),
  );

  it.effect("leaves the listed tools as they were when a deferred one is found", () =>
    Effect.gen(function* () {
      const asked: ReadonlyArray<StoredMessage> = [{ role: "user", content: "Clean up." }];
      const found: ReadonlyArray<StoredMessage> = [
        ...asked,
        {
          role: "assistant",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: {
                name: discoveryToolName,
                arguments: '{"toolNames":["delete_file","nope"]}',
              },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call-1",
          content:
            '{"tools":[{"name":"delete_file","description":"Delete.","inputSchema":{}}],"errors":["Unknown tool: \'nope\'."]}',
        },
      ];
      const sent = (history: ReadonlyArray<StoredMessage>, tools: ReadonlyArray<Tool.Any>) =>
        Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({
              tools: Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  defer_loading: Schema.optionalKey(Schema.Boolean),
                  cache_control: Schema.optionalKey(Schema.Unknown),
                }),
              ),
              messages: Schema.Array(Schema.Struct({ content: Schema.Unknown })),
            }),
          ),
        )(
          subscriptionBody({
            provider: "anthropic",
            selection: { provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high" },
            prompt: toPrompt(history, []),
            tools,
            promptCache: { retention: "short", key: "thread" },
          }),
        );
      const before = yield* sent(asked, [deleteFile, readFile]);
      const after = yield* sent(found, [deleteFile, readFile]);
      expect(before.tools).toEqual([
        { name: "read_file", cache_control: { type: "ephemeral" } },
        { name: "delete_file", defer_loading: true },
      ]);
      expect(after.tools).toEqual(before.tools);
      expect(after.messages.at(-1)?.content).toMatchObject([
        { type: "tool_result", content: [{ type: "tool_reference", tool_name: "delete_file" }] },
      ]);
      // A reference to a tool the request does not defer would be refused: the answer goes as text.
      const listed = yield* sent(found, [readFile]);
      expect(listed.messages.at(-1)?.content).toMatchObject([
        { type: "tool_result", content: expect.stringContaining("delete_file") },
      ]);
    }),
  );

  it.effect("marks the prompt cache before the messages added to the request alone", () =>
    Effect.gen(function* () {
      const body = subscriptionBody({
        provider: "anthropic",
        selection: { provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high" },
        prompt: toPrompt(
          [
            { role: "user", content: "Read the file." },
            {
              role: "assistant",
              toolCalls: [
                {
                  id: "call-1",
                  type: "function",
                  function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                },
              ],
            },
            { role: "tool", toolCallId: "call-1", content: "export const a = 1;" },
            { role: "user", content: "Progress memo: read a.ts", perRequest: true },
          ],
          [],
        ),
        tools: [],
        promptCache: { retention: "long", key: "thread" },
      });
      const { messages } = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            messages: Schema.Array(
              Schema.Struct({
                role: Schema.String,
                content: Schema.Array(
                  Schema.Struct({
                    type: Schema.String,
                    cache_control: Schema.optionalKey(Schema.Unknown),
                  }),
                ),
              }),
            ),
          }),
        ),
      )(body);
      const last = messages.at(-1);
      // The memo joins the tool result's turn; the next request has that result, not the memo.
      expect(last?.content.map((block) => [block.type, block.cache_control !== undefined])).toEqual(
        [
          ["tool_result", true],
          ["text", false],
        ],
      );
    }),
  );

  it.effect("sends a tool result with an image as blocks and one without as its text", () =>
    Effect.gen(function* () {
      const pictured = toPrompt(
        [
          { role: "user", content: "Show the screen." },
          {
            role: "assistant",
            toolCalls: [
              { id: "call-1", type: "function", function: { name: "shot", arguments: "{}" } },
              { id: "call-2", type: "function", function: { name: "read", arguments: "{}" } },
            ],
          },
          {
            role: "tool",
            toolCallId: "call-1",
            content: [
              { type: "text", content: "the screen" },
              { type: "image", source: { type: "data", value: "iVBO", mimeType: "image/png" } },
            ],
          },
          { role: "tool", toolCallId: "call-2", content: "plain text" },
        ],
        [],
      );
      const anthropic = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            messages: Schema.Array(
              Schema.Struct({
                content: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]),
              }),
            ),
          }),
        ),
      )(
        subscriptionBody({
          provider: "anthropic",
          selection: { provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high" },
          prompt: pictured,
          tools: [],
          promptCache: undefined,
        }),
      );
      expect(anthropic.messages.at(-1)?.content).toEqual([
        {
          type: "tool_result",
          tool_use_id: "call-1",
          is_error: false,
          content: [
            { type: "text", text: "the screen" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBO" } },
          ],
        },
        { type: "tool_result", tool_use_id: "call-2", is_error: false, content: "plain text" },
      ]);
      const openAi = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            input: Schema.Array(
              Schema.Struct({
                type: Schema.optionalKey(Schema.String),
                call_id: Schema.optionalKey(Schema.String),
                output: Schema.optionalKey(Schema.Unknown),
              }),
            ),
          }),
        ),
      )(
        subscriptionBody({
          provider: "openai",
          selection: { provider: "openai", model: "gpt-5.5", reasoningEffort: "medium" },
          prompt: pictured,
          tools: [],
          promptCache: undefined,
        }),
      );
      expect(openAi.input.filter((item) => item.type === "function_call_output")).toEqual([
        {
          type: "function_call_output",
          call_id: "call-1",
          output: [
            { type: "input_text", text: "the screen" },
            { type: "input_image", image_url: "data:image/png;base64,iVBO" },
          ],
        },
        { type: "function_call_output", call_id: "call-2", output: "plain text" },
      ]);
    }),
  );

  it.effect("asks Anthropic to stream every tool's input as it is generated", () =>
    Effect.gen(function* () {
      const body = subscriptionBody({
        provider: "anthropic",
        selection: { provider: "anthropic", model: "claude-opus-5-5", reasoningEffort: "high" },
        prompt,
        tools: [
          Tool.make("first", { parameters: Schema.Struct({ a: Schema.String }) }),
          Tool.make("second", { parameters: Schema.Struct({ b: Schema.String }) }),
        ],
        promptCache: { retention: "short", key: "thread" },
      });
      const { tools } = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            tools: Schema.Array(Schema.Struct({ eager_input_streaming: Schema.Boolean })),
          }),
        ),
      )(body);
      expect(tools.map((tool) => tool.eager_input_streaming)).toEqual([true, true]);
    }),
  );
});
