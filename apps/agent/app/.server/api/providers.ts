import { Effect, Match, Struct } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import {
  ActiveProvider,
  ChangeEvents,
  AuthConnectionState,
  clearRoleAccounts,
  GlobalSettings,
  logFailure,
  OAuthAccountLogins,
  OAuthAccounts,
  CompatibleEndpointSettings,
  providerConnection,
  ProviderRegistry,
  type SubscriptionAccountProvider,
  SubscriptionQuota,
} from "memory-agent";
import {
  EngineApi,
  type ProviderAuthState,
  type SubscriptionAccountCommand,
  SubscriptionAccountsView,
} from "memory-agent/engine-api";
import { accountRefusal } from "../account-failures.ts";
import { compatibleEndpointAction, compatibleEndpoints } from "../compatible-endpoint-handlers.ts";
import { compatibleEndpointModelRefresh } from "../compatible-endpoint-model-refresh.ts";

/** The page receives a pending login's URL as `authUrl`. */
export const browserState = (state: AuthConnectionState): ProviderAuthState =>
  AuthConnectionState.$is("pending")(state)
    ? { ...Struct.omit(state, ["authorizationUrl"]), authUrl: state.authorizationUrl }
    : state;

/**
 * Copies the provider's legacy login into an account. If the vault is unavailable, the legacy
 * connection stays usable and the next read retries the copy; the request never fails for it.
 */
const importLegacyLogin = (
  accounts: OAuthAccounts["Service"],
  provider: SubscriptionAccountProvider,
) =>
  accounts
    .importLegacy(provider)
    .pipe(Effect.catch(logFailure("Legacy OAuth account import failed")));

/** A name or label a person can read: not blank, at most 80 characters. */
const checkLabel = (label: string) =>
  Effect.when(
    Effect.fail({ error: "invalid_account_label" } as const),
    Effect.succeed(label.trim() === "" || label.length > 80),
  );
const checkAccountId = (accountId: string) =>
  Effect.when(
    Effect.fail({ error: "invalid_account_id" } as const),
    Effect.succeed(accountId === "" || accountId.length > 128),
  );

/** The provider's connection could not be read or changed. */
const providerRefusal = {
  ProviderUnavailable: () => Effect.fail({ error: "provider_unavailable" } as const),
  ProviderOperationFailed: () => Effect.fail({ error: "auth_failed" } as const),
};

/** The auth group of `EngineApi` (`/api/auth`). */
export const AuthApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "auth",
  Effect.fn(function* (handlers) {
    const registry = yield* ProviderRegistry;
    const accounts = yield* OAuthAccounts;
    const events = yield* ChangeEvents;
    const active = yield* ActiveProvider;

    return handlers.handleAll({
      status: ({ query }) =>
        Effect.gen(function* () {
          const provider = query.provider ?? (yield* Effect.orDie(active.provider));
          const configured = yield* registry.get(provider);
          // Migrate when the sidebar first checks this provider.
          yield* Match.valueTags(providerConnection(provider), {
            subscription: ({ accountProvider }) => importLegacyLogin(accounts, accountProvider),
            "compatible-endpoint": () => Effect.void,
          });
          return browserState(yield* configured.auth.status);
        }).pipe(
          Effect.catchTags(providerRefusal),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail({ error: "auth_failed", reason: "auth_status_timeout" } as const),
          }),
        ),
      action: ({ payload: { intent, provider } }) =>
        Effect.gen(function* () {
          const { auth } = yield* registry.get(provider);
          const operations = { login: auth.connect, logout: auth.disconnect, cancel: auth.cancel };
          const state = yield* operations[intent];
          yield* events.publishGlobal("auth");
          yield* Effect.forkDetach(
            auth.status.pipe(
              Effect.delay("250 millis"),
              Effect.repeat({ until: (now) => !AuthConnectionState.$is("pending")(now) }),
              Effect.catch(logFailure("OAuth login status polling stopped")),
              // Pages re-read the state however the wait ended.
              Effect.ensuring(events.publishGlobal("auth")),
            ),
          ).pipe(Effect.when(Effect.succeed(AuthConnectionState.$is("pending")(state))));
          return browserState(state);
        }).pipe(Effect.catchTags(providerRefusal)),
    });
  }),
);

