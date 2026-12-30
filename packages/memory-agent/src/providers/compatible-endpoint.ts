import * as Num from "effect/Number";
import { ProviderOperationFailed } from "./contracts.ts";
import { Duration, Result, Function as EffectFunction } from "effect";
import { isTruthy } from "../truthy.ts";
import { optionalProperty } from "../optional-property.ts";
import {
  Array as Arr,
  Config,
  Context,
  Effect,
  Equal,
  FileSystem,
  HashMap,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import {
  GlobalSettings,
  type GlobalSettingsApi,
  type GlobalSettingsFailed,
  type Settings,
} from "../settings/global.ts";
import { type KeyringOpenFailure, openKeyringEntry } from "../runtime/keyring.ts";
import {
  AuthConnectionState,
  ModelUnavailable,
  type AgentModelRuntime,
  type CompatibleEndpointModelSelection,
  type ModelSelection,
  type ProviderConfiguration,
  type ProviderModel,
} from "./contracts.ts";
import {
  compatibleEndpointsOf,
  compatibleEndpointModel,
  compatibleEndpointHostLabel,
  CompatibleEndpointConnectionInput,
  CompatibleEndpointModelInput,
  LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY,
  offeredReasoning,
  reservedOutput,
  selectedCompatibleEndpoint,
  type CompatibleEndpoint,
  type CompatibleEndpoints,
  type CompatibleEndpointStatus,
  type CompatibleEndpointModel,
  type CompatibleEndpointReasoningLevels,
  type CompatibleEndpointConfiguration,
  type CompatibleEndpointStatuses,
} from "./compatible-endpoint-settings.ts";
import {
  CompatibleEndpointModelPage,
  readCompatibleEndpointContextWindow,
  readCompatibleEndpointImageInput,
  readCompatibleEndpointReasoning,
} from "./compatible-endpoint-model-discovery.ts";
import {
  CompatibleEndpointRunRequestFailed,
  CompatibleEndpointRunRequestFailedReason,
  compatibleEndpointTarget,
  failingCompatibleEndpointModel,
  compatibleEndpointLanguageModel,
  shownCompatibleEndpointFailure,
} from "../model/compatible-endpoint.ts";

// Synchronous codec at the native DTO/SQLite boundary; validation failures remain with the boundary caller.
const stringifyJson = EffectFunction.flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

export class CompatibleEndpointFailed extends Schema.TaggedError<
  CompatibleEndpointFailed,
  { readonly brand: unique symbol }
>()("CompatibleEndpointFailed", {
  operation: Schema.Literals(["validation", "missing", "keychain", "partial", "test", "models"]),
}) {}
export interface CompatibleEndpointKeyStore {
  readonly get: Effect.Effect<string | null, KeyringOpenFailure>;
  /** Null deletes the stored key. */
  readonly set: (value: string | null) => Effect.Effect<void, KeyringOpenFailure>;
}
/** One keychain entry per compatible endpoint, named by the account's `credentialEntry`. */
export type CompatibleEndpointKeychain = (entry: string) => CompatibleEndpointKeyStore;
const keyEntry = (entry: string) =>
  // Native host/SDK configuration boundary reads or forwards the host environment.
  Config.String("CONTEXT_AGENT_CREDENTIAL_NAMESPACE").pipe(
    Config.withDefault("context-generactive-agent"),
    Effect.flatMap((namespace) => openKeyringEntry(namespace, entry)),
  );
/** The keychain, reading a file backend through the platform services it was built with. */
const keychain = Effect.map(
  Effect.context<FileSystem.FileSystem | Path.Path>(),
  (platform): CompatibleEndpointKeychain =>
    (entry) => {
      const opened = Effect.provideContext(keyEntry(entry), platform);
      return {
        get: Effect.flatMap(opened, (key) => key.getPassword),
        set: (value) =>
          Effect.flatMap(opened, (key) =>
            value === null ? Effect.asVoid(key.deletePassword) : key.setPassword(value),
          ),
      };
    },
);
export class CompatibleEndpointKeyring extends Context.Service<
  CompatibleEndpointKeyring,
  CompatibleEndpointKeychain
>()("memory-agent/providers/compatible-endpoint/CompatibleEndpointKeyring") {
  static readonly layer = Layer.effect(CompatibleEndpointKeyring, keychain);
  static readonly memory = Layer.effect(
    CompatibleEndpointKeyring,
    Ref.make(HashMap.empty<string, string>()).pipe(
      Effect.map((entries): CompatibleEndpointKeychain => (entry) => ({
        get: Ref.get(entries).pipe(
          Effect.map((current) => Option.getOrNull(HashMap.get(current, entry))),
        ),
        set: (value) =>
          Ref.update(entries, (current) =>
            value === null ? HashMap.remove(current, entry) : HashMap.set(current, entry, value),
          ),
      })),
    ),
  );
}
export class CompatibleEndpointFetch extends Context.Service<
  CompatibleEndpointFetch,
  typeof fetch
>()("memory-agent/providers/compatible-endpoint/CompatibleEndpointFetch") {
  static readonly layer = Layer.succeed(CompatibleEndpointFetch, fetch);
}
const provider = "openai-compatible" as const;
const credentialPrefix = "context-generactive-agent/openai-compatible/v1:";
const decodeStoredCredential = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ baseUrl: Schema.String, key: Schema.String })),
);
const credentialFor = (stored: string | null, baseUrl: string): string | null =>
  Option.liftPredicate(stored, isTruthy).pipe(
    Option.flatMap((credential) =>
      // Legacy credentials predate endpoint binding. An endpoint change without an explicit
      // replacement or clear is rejected below; newly written credentials are always bound.
      credential.startsWith(credentialPrefix)
        ? // An unreadable bound credential counts as no credential for any endpoint.
          decodeStoredCredential(credential.slice(credentialPrefix.length)).pipe(
            Option.filter((value) => value.baseUrl === baseUrl),
            Option.map((value) => value.key),
          )
        : Option.some(credential),
    ),
    Option.getOrNull,
  );
