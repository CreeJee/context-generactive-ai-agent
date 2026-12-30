import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { SubscriptionAccountsView, SubscriptionQuotaReport } from "../../oauth/contracts.ts";
import {
  ModelSelection,
  ProviderAuthState,
  ProviderId,
  ProviderModel,
  SubscriptionAccountProvider,
} from "../../providers/contracts.ts";
import {
  CompatibleEndpointsView,
  CompatibleEndpointConnectionInput,
  CompatibleEndpointModelInput,
  CompatibleEndpointReasoningLevels,
} from "../../providers/compatible-endpoint-settings.ts";
import { NoStore } from "../no-store.ts";
import { engineRefusalFields, refusalWith, SameSite } from "../refusal.ts";

const engineRefusal = refusalWith(engineRefusalFields);

const subscription = { provider: SubscriptionAccountProvider };
const account = { ...subscription, accountId: Schema.String };
/**
 * - `add` { label }: starts an OAuth login into a new account; `login` in the answer shows where.
 * - `complete` { callbackUrl }: finishes that login with the localhost URL the browser ended on,
 *   pasted by hand when the browser runs on another device and its redirect cannot arrive. It
 *   answers once the new account is published.
 * - `cancel`: stops that login.
 * - `select` / `remove` { accountId }: runs use the account from then on, or forgets it.
 * - `rename` { accountId, label }.
 */
export const SubscriptionAccountCommand = Schema.Union([
  Schema.Struct({ ...subscription, intent: Schema.Literal("add"), label: Schema.String }),
  Schema.Struct({
    ...subscription,
    intent: Schema.Literal("complete"),
    callbackUrl: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ ...subscription, intent: Schema.Literal("cancel") }),
  Schema.Struct({ ...account, intent: Schema.Literal("select") }),
  Schema.Struct({ ...account, intent: Schema.Literal("remove") }),
  Schema.Struct({ ...account, intent: Schema.Literal("rename"), label: Schema.String }),
]);
export type SubscriptionAccountCommand = typeof SubscriptionAccountCommand.Type;

const compatible = { provider: Schema.Literal("openai-compatible") };
const endpoint = { ...compatible, accountId: Schema.String.check(Schema.isMaxLength(128)) };
/** Commands for compatible endpoints; the intents both kinds have keep the subscription names. */
export const CompatibleEndpointCommand = Schema.Union([
  Schema.Struct({
    ...compatible,
    intent: Schema.Literal("create"),
    label: Schema.optional(Schema.String),
    ...CompatibleEndpointConnectionInput.fields,
  }),
  Schema.Struct({
    ...endpoint,
    intent: Schema.Literal("connect"),
    ...CompatibleEndpointConnectionInput.fields,
  }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("rename"), label: Schema.String }),
  Schema.Struct({
    ...endpoint,
    intent: Schema.Literal("save-model"),
    model: CompatibleEndpointModelInput,
  }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("remove-model"), modelId: Schema.String }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("test"), modelId: Schema.String }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("select") }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("remove") }),
  Schema.Struct({ ...endpoint, intent: Schema.Literal("discover") }),
]);
export type CompatibleEndpointCommand = typeof CompatibleEndpointCommand.Type;

/** The endpoint answered a test request with the model. */
export const CompatibleEndpointTestResult = Schema.Struct({ ok: Schema.Literal(true) });
/** The model ids the endpoint lists, for suggestions when registering a model. */
export const CompatibleEndpointModelList = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Whether the endpoint advertises image input for the model, when it says. */
      imageInput: Schema.optional(Schema.Boolean),
      /** The context window, in tokens, the endpoint publishes for the model, when it says. */
      contextWindow: Schema.optional(Schema.Int),
      /** The reasoning efforts the endpoint publishes for the model, when it publishes any. */
      reasoning: Schema.optional(CompatibleEndpointReasoningLevels),
    }),
  ),
});

/** A provider's model list and the global selection, or null before one is made. */
const ModelListView = Schema.Struct({
  models: Schema.Array(ProviderModel),
  selected: Schema.NullOr(ModelSelection),
});
type ModelListView = typeof ModelListView.Type;

/** The global selection alone, or null before one is made. */
const SelectedModelView = Schema.Struct({ selected: Schema.NullOr(ModelSelection) });

/** The provider is not configured in this engine. */
export const ProviderUnavailable = engineRefusal(404, ["provider_unavailable"]);

/**
 * The selected model's provider cannot run now; `provider` names it. `ProviderUnavailable` matches
 * it too, so an endpoint that declares both lists this one first.
 */
export const SelectedProviderUnavailable = refusalWith({ provider: ProviderId })(503, [
  "provider_unavailable",
]);

/**
 * The provider's connection could not be read or changed. Reading it timed out after 10 seconds
 * when `reason` is `auth_status_timeout`; that refusal is declared first, since both match it.
 */
const AuthRefusals = [
  refusalWith({ reason: Schema.Literal("auth_status_timeout") })(504, ["auth_failed"]),
  engineRefusal(502, ["auth_failed"]),
] as const;

/** The provider is not signed in; `auth` is its connection. */
export const LoginRequired = refusalWith({ auth: ProviderAuthState })(401, ["login_required"]);

/** The provider's model list could not be read. */
export const ModelListFailed = engineRefusal(502, ["model_list_failed"]);

/** The model list has no such model, or the model has no such reasoning effort. */
export const ModelUnavailable = refusalWith({
  provider: ProviderId,
  model: Schema.String,
  reasoningEffort: Schema.NullOr(Schema.String),
})(404, ["model_unavailable"]);

/** The account list could not be read. */
const AccountListUnavailable = engineRefusal(503, ["account_list_unavailable"]);

