import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { Cause, Function as EffectFunction } from "effect";
import { i18n } from "../i18n.ts";
import { isTruthy } from "../truthy.ts";
import { ANTHROPIC_MODELS } from "./model-list.ts";
import {
  Array as Arr,
  Clock,
  Data,
  Deferred,
  Effect,
  Exit,
  Match,
  Option,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import type { Settings } from "../settings/global.ts";
import type { JsonValue } from "../json.ts";
import { optionalProperty } from "../optional-property.ts";
import type { OAuthAccountRejected, OAuthAccountStoreFailed } from "../oauth/accounts.ts";
import {
  SubscriptionOAuthError,
  type LoginAttempt,
  type OAuthConnectionStatus,
} from "../oauth/subscription-oauth.ts";
import type { ProviderProtocol } from "../oauth/protocol.ts";
import {
  ModelUnavailable,
  ProviderOperationFailed,
  AuthConnectionState,
  type ModelSelection,
  type ProviderConfiguration,
  type SubscriptionAccountProvider,
  type ProviderModel,
} from "./contracts.ts";

/** What a subscription's account operations fail with; only a `SubscriptionOAuthError` is told apart. */
type ProductClientFailure = SubscriptionOAuthError | OAuthAccountRejected | OAuthAccountStoreFailed;

/** The account operations the product reaches a subscription through. */
interface ProductOAuthClient {
  readonly status: Effect.Effect<OAuthConnectionStatus, ProductClientFailure>;
  readonly startLogin: Effect.Effect<LoginAttempt<ProductClientFailure>, ProductClientFailure>;
  readonly disconnect: Effect.Effect<OAuthConnectionStatus, ProductClientFailure>;
  readonly modelList: Effect.Effect<ReadonlyArray<JsonValue>, ProductClientFailure>;
}

interface SettingsStore {
  readonly read: Effect.Effect<Settings, import("../settings/global.ts").GlobalSettingsFailed>;
  readonly update: (
    patch: Partial<Settings>,
  ) => Effect.Effect<Settings, import("../settings/global.ts").GlobalSettingsFailed>;
}

export interface SubscriptionProviderOptions {
  readonly protocol: ProviderProtocol;
  readonly config: SettingsStore;
  readonly client: ProductOAuthClient;
  /** Prevent one local account's model list from being served after provider selection changes. */
  readonly modelListKey?: () => string;
}

const EffortObject = Schema.Struct({
  reasoning_effort: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
});
const EffortValue = Schema.Union([Schema.String, EffortObject]);
const ListedModel = Schema.Struct({
  slug: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  display_name: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  default_reasoning_level: Schema.optional(Schema.String),
  default_reasoning_effort: Schema.optional(Schema.String),
  supported_reasoning_levels: Schema.optional(Schema.Array(EffortValue)),
  supported_reasoning_efforts: Schema.optional(Schema.Array(EffortValue)),
  input_modalities: Schema.optional(Schema.Array(Schema.String)),
  // Ignore malformed/unknown limits without discarding an otherwise usable model.
  context_window: Schema.optional(Schema.Unknown),
});
type ListedModel = typeof ListedModel.Type;
const ListedModels = Schema.Array(ListedModel);
const ModelListPage = Schema.Union([
  ListedModels,
  Schema.Struct({ models: ListedModels }),
  Schema.Struct({ data: ListedModels }),
  Schema.Struct({ data: Schema.Struct({ models: ListedModels }) }),
]);
const decodeModelListPage = Schema.decodeUnknownOption(ModelListPage);

const canonicalEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const canonicalEffort = (value: string | undefined) =>
  Option.fromNullishOr(value).pipe(
    Option.map((raw) => raw.trim().toLowerCase()),
    Option.filter((effort) => canonicalEfforts.includes(effort)),
  );

const effortValues = (model: ListedModel) =>
  Arr.dedupe(
    (model.supported_reasoning_levels ?? model.supported_reasoning_efforts ?? []).flatMap((item) =>
      Option.toArray(
        canonicalEffort(
          Match.value(item).pipe(
            Match.when(Match.string, (effort) => effort),
            Match.orElse((named) => named.reasoning_effort ?? named.effort ?? named.value),
          ),
        ),
      ),
    ),
  );

const isListedModels = Schema.is(ListedModels);

const pageModels = (page: typeof ModelListPage.Type): ReadonlyArray<ListedModel> =>
  Match.value(page).pipe(
    Match.when(isListedModels, (models) => models),
    Match.when({ models: isListedModels }, ({ models }) => models),
    Match.when({ data: isListedModels }, ({ data }) => data),
    Match.orElse(({ data }) => data.models),
  );

const listedModels = <Page>(provider: SubscriptionAccountProvider, pages: ReadonlyArray<Page>) =>
  pages
    .flatMap((page) =>
      Option.match(decodeModelListPage(page), {
        onNone: () => [],
        onSome: pageModels,
      }),
    )
    .flatMap((entry) => {
      const id = provider === "openai" ? (entry.slug ?? entry.id ?? entry.model) : entry.id;
      return id === undefined ? [] : [{ entry, id }];
    });

const anthropicEfforts = (model: string) => {
  const normalized = model
    .trim()
    .toLowerCase()
    .replaceAll(".", "-")
    .replace(/\[1m\]$/, "")
    .replace(/-\d{8}$/, "");
  const segments = normalized.split("-");
  const family = segments.find(
    (segment) =>
      segment !== "claude" &&
      segment !== "latest" &&
      !/^\d+$/.test(segment) &&
      /^[a-z]+$/.test(segment),
  );
  const numbers = segments.filter((segment) => /^\d+$/.test(segment)).map(Number);
  const version = [numbers[0] ?? 0, numbers[1] ?? 0] as const;
  const atLeast = (major: number, minor: number) =>
    version[0] > major || (version[0] === major && version[1] >= minor);
  // The first tier the model belongs to; newer tiers come first.
  const tiers: ReadonlyArray<readonly [applies: boolean, efforts: Array<string>]> = [
    [
      (family === "opus" && atLeast(4, 7)) ||
        (family === "sonnet" && atLeast(5, 0)) ||
        (family !== "opus" && family !== "sonnet" && atLeast(5, 0)),
      ["low", "medium", "high", "xhigh", "max"],
    ],
    [
      normalized.includes("mythos") ||
        (family === "opus" && version[0] === 4 && version[1] === 6) ||
        (family === "sonnet" && version[0] === 4 && version[1] === 6),
      ["low", "medium", "high", "max"],
    ],
    [family === "opus" && version[0] === 4 && version[1] === 5, ["low", "medium", "high"]],
    [family === "sonnet" && version[0] === 3 && version[1] === 7, ["low", "medium", "high"]],
  ];
  return Arr.findFirst(tiers, ([applies]) => applies).pipe(
    Option.map(([, efforts]) => efforts),
    Option.getOrElse(() => ["none"]),
  );
};

export const parseSubscriptionModelList: {
  <Page>(
    pages: ReadonlyArray<Page>,
  ): (provider: SubscriptionAccountProvider) => ReadonlyArray<ProviderModel>;
} & typeof parseSubscriptionModelListBody = EffectFunction.dual(2, parseSubscriptionModelListBody);
function parseSubscriptionModelListBody<Page>(
  provider: SubscriptionAccountProvider,
  pages: ReadonlyArray<Page>,
): ReadonlyArray<ProviderModel> {
  const entries = listedModels(provider, pages);
  const preferred = provider === "openai" ? "gpt-6-astra" : "claude-opus-5-6";
  // A model listed twice keeps its first entry, and the place of that entry.
  const firsts = Arr.dedupeWith(
    entries.map((listed, index) => ({ ...listed, index })),
    (left, right) => left.id === right.id,
  );
  return firsts.map(({ entry, id, index }) => {
    const advertised = provider === "openai" ? effortValues(entry) : anthropicEfforts(id);
    const efforts = advertised.length > 0 ? advertised : ["none"];
    const defaultReasoningEffort = Option.getOrElse(
      Option.filter(
        canonicalEffort(entry.default_reasoning_level ?? entry.default_reasoning_effort),
        (requested) => efforts.includes(requested),
      ),
      () => (efforts.includes("medium") ? "medium" : efforts[0]),
    );
    const image =
      entry.input_modalities?.some((modality) => modality === "image" || modality === "vision") ??
      false;
    const contextWindow = Option.filter(
      Schema.decodeUnknownOption(Schema.Int)(entry.context_window),
      (limit) => Number.isSafeInteger(limit) && limit > 0,
    );
    const model: ProviderModel = {
      provider,
      id,
      displayName: entry.display_name ?? entry.name ?? id,
      isDefault:
        id === preferred || (index === 0 && !entries.some((item) => item.id === preferred)),
      defaultReasoningEffort,
      supportedReasoningEfforts: efforts,
      capabilities: {
        inputModalities: image || provider === "anthropic" ? ["text", "image"] : ["text"],
        toolCalling: true,
        reasoning: efforts.some((effort) => effort !== "none"),
      },
    };
    return Option.match(contextWindow, {
      onNone: () => model,
      onSome: (limit): ProviderModel => ({ ...model, contextWindow: limit }),
    });
  });
}

/** What a person reads for each way a login can fail; the account manager shows it as is. */
const loginFailureMessages = {
  cancelled: msg`로그인을 취소했습니다.`,
  callback_invalid: msg`브라우저가 잘못된 로그인 응답을 돌려줬습니다. 다시 로그인해 주십시오.`,
  callback_state_mismatch: msg`로그인 확인에 실패했습니다. 다시 로그인해 주십시오.`,
  callback_timeout: msg`브라우저가 제시간에 이 엔진으로 돌아오지 않았습니다. 다시 로그인해 주십시오.`,
  credential_store_unavailable: msg`OS 키체인을 쓸 수 없습니다.`,
  invalid_token_response: msg`제공자가 잘못된 로그인 응답을 보냈습니다.`,
  login_in_progress: msg`이미 진행 중인 로그인이 있습니다.`,
  not_connected: msg`제공자에 연결되어 있지 않습니다.`,
  provider_rejected: msg`제공자가 로그인 요청을 거절했습니다.`,
  transport_unavailable: msg`로그인 서버나 제공자에 연결하지 못했습니다.`,
} satisfies Record<SubscriptionOAuthError["code"], MessageDescriptor>;
/** A login that ended without a known cause. */
const loginIncomplete = msg`로그인을 끝내지 못했습니다. 다시 로그인해 주십시오.`;

const isSubscriptionOAuthError = Schema.is(SubscriptionOAuthError);

const anthropicInstalledModels = [
  {
    data: ANTHROPIC_MODELS.map((id) => ({
      id,
      display_name: id
        .split("-")
        .map((segment) => `${segment.slice(0, 1).toUpperCase()}${segment.slice(1)}`)
        .join(" ")
        .replace(/(\d) (\d)/g, "$1.$2"),
    })),
  },
] as const;

const operationFailure = (
  provider: SubscriptionAccountProvider,
  operation: "auth" | "model list" | "model",
) => ProviderOperationFailed.make({ provider, operation });

/** A model list load in flight, or models served until `expiresAt`. */
type ModelListState = Data.TaggedEnum<{
  Loading: {};
  Cached: { readonly expiresAt: number };
}>;
const ModelListState = Data.taggedEnum<ModelListState>();
type ModelListEntry = {
  readonly key: string;
  readonly token: object;
  readonly completion: Deferred.Deferred<ReadonlyArray<ProviderModel>, ProviderOperationFailed>;
  readonly state: ModelListState;
};
/** The first caller owns the load; later callers wait on the owner's completion. */
type Admission = Data.TaggedEnum<{
  Waiter: { readonly entry: ModelListEntry };
  Owner: { readonly entry: ModelListEntry };
}>;
const Admission = Data.taggedEnum<Admission>();

export const createSubscriptionProvider = Effect.fnUntraced(function* (
  options: SubscriptionProviderOptions,
): Effect.fn.Return<
  ProviderConfiguration & { readonly contextWindow: (model: string) => number | null }
> {
  const provider = options.protocol.provider;
  const client = options.client;
  const pending = yield* Ref.make(Option.none<LoginAttempt<ProductClientFailure>>());
  const loginError = yield* Ref.make(
    Option.none<Data.TaggedEnum.Value<AuthConnectionState, "error">>(),
  );
  const failureState = (
    oauthError: Option.Option<SubscriptionOAuthError>,
  ): Data.TaggedEnum.Value<AuthConnectionState, "error"> =>
    Option.match(oauthError, {
      onNone: () => AuthConnectionState.error({ provider, message: i18n._(loginIncomplete) }),
      onSome: (error) =>
        AuthConnectionState.error({
          provider,
          message: i18n._(loginFailureMessages[error.code]),
          code: error.code,
          ...optionalProperty("operation", error.operation ?? undefined),
          ...optionalProperty("httpStatus", error.status ?? undefined),
          ...optionalProperty("providerCode", error.providerCode ?? undefined),
          ...optionalProperty("credentialStage", error.credentialStage ?? undefined),
          ...optionalProperty("transportCode", error.transportCode ?? undefined),
          ...optionalProperty("proxyRoute", error.proxyRoute ?? undefined),
        }),
    });
  const connectionState = (connection: { readonly connected: boolean }): AuthConnectionState =>
    connection.connected
      ? AuthConnectionState["signed-in"]({ provider })
      : AuthConnectionState["signed-out"]({ provider });
  const modelListCache = yield* Ref.make(
    Option.none<{ readonly key: string; readonly models: ReadonlyArray<ProviderModel> }>(),
  );
  const currentModelListKey = () => options.modelListKey?.() ?? "__default__";

  const authState = Effect.fn("SubscriptionProvider.authState")(function* (): Effect.fn.Return<
    AuthConnectionState,
    ProductClientFailure
  > {
    // A login in progress or one that failed is known here; otherwise the account is asked.
    const failed = yield* Ref.get(loginError);
    const local = Option.orElse(
      Option.map(yield* Ref.get(pending), (attempt): AuthConnectionState =>
        AuthConnectionState.pending({ provider, authorizationUrl: attempt.authorizationUrl }),
      ),
      () => failed,
    );
    return yield* Option.match(local, {
      onSome: (state) => Effect.succeed<AuthConnectionState>(state),
      onNone: () =>
        client.status.pipe(
          Effect.map(connectionState),
          Effect.catchIf(
            (failure): failure is SubscriptionOAuthError =>
              isSubscriptionOAuthError(failure) && failure.code === "credential_store_unavailable",
            (failure) => failure.pipe(Option.some, failureState, Effect.succeed),
          ),
        ),
    });
  });
  const status = authState().pipe(Effect.mapError(() => operationFailure(provider, "auth")));
  /** Only the attempt still pending changes the login state. */
  const finishLogin = (
    attempt: LoginAttempt<ProductClientFailure>,
    exit: Exit.Exit<OAuthConnectionStatus, ProductClientFailure>,
  ) =>
    Effect.flatMap(
      Ref.modify(pending, (current) =>
        Option.exists(current, (started) => started === attempt)
          ? [true, Option.none()]
          : [false, current],
      ),
      (current) =>
        Effect.when(
          Ref.set(
            loginError,
            Option.some(
              failureState(
                Option.liftPredicate(
                  Exit.isFailure(exit) ? Cause.squash(exit.cause) : null,
                  isSubscriptionOAuthError,
                ),
              ),
            ),
          ),
          Effect.succeed(current && Exit.isFailure(exit)),
        ),
    );
  const login = Effect.gen(function* () {
    yield* Ref.set(loginError, Option.none());
    return yield* client.startLogin.pipe(
      Effect.matchEffect({
        onFailure: (failure) => {
          const failed = failureState(Option.liftPredicate(failure, isSubscriptionOAuthError));
          return Effect.as(Ref.set(loginError, Option.some(failed)), failed);
        },
        onSuccess: (attempt) =>
          Ref.set(pending, Option.some(attempt)).pipe(
            Effect.andThen(
              attempt.completed.pipe(
                Effect.exit,
                Effect.flatMap((exit) => finishLogin(attempt, exit)),
                Effect.forkDetach,
              ),
            ),
            Effect.as(
              AuthConnectionState.pending({
                provider,
                authorizationUrl: attempt.authorizationUrl,
              }),
            ),
          ),
      }),
    );
  });
  const connect = authState().pipe(
    Effect.filterOrElse(
      (current) =>
        AuthConnectionState.$is("signed-in")(current) ||
        AuthConnectionState.$is("pending")(current),
      () => login,
    ),
    Effect.mapError(() => operationFailure(provider, "auth")),
  );
  /** Forgets the login in progress or its failure, and cancels the login. */
  const dropLogin = Effect.gen(function* () {
    const attempt = yield* Ref.getAndSet(pending, Option.none());
    yield* Ref.set(loginError, Option.none());
    yield* Effect.transposeOption(Option.map(attempt, (started) => started.cancel));
  });
  const cancel = dropLogin.pipe(
    Effect.andThen(authState()),
    Effect.mapError(() => operationFailure(provider, "auth")),
  );
  const cachedModelList = yield* Ref.make<ModelListEntry | null>(null);
  const modelListLock = yield* Semaphore.make(1);
  const invalidateModelList = cachedModelList.pipe(
    Ref.set<ModelListEntry | null>(null),
    Effect.andThen(Ref.set(modelListCache, Option.none())),
    modelListLock.withPermits(1),
  );
  const disconnect = Effect.gen(function* () {
    yield* invalidateModelList;
    yield* dropLogin;
    return yield* client.disconnect.pipe(
      Effect.mapBoth({
        onSuccess: connectionState,
        onFailure: () => operationFailure(provider, "auth"),
      }),
    );
  }).pipe(Effect.ensuring(invalidateModelList));

  // The first caller owns the load in its existing fiber/scope. Cancelling a
  // waiting caller only stops that wait; cancelling the owner interrupts all
  // current waiters, and failed/interrupted entries permit retry. The owner's interruption reaches
  // the native model list fetch; a cancelled waiter cannot abort the owner's transport.
  // Publish the owner only after installing its interruption cleanup. Network and waiter
  // effects restore caller interruptibility; the short admission section stays atomic.
  const list = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const admission = yield* modelListLock.withPermits(1)(
        Effect.gen(function* () {
          const key = currentModelListKey();
          const current = Option.filter(
            Option.fromNullishOr(yield* Ref.get(cachedModelList)),
            (entry) => entry.key === key,
          );
          // A load in flight, or models still fresh, for the same key.
          const reusable = yield* Option.match(current, {
            onNone: () => Effect.succeedNone,
            onSome: (entry) =>
              Effect.map(
                ModelListState.$match(entry.state, {
                  Loading: () => Effect.succeed(true),
                  Cached: (state) =>
                    Effect.map(Clock.currentTimeMillis, (now) => now < state.expiresAt),
                }),
                (fresh) => Option.liftPredicate(entry, () => fresh),
              ),
          });
          const owned = Effect.gen(function* () {
            const next: ModelListEntry = {
              key,
              token: {},
              completion: yield* Deferred.make<
                ReadonlyArray<ProviderModel>,
                ProviderOperationFailed
              >(),
              state: ModelListState.Loading(),
            };
            yield* Ref.set(cachedModelList, next);
            return Admission.Owner({ entry: next });
          });
          return yield* Option.match(reusable, {
            onSome: (entry) => Effect.succeed(Admission.Waiter({ entry })),
            onNone: () => owned,
          });
        }),
      );
      return yield* Admission.$match(admission, {
        Waiter: ({ entry }) => restore(Deferred.await(entry.completion)),
        Owner: ({ entry }) =>
          restore(
            Effect.gen(function* () {
              const pages =
                provider === "anthropic"
                  ? anthropicInstalledModels
                  : yield* client.modelList.pipe(
                      Effect.mapError(() => operationFailure(provider, "model list")),
                    );
              const models = yield* Effect.succeed(
                parseSubscriptionModelList(provider, pages),
              ).pipe(
                Effect.filterOrFail(
                  (parsed) => parsed.length > 0,
                  () => operationFailure(provider, "model list"),
                ),
              );
              // Kept for contextWindow while this load is still the current one.
              yield* Effect.when(
                Ref.set(modelListCache, Option.some({ key: entry.key, models })),
                Effect.map(
                  Ref.get(cachedModelList),
                  (current) =>
                    current?.token === entry.token && currentModelListKey() === entry.key,
                ),
              );
              return models;
            }).pipe(
              Effect.onExit((exit) =>
                modelListLock.withPermits(1)(
                  Effect.gen(function* () {
                    const nextEntry = Exit.match(exit, {
                      onSuccess: () =>
                        Effect.map(Clock.currentTimeMillis, (now): ModelListEntry | null => ({
                          ...entry,
                          state: ModelListState.Cached({ expiresAt: now + 30_000 }),
                        })),
                      onFailure: () => Effect.succeed<ModelListEntry | null>(null),
                    });
                    yield* Effect.when(
                      Effect.flatMap(nextEntry, (next) => Ref.set(cachedModelList, next)),
                      Effect.map(
                        Ref.get(cachedModelList),
                        (current) => current?.token === entry.token,
                      ),
                    );
                    yield* Deferred.done(entry.completion, exit);
                  }),
                ),
              ),
            ),
          ),
      });
    }),
  );
  const selected = Effect.map(options.config.read, (settings): ModelSelection | null =>
    settings.provider === provider && isTruthy(settings.model) && isTruthy(settings.reasoningEffort)
      ? {
          provider,
          model: settings.model,
          reasoningEffort: settings.reasoningEffort,
        }
      : null,
  );

  return {
    provider,
    // A synchronous read for the run's context budget.
    contextWindow: (model) =>
      modelListCache.pipe(
        Ref.getUnsafe,
        Option.filter((cache) => cache.key === currentModelListKey()),
        Option.match({
          onNone: () => null,
          onSome: (cache) =>
            cache.models.find((candidate) => candidate.id === model)?.contextWindow ?? null,
        }),
      ),
    auth: { provider, status, connect, cancel, disconnect },
    models: {
      provider,
      list,
      selected,
      acceptsImages: (model) =>
        Effect.map(list, (models) =>
          models.some(
            (candidate) =>
              candidate.id === model && candidate.capabilities.inputModalities.includes("image"),
          ),
        ),
      cheapestEffort: (selection) =>
        Effect.succeed({
          ...selection,
          reasoningEffort: selection.reasoningEffort === "none" ? "none" : "low",
        }),
      select: (model, reasoningEffort) =>
        Effect.gen(function* () {
          const models = yield* list;
          const found = yield* Effect.fromOption(
            Arr.findFirst(models, (candidate) => candidate.id === model),
            () => ModelUnavailable.make({ provider, model }),
          );
          const effort = yield* Effect.succeed(
            reasoningEffort ?? found.defaultReasoningEffort,
          ).pipe(
            Effect.filterOrFail(
              (requested) => found.supportedReasoningEfforts.includes(requested),
              (requested) => ModelUnavailable.make({ provider, model, reasoningEffort: requested }),
            ),
          );
          yield* options.config
            .update({
              provider,
              model,
              reasoningEffort: effort,
            })
            .pipe(Effect.mapError(() => operationFailure(provider, "model")));
          return { provider, model, reasoningEffort: effort };
        }),
    },
  };
});
