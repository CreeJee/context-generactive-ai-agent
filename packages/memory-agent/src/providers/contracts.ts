import type { GlobalConfigFailed } from "../config/global-config.ts";
import { Data, type Duration, Effect, Schema, type Scope } from "effect";
import type { AiError, LanguageModel } from "effect/ai";
import type { MessageSource } from "../chat-store/schema.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** Persisted model connection ID. Compatible endpoints are not an OpenAI vendor identity. */
export const ProviderId = Schema.Literals(["openai", "anthropic", "openai-compatible"]);
export type ProviderId = typeof ProviderId.Type;

/** Vendor namespaces for account protocols and native tool schemas. */
export const ProviderVendor = Schema.Literals(["openai", "anthropic"]);
export type ProviderVendor = typeof ProviderVendor.Type;

/** Account providers supported by the subscription OAuth implementation. */
export const SubscriptionAccountProvider = ProviderVendor;
export type SubscriptionAccountProvider = typeof SubscriptionAccountProvider.Type;

export const NativeToolSupport = Schema.TaggedUnion({
  "vendor-native": { vendor: ProviderVendor },
  unsupported: {},
});
export type NativeToolSupport = typeof NativeToolSupport.Type;

export const ProviderConnection = JsonTaggedUnion({
  subscription: {
    accountProvider: SubscriptionAccountProvider,
    nativeTools: NativeToolSupport,
  },
  "compatible-endpoint": {
    protocol: Schema.Literal("openai-chat-completions"),
    nativeTools: NativeToolSupport,
  },
});
export type ProviderConnection = typeof ProviderConnection.Type;

const subscriptionConnection = (vendor: ProviderVendor): ProviderConnection =>
  ProviderConnection.cases.subscription.make({
    accountProvider: vendor,
    nativeTools: NativeToolSupport.cases["vendor-native"].make({ vendor }),
  });
const connections = {
  openai: subscriptionConnection("openai"),
  anthropic: subscriptionConnection("anthropic"),
  "openai-compatible": ProviderConnection.cases["compatible-endpoint"].make({
    protocol: "openai-chat-completions",
    nativeTools: NativeToolSupport.cases.unsupported.make({}),
  }),
} satisfies Record<ProviderId, ProviderConnection>;

/** Resolve persisted IDs once; consumers dispatch on connection kind and tool support. */
export function providerConnection(provider: ProviderId): ProviderConnection {
  return connections[provider];
}

/**
 * A subscription model runs on the provider's selected account, or on the stored account it names,
 * so a role keeps that account when the selected one changes.
 */
export const SubscriptionModelSelection = Schema.Struct({
  provider: SubscriptionAccountProvider,
  account: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.String,
  reasoningEffort: Schema.String,
});
export type SubscriptionModelSelection = typeof SubscriptionModelSelection.Type;

/**
 * A compatible model names the endpoint account it is registered on, so a role keeps its endpoint
 * when the selected account changes.
 */
export const CompatibleModelSelection = Schema.Struct({
  provider: Schema.Literal("openai-compatible"),
  account: Schema.NonEmptyString,
  model: Schema.String,
  reasoningEffort: Schema.String,
});
export type CompatibleModelSelection = typeof CompatibleModelSelection.Type;

/** A model is never identified without its provider, and a compatible one without its account. */
export const ModelSelection = Schema.Union([SubscriptionModelSelection, CompatibleModelSelection]);
export type ModelSelection = typeof ModelSelection.Type;

/**
 * What a catalog is read for: a provider, and for a compatible one the endpoint account. A
 * subscription account, when named, lists its provider's catalog.
 */
export type CatalogTarget =
  | Pick<SubscriptionModelSelection, "provider" | "account">
  | Pick<CompatibleModelSelection, "provider" | "account">;

/**
 * The parts a Goal's work is split into: the planner keeps the Goal and writes Plans, the executor
 * works one card, the verifier judges one (docs/decisions.md 2026-11-09).
 */
export const AgentRole = Schema.Literals(["planner", "executor", "verifier"]);
export type AgentRole = typeof AgentRole.Type;

/**
 * The roles the user can give a model of their own: a Goal's roles and the improvement
 * interpreter, which run on the selected model when unset, and find_skill's skill router, which
 * is off when unset.
 */
export const ModelRole = Schema.Literals([...AgentRole.literals, "improvement", "skillRouter"]);
export type ModelRole = typeof ModelRole.Type;