/**
 * A subscription account change refused; keychain and provider causes stay on the server.
 *
 * A pasted callback URL (`complete`) is refused with:
 * - `invalid_callback_url`: not a URL, not the login's redirect address, or neither a code nor an
 *   error in it. The login keeps waiting.
 * - `callback_state_mismatch`: its state is missing or another login's. The login keeps waiting.
 * - `login_not_pending`: no login waits for it; it was never started, cancelled or timed out.
 * - `login_already_completed`: its login already finished and added the account.
 * - `login_denied`: it carries the provider's error; `reason` is the OAuth code when known.
 * - `account_login_failed`: its code could not be exchanged, or the account not saved.
 */
const SubscriptionAccountRefusals = [
  engineRefusal(400, [
    "invalid_account_label",
    "invalid_account_id",
    "invalid_oauth_account",
    "invalid_callback_url",
    "callback_state_mismatch",
  ]),
  engineRefusal(404, ["oauth_account_not_found"]),
  engineRefusal(409, [
    "oauth_account_missing_credential",
    "oauth_account_removing",
    "oauth_account_in_use",
    "oauth_account_conflicting_credential",
    "oauth_account_copy_unverified",
    "login_in_progress",
    "login_not_pending",
    "login_already_completed",
  ]),
  engineRefusal(502, ["account_login_failed", "login_denied"]),
  engineRefusal(503, ["account_store_unavailable"]),
] as const;

/**
 * A compatible endpoint refused or failed. `settings_partially_saved`: the key or the settings
 * may be written without the other. `endpoint_unavailable`: the endpoint did not answer a test or
 * model list.
 */
const CompatibleEndpointRefusals = [
  engineRefusal(400, ["invalid_settings"]),
  engineRefusal(404, ["account_not_found"]),
  engineRefusal(409, ["settings_partially_saved"]),
  engineRefusal(500, ["keychain_failed", "settings_unavailable"]),
  engineRefusal(502, ["endpoint_unavailable"]),
] as const;

/** The account list could not be read, so no account's quota is known. */
const QuotaUnavailable = engineRefusal(503, ["quota_status_unavailable"]);

/** A model provider's sign-in (`/api/auth`). */
export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    /**
     * The provider's connection; a subscription's legacy login is copied into an account first.
     * Without `provider`, the engine's current provider, the one its runs use (the ACP bridge asks so).
     */
    HttpApiEndpoint.get("status", "/api/auth", {
      query: { provider: Schema.optional(ProviderId) },
      success: ProviderAuthState,
      error: [ProviderUnavailable, ...AuthRefusals],
    }),
    /** Starts, cancels or disconnects a subscription's login; pages hear when it ends. */
    HttpApiEndpoint.post("action", "/api/auth", {
      payload: Schema.Struct({
        intent: Schema.Literals(["login", "cancel", "logout"]),
        ...subscription,
      }),
      success: ProviderAuthState,
      error: [ProviderUnavailable, ...AuthRefusals],
    }),
  )
  .middleware(SameSite) {}

/** Accounts of every provider (`/api/accounts/*`), tagged by connection kind. */
export class AccountsGroup extends HttpApiGroup.make("accounts")
  .add(
    /** A subscription's OAuth accounts and login, or a compatible provider's endpoints. */
    HttpApiEndpoint.get("list", "/api/accounts", {
      query: { provider: ProviderId },
      success: Schema.Union([SubscriptionAccountsView, CompatibleEndpointsView]),
      error: [AccountListUnavailable, ...CompatibleEndpointRefusals],
    }),
    /**
     * Changes a subscription account or a compatible endpoint and answers the provider's accounts;
     * a compatible `test` or `discover` answers its result instead.
     */
    HttpApiEndpoint.post("action", "/api/accounts", {
      payload: Schema.Union([SubscriptionAccountCommand, CompatibleEndpointCommand]),
      success: Schema.Union([
        SubscriptionAccountsView,
        CompatibleEndpointsView,
        CompatibleEndpointTestResult,
        CompatibleEndpointModelList,
      ]),
      error: [...SubscriptionAccountRefusals, ...CompatibleEndpointRefusals],
    }),
    /**
     * Each account's quota as its provider reports it, or why it is unknown. Local token counts
     * are never shown instead.
     */
    HttpApiEndpoint.get("quota", "/api/accounts/quota", {
      query: subscription,
      success: SubscriptionQuotaReport,
      error: QuotaUnavailable,
    }),
  )
  .middleware(SameSite)
  .middleware(NoStore) {}

/** A provider's models and the global selection (`/api/models/*`). */
export class ModelsGroup extends HttpApiGroup.make("models")
  .add(
    /**
     * The signed-in provider's model list and the current selection. A compatible `account` lists that
     * endpoint's models instead of the selected one's. A compatible answer is the registered models
     * as saved; when the endpoint then publishes something else about them, `models` is announced.
     */
    HttpApiEndpoint.get("list", "/api/models", {
      query: { provider: ProviderId, account: Schema.optional(Schema.NonEmptyString) },
      success: ModelListView,
      error: [LoginRequired, ProviderUnavailable, ModelListFailed],
    }),
    /** The global selection, read without any provider's model list. */
    HttpApiEndpoint.get("selection", "/api/models/selection", {
      success: SelectedModelView,
      error: ProviderUnavailable,
    }),
    /** Checks and saves the provider, model and effort exactly as given; nothing falls back. */
    HttpApiEndpoint.post("select", "/api/models/:model", {
      params: { model: Schema.String },
      payload: Schema.Struct({
        provider: ProviderId,
        reasoningEffort: Schema.optional(Schema.NonEmptyString),
      }),
      success: ModelSelection,
      error: [ModelUnavailable, ProviderUnavailable, ModelListFailed],
    }),
  )
  .middleware(SameSite) {}