const invalidSettings = () => CompatibleEndpointFailed.make({ operation: "validation" });
/** An http(s) URL without credentials, query or fragment. */
const isEndpointUrl = (url: URL) =>
  ["http:", "https:"].includes(url.protocol) &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  url.search.length === 0 &&
  url.hash.length === 0;
export const validateCompatibleEndpointConnection = Effect.fnUntraced(function* (
  input: CompatibleEndpointConnectionInput,
): Effect.fn.Return<CompatibleEndpointConnectionInput, CompatibleEndpointFailed> {
  const value = yield* Schema.decodeEffect(CompatibleEndpointConnectionInput)(input).pipe(
    Effect.mapError(invalidSettings),
  );
  const url = yield* Effect.try({
    try: () => new URL(value.baseUrl.trim()),
    catch: invalidSettings,
  }).pipe(Effect.filterOrFail(isEndpointUrl, invalidSettings));
  return { ...value, baseUrl: url.href.replace(/\/+$/, "") };
});
/** A model whose window or output budget is out of range, or that has no id. */
const isUnusableModel = (value: CompatibleEndpointModelInput) =>
  !Num.between(value.contextWindow, { minimum: 1024, maximum: 10000000 }) ||
  (value.outputBudget !== null &&
    (value.outputBudget < 1 || value.outputBudget >= value.contextWindow)) ||
  !isTruthy(value.id.trim());
/** How many efforts a user's list may hold. */
const maxReasoningEfforts = 16;
/**
 * A user's effort list the picker cannot offer: a blank, repeated or `default` effort (the server
 * default is always offered first), too many, or a starting effort not in the list.
 */
const isUnusableReasoning = ({ options, default: chosen }: CompatibleEndpointReasoningLevels) =>
  options.length > maxReasoningEfforts ||
  options.some((effort) => effort.trim() !== effort || effort === "default") ||
  Arr.dedupe(options).length !== options.length ||
  (chosen !== undefined && !options.includes(chosen));
export const validateCompatibleEndpointModel = Effect.fnUntraced(function* (
  input: CompatibleEndpointModelInput,
): Effect.fn.Return<CompatibleEndpointModelInput, CompatibleEndpointFailed> {
  const value = yield* Schema.decodeEffect(CompatibleEndpointModelInput)(input).pipe(
    Effect.mapError(invalidSettings),
    Effect.filterOrFail((decoded) => !isUnusableModel(decoded), invalidSettings),
    Effect.filterOrFail(
      (decoded) => !Option.exists(Option.fromNullishOr(decoded.userReasoning), isUnusableReasoning),
      invalidSettings,
    ),
  );
  return { ...value, id: value.id.trim() };
});
const validateCompatibleEndpointLabel = (
  label: string,
): Effect.Effect<string, CompatibleEndpointFailed> =>
  Effect.succeed(label.trim()).pipe(
    Effect.filterOrFail((value) => value !== "" && value.length <= 80, invalidSettings),
  );
// Fixed-arity application/SDK contract; these arguments are not a data-last collection API.
export function makeCompatibleEndpointSettings(options: {
  readonly config: GlobalSettingsApi;
  readonly keys: CompatibleEndpointKeychain;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly digest: Digest.Digest["Service"];
  readonly fetcher?: typeof fetch | undefined;
}) {
  return makeCompatibleEndpointSettingsBody(
    options.config,
    options.keys,
    options.random,
    options.digest,
    options.fetcher,
  );
}
const replaceAccount = (
  all: CompatibleEndpoints,
  account: CompatibleEndpoint,
): CompatibleEndpoints => ({
  ...all,
  accounts: all.accounts.map((item) => (item.id === account.id ? account : item)),
});
/**
 * The efforts the user wrote or the server published for the model; the standard efforts no one
 * said the server accepts give none.
 */
