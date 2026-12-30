import {
  GlobalSettingsFailed,
  GlobalSettingsFailedReason,
  type GlobalSettingsApi,
} from "../src/settings/global.ts";
import {
  compatibleEndpointsOf,
  LEGACY_COMPATIBLE_ENDPOINT_ID,
  LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY,
  compatibleEndpointModel,
  selectedCompatibleEndpoint,
  type CompatibleEndpointConfiguration,
  type CompatibleEndpointStatuses,
} from "../src/providers/compatible-endpoint-settings.ts";
import { it as effectTest } from "@effect/vitest";
import { assertFailure } from "@effect/vitest/utils";
import { TestClock } from "effect/testing";
import { Result, Function as EffectFunction } from "effect";
// Native SDK fetch, keyring and AsyncGenerator adapters remain explicit Promise boundaries.
import { testHttpServer, HttpServerRequest, HttpServerResponse } from "./support/http.ts";
import { webCrypto } from "./support/platform.ts";
import {
  Cause,
  Deferred,
  Effect,
  Fiber,
  Layer,
  MutableHashMap,
  MutableRef,
  Option,
  Schema,
  Stream,
} from "effect";
import { optionalProperty } from "../src/optional-property.ts";
import { Tool, Toolkit } from "effect/ai";
import { GlobalSettings } from "../src/settings/global.ts";
import { ActiveProvider } from "../src/providers/active-provider.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { describe, expect } from "vite-plus/test";
import type { Settings } from "../src/settings/global.ts";
import {
  makeCompatibleEndpointSettings,
  type CompatibleEndpointKeyStore,
  CompatibleEndpointFailed,
  validateCompatibleEndpointConnection,
  validateCompatibleEndpointModel,
} from "../src/providers/compatible-endpoint.ts";

type SingleEndpointUpdate = Omit<CompatibleEndpointConfiguration, "reasoning"> & {
  readonly apiKey?: string | null;
};
/**
 * The endpoint-with-one-model surface these cases were written for, driven through the first
 * registered account and its model list.
 */
function singleEndpointSettings(options: {
  readonly config: GlobalSettingsApi;
  readonly keys: CompatibleEndpointKeyStore;
  readonly fetcher?: typeof fetch | undefined;
}) {
  const api = makeCompatibleEndpointSettings({
    config: options.config,
    keys: () => options.keys,
    ...webCrypto,
    fetcher: options.fetcher,
  });
  // Read from the config so locating the endpoint never touches a gated keychain.
  const first = Effect.map(
    options.config.read,
    (settings) => compatibleEndpointsOf(settings).accounts[0] ?? null,
  );
  const single = (status: CompatibleEndpointStatuses) => {
    const account = status.accounts[0];
    const model = account?.models[0];
    return {
      configuration:
        account === undefined || model === undefined
          ? null
          : compatibleEndpointModel({ ...account, credentialEntry: "unused" }, model.id),
      hasApiKey: account?.hasApiKey ?? false,
    };
  };
  const update = ({ apiKey, model, baseUrl, ...limits }: SingleEndpointUpdate) =>
    Effect.gen(function* () {
      const existing = yield* first;
      const connection = { baseUrl, ...(apiKey !== undefined && { apiKey }) };
      const id =
        existing === null
          ? ((yield* api.create(connection)).accounts.at(-1)?.id ?? "")
          : existing.id;
      if (existing !== null) yield* api.connect(id, connection);
      yield* api.saveModel(id, {
        id: model,
        contextWindow: limits.contextWindow,
        outputBudget: limits.outputBudget,
        toolCalling: limits.toolCalling,
        // An unset image input leaves the model without the setting, so discovery can suggest it.
        ...optionalProperty(
          "imageInput",
          limits.imageInput === undefined ? undefined : limits.imageInput,
        ),
      });
      yield* Effect.forEach(
        (existing?.models ?? []).filter((other) => other.id !== model),
        (other) => api.removeModel(id, other.id),
        { discard: true, concurrency: 1 },
      );
      return single(yield* api.status);
    });
  return {
    ...api,
    status: Effect.map(api.status, single),
    update,
    test: Effect.flatMap(first, (account) =>
      api.test(account?.id ?? "", account?.models[0]?.id ?? ""),
    ),
    /** The model list once the endpoint's own list has been read, as clients see it a moment later. */
    modelsAfterRefresh: Effect.andThen(api.refreshPublished(), api.services.models.list),
    listModels: Effect.flatMap(first, (account) => api.discover(account?.id ?? "")),
  };
}
const endpointOf = (settings: Settings) => {
  const account = selectedCompatibleEndpoint(compatibleEndpointsOf(settings));
  const model = account?.models[0];
  return account === null || model === undefined
    ? undefined
    : (compatibleEndpointModel(account, model.id) ?? undefined);
};
/** The endpoint account a compatible selection names after these settings. */
const selectedAccountId = (settings: Settings) =>
  selectedCompatibleEndpoint(compatibleEndpointsOf(settings))?.id;
/** The stored model fields, with the source that `compatibleEndpointModel` drops. */
const storedEndpointOf = (settings: Settings) => {
  const account = selectedCompatibleEndpoint(compatibleEndpointsOf(settings));
  return account?.models[0];
};
const validateCompatibleEndpointConfiguration = ({
  baseUrl,
  model,
  contextWindow,
  outputBudget,
  toolCalling,
  imageInput,
}: SingleEndpointUpdate) =>
  Effect.all(
    [
      validateCompatibleEndpointConnection({ baseUrl }),
      validateCompatibleEndpointModel({
        id: model,
        contextWindow,
        outputBudget,
        toolCalling: toolCalling,
        ...optionalProperty("imageInput", imageInput === undefined ? undefined : imageInput),
      }),
    ],
    { concurrency: 1 },
  );

/** Native fetch fixture: interruption comes from the Effect running model discovery. */
const stalledFetch =
  (observe: (signal: AbortSignal | undefined) => void): typeof fetch =>
  (_url, init) => {
    const signal = init?.signal ?? undefined;
    observe(signal);
    return Effect.runPromise(Effect.never, { signal });
  };