export const ModelCapabilities = Schema.Struct({
  inputModalities: Schema.Array(Schema.Literals(["text", "image"])),
  toolCalling: Schema.Boolean,
  reasoning: Schema.Boolean,
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

export const ProviderModel = Schema.Struct({
  provider: ProviderId,
  id: Schema.String,
  displayName: Schema.String,
  isDefault: Schema.Boolean,
  defaultReasoningEffort: Schema.String,
  supportedReasoningEfforts: Schema.Array(Schema.String),
  /**
   * A compatible model's efforts' source: the user's list, the server's, or the standard ones no one
   * said the server accepts. Subscription models leave it out.
   */
  reasoningEffortsSource: Schema.optionalKey(Schema.Literals(["user", "server", "standard"])),
  /** Model-advertised input context size, when the provider catalog supplies one. */
  contextWindow: Schema.optional(Schema.Finite),
  capabilities: ModelCapabilities,
});
export type ProviderModel = typeof ProviderModel.Type;

/** The user's image-generation preference (`image-feature.ts`). */
export const ImageFeatureStatus = Schema.Struct({ imageGenerationEnabled: Schema.Boolean });
export type ImageFeatureStatus = typeof ImageFeatureStatus.Type;

export class ProviderUnavailable extends Schema.TaggedError<
  ProviderUnavailable,
  { readonly brand: unique symbol }
>()("ProviderUnavailable", { provider: ProviderId }) {}

export class ModelUnavailable extends Schema.TaggedError<
  ModelUnavailable,
  { readonly brand: unique symbol }
>()("ModelUnavailable", {
  provider: ProviderId,
  model: Schema.String,
  reasoningEffort: Schema.optionalKey(Schema.String),
}) {}

export class ProviderOperationFailed extends Schema.TaggedError<
  ProviderOperationFailed,
  { readonly brand: unique symbol }
>()("ProviderOperationFailed", {
  provider: ProviderId,
  operation: Schema.Literals(["auth", "catalog", "model"]),
}) {}

const signedOut = { provider: ProviderId };
const signedIn = { provider: ProviderId, planType: Schema.optionalKey(Schema.String) };
const connectionFailed = {
  provider: ProviderId,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  httpStatus: Schema.optionalKey(Schema.Finite),
  providerCode: Schema.optionalKey(Schema.String),
  credentialStage: Schema.optionalKey(Schema.String),
  transportCode: Schema.optionalKey(Schema.String),
  proxyRoute: Schema.optionalKey(Schema.Literals(["direct", "unavailable", "attempted"])),
};
const AuthConnection = JsonTaggedUnion({
  "signed-out": signedOut,
  pending: { provider: ProviderId, authorizationUrl: Schema.String },
  "signed-in": signedIn,
  error: connectionFailed,
});
/** A provider's account connection, in the case its login is in. */
export type AuthConnectionState = typeof AuthConnection.Type;
export const AuthConnectionState = Data.taggedEnum<AuthConnectionState>();
/** The case an `AuthConnectionState` is in. */
export type AuthStatus = AuthConnectionState["_tag"];

/** An `AuthConnectionState` as the page receives it (`/api/auth`): a pending login's URL is `authUrl`. */
export const ProviderAuthState = JsonTaggedUnion({
  "signed-out": signedOut,
  pending: { provider: ProviderId, authUrl: Schema.String },
  "signed-in": signedIn,
  error: connectionFailed,
});
export type ProviderAuthState = typeof ProviderAuthState.Type;

/** Authentication lifecycle only. Deliberately has no token or credential getter. */
export interface AuthProvider {
  readonly provider: ProviderId;
  readonly status: Effect.Effect<AuthConnectionState, ProviderOperationFailed>;
  readonly connect: Effect.Effect<AuthConnectionState, ProviderOperationFailed>;
  readonly cancel: Effect.Effect<AuthConnectionState, ProviderOperationFailed>;
  readonly disconnect: Effect.Effect<AuthConnectionState, ProviderOperationFailed>;
}

export interface ModelCatalog {
  readonly provider: ProviderId;
  readonly list: Effect.Effect<ReadonlyArray<ProviderModel>, ProviderOperationFailed>;
  readonly selected: Effect.Effect<ModelSelection | null, GlobalConfigFailed>;
  readonly acceptsImages: (model: string) => Effect.Effect<boolean, ProviderOperationFailed>;
  readonly cheapestEffort: (selection: ModelSelection) => Effect.Effect<ModelSelection>;
  readonly select: (
    model: string,
    reasoningEffort?: string,
  ) => Effect.Effect<ModelSelection, ModelUnavailable | ProviderOperationFailed>;
}

/** How long the provider keeps a run's request prefix cached. */
export const CacheRetention = Schema.Literals(["none", "short", "long"]);
export type CacheRetention = typeof CacheRetention.Type;

/**
 * The run a model is made for. The loop makes one model per run, so the model knows the run it
 * answers: its prompt cache is keyed by the thread.
 */
export interface ModelRun {
  readonly threadId: string;
  readonly runId: string;
  readonly cacheRetention: CacheRetention;
}

/**
 * A failed model call as the user sees it: the app's words, never the provider's text. The page
 * words `code` when there is one.
 */
export interface ShownFailure {
  readonly message: string;
  readonly code?: string;
}

/** One run's model on Effect AI, with what the run writes about it. */
export interface RunModel {
  readonly model: LanguageModel.LanguageModel;
  /** Written on every message the model writes; replay compares it with the model it sends to. */
  readonly source: typeof MessageSource.Type;
  readonly shownFailure: (error: AiError.AiError) => ShownFailure;
  /**
   * The provider takes tools it holds back until a discovery answer names them, so a run sends it
   * every lazy tool from the start (`tools/discovery.ts`).
   */
  readonly defersTools?: boolean;
  /** Pinned connection identity for detecting a server change without retaining credentials. */
  readonly historyKey?: string;
  /**
   * How long the provider likely keeps a request's prefix cached after it was last sent. A later
   * request is made anew rather than appended to one the provider no longer has.
   */
  readonly promptCacheFor: Duration.Duration;
}

export interface AgentModelRuntime {
  readonly provider: ProviderId;
  /**
   * The run's model on Effect AI. What it pins for the run, such as an account, is let go when
   * the scope closes.
   */
  readonly model: (
    selection: ModelSelection,
    run: ModelRun,
  ) => Effect.Effect<RunModel, ModelUnavailable, Scope.Scope>;
  readonly contextWindow: (model: string) => number;
  /** False when contextWindow is only a conservative fallback, not model metadata. */
  readonly contextWindowKnown?: (model: string) => boolean;
}

export interface ProviderConfiguration {
  readonly provider: ProviderId;
  readonly auth: AuthProvider;
  readonly models: ModelCatalog;
}

export interface ProviderServices extends ProviderConfiguration {
  readonly runtime: AgentModelRuntime;
}