const knownEfforts = (settings: CompatibleEndpointConfiguration) =>
  Option.map(
    Option.liftPredicate(
      offeredReasoning(settings, settings.model),
      (offered) => offered.source !== "standard",
    ),
    (offered) => offered.options,
  );
/**
 * The effort a single call uses on a model whose efforts are known: "low" as on subscription
 * models, or "none" when the conversation already runs without reasoning. A model offering
 * neither keeps the server default, as one with unknown efforts does.
 */
const cheapestPublished = (options: ReadonlyArray<string>, current: string) =>
  Option.liftPredicate(current === "none" ? "none" : "low", (effort) => options.includes(effort));
function makeCompatibleEndpointSettingsBody(
  config: GlobalSettingsApi,
  keys: CompatibleEndpointKeychain,
  random: SecureRandom.SecureRandom["Service"],
  digest: Digest.Digest["Service"],
  fetcher: typeof fetch = fetch,
) {
  const updates = Semaphore.makeUnsafe(1);
  // Keyring calls cannot be cancelled once started. Never retry an uncertain write automatically.
  const attempt = <A>(operation: CompatibleEndpointFailed["operation"], run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => CompatibleEndpointFailed.make({ operation }) });
  const accountsOf = Effect.map(config.read, compatibleEndpointsOf);
  /** The selected endpoint, which compatible runs, model lists and model selection use. */
  const read = Effect.map(accountsOf, selectedCompatibleEndpoint);
  const findAccount = (all: CompatibleEndpoints, id: string) =>
    Effect.fromNullishOr(all.accounts.find((account) => account.id === id)).pipe(
      Effect.mapError(() => CompatibleEndpointFailed.make({ operation: "missing" })),
    );
  const storedKey = (account: CompatibleEndpoint) =>
    keys(account.credentialEntry).get.pipe(
      Effect.mapError(() => CompatibleEndpointFailed.make({ operation: "keychain" })),
    );
  /** Writing accounts replaces the pre-account single endpoint for good. */
  const writeAccounts = (accounts: CompatibleEndpoints, patch: Partial<Settings> = {}) =>
    config.update({ ...patch, compatibleEndpoints: accounts, openaiCompatible: undefined });
  /**
   * The keyring and config file are separate stores. Finish an initiated write before
   * interruption, and report a partial result if either store may have changed.
   */
  const writeBoth = (
    keyWrite: Effect.Effect<void, CompatibleEndpointFailed> | null,
    configWrite: Effect.Effect<unknown, GlobalSettingsFailed>,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        yield* keyWrite ?? Effect.void;
        yield* configWrite.pipe(
          Effect.mapError(() => CompatibleEndpointFailed.make({ operation: "partial" })),
        );
      }),
    );
  const setKey = (account: CompatibleEndpoint, value: string | null) =>
    keys(account.credentialEntry)
      .set(value)
      .pipe(Effect.mapError(() => CompatibleEndpointFailed.make({ operation: "partial" })));
  const boundKey = (baseUrl: string, apiKey: string | null) =>
    apiKey === null || apiKey === ""
      ? null
      : credentialPrefix + JSON.stringify({ baseUrl, key: apiKey });
  /**
   * The model choice that goes with a newly selected endpoint: the same model when that endpoint
   * registered it too, else its first model. Only an active compatible choice moves.
   */
  const followSelection = (prior: Settings, account: CompatibleEndpoint | undefined) =>
    Option.fromUndefinedOr(account).pipe(
      Option.filter(
        (next) =>
          prior.provider === provider &&
          isTruthy(prior.model) &&
          !next.models.some((model) => model.id === prior.model),
      ),
      Option.flatMap((next) => Arr.head(next.models)),
      Option.match({
        onNone: () => ({}),
        onSome: (first) => ({ model: first.id, reasoningEffort: "default" }),
      }),
    );
  // Read settings and key under the same permit as updates. Never pair a key written
  // during an update with the previous endpoint, including in test and model discovery.
  const accountSnapshot = (id: string) =>
    Effect.gen(function* () {
      const account = yield* findAccount(yield* accountsOf, id);
      const stored = yield* storedKey(account);
      return { account, key: credentialFor(stored, account.baseUrl) };
    });
  const statusOf = Effect.flatMap(accountsOf, (all) =>
    Effect.map(
      Effect.forEach(
        all.accounts,
        (account) =>
          Effect.map(
            storedKey(account),
            (stored) =>
              ({
                id: account.id,
                label: account.label,
                baseUrl: account.baseUrl,
                models: account.models,
                hasApiKey: stored !== null,
                selected: account.id === all.selected,
              }) satisfies CompatibleEndpointStatus,
          ),
        { concurrency: 4 },
      ),
      (accounts) => ({ accounts }) satisfies CompatibleEndpointStatuses,
    ),
  );
  const status = updates.withPermit(statusOf);
  /** Runs one account change under the update permit and answers with every account. */
  const change = <E>(
    id: string,
    run: (context: {
      readonly prior: Settings;
      readonly all: CompatibleEndpoints;
      readonly account: CompatibleEndpoint;
    }) => Effect.Effect<void, E>,
  ) =>
    updates.withPermit(
      Effect.gen(function* () {
        const prior = yield* config.read;
        const all = compatibleEndpointsOf(prior);
        yield* run({ prior, all, account: yield* findAccount(all, id) });
        return yield* statusOf;
      }),
    );

  const create = (
    input: { readonly label?: string | undefined } & CompatibleEndpointConnectionInput,
  ) =>
    updates.withPermit(
      Effect.gen(function* () {
        const { baseUrl, apiKey } = yield* validateCompatibleEndpointConnection(input);
        const label = isTruthy(input.label)
          ? yield* validateCompatibleEndpointLabel(input.label ?? "")
          : compatibleEndpointHostLabel(baseUrl);
        const id = yield* random.uuidV4();
        const account: CompatibleEndpoint = {
          id,
          label,
          baseUrl,
          credentialEntry: `${LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY}:${id}`,
          models: [],
        };
        const all = compatibleEndpointsOf(yield* config.read);
        const key = boundKey(baseUrl, apiKey ?? null);
        yield* writeBoth(
          key === null ? null : setKey(account, key),
          writeAccounts({
            selected: selectedCompatibleEndpoint(all)?.id ?? id,
            accounts: [...all.accounts, account],
          }),
        );
        return yield* statusOf;
      }),
    );
  const rename = (id: string, label: string) =>
    change(id, ({ all, account }) =>
      Effect.gen(function* () {
        const value = yield* validateCompatibleEndpointLabel(label);
        yield* writeAccounts(replaceAccount(all, { ...account, label: value }));
      }),
    );
  const connect = (id: string, input: CompatibleEndpointConnectionInput) =>
    change(id, ({ all, account }) =>
      Effect.gen(function* () {
        const { baseUrl, apiKey } = yield* validateCompatibleEndpointConnection(input);
        const existing = yield* storedKey(account);
        const moved = account.baseUrl !== baseUrl;
        // Never carry an old endpoint's credential to a different server implicitly.
        if (moved && apiKey === undefined && existing !== null) {
          return yield* CompatibleEndpointFailed.make({ operation: "validation" });
        }
        yield* writeBoth(
          apiKey === undefined || (apiKey === null && existing === null)
            ? null
            : setKey(account, boundKey(baseUrl, apiKey)),
          writeAccounts(
            replaceAccount(all, {
              ...account,
              baseUrl,
              // Published reasoning belongs to the server that published it.
              models: moved
                ? account.models.map(({ reasoning: _reasoning, ...model }) => model)
                : account.models,
            }),
          ),
        );
      }),
    );
  const saveModel = (id: string, input: CompatibleEndpointModelInput) =>
    change(id, ({ prior, all, account }) =>
      Effect.gen(function* () {
        const value = yield* validateCompatibleEndpointModel(input);
        const existing = account.models.find((model) => model.id === value.id);
        const { userReasoning, ...limits } = value;
        const saved: CompatibleEndpointModel = {
          ...limits,
          reasoning: existing?.reasoning,
          // A save without the list keeps the user's earlier one; null removes it.
          ...optionalProperty(
            "userReasoning",
            userReasoning === undefined ? existing?.userReasoning : (userReasoning ?? undefined),
          ),
          // A model the user saved keeps the choice; the next model list read never overwrites it.
          // A save without the image input keeps the user's earlier choice, if any.
          ...(value.imageInput === undefined
            ? optionalProperty("imageInputSource", existing?.imageInputSource)
            : { imageInputSource: "user" as const }),
        };
        const isFirst = account.models.length === 0;
        yield* writeAccounts(
          replaceAccount(all, {
            ...account,
            models: isTruthy(existing)
              ? account.models.map((model) => (model.id === value.id ? saved : model))
              : [...account.models, saved],
          }),
          // A first model makes an active compatible choice runnable on the selected endpoint.
          isFirst && all.selected === id && prior.provider === provider
            ? { model: value.id, reasoningEffort: "default" }
            : {},
        );
      }),
    );
  const removeModel = (id: string, modelId: string) =>
    change(id, ({ prior, all, account }) =>
      Effect.gen(function* () {
        const models = account.models.filter((model) => model.id !== modelId);
        const next = models[0];
        yield* writeAccounts(
          replaceAccount(all, { ...account, models }),
          all.selected === id &&
            prior.provider === provider &&
            prior.model === modelId &&
            isTruthy(next)
            ? { model: next.id, reasoningEffort: "default" }
            : {},
        );
      }),
    );
  const remove = (id: string) =>
    change(id, ({ prior, all, account }) =>
      Effect.gen(function* () {
        const existing = yield* storedKey(account);
        const accounts = all.accounts.filter((item) => item.id !== id);
        const next =
          all.selected === id ? accounts[0] : (selectedCompatibleEndpoint(all) ?? undefined);
        // Remove the secret first: a failed config write then leaves an endpoint without a key,
        // never a key nothing refers to.
        yield* writeBoth(
          existing === null ? null : setKey(account, null),
          writeAccounts(
            next === undefined ? { accounts } : { selected: next.id, accounts },
            all.selected === id ? followSelection(prior, next) : {},
          ),
        );
      }),
    );
  const select = (id: string) =>
    change(id, ({ prior, all, account }) =>
      all.selected === id
        ? Effect.void
        : Effect.asVoid(writeAccounts({ ...all, selected: id }, followSelection(prior, account))),
    );

  const authorized = (key: string | null) =>
    new Headers({
      "Content-Type": "application/json",
      ...Option.match(Option.liftPredicate(key, isTruthy), {
        onNone: () => ({}),
        onSome: (value) => ({ Authorization: `Bearer ${value}` }),
      }),
    });
  const request = <A>(
    operation: "test" | "models",
    id: string,
    send: (pinned: {
      readonly account: CompatibleEndpoint;
      readonly headers: Headers;
      readonly signal: AbortSignal;
    }) => Effect.Effect<A, CompatibleEndpointFailed>,
  ) =>
    Effect.gen(function* () {
      const { account, key } = yield* updates.withPermit(accountSnapshot(id));
      return yield* send({ account, headers: authorized(key), signal: yield* Effect.abortSignal });
    }).pipe(
      Effect.scoped,
      Effect.timeout(15_000),
      Effect.mapError((failure) =>
        Schema.is(CompatibleEndpointFailed)(failure) && failure.operation === "missing"
          ? failure
          : CompatibleEndpointFailed.make({ operation }),
      ),
    );
  const fetchJson = <A, I>(
    operation: "test" | "models",
    schema: Schema.Codec<A, I>,
    url: string,
    init: RequestInit,
  ) =>
    attempt(operation, () => fetcher(url, { ...init, redirect: "error" })).pipe(
      Effect.filterOrFail(
        (response) => response.ok,
        () => CompatibleEndpointFailed.make({ operation }),
      ),
      Effect.flatMap((response) => attempt(operation, () => response.json())),
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError(() => CompatibleEndpointFailed.make({ operation })),
        ),
      ),
    );
  /**
   * The endpoint's model list, for suggestions when registering a model, with the context window
   * the list publishes for each. Reasoning efforts it publishes for registered models are saved
   * with them.
   */
  const discover = (id: string) =>
    Effect.flatMap(
      request("models", id, ({ account, headers, signal }) =>
        Effect.map(
          fetchJson("models", CompatibleEndpointModelPage, `${account.baseUrl}/models`, {
            method: "GET",
            headers,
            signal,
          }),
          (page) => ({ page, requested: account.baseUrl }),
        ),
      ),
      ({ page, requested }) =>
        updates.withPermit(
          Effect.gen(function* () {
            const listed = page.data.map((entry) => ({
              id: entry.id,
              ...optionalProperty("contextWindow", readCompatibleEndpointContextWindow(entry)),
              // What the effort editor starts from when the server publishes efforts.
              ...optionalProperty(
                "reasoning",
                Option.fromUndefinedOr(readCompatibleEndpointReasoning(entry.id, page)).pipe(
                  Option.filter((published) => published.options.length > 0),
                  Option.map(({ source: _source, model: _model, ...levels }) => levels),
                  Option.getOrUndefined,
                ),
              ),
            }));
            const stored = yield* config.read;
            const all = compatibleEndpointsOf(stored);
            yield* Option.match(
              Arr.findFirst(all.accounts, (item) => item.id === id),
              {
                onNone: () => Effect.void,
                onSome: (account) =>
                  Effect.when(
                    Effect.fail(CompatibleEndpointFailed.make({ operation: "models" })),
                    Effect.succeed(account.baseUrl !== requested),
                  ).pipe(
                    Effect.andThen(() => {
                      const models = account.models.map(({ reasoning: _previous, ...model }) =>
                        Option.match(
                          Option.fromUndefinedOr(readCompatibleEndpointReasoning(model.id, page)),
                          {
                            onNone: () => model,
                            onSome: (reasoning) => ({ ...model, reasoning }),
                          },
                        ),
                      );
                      // The list's suggestion fills models whose image input no user has set;
                      // a user's own choice, on or off, stays.
                      const suggested = readCompatibleEndpointImageInput(page);
                      const withImages =
                        suggested === undefined
                          ? models
                          : models.map((model) => {
                              const current = account.models.find((entry) => entry.id === model.id);
                              return current?.imageInputSource === "user"
                                ? model
                                : Option.match(Option.fromNullishOr(suggested(model.id)), {
                                    onNone: () => model,
                                    onSome: (imageInput) => ({
                                      ...model,
                                      imageInput,
                                      imageInputSource: "models" as const,
                                    }),
                                  });
                            });
                      // Before capability discovery, none meant to omit the wire parameter.
                      const legacyDefault =
                        all.selected === id &&
                        stored.provider === provider &&
                        stored.reasoningEffort === "none" &&
                        account.models.find((model) => model.id === stored.model)?.reasoning ===
                          undefined;
                      return Effect.when(
                        writeAccounts(
                          replaceAccount(all, { ...account, models: withImages }),
                          legacyDefault ? { reasoningEffort: "default" } : {},
                        ),
                        Effect.succeed(!Equal.equals(withImages, account.models)),
                      );
                    }),
                  ),
              },
            );
            return listed;
          }),
        ),
    );
  const test = (id: string, modelId: string) =>
    request("test", id, ({ account, headers, signal }) =>
      Effect.fromNullishOr(compatibleEndpointModel(account, modelId)).pipe(
        Effect.mapError(() => CompatibleEndpointFailed.make({ operation: "missing" })),
        Effect.flatMap((settings) =>
          fetchJson(
            "test",
            Schema.Struct({
              choices: Schema.Array(
                Schema.Struct({
                  message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
                }),
              ),
            }),
            `${account.baseUrl}/chat/completions`,
            {
              method: "POST",
              headers,
              signal,
              body: stringifyJson({
                model: settings.model,
                messages: [{ role: "user", content: "Reply OK" }],
                max_tokens: Math.min(16, settings.outputBudget ?? 16),
                stream: false,
              }),
            },
          ),
        ),
        Effect.filterOrFail(
          (completion) => completion.choices.length > 0,
          () => CompatibleEndpointFailed.make({ operation: "test" }),
        ),
        Effect.as({ ok: true as const }),
      ),
    );
  /**
   * The model as model lists list it. It always offers its efforts after the server default; only the
   * user's list sets the effort a conversation starts on.
   */
  const model = (settings: CompatibleEndpointConfiguration, isDefault: boolean): ProviderModel => {
    const offered = offeredReasoning(settings, settings.model);
    return {
      provider,
      id: settings.model,
      displayName: settings.model,
      isDefault,
      defaultReasoningEffort:
        offered.source === "user" ? (offered.default ?? "default") : "default",
      supportedReasoningEfforts: ["default", ...offered.options],
      reasoningEffortsSource: offered.source,
      contextWindow: settings.contextWindow,
      capabilities: {
        inputModalities: settings.imageInput === true ? ["text", "image"] : ["text"],
        toolCalling: settings.toolCalling,
        reasoning: offered.source !== "standard",
      },
    };
  };
  /** The selected endpoint with the model a compatible choice names, or with its first model. */
  const selectedEndpoint = (settings: Settings) =>
    Option.fromNullishOr(selectedCompatibleEndpoint(compatibleEndpointsOf(settings))).pipe(
      Option.flatMap((account) =>
        Option.liftPredicate(settings.model, isTruthy).pipe(
          Option.filter(() => settings.provider === provider),
          Option.flatMapNullishOr((chosen) => compatibleEndpointModel(account, chosen)),
          Option.orElse(() =>
            Option.flatMapNullishOr(Arr.head(account.models), (first) =>
              compatibleEndpointModel(account, first.id),
            ),
          ),
        ),
      ),
    );
  /** The endpoint a compatible choice names, read again on every call so edits show up. */
  const accountNamed = (id: string) =>
    Effect.map(accountsOf, (all) => all.accounts.find((account) => account.id === id) ?? null);
  /**
   * Reads again what the endpoint (the selected one when `id` is absent) publishes about its
   * registered models, and answers whether that changed any. An endpoint that does not answer
   * changes nothing.
   */
  const refreshPublished = (id?: string) => {
    const load = id === undefined ? read : accountNamed(id);
    return Effect.gen(function* () {
      const before = yield* load;
      if (before === null) return false;
      yield* discover(before.id);
      return !Equal.equals(before.models, (yield* load)?.models);
    }).pipe(
      Effect.catchTag(["CompatibleEndpointFailed", "GlobalSettingsFailed"], () =>
        Effect.succeed(false),
      ),
    );
  };
  /**
   * One endpoint's registered models, as saved: listing them never waits for the endpoint
   * (`refreshPublished` asks it). `load` reads that endpoint's account.
   */
  const modelListOf = (load: Effect.Effect<CompatibleEndpoint | null, GlobalSettingsFailed>) => ({
    list: Effect.gen(function* () {
      const account = yield* load;
      return Option.match(Option.liftPredicate(account, isTruthy), {
        onNone: () => [],
        onSome: (registered) =>
          registered.models.flatMap((entry, index) =>
            Option.toArray(
              Option.map(
                Option.fromNullishOr(compatibleEndpointModel(registered, entry.id)),
                (settings) => model(settings, index === 0),
              ),
            ),
          ),
      });
    }).pipe(
      Effect.mapError(() => ProviderOperationFailed.make({ provider, operation: "model list" })),
    ),
    /**
     * Whether the endpoint's registered model accepts image parts. Absent settings read as off, as
     * every model written before the setting did.
     */
    acceptsImages: (modelId: string) =>
      load.pipe(
        Effect.mapBoth({
          onSuccess: (account) =>
            account?.models.find((entry) => entry.id === modelId)?.imageInput === true,
          onFailure: () => ProviderOperationFailed.make({ provider, operation: "model" }),
        }),
      ),
    cheapestEffort: (selection: ModelSelection) =>
      load.pipe(
        Effect.map((account) =>
          Option.liftPredicate(account, isTruthy).pipe(
            Option.flatMapNullishOr((found) => compatibleEndpointModel(found, selection.model)),
            Option.flatMap(knownEfforts),
            Option.flatMap((options) => cheapestPublished(options, selection.reasoningEffort)),
            Option.getOrElse(() => "default"),
          ),
        ),
        Effect.orElseSucceed(() => "default"),
        Effect.map((reasoningEffort) => ({ ...selection, reasoningEffort })),
      ),
  });
  const services: ProviderConfiguration = {
    provider,
    auth: {
      provider,
      status: read.pipe(
        Effect.mapBoth({
          onSuccess: (account) =>
            isTruthy(account)
              ? AuthConnectionState["signed-in"]({ provider })
              : AuthConnectionState["signed-out"]({ provider }),
          onFailure: () => ProviderOperationFailed.make({ provider, operation: "auth" }),
        }),
      ),
      connect: Effect.succeed(AuthConnectionState["signed-out"]({ provider })),
      cancel: Effect.succeed(AuthConnectionState["signed-out"]({ provider })),
      disconnect: Effect.succeed(AuthConnectionState["signed-out"]({ provider })),
    },
    models: {
      provider,
      ...modelListOf(read),
      /** The selected model, on the selected endpoint. */
      selected: Effect.map(config.read, (settings) =>
        Option.all({
          account: Option.fromNullishOr(
            selectedCompatibleEndpoint(compatibleEndpointsOf(settings)),
          ),
          chosen: Option.liftPredicate(settings.model, isTruthy),
        }).pipe(
          Option.filter(() => settings.provider === provider),
          Option.map(({ account, chosen }): CompatibleEndpointModelSelection => ({
            provider,
            account: account.id,
            model: chosen,
            reasoningEffort: Option.exists(
              selectedEndpoint(settings),
              (endpoint) =>
                endpoint.model === chosen &&
                model(endpoint, false).supportedReasoningEfforts.includes(
                  settings.reasoningEffort ?? "default",
                ),
            )
              ? (settings.reasoningEffort ?? "default")
              : "default",
          })),
          Option.getOrNull,
        ),
      ),
      select: (id: string, effort = "default") =>
        updates.withPermit(
          Effect.gen(function* () {
            const account = yield* read.pipe(
              Effect.mapError(() => ProviderOperationFailed.make({ provider, operation: "model" })),
            );
            const selection = yield* Effect.fromOption(
              Option.liftPredicate(account, isTruthy).pipe(
                Option.filter((found) =>
                  Option.exists(
                    Option.fromNullishOr(compatibleEndpointModel(found, id)),
                    (settings) => model(settings, false).supportedReasoningEfforts.includes(effort),
                  ),
                ),
                Option.map((found): CompatibleEndpointModelSelection => ({
                  provider,
                  account: found.id,
                  model: id,
                  reasoningEffort: effort,
                })),
              ),
              () => ModelUnavailable.make({ provider, model: id, reasoningEffort: effort }),
            );
            // The selected endpoint is kept with the accounts; the settings name only the model.
            yield* config
              .update({ provider, model: id, reasoningEffort: effort })
              .pipe(
                Effect.mapError(() =>
                  ProviderOperationFailed.make({ provider, operation: "model" }),
                ),
              );
            return selection;
          }),
        ),
    },
  };
  /**
   * The runtime reads its window synchronously, so it is pinned to settings read beforehand; the
   * config file read is asynchronous and cannot run inside that call.
   */
  const runtimeFor = (account: Effect.Success<typeof read>): AgentModelRuntime => ({
    provider,
    model: (selection) =>
      Effect.gen(function* () {
        const unavailable = () => ModelUnavailable.make(selection);
        const pinned = yield* Effect.fromNullishOr(account).pipe(Effect.mapError(unavailable));
        const settings = yield* Effect.fromNullishOr(
          compatibleEndpointModel(pinned, selection.model),
        ).pipe(
          Effect.filterOrFail(
            (found) =>
              selection.provider === provider &&
              selection.account === pinned.id &&
              model(found, false).supportedReasoningEfforts.includes(selection.reasoningEffort),
            unavailable,
          ),
          Effect.mapError(unavailable),
        );
        // Read once for the run, so switching accounts mid-run never swaps its key.
        const key = yield* updates.withPermit(accountSnapshot(pinned.id)).pipe(
          Effect.map(({ account: current, key }) =>
            Option.liftPredicate(key, () =>
              Equal.equals(compatibleEndpointModel(current, selection.model), settings),
            ),
          ),
          Effect.orElseSucceed(Option.none),
        );
        const historyKey = Buffer.from(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode(settings.baseUrl)),
        ).toString("hex");
        return {
          model: yield* Option.match(key, {
            onSome: (found) =>
              compatibleEndpointLanguageModel({
                endpoint: settings,
                reasoningEffort: selection.reasoningEffort,
                key: found,
                fetcher,
              }),
            onNone: () =>
              failingCompatibleEndpointModel(
                CompatibleEndpointRunRequestFailed.make({
                  reason: CompatibleEndpointRunRequestFailedReason.cases.KeychainUnavailable.make(
                    {},
                  ),
                }),
              ),
          }),
          source: compatibleEndpointTarget(settings.model).source,
          shownFailure: shownCompatibleEndpointFailure,
          historyKey,
          // A compatible server states no cache lifetime. Local servers (vLLM, llama.cpp) keep a
          // prefix until its memory is needed, not for a set time, and the next request of a
          // conversation often comes more than five minutes later, so it still appends for an
          // hour. Appending to an evicted prefix costs no more than rewriting the request would.
          promptCacheFor: Duration.hours(1),
        };
      }),
    contextWindow: (modelId) => {
      const settings = isTruthy(account) ? compatibleEndpointModel(account, modelId) : null;
      return isTruthy(settings)
        ? settings.contextWindow - reservedOutput(settings.outputBudget)
        : 0;
    },
    contextWindowKnown: () => true,
  });
  /** A runtime pinned to the settings saved now; resolve again to see later changes. */
  const runtime = Effect.map(read, runtimeFor);
  /**
   * The models of the endpoint a choice names, so a role keeps its endpoint when the selected one
   * changes. Auth and the global selection stay those of the selected endpoint.
   */
  const configurationOf = (target: { readonly account: string }): ProviderConfiguration => ({
    ...services,
    models: { ...services.models, ...modelListOf(accountNamed(target.account)) },
  });
  /** A runtime pinned to the endpoint a choice names, as saved now. */
  const runtimeOf = (selection: CompatibleEndpointModelSelection) =>
    Effect.map(accountNamed(selection.account), runtimeFor);
  return {
    status,
    create,
    rename,
    connect,
    saveModel,
    removeModel,
    remove,
    select,
    test,
    discover,
    refreshPublished,
    services,
    runtime,
    configurationOf,
    runtimeOf,
  };
}
export type CompatibleEndpointSettingsApi = ReturnType<typeof makeCompatibleEndpointSettings>;
export class CompatibleEndpointSettings extends Context.Service<
  CompatibleEndpointSettings,
  CompatibleEndpointSettingsApi