const nativeEffect = <A>(program: Effect.Effect<A, Cause.UnknownError>) =>
  Effect.runPromise(Effect.result(program)).then(
    Result.match({
      onSuccess: (value) => value,
      onFailure: (failure) => Promise.reject(failure.cause),
    }),
  );
const nativeFetch =
  (
    reply: (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => Effect.Effect<Response, Cause.UnknownError>,
  ): typeof fetch =>
  (input, init) =>
    nativeEffect(reply(input, init));
/** The body a fetch fixture was given; the model's client sends bytes, not a string. */
const requestText = (init: RequestInit | undefined) =>
  Effect.tryPromise({
    try: () => new Response(init?.body).text(),
    catch: (cause) => new Cause.UnknownError(cause),
  });
// Wire fixtures encode synchronously at the SDK boundary; Effect assertions use typed decoders.
const jsonStringify = EffectFunction.flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

/** The run every model here is made for. */
const run = { threadId: "thread", runId: "run", cacheRetention: "none" } as const;

const configuration = {
  baseUrl: "http://127.0.0.1:1234/v1",
  model: "manual-model",
  contextWindow: 8192,
  outputBudget: 512,
  toolCalling: true,
};
const ChatRequest = Schema.Struct({
  max_tokens: Schema.optional(Schema.Int),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
});
function fixture(fetcher?: typeof fetch, initial: Settings = {}) {
  const saved = MutableRef.make(initial);
  const key = MutableRef.make<string | null>(null);
  const config = {
    // Asynchronous like the real config file read.
    read: Effect.promise(() => Promise.resolve(MutableRef.get(saved))),
    update: (patch: Partial<Settings>) =>
      Effect.sync(() => MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch }))),
  };
  const keys = {
    get: Effect.sync(() => MutableRef.get(key)),
    set: (value: string | null) =>
      Effect.sync(() => {
        MutableRef.set(key, value);
      }),
  };
  return {
    config,
    api: singleEndpointSettings({ config: config, keys: keys, fetcher: fetcher }),
    restore: () => singleEndpointSettings({ config: config, keys: keys, fetcher: fetcher }),
    saved: () => MutableRef.get(saved),
  };
}
describe("OpenAI compatible settings", () => {
  effectTest.effect(
    "uses the provider-normalized effort for chat when the stored effort is unsupported",
    () =>
      Effect.gen(function* () {
        const f = fixture(undefined, {
          provider: "openai-compatible",
          model: configuration.model,
          reasoningEffort: "xhigh",
          openaiCompatible: configuration,
        });
        const layer = ActiveProvider.layer.pipe(
          Layer.provide(ProviderRegistry.layer([f.api.services], [yield* f.api.runtime])),
          Layer.provide(Layer.succeed(GlobalSettings, f.config)),
        );
        const selection = yield* Effect.flatMap(ActiveProvider, (active) => active.selected).pipe(
          Effect.fnUntraced(function* <A, E, R>(program: Effect.Effect<A, E, R>) {
            const services = yield* Layer.build(layer);
            return yield* Effect.provideContext(program, services);
          }, Effect.scoped),
        );
        expect(selection).toEqual({
          provider: "openai-compatible",
          account: LEGACY_COMPATIBLE_ENDPOINT_ID,
          model: configuration.model,
          reasoningEffort: "default",
        });
        expect(f.saved().reasoningEffort).toBe("xhigh");
        yield* Effect.scoped((yield* f.api.runtime).model(selection!, run));
      }),
  );
  effectTest.live("does not apply an old server's model metadata after an endpoint change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = Deferred.makeUnsafe<void>();
        const response = Deferred.makeUnsafe<Response>();
        const f = fixture(
          nativeFetch(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return yield* Deferred.await(response);
            }),
          ),
        );
        yield* f.api.update(configuration);
        const listing = yield* Effect.forkChild(f.api.listModels, { startImmediately: true });
        const rejected = yield* Effect.forkChild(Fiber.join(listing).pipe(Effect.result), {
          startImmediately: true,
        });
        yield* Deferred.await(started);
        yield* f.api.update({ ...configuration, baseUrl: "http://other.test/v1" });
        yield* Deferred.succeed(
          response,
          Response.json({
            data: [
              {
                id: configuration.model,
                capabilities: { reasoning: { allowed_options: ["high"] } },
              },
            ],
          }),
        );
        expect(Result.isFailure(yield* Fiber.join(rejected))).toBe(true);
        expect(endpointOf(f.saved())?.reasoning).toBeUndefined();
      }),
    ),
  );
  effectTest.live(
    "uses explicit model-list capabilities before probing server-specific endpoints",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const paths: string[] = [];
          const f = fixture(
            nativeFetch((url) =>
              Effect.sync(() => {
                const address =
                  url instanceof Request ? url.url : url instanceof URL ? url.href : url;
                paths.push(new URL(address).pathname);
                return Response.json({
                  data: [
                    {
                      id: configuration.model,
                      capabilities: {
                        reasoning: {
                          allowed_options: ["low", "high", "unrecognized"],
                          default: "high",
                        },
                      },
                    },
                  ],
                });
              }),
            ),
          );
          yield* f.api.update(configuration);
          expect((yield* f.api.modelsAfterRefresh)[0]?.supportedReasoningEfforts).toEqual([
            "default",
            "low",
            "high",
          ]);
          expect(endpointOf(f.saved())?.reasoning?.source).toBe("models");
          expect(paths).toEqual(["/v1/models"]);
          yield* f.api.services.models.select(configuration.model, "high");
          expect(
            yield* Effect.flip(f.api.services.models.select(configuration.model, "none")),
          ).toBeInstanceOf(Error);
        }),
      ),
  );
  effectTest.effect("does not infer levels from a public supported-parameter list", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const f = fixture(
        nativeFetch((url) =>
          Effect.sync(() => {
            const address = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
            paths.push(new URL(address).pathname);
            return Response.json({
              data: [
                { id: configuration.model, supported_parameters: ["reasoning", "temperature"] },
              ],
            });
          }),
        ),
      );
      yield* f.api.update(configuration);
      const model = (yield* f.api.modelsAfterRefresh)[0];
      // Parameter support names no levels: the standard ones are offered as unconfirmed.
      expect(model?.capabilities.reasoning).toBe(false);
      expect(model?.reasoningEffortsSource).toBe("standard");
      expect(model?.supportedReasoningEfforts).toEqual([
        "default",
        "none",
        "low",
        "medium",
        "high",
      ]);
      expect(paths).toEqual(["/v1/models"]);
    }),
  );
  effectTest.live("lets the model list suggest image input and keeps the user's own choice", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const listing = (input: boolean) =>
          Response.json({
            data: [
              {
                id: configuration.model,
                architecture: { input_modalities: input ? ["text", "image"] : ["text"] },
              },
            ],
          });
        const f = fixture(nativeFetch(() => Effect.sync(() => listing(true))));
        yield* f.api.update(configuration);
        const [model] = yield* f.api.modelsAfterRefresh;
        expect(model?.capabilities.inputModalities).toEqual(["text", "image"]);
        expect(storedEndpointOf(f.saved())?.imageInput).toBe(true);
        expect(storedEndpointOf(f.saved())?.imageInputSource).toBe("models");

        // A later list that withdraws the suggestion updates the list-derived setting.
        const f2 = fixture(
          nativeFetch(() => Effect.sync(() => listing(false))),
          {
            provider: "openai-compatible",
            model: configuration.model,
            reasoningEffort: "default",
            openaiCompatible: { ...configuration, imageInput: true, imageInputSource: "models" },
          },
        );
        yield* f2.api.modelsAfterRefresh;
        expect(storedEndpointOf(f2.saved())?.imageInput).toBe(false);

        // A user's own choice survives discovery, on or off.
        const user = fixture(
          nativeFetch(() => Effect.sync(() => listing(true))),
          {
            provider: "openai-compatible",
            model: configuration.model,
            reasoningEffort: "default",
            openaiCompatible: { ...configuration, imageInput: false, imageInputSource: "user" },
          },
        );
        yield* user.api.modelsAfterRefresh;
        expect(storedEndpointOf(user.saved())?.imageInput).toBe(false);
        expect(storedEndpointOf(user.saved())?.imageInputSource).toBe("user");
      }),
    ),
  );
  effectTest.effect("reads the context window each server publishes in its model list", () =>
    Effect.gen(function* () {
      const f = fixture(
        nativeFetch(() =>
          Effect.sync(() =>
            Response.json({
              data: [
                { id: "vllm", owned_by: "vllm", max_model_len: 1_048_576 },
                { id: "llamacpp", meta: { n_ctx: 65_536, n_ctx_train: 262_144 } },
                { id: "openrouter", context_length: 200_000 },
                { id: "plain" },
                { id: "too-small", max_model_len: 512 },
              ],
            }),
          ),
        ),
      );
      yield* f.api.update(configuration);
      expect(yield* f.api.listModels).toEqual([
        { id: "vllm", contextWindow: 1_048_576 },
        // The context a request slot serves, not the length the model was trained on.
        { id: "llamacpp", contextWindow: 65_536 },
        { id: "openrouter", contextWindow: 200_000 },
        { id: "plain" },
        { id: "too-small" },
      ]);
    }),
  );
  effectTest.effect(
    "keeps models without the image input setting off for a list without the field",
    () =>
      Effect.gen(function* () {
        const f = fixture(
          nativeFetch(() =>
            Effect.sync(() => Response.json({ data: [{ id: configuration.model }] })),
          ),
        );
        yield* f.api.update(configuration);
        const [model] = yield* f.api.modelsAfterRefresh;
        expect(model?.capabilities.inputModalities).toEqual(["text"]);
        expect(storedEndpointOf(f.saved())?.imageInput).toBeUndefined();
        expect(storedEndpointOf(f.saved())?.imageInputSource).toBeUndefined();
      }),
  );
  effectTest.effect("offers the levels Strata's own source accepts when /models names it", () =>
    Effect.gen(function* () {
      const f = fixture(
        nativeFetch(() =>
          Effect.sync(() =>
            Response.json({
              data: [
                { id: configuration.model, owned_by: "strata", meta: { label: "Qwen", gpus: [] } },
              ],
            }),
          ),
        ),
      );
      yield* f.api.update(configuration);
      expect((yield* f.api.modelsAfterRefresh)[0]?.supportedReasoningEfforts).toEqual([
        "default",
        "none",
        "low",
        "medium",
        "high",
      ]);
      yield* f.api.services.models.select(configuration.model, "none");
    }),
  );
  effectTest.effect(
    "single calls use the lowest published effort, and the server default where none is published",
    () =>
      Effect.gen(function* () {
        const page = (owner: string) =>
          Response.json({ data: [{ id: configuration.model, owned_by: owner }] });
        const f = fixture(nativeFetch(() => Effect.sync(() => page("strata"))));
        yield* f.api.update(configuration);
        yield* f.api.modelsAfterRefresh;
        const { models } = f.api.services;
        const cheapest = (effort: string) =>
          Effect.flatMap(models.select(configuration.model, effort), models.cheapestEffort);
        expect((yield* cheapest("high")).reasoningEffort).toBe("low");
        expect((yield* cheapest("none")).reasoningEffort).toBe("none");
        expect((yield* cheapest("default")).reasoningEffort).toBe("low");

        const unpublished = fixture(nativeFetch(() => Effect.sync(() => page("openai"))));
        yield* unpublished.api.update(configuration);
        yield* unpublished.api.modelsAfterRefresh;
        const selection = yield* unpublished.api.services.models.select(configuration.model);
        expect(
          (yield* unpublished.api.services.models.cheapestEffort(selection)).reasoningEffort,
        ).toBe("default");
      }),
  );
  effectTest.effect("keeps model listing usable when extension fields are unsupported", () =>
    Effect.gen(function* () {
      const f = fixture(
        nativeFetch((url) =>
          Effect.sync(() => {
            const address = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
            expect(new URL(address).pathname).toBe("/v1/models");
            return Response.json({
              data: [
                {
                  id: configuration.model,
                  capabilities: { reasoning: true },
                  supported_parameters: null,
                },
              ],
            });
          }),
        ),
      );
      yield* f.api.update(configuration);
      expect(yield* f.api.listModels).toEqual([{ id: configuration.model }]);
      expect((yield* f.api.services.models.list)[0]?.reasoningEffortsSource).toBe("standard");
      expect(endpointOf(f.saved())?.reasoning).toBeUndefined();
    }),
  );
  effectTest.effect(
    "offers the user's own efforts over the server's, through model list reads, until removed",
    () =>
      Effect.gen(function* () {
        const f = fixture(
          nativeFetch(() =>
            Effect.sync(() =>
              Response.json({
                data: [
                  {
                    id: configuration.model,
                    capabilities: {
                      reasoning: { allowed_options: ["low", "high"], default: "high" },
                    },
                  },
                ],
              }),
            ),
          ),
        );
        yield* f.api.update(configuration);
        // The editor starts from what the server publishes.
        expect(yield* f.api.listModels).toEqual([
          { id: configuration.model, reasoning: { options: ["low", "high"], default: "high" } },
        ]);
        const id = selectedAccountId(f.saved()) ?? "";
        const { baseUrl: _baseUrl, model, ...limits } = configuration;
        yield* f.api.saveModel(id, {
          ...limits,
          id: model,
          userReasoning: { options: ["medium", "low"], default: "medium" },
        });
        const offered = (yield* f.api.services.models.list)[0];
        expect(offered).toMatchObject({
          reasoningEffortsSource: "user",
          supportedReasoningEfforts: ["default", "medium", "low"],
          defaultReasoningEffort: "medium",
        });
        // A save that leaves the list out keeps it.
        yield* f.api.saveModel(id, { ...limits, id: model });
        expect((yield* f.api.services.models.list)[0]?.reasoningEffortsSource).toBe("user");
        yield* f.api.saveModel(id, { ...limits, id: model, userReasoning: null });
        expect((yield* f.api.services.models.list)[0]).toMatchObject({
          reasoningEffortsSource: "server",
          supportedReasoningEfforts: ["default", "low", "high"],
          defaultReasoningEffort: "default",
        });
      }),
  );
  effectTest.effect.each([
    { options: ["low", "low"] },
    { options: ["default"] },
    { options: [" low"] },
    { options: ["low"], default: "high" },
  ])("refuses an effort list the picker cannot offer: %j", (userReasoning) =>
    Effect.gen(function* () {
      const f = fixture();
      yield* f.api.update(configuration);
      const { baseUrl: _baseUrl, model, ...limits } = configuration;
      const failure = yield* Effect.flip(
        f.api.saveModel(selectedAccountId(f.saved()) ?? "", {
          ...limits,
          id: model,
          userReasoning,
        }),
      );
      expect(failure).toBeInstanceOf(CompatibleEndpointFailed);
    }),
  );
  effectTest.effect(
    "keeps the legacy omitted effort as the server default when discovering none support",
    () =>
      Effect.gen(function* () {
        const f = fixture(
          nativeFetch(() =>
            Effect.sync(() =>
              Response.json({
                data: [
                  {
                    id: configuration.model,
                    capabilities: {
                      reasoning: { allowed_options: ["none", "low"], default: "low" },
                    },
                  },
                ],
              }),
            ),
          ),
          {
            provider: "openai-compatible",
            model: configuration.model,
            reasoningEffort: "none",
            openaiCompatible: configuration,
          },
        );
        yield* f.api.modelsAfterRefresh;
        expect(f.saved().reasoningEffort).toBe("default");
        yield* f.api.services.models.select(configuration.model, "none");
        yield* f.api.modelsAfterRefresh;
        expect(f.saved().reasoningEffort).toBe("none");
      }),
  );
  effectTest.live(
    "discovers model-specific reasoning levels, restores selection and sends only supported effort",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const Body = Schema.fromJsonString(
            Schema.Struct({ reasoning_effort: Schema.optional(Schema.String) }),
          );
          const bodies: (typeof Body.Type)[] = [];
          const f = fixture(
            nativeFetch((url, init) =>
              Effect.map(requestText(init), (body) => {
                const address =
                  url instanceof Request ? url.url : url instanceof URL ? url.href : url;
                if (address.endsWith("/models"))
                  return Response.json({
                    data: [
                      {
                        id: configuration.model,
                        capabilities: {
                          reasoning: {
                            allowed_options: ["none", "low", "xhigh", "unknown"],
                            default: "xhigh",
                          },
                        },
                      },
                    ],
                  });
                bodies.push(
                  EffectFunction.flow(Schema.decodeUnknownResult(Body), Result.getOrThrow)(body),
                );
                return new Response(
                  'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"manual-model","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
                  { headers: { "Content-Type": "text/event-stream" } },
                );
              }),
            ),
          );
          yield* f.api.update(configuration);
          expect((yield* f.api.modelsAfterRefresh)[0]?.supportedReasoningEfforts).toEqual([
            "default",
            "none",
            "low",
            "xhigh",
          ]);
          expect(
            yield* Effect.flip(f.api.services.models.select(configuration.model, "medium")),
          ).toBeInstanceOf(Error);
          yield* Effect.forEach(
            ["xhigh", "default"],
            Effect.fnUntraced(function* (effort) {
              const selection = yield* f.api.services.models.select(configuration.model, effort);
              expect(yield* f.restore().services.models.selected).toEqual(selection);
              yield* Effect.scoped(
                Effect.flatMap((yield* f.api.runtime).model(selection, run), ({ model }) =>
                  model.generateText({ prompt: "hi" }),
                ),
              );
            }),
            { discard: true, concurrency: 1 },
          );
          expect(bodies[0]?.reasoning_effort).toBe("xhigh");
          expect(bodies[1]).not.toHaveProperty("reasoning_effort");
          yield* f.api.services.models.select(configuration.model, "xhigh");
          yield* f.api.update(configuration);
          expect((yield* f.restore().services.models.selected)?.reasoningEffort).toBe("xhigh");
          yield* f.api.update({ ...configuration, model: "other-model" });
          expect((yield* f.restore().services.models.selected)?.reasoningEffort).toBe("default");
        }),
      ),
  );
  effectTest.effect("validates endpoint, limits, and never persists keys", () =>
    Effect.gen(function* () {
      const f = fixture();
      const status = yield* f.api.update({ ...configuration, apiKey: "test-only-key" });
      expect(status.hasApiKey).toBe(true);
      expect(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(f.saved()),
      ).not.toContain("[redacted:credential]");
      yield* f.api.update(configuration);
      expect((yield* f.api.status).hasApiKey).toBe(true);
      const rejected = yield* Effect.flip(
        f.api.update({
          ...configuration,
          baseUrl: "http://127.0.0.1:9876/v1",
        }),
      );
      expect(rejected.operation).toBe("validation");
      yield* f.api.update({ ...configuration, apiKey: null });
      expect((yield* f.api.status).hasApiKey).toBe(false);
      yield* Effect.forEach(
        [
          { baseUrl: "file:///tmp/server" },
          { baseUrl: "https://user:password@example.com/v1" },
          { contextWindow: 0 },
          { outputBudget: 8192 },
          { outputBudget: -1 },
        ],
        (patch) =>
          Effect.map(
            Effect.flip(validateCompatibleEndpointConfiguration({ ...configuration, ...patch })),
            (rejected) => expect(rejected.operation).toBe("validation"),
          ),
        { discard: true, concurrency: 1 },
      );
    }),
  );
  effectTest.live("restores a manual model without discovery and isolates discovery errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = fixture(
          nativeFetch(() =>
            Effect.sync(() => new Response("private provider diagnostic", { status: 503 })),
          ),
        );
        yield* f.api.update(configuration);
        yield* f.api.services.models.select(configuration.model);
        expect(yield* f.restore().services.models.selected).toEqual({
          provider: "openai-compatible",
          account: selectedAccountId(f.saved()),
          model: "manual-model",
          reasoningEffort: "default",
        });
        expect(yield* Effect.flip(f.api.listModels)).toBeInstanceOf(Error);
        expect((yield* f.api.services.models.list)[0]?.id).toBe("manual-model");
        expect(yield* Effect.flip(f.api.services.models.select("missing"))).toBeInstanceOf(Error);
        expect((yield* f.api.runtime).contextWindow(configuration.model)).toBe(7680);
      }),
    ),
  );
  effectTest.live("lists the registered models while the endpoint does not answer", () =>
    Effect.gen(function* () {
      const f = fixture(stalledFetch(() => undefined));
      yield* f.api.update(configuration);
      expect((yield* f.api.services.models.list)[0]?.id).toBe("manual-model");
    }),
  );
  effectTest.effect("a refresh says whether the endpoint published something new", () =>
    Effect.gen(function* () {
      const levels = MutableRef.make(["low"]);
      const f = fixture(
        nativeFetch(() =>
          Effect.sync(() =>
            Response.json({
              data: [
                {
                  id: configuration.model,
                  capabilities: { reasoning: { allowed_options: MutableRef.get(levels) } },
                },
              ],
            }),
          ),
        ),
      );
      yield* f.api.update(configuration);
      expect(yield* f.api.refreshPublished()).toBe(true);
      expect(yield* f.api.refreshPublished()).toBe(false);
      MutableRef.set(levels, ["low", "high"]);
      expect(yield* f.api.refreshPublished(selectedAccountId(f.saved()))).toBe(true);
    }),
  );
  effectTest.live("interrupting discovery aborts the actual fetch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requested = yield* Deferred.make<void>();
        const signal = MutableRef.make<AbortSignal | undefined>(undefined);
        const f = fixture(
          stalledFetch((observed) => {
            MutableRef.set(signal, observed);
            void nativeEffect(Deferred.succeed(requested, undefined));
          }),
        );
        yield* f.api.update(configuration);
        const fiber = yield* Effect.forkChild(f.api.listModels, { startImmediately: true });
        yield* Deferred.await(requested);
        yield* Fiber.interrupt(fiber);
        expect(MutableRef.get(signal)?.aborted).toBe(true);
      }),
    ),
  );
  effectTest.effect("times out discovery with a typed failure and aborts the request", () =>
    Effect.gen(function* () {
      const signal = MutableRef.make<AbortSignal | undefined>(undefined);
      const f = fixture(
        stalledFetch((observed) => {
          MutableRef.set(signal, observed);
        }),
      );
      yield* f.api.update(configuration);
      const discovery = yield* Effect.forkChild(Effect.result(f.api.listModels), {
        startImmediately: true,
      });
      yield* TestClock.adjust("15 seconds");
      assertFailure(
        yield* Fiber.join(discovery),
        CompatibleEndpointFailed.make({ operation: "models" }),
      );
      expect(MutableRef.get(signal)?.aborted).toBe(true);
    }),
  );
  effectTest.effect("reports an uncertain keyring write as partial without writing settings", () =>
    Effect.gen(function* () {
      const saved = MutableRef.make<Settings>({});
      const api = singleEndpointSettings({
        config: {
          read: Effect.sync(() => MutableRef.get(saved)),
          update: (patch: Partial<Settings>) =>
            Effect.sync(() =>
              MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
            ),
        },
        keys: {
          get: Effect.succeed(null),
          set: () => Effect.fail(new Cause.UnknownError(new Error("private keyring detail"))),
        },
      });
      const result = yield* Effect.flip(api.update({ ...configuration, apiKey: "secret" }));
      expect(result.operation).toBe("partial");
      expect(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(MutableRef.get(saved)),
      ).not.toContain("secret");
      expect(endpointOf(MutableRef.get(saved))).toBeUndefined();
    }),
  );
  effectTest.effect(
    "reports config failure after a key write as partial without persisting a secret",
    () =>
      Effect.gen(function* () {
        const key = MutableRef.make<string | null>(null);
        const api = singleEndpointSettings({
          config: {
            read: Effect.succeed({}),
            update: () =>
              Effect.fail(
                GlobalSettingsFailed.make({
                  operation: "write",
                  reason: GlobalSettingsFailedReason.cases.WriteFailed.make({}),
                  cause: new Error("private config detail"),
                }),
              ),
          },
          keys: {
            get: Effect.sync(() => MutableRef.get(key)),
            set: (value) =>
              Effect.sync(() => {
                MutableRef.set(key, value);
              }),
          },
        });
        const error = yield* Effect.flip(api.update({ ...configuration, apiKey: "secret" }));
        expect(error.operation).toBe("partial");
        expect(MutableRef.get(key)).toContain("secret");
        expect(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(error),
        ).not.toContain("secret");
      }),
  );
  effectTest.live(
    "never sends a new key to the old endpoint while settings update is in flight",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const saved = MutableRef.make<Settings>({});
          const key = MutableRef.make<string | null>(null);
          const writing = yield* Deferred.make<void>();
          const gate = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
          const seen: Array<{ url: string; authorization: string | null }> = [];
          const api = singleEndpointSettings({
            config: {
              read: Effect.sync(() => MutableRef.get(saved)),
              update: (patch: Partial<Settings>) =>
                Effect.sync(() =>
                  MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
                ),
            },
            keys: {
              get: Effect.sync(() => MutableRef.get(key)),
              set: (value) =>
                Effect.gen(function* () {
                  if (value?.includes('"key":"second"') === true) {
                    yield* Deferred.succeed(writing, undefined);
                    yield* Deferred.await(gate);
                  }
                  MutableRef.set(key, value);
                }),
            },
            fetcher: nativeFetch((url, init) =>
              Effect.sync(() => {
                seen.push({
                  url: url instanceof Request ? url.url : url instanceof URL ? url.href : url,
                  authorization: new Headers(init?.headers).get("authorization"),
                });
                return Response.json({ choices: [{ message: { content: "OK" } }] });
              }),
            ),
          });
          yield* api.update({ ...configuration, apiKey: "first" });
          const pending = yield* Effect.forkChild(
            api.update({
              ...configuration,
              baseUrl: "http://127.0.0.1:9876/v1",
              apiKey: "second",
            }),
            { startImmediately: true },
          );
          yield* Deferred.await(writing);
          const probe = yield* Effect.forkChild(api.test, { startImmediately: true });
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(pending);
          yield* Fiber.join(probe);
          expect(seen).toEqual([
            {
              url: "http://127.0.0.1:9876/v1/chat/completions",
              authorization: "Bearer second",
            },
          ]);
        }),
      ),
  );
  effectTest.effect("keeps the old endpoint unauthenticated after an uncertain changed key", () =>
    Effect.gen(function* () {
      const saved = MutableRef.make<Settings>({});
      const key = MutableRef.make<string | null>(null);
      const rejectWrite = MutableRef.make(false);
      const headers: Array<string | null> = [];
      const api = singleEndpointSettings({
        config: {
          read: Effect.sync(() => MutableRef.get(saved)),
          update: (patch: Partial<Settings>) =>
            Effect.sync(() =>
              MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
            ),
        },
        keys: {
          get: Effect.sync(() => MutableRef.get(key)),
          set: (value) =>
            Effect.gen(function* () {
              MutableRef.set(key, value);
              if (MutableRef.get(rejectWrite))
                return yield* new Cause.UnknownError(new Error("uncertain keyring result"));
            }),
        },
        fetcher: nativeFetch((_url, init) =>
          Effect.sync(() => {
            headers.push(new Headers(init?.headers).get("authorization"));
            return Response.json({ choices: [{ message: { content: "OK" } }] });
          }),
        ),
      });
      yield* api.update({ ...configuration, apiKey: "first" });
      MutableRef.set(rejectWrite, true);
      const error = yield* Effect.flip(
        api.update({
          ...configuration,
          baseUrl: "http://127.0.0.1:9876/v1",
          apiKey: "second",
        }),
      );
      expect(error.operation).toBe("partial");
      // A stored key remains visible for explicit removal, but is not sent to the old URL.
      expect((yield* api.status).hasApiKey).toBe(true);
      yield* api.test;
      expect(headers).toEqual([null]);
    }),
  );
  effectTest.effect("updates an active model selection when its manual model ID changes", () =>
    Effect.gen(function* () {
      const f = fixture();
      yield* f.api.update(configuration);
      yield* f.api.services.models.select(configuration.model);
      yield* f.api.update({ ...configuration, model: "changed-manual-model" });
      expect(yield* f.api.services.models.selected).toEqual({
        provider: "openai-compatible",
        account: selectedAccountId(f.saved()),
        model: "changed-manual-model",
        reasoningEffort: "default",
      });
    }),
  );
  effectTest.live("serializes model selection with an in-flight settings update", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const saved = MutableRef.make<Settings>({});
        const writing = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
        const api = singleEndpointSettings({
          config: {
            read: Effect.sync(() => MutableRef.get(saved)),
            update: (patch: Partial<Settings>) =>
              Effect.sync(() =>
                MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
              ),
          },
          keys: {
            get: Effect.succeed(null),
            set: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(gate);
              }),
          },
        });
        yield* api.update(configuration);
        const changing = yield* Effect.forkChild(
          api.update({
            ...configuration,
            model: "new-model",
            apiKey: "key",
          }),
          { startImmediately: true },
        );
        yield* Deferred.await(writing);
        const selection = yield* Effect.forkChild(api.services.models.select(configuration.model), {
          startImmediately: true,
        });
        // The key write holds the permit, so the selection waits for it.
        expect(selection.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(changing);
        // Permits go in order: the selection runs after the connection step and before the model
        // steps queued behind it, so it still finds the old model. Removing that model then moves
        // the selection to the one that replaced it.
        expect((yield* Fiber.join(selection)).model).toBe(configuration.model);
        expect(yield* api.services.models.selected).toEqual({
          provider: "openai-compatible",
          account: selectedAccountId(MutableRef.get(saved)),
          model: "new-model",
          reasoningEffort: "default",
        });
        expect((yield* api.services.models.list)[0]?.id).toBe("new-model");
      }),
    ),
  );
  effectTest.live("releases a run even when the keyring read never answers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const neverRead = yield* Effect.forkChild(Effect.never, { startImmediately: true });
        const saved = MutableRef.make<Settings>({ openaiCompatible: configuration });
        const api = singleEndpointSettings({
          config: {
            read: Effect.sync(() => MutableRef.get(saved)),
            update: (patch: Partial<Settings>) =>
              Effect.sync(() =>
                MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
              ),
          },
          keys: { get: Fiber.join(neverRead), set: () => Effect.void },
          fetcher: nativeFetch(() =>
            Effect.fail(new Cause.UnknownError(new Error("must not reach network"))),
          ),
        });
        const runtime = yield* api.runtime;
        const making = yield* Effect.forkChild(
          Effect.scoped(
            runtime.model(
              {
                provider: "openai-compatible",
                account: LEGACY_COMPATIBLE_ENDPOINT_ID,
                model: configuration.model,
                reasoningEffort: "default",
              },
              run,
            ),
          ),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(making).pipe(Effect.timeout("1 second"));
      }),
    ),
  );
  effectTest.live(
    "pins endpoint, model, key, and budget to a run's model across later settings edits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const saved = MutableRef.make<Settings>({});
          const key = MutableRef.make<string | null>(null);
          const observed: Array<{ url: string; authorization: string | null; body: string }> = [];
          const api = singleEndpointSettings({
            config: {
              read: Effect.sync(() => MutableRef.get(saved)),
              update: (patch: Partial<Settings>) =>
                Effect.sync(() =>
                  MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
                ),
            },
            keys: {
              get: Effect.sync(() => MutableRef.get(key)),
              set: (value) =>
                Effect.sync(() => {
                  MutableRef.set(key, value);
                }),
            },
            fetcher: nativeFetch((url, init) =>
              Effect.map(requestText(init), (body) => {
                observed.push({
                  url: url instanceof Request ? url.url : url instanceof URL ? url.href : url,
                  authorization: new Headers(init?.headers).get("authorization"),
                  body,
                });
                return new Response(
                  'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"manual-model","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
                  { headers: { "Content-Type": "text/event-stream" } },
                );
              }),
            ),
          });
          yield* api.update({ ...configuration, apiKey: "first" });
          const { model } = yield* (yield* api.runtime).model(
            {
              provider: "openai-compatible",
              account: selectedAccountId(MutableRef.get(saved)) ?? "",
              model: configuration.model,
              reasoningEffort: "default",
            },
            run,
          );
          yield* api.update({
            ...configuration,
            baseUrl: "http://127.0.0.1:9876/v1",
            outputBudget: 128,
            apiKey: "second",
          });
          yield* model.generateText({ prompt: "hi" });
          expect(observed).toHaveLength(1);
          expect(observed[0]?.url).toContain("127.0.0.1:1234/v1/chat/completions");
          expect(observed[0]?.authorization).toBe("Bearer first");
          expect(
            (yield* Schema.decodeEffect(
              Schema.fromJsonString(Schema.Struct({ max_tokens: Schema.Int })),
            )(observed[0]?.body ?? "{}")).max_tokens,
          ).toBe(512);
        }),
      ),
  );
  effectTest.live(
    "uses Chat Completions streaming with tools and an explicit output budget; off removes tools",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const requests: Array<{
            path: string;
            authorization: string | undefined;
            body: typeof ChatRequest.Type;
          }> = [];
          const { url } = yield* testHttpServer(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const body = yield* request.text;
              requests.push({
                path: request.url,
                authorization: request.headers.authorization,
                body: yield* Schema.decodeEffect(Schema.fromJsonString(ChatRequest))(
                  body === "" ? "{}" : body,
                ),
              });
              if (request.url === "/v1/models")
                return yield* HttpServerResponse.json({ data: [{ id: "discovered" }] });
              const toolsEnabled = requests.at(-1)?.body.tools !== undefined;
              const deltas = toolsEnabled
                ? [
                    {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_lookup",
                          type: "function",
                          function: { name: "lookup", arguments: "{" },
                        },
                      ],
                    },
                    { tool_calls: [{ index: 0, function: { arguments: "}" } }] },
                  ]
                : [{ role: "assistant", content: "OK" }];
              const chunks = [
                ...deltas.map((delta) => ({ delta, finish_reason: null })),
                {
                  delta: {},
                  finish_reason: toolsEnabled ? "tool_calls" : "stop",
                },
              ];
              return HttpServerResponse.text(
                chunks
                  .map(
                    (chunk) =>
                      `data: ${jsonStringify({
                        id: "test",
                        object: "chat.completion.chunk",
                        created: 1,
                        model: "manual-model",
                        choices: [{ index: 0, ...chunk }],
                      })}\n\n`,
                  )
                  .join("") + "data: [DONE]\n\n",
                { contentType: "text/event-stream" },
              );
            }),
          );
          {
            const f = fixture();
            const settings = { ...configuration, baseUrl: `${url}/v1` };
            yield* f.api.update(settings);
            expect(yield* f.api.listModels).toEqual([{ id: "discovered" }]);
            const selection = yield* f.api.services.models.select(configuration.model);
            const toolkit = Toolkit.make(
              Tool.dynamic("lookup", {
                description: "Lookup",
                parameters: {
                  type: "object",
                  properties: { glob: { type: "string" } },
                  additionalProperties: false,
                },
              }),
            );
            // The parts of a run's model, with tool calls left for the caller as the loop leaves them.
            const consume = (prompt: string) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const { model } = yield* (yield* f.api.runtime).model(selection, run);
                  return yield* Stream.runCollect(
                    model.streamText({
                      prompt,
                      toolkit,
                      disableToolCallResolution: true,
                      toolCallValidation: "deferred",
                    }),
                  );
                }),
              );
            const toolParts = yield* consume("hello");
            expect(toolParts).toContainEqual(
              expect.objectContaining({ type: "tool-call", id: "call_lookup", name: "lookup" }),
            );
            expect(toolParts).toContainEqual(
              expect.objectContaining({ type: "finish", reason: "tool-calls" }),
            );
            expect(requests.at(-1)?.path).toBe("/v1/chat/completions");
            expect(requests.at(-1)?.body.max_tokens).toBe(512);
            // A strict-capable schema still goes as written: strict would make `glob` required.
            expect(requests.at(-1)?.body.tools).toEqual([
              {
                type: "function",
                function: expect.objectContaining({
                  name: "lookup",
                  strict: false,
                  parameters: expect.objectContaining({
                    properties: { glob: { type: "string" } },
                    additionalProperties: false,
                  }),
                }),
              },
            ]);
            expect(requests.at(-1)?.authorization).toBeUndefined();
            yield* f.api.update({ ...settings, toolCalling: false });
            yield* consume("hello");
            expect(requests.at(-1)?.body.tools).toBeUndefined();
            // No output limit: the server's own limit applies and no input room is reserved.
            yield* f.api.update({ ...settings, toolCalling: false, outputBudget: null });
            yield* consume("hello");
            expect(requests.at(-1)?.body.max_tokens).toBeUndefined();
            expect((yield* f.api.runtime).contextWindow(configuration.model)).toBe(
              configuration.contextWindow,
            );
            const before = requests.length;
            yield* Effect.flip(consume("x".repeat(100_000)));
            expect(requests.length).toBe(before);
          }
        }),
      ),
  );

  effectTest.live(
    "keeps each endpoint's key apart and moves the model choice with the selected endpoint",
    () =>
      Effect.gen(function* () {
        const saved = MutableRef.make<Settings>({
          provider: "openai-compatible",
          model: configuration.model,
          reasoningEffort: "default",
          openaiCompatible: configuration,
        });
        const stored = MutableHashMap.fromIterable<string, string>([
          [LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY, "legacy-key-from-before-accounts"],
        ]);
        const api = makeCompatibleEndpointSettings({
          config: {
            read: Effect.sync(() => MutableRef.get(saved)),
            update: (patch: Partial<Settings>) =>
              Effect.sync(() =>
                MutableRef.updateAndGet(saved, (current) => ({ ...current, ...patch })),
              ),
          },
          keys: (entry) => ({
            get: Effect.sync(() => Option.getOrNull(MutableHashMap.get(stored, entry))),
            set: (value) =>
              Effect.sync(() => {
                if (value === null) {
                  MutableHashMap.remove(stored, entry);
                  return;
                }
                MutableHashMap.set(stored, entry, value);
              }),
          }),
          ...webCrypto,
        });
        const legacy = (yield* api.status).accounts;
        expect(legacy).toMatchObject([
          {
            id: LEGACY_COMPATIBLE_ENDPOINT_ID,
            baseUrl: configuration.baseUrl,
            models: [{ id: configuration.model }],
            hasApiKey: true,
            selected: true,
          },
        ]);

        const created = (yield* api.create({
          baseUrl: "https://second.test/v1",
          label: "Second",
          apiKey: "second-key",
        })).accounts;
        const id = created.find((account) => account.label === "Second")?.id ?? "";
        expect(created.find((account) => account.id === id)).toMatchObject({
          hasApiKey: true,
          selected: false,
          models: [],
        });
        expect(MutableRef.get(saved).openaiCompatible).toBeUndefined();
        expect(
          Option.getOrNull(MutableHashMap.get(stored, LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY)),
        ).toBe("legacy-key-from-before-accounts");
        expect(MutableHashMap.size(stored)).toBe(2);

        const second = {
          id: "second",
          contextWindow: 16384,
          outputBudget: 1024,
          toolCalling: false,
          imageInput: true,
        };
        yield* api.saveModel(id, second);
        yield* api.saveModel(id, { ...second, id: configuration.model });
        // The same model registered on both endpoints stays chosen across a switch.
        yield* api.select(id);
        expect(MutableRef.get(saved)).toMatchObject({ model: configuration.model });
        yield* api.removeModel(id, configuration.model);
        expect(MutableRef.get(saved)).toMatchObject({
          provider: "openai-compatible",
          model: "second",
        });
        const runtime = yield* api.runtime;
        expect(runtime.contextWindow("second")).toBe(second.contextWindow - second.outputBudget);
        expect(runtime.contextWindow(configuration.model)).toBe(0);

        yield* api.remove(id);
        expect(MutableHashMap.size(stored)).toBe(1);
        expect(MutableRef.get(saved)).toMatchObject({ model: configuration.model });
        expect((yield* api.status).accounts).toMatchObject([
          { id: LEGACY_COMPATIBLE_ENDPOINT_ID, selected: true },
        ]);
        const missing = yield* Effect.flip(api.select("missing"));
        expect(missing).toBeInstanceOf(CompatibleEndpointFailed);
        expect(missing).toMatchObject({ operation: "missing" });
      }),
  );
  effectTest.effect("runs a choice on the endpoint it names while another one is selected", () =>
    Effect.gen(function* () {
      const f = fixture(undefined, {
        provider: "openai-compatible",
        model: configuration.model,
        reasoningEffort: "default",
        openaiCompatible: configuration,
      });
      const id =
        (yield* f.api.create({ baseUrl: "https://second.test/v1", label: "Second" })).accounts.at(
          -1,
        )?.id ?? "";
      yield* f.api.saveModel(id, {
        id: "second",
        contextWindow: 16384,
        outputBudget: 1024,
        toolCalling: false,
        imageInput: true,
      });
      const role = {
        provider: "openai-compatible",
        account: id,
        model: "second",
        reasoningEffort: "default",
      } as const;

      expect(selectedAccountId(f.saved())).toBe(LEGACY_COMPATIBLE_ENDPOINT_ID);
      expect((yield* f.api.runtimeOf(role)).contextWindow("second")).toBe(16384 - 1024);
      expect(yield* f.api.configurationOf(role).models.acceptsImages("second")).toBe(true);
      expect(yield* f.api.services.models.acceptsImages("second")).toBe(false);
      // The selected endpoint does not run a model registered on another one.
      const elsewhere = yield* Effect.flip(
        Effect.scoped(
          (yield* f.api.runtimeOf({ ...role, account: LEGACY_COMPATIBLE_ENDPOINT_ID })).model(
            role,
            run,
          ),
        ),
      );
      expect(elsewhere._tag).toBe("ModelUnavailable");
    }),
  );
});