/** The accounts group of `EngineApi` (`/api/accounts/*`). */
export const AccountsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "accounts",
  Effect.fn(function* (handlers) {
    const accounts = yield* OAuthAccounts;
    const logins = yield* OAuthAccountLogins;
    const events = yield* ChangeEvents;
    const quota = yield* SubscriptionQuota;
    const compatibleEndpointSettings = yield* CompatibleEndpointSettings;
    const config = yield* GlobalSettings;

    /**
     * Releases role slots whose pinned `account` was removed so they fall back to the provider's
     * selected account. Pages showing role models read them again when a slot changed.
     */
    const clearRolesOfAccount = (provider: SubscriptionAccountProvider, accountId: string) =>
      Effect.gen(function* () {
        const { patch, changed } = clearRoleAccounts(yield* config.read, provider, accountId);
        if (changed.length === 0) return;
        yield* config.update(patch);
        yield* Effect.all(
          [
            events.publishGlobal("boardSettings"),
            events.publishGlobal("skillSelection"),
            events.publishGlobal("improvementModel"),
          ],
          { concurrency: 1 },
        );
      }).pipe(
        Effect.catchTag("GlobalSettingsFailed", () =>
          Effect.fail({ error: "account_store_unavailable" } as const),
        ),
      );

    const subscriptionAction = (command: SubscriptionAccountCommand) =>
      Match.value(command).pipe(
        Match.discriminatorsExhaustive("intent")({
          add: ({ provider, label }) =>
            Effect.gen(function* () {
              yield* checkLabel(label);
              const started = yield* logins.start(provider, label);
              // The login finishes in another tab; pages hear it instead of polling.
              yield* Effect.forkDetach(
                logins.finished(provider).pipe(Effect.ensuring(events.publishGlobal("auth"))),
              );
              return started;
            }),
          // A browser on another device cannot reach this machine's callback listener. The
          // finished login is heard as `auth` through the waiter `add` started.
          complete: ({ provider, callbackUrl }) => logins.receiveCallback(provider, callbackUrl),
          cancel: ({ provider }) => logins.cancel(provider),
          select: ({ provider, accountId }) =>
            checkAccountId(accountId).pipe(
              Effect.andThen(accounts.select(provider, accountId)),
              Effect.andThen(logins.accounts(provider)),
            ),
          remove: ({ provider, accountId }) =>
            checkAccountId(accountId).pipe(
              Effect.andThen(accounts.remove(provider, accountId)),
              Effect.andThen(clearRolesOfAccount(provider, accountId)),
              Effect.andThen(logins.accounts(provider)),
            ),
          rename: ({ provider, accountId, label }) =>
            Effect.all([checkLabel(label), checkAccountId(accountId)], { concurrency: 1 }).pipe(
              Effect.andThen(accounts.rename(provider, accountId, label)),
              Effect.andThen(logins.accounts(provider)),
            ),
        }),
        Effect.map((accounts) => SubscriptionAccountsView.make(accounts)),
        // Never expose keychain/native OAuth errors or tokens to the browser.
        Effect.catchTags(accountRefusal),
      );

    return handlers.handleAll({
      list: ({ query: { provider } }) =>
        Match.valueTags(providerConnection(provider), {
          subscription: ({ accountProvider }) =>
            importLegacyLogin(accounts, accountProvider).pipe(
              Effect.andThen(logins.accounts(accountProvider)),
              Effect.map((accounts) => SubscriptionAccountsView.make(accounts)),
              Effect.catchTag("OAuthAccountStoreFailed", () =>
                Effect.fail({ error: "account_list_unavailable" } as const),
              ),
            ),
          "compatible-endpoint": () =>
            Effect.provideService(
              compatibleEndpoints,
              CompatibleEndpointSettings,
              compatibleEndpointSettings,
            ),
        }),
      action: ({ payload }) => {
        // Models are listed per endpoint and account, so an editor's model list follows them.
        // A test changes nothing, and a login is heard as `auth` when it ends.
        const modelsChanged = Effect.when(
          events.publishGlobal("models"),
          Effect.succeed(!["test", "add", "complete", "cancel"].includes(payload.intent)),
        );
        return payload.provider === "openai-compatible"
          ? Effect.provideService(
              compatibleEndpointAction(payload),
              CompatibleEndpointSettings,
              compatibleEndpointSettings,
            ).pipe(Effect.tap(() => modelsChanged))
          : subscriptionAction(payload).pipe(Effect.tap(() => modelsChanged));
      },
      quota: ({ query: { provider } }) =>
        quota
          .accounts(provider)
          .pipe(
            Effect.catchTag("SubscriptionQuotaError", () =>
              Effect.fail({ error: "quota_status_unavailable" } as const),
            ),
          ),
    });
  }),
);

/** The models group of `EngineApi` (`/api/models/*`). */
export const ModelsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "models",
  Effect.fn(function* (handlers) {
    const registry = yield* ProviderRegistry;
    const events = yield* ChangeEvents;
    const active = yield* ActiveProvider;
    const refreshCompatibleEndpointModels = yield* compatibleEndpointModelRefresh(
      yield* CompatibleEndpointSettings,
      Effect.asVoid(events.publishGlobal("models")),
    );
    const modelListRefusal = {
      ProviderUnavailable: () => Effect.fail({ error: "provider_unavailable" } as const),
      ProviderOperationFailed: () => Effect.fail({ error: "model_list_failed" } as const),
    };

    return handlers.handleAll({
      list: ({ query: { provider, account } }) =>
        Effect.gen(function* () {
          const configured = yield* provider === "openai-compatible" && account !== undefined
            ? registry.configurationOf({ provider, account })
            : registry.get(provider);
          const status = yield* configured.auth.status;
          if (!AuthConnectionState.$is("signed-in")(status))
            return yield* Effect.fail({
              error: "login_required",
              auth: browserState(status),
            } as const);
          const models = yield* configured.models.list;
          if (provider === "openai-compatible")
            yield* Effect.forkDetach(refreshCompatibleEndpointModels({ account, models }));
          return {
            models,
            // The settings file failing to read stays a 500, as before.
            selected: yield* Effect.orDie(configured.models.selected),
          };
        }).pipe(Effect.catchTags(modelListRefusal)),
      selection: () =>
        // The settings file failing to read stays a 500, as in `list`.
        active.selected.pipe(
          Effect.catchTag("GlobalSettingsFailed", Effect.die),
          Effect.map((selected) => ({ selected })),
          Effect.catchTag("ProviderUnavailable", modelListRefusal.ProviderUnavailable),
        ),
      select: ({ params: { model }, payload: { provider, reasoningEffort } }) =>
        registry.get(provider).pipe(
          Effect.flatMap((configured) => configured.models.select(model, reasoningEffort)),
          Effect.tap(() => events.publishGlobal("models")),
          Effect.catchTags({
            ...modelListRefusal,
            ModelUnavailable: (unavailable) =>
              Effect.fail({
                error: "model_unavailable",
                provider: unavailable.provider,
                model: unavailable.model,
                reasoningEffort: unavailable.reasoningEffort ?? null,
              } as const),
          }),
        ),
    });
  }),
);