>()("memory-agent/providers/compatible-endpoint/CompatibleEndpointSettings") {
  static readonly layerWith = (
    keys: Layer.Layer<CompatibleEndpointKeyring>,
    fetcher: Layer.Layer<CompatibleEndpointFetch>,
  ) =>
    Layer.effect(
      CompatibleEndpointSettings,
      Effect.gen(function* () {
        const config = yield* GlobalSettings;
        return makeCompatibleEndpointSettings({
          config: config,
          keys: yield* CompatibleEndpointKeyring,
          random: yield* SecureRandom.SecureRandom,
          digest: yield* Digest.Digest,
          fetcher: yield* CompatibleEndpointFetch,
        });
      }),
    ).pipe(Layer.provide(Layer.merge(keys, fetcher)));
  static readonly layer = Layer.effect(
    CompatibleEndpointSettings,
    Effect.gen(function* () {
      return makeCompatibleEndpointSettings({
        config: yield* GlobalSettings,
        keys: yield* keychain,
        random: yield* SecureRandom.SecureRandom,
        digest: yield* Digest.Digest,
        fetcher: fetch,
      });
    }),
  );
  static readonly memoryLayer = CompatibleEndpointSettings.layerWith(
    CompatibleEndpointKeyring.memory,
    CompatibleEndpointFetch.layer,
  );
}
