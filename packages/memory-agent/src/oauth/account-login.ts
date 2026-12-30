import {
  Context,
  Data,
  Deferred,
  Effect,
  HashMap,
  Layer,
  Option,
  Ref,
  SynchronizedRef,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import {
  createAccountCredentialStore,
  OAuthAccountRejected,
  OAuthAccounts,
  type AccountCredentialStore,
} from "./accounts.ts";
import type { AccountLoginState as AccountLoginStateCases } from "./contracts.ts";
import { providerProtocols, type OAuthProvider } from "./protocol.ts";
import {
  CallbackLoginRefused,
  CallbackRefusal,
  createSubscriptionOAuthClient,
  SubscriptionOAuthError,
  OAuthKeychain,
  type CallbackLoginAttempt,
} from "./subscription-oauth.ts";

type LoginStarter = (
  provider: OAuthProvider,
  id: string,
) => Effect.Effect<CallbackLoginAttempt, SubscriptionOAuthError>;
interface Attempt {
  readonly id: string;
  readonly label: string;
  readonly cancelled: Ref.Ref<boolean>;
  /** The started login; none while it is still starting. */
  readonly login: Ref.Ref<Option.Option<CallbackLoginAttempt>>;
  /** Done once the attempt has finished either way. */
  readonly finished: Deferred.Deferred<void>;
}
export type AccountLoginState = AccountLoginStateCases;
export const AccountLoginState = Data.taggedEnum<AccountLoginState>();

type LoginEntry = Data.TaggedEnum<{
  running: { readonly attempt: Attempt; readonly result: AccountLoginState };
  /** `login` is kept so a callback pasted after the login ended can be told it is done. */
  finished: {
    readonly result: AccountLoginState;
    readonly login: Option.Option<CallbackLoginAttempt>;
  };
}>;
const LoginEntry = Data.taggedEnum<LoginEntry>();

/** Each login gets a fresh keychain slot; the legacy provider client is never used to add accounts. */
export const createOAuthAccountLoginManager = Effect.fnUntraced(function* (options: {
  readonly accounts: OAuthAccounts["Service"];
  readonly accountCredentials?: AccountCredentialStore | undefined;
  readonly startLogin?: LoginStarter | undefined;
}) {
  const store = options.accounts;
  const vault = yield* OAuthKeychain;
  const crypto = yield* SecureRandom.SecureRandom;
  const platform = yield* Effect.context<
    SecureRandom.SecureRandom | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner
  >();
  const accountCredentials =
    options.accountCredentials ?? createAccountCredentialStore(vault.accountStore);
  const startLogin: LoginStarter =
    options.startLogin ??
    ((provider, id) =>
      // A fresh slot's id is always a valid account id.
      Effect.orDie(vault.accountStore(id)).pipe(
        Effect.flatMap((slot) =>
          createSubscriptionOAuthClient({ protocol: providerProtocols[provider], store: slot }),
        ),
        Effect.flatMap((client) => client.startLogin()),
        Effect.provideContext(platform),
      ));
  const entries = yield* SynchronizedRef.make(HashMap.empty<OAuthProvider, LoginEntry>());
  const runningEntry = (
    current: HashMap.HashMap<OAuthProvider, LoginEntry>,
    provider: OAuthProvider,
  ) => Option.filter(HashMap.get(current, provider), LoginEntry.$is("running"));
  const activeAttempt = (provider: OAuthProvider) =>
    Effect.map(SynchronizedRef.get(entries), (current) =>
      Option.map(runningEntry(current, provider), (entry) => entry.attempt),
    );
  const recordResult = (provider: OAuthProvider, value: AccountLoginState) =>
    SynchronizedRef.update(entries, (current) =>
      HashMap.set(
        current,
        provider,
        Option.match(runningEntry(current, provider), {
          onNone: () => LoginEntry.finished({ result: value, login: Option.none() }),
          onSome: (entry) => LoginEntry.running({ attempt: entry.attempt, result: value }),
        }),
      ),
    );
  const state = (provider: OAuthProvider) =>
    Effect.flatMap(SynchronizedRef.get(entries), (current) =>
      Option.match(HashMap.get(current, provider), {
        onNone: () => Effect.succeed<AccountLoginState>(AccountLoginState.idle()),
        onSome: LoginEntry.$match({
          running: (entry) =>
            Effect.map(Ref.get(entry.attempt.login), (login) =>
              Option.match(login, {
                onNone: () => entry.result,
                onSome: (started): AccountLoginState =>
                  AccountLoginState.pending({ authorizationUrl: started.authorizationUrl }),
              }),
            ),
          finished: (entry) => Effect.succeed(entry.result),
        }),
      }),
    );
  const accounts = (provider: OAuthProvider) =>
    Effect.all({ accounts: store.list(provider), login: state(provider) }, { concurrency: 1 });

  /** The started login's result, published as an account; the attempt ends either way. */
  const complete = (provider: OAuthProvider, attempt: Attempt, login: CallbackLoginAttempt) =>
    login.completed.pipe(
      Effect.flatMap((connection) =>
        Effect.gen(function* () {
          yield* Effect.when(
            Effect.fail(SubscriptionOAuthError.fromCode("cancelled")),
            Ref.get(attempt.cancelled),
          );
          yield* Effect.when(
            Effect.fail(SubscriptionOAuthError.fromCode("not_connected")),
            Effect.succeed(!connection.connected),
          );
          yield* store.publish(provider, attempt.id, attempt.label, accountCredentials);
          yield* Effect.when(
            store.select(provider, attempt.id, accountCredentials),
            Effect.map(
              store.list(provider),
              (listed) => !listed.some((account) => account.selected),
            ),
          );
          yield* recordResult(provider, AccountLoginState.completed());
        }),
      ),
      // A cancelled attempt leaves the login idle; any other failed completion is its result,
      // shown as login_failed.
      Effect.catch(() =>
        Effect.flatMap(store.list(provider), (listed) =>
          listed.some((account) => account.id === attempt.id)
            ? recordResult(provider, AccountLoginState.completed())
            : // Best-effort removal of the unpublished slot; the login already failed.
              accountCredentials.remove(provider, attempt.id).pipe(
                Effect.catchTags({
                  SubscriptionOAuthError: (error) =>
                    Effect.logWarning("OAuth login slot cleanup failed", {
                      error: "SubscriptionOAuthError",
                      code: error.code,
                    }),
                  OAuthAccountIdRejected: () =>
                    Effect.logWarning("OAuth login slot cleanup failed", {
                      error: "OAuthAccountIdRejected",
                    }),
                }),
                Effect.andThen(Ref.get(attempt.cancelled)),
                Effect.flatMap((cancelled) =>
                  recordResult(
                    provider,
                    cancelled
                      ? AccountLoginState.idle()
                      : AccountLoginState.error({ error: "login_failed" }),
                  ),
                ),
              ),
        ),
      ),
      Effect.catchTag("OAuthAccountStoreFailed", () =>
        recordResult(provider, AccountLoginState.error({ error: "login_failed" })),
      ),
      Effect.ensuring(finishLogin(provider, attempt, login)),
    );
  /** Only this attempt's own running entry finishes; a newer login keeps its state. */
  const finishLogin = (provider: OAuthProvider, attempt: Attempt, login: CallbackLoginAttempt) =>
    SynchronizedRef.update(entries, (current) =>
      Option.match(
        Option.filter(runningEntry(current, provider), (entry) => entry.attempt === attempt),
        {
          onNone: () => current,
          onSome: (entry) =>
            HashMap.set(
              current,
              provider,
              LoginEntry.finished({ result: entry.result, login: Option.some(login) }),
            ),
        },
      ),
    ).pipe(Effect.andThen(Deferred.succeed(attempt.finished, undefined)));

  const start = Effect.fn("OAuthAccountLogins.start")(function* (
    provider: OAuthProvider,
    label: string,
  ) {
    if (label.trim().length === 0 || label.length > 80)
      return yield* OAuthAccountRejected.make({ reason: "invalid_oauth_account" });
    const attempt: Attempt = {
      id: yield* crypto.uuidV4(),
      label: label.trim(),
      cancelled: yield* Ref.make(false),
      login: yield* Ref.make(Option.none<CallbackLoginAttempt>()),
      finished: yield* Deferred.make<void>(),
    };
    yield* SynchronizedRef.modifyEffect(entries, (current) =>
      Option.isSome(runningEntry(current, provider))
        ? Effect.fail(SubscriptionOAuthError.fromCode("login_in_progress"))
        : Effect.succeed([
            undefined,
            HashMap.set(
              current,
              provider,
              LoginEntry.running({ attempt, result: AccountLoginState.idle() }),
            ),
          ] as const),
    );
    return yield* Effect.gen(function* () {
      const login = yield* startLogin(provider, attempt.id);
      yield* Ref.set(attempt.login, Option.some(login));
      yield* Effect.when(login.cancel, Ref.get(attempt.cancelled));
      // Completion is owned by the login and its explicit cancel, across HTTP requests.
      yield* Effect.forkDetach(complete(provider, attempt, login));
      return yield* accounts(provider);
    }).pipe(
      // A login that cannot start leaves the provider's accounts as they were.
      Effect.catchTag("SubscriptionOAuthError", () =>
        SynchronizedRef.update(
          entries,
          HashMap.set<OAuthProvider, LoginEntry>(
            provider,
            LoginEntry.finished({
              result: AccountLoginState.error({ error: "credential_unavailable" }),
              login: Option.none(),
            }),
          ),
        ).pipe(
          Effect.andThen(Deferred.succeed(attempt.finished, undefined)),
          Effect.andThen(accounts(provider)),
        ),
      ),
    );
  });
  const cancel = Effect.fn("OAuthAccountLogins.cancel")(function* (provider: OAuthProvider) {
    yield* Effect.transposeOption(
      Option.map(yield* activeAttempt(provider), (attempt) =>
        Effect.gen(function* () {
          yield* Ref.set(attempt.cancelled, true);
          // A login still starting has no completion yet; its start sees the flag instead.
          yield* Effect.transposeOption(
            Option.map(yield* Ref.get(attempt.login), (login) =>
              Effect.andThen(login.cancel, Deferred.await(attempt.finished)),
            ),
          );
        }),
      ),
    );
    return yield* accounts(provider);
  });
  /** Done once the provider's running login, if any, has finished either way. */
  const finished = (provider: OAuthProvider) =>
    Effect.flatMap(activeAttempt(provider), (attempt) =>
      Effect.transposeOption(Option.map(attempt, (running) => Deferred.await(running.finished))),
    ).pipe(Effect.asVoid);
  /** The provider's latest started login, and what is done once its account is published. */
  const latestLogin = (provider: OAuthProvider) =>
    Effect.flatMap(SynchronizedRef.get(entries), (current) =>
      Option.match(HashMap.get(current, provider), {
        onNone: () => Effect.succeedNone,
        onSome: LoginEntry.$match({
          running: ({ attempt }) =>
            Effect.map(
              Ref.get(attempt.login),
              Option.map((login) => ({ login, published: Deferred.await(attempt.finished) })),
            ),
          finished: ({ login }) =>
            Effect.succeed(
              Option.map(login, (ended) => ({ login: ended, published: Effect.void })),
            ),
        }),
      }),
    );
  /**
   * Finishes the provider's login with the callback URL its browser ended on, pasted from another
   * device, and answers the accounts once the new one is published. The URL's code is exchanged
   * once, by whichever of this and the callback listener admits it first.
   */
  const receiveCallback = Effect.fn("OAuthAccountLogins.receiveCallback")(function* (
    provider: OAuthProvider,
    callbackUrl: string,
  ) {
    const { login, published } = yield* Effect.flatMap(
      latestLogin(provider),
      Option.match({
        onNone: () =>
          Effect.fail(
            CallbackLoginRefused.make({ reason: CallbackRefusal.cases.NotPending.make({}) }),
          ),
        onSome: Effect.succeed,
      }),
    );
    yield* login.receiveCallback(callbackUrl);
    yield* published;
    const view = yield* accounts(provider);
    // The tokens were stored, but the account could not be published from them.
    yield* Effect.when(
      Effect.fail(
        CallbackLoginRefused.make({ reason: CallbackRefusal.cases.LoginFailed.make({}) }),
      ),
      Effect.succeed(!AccountLoginState.$is("completed")(view.login)),
    );
    return view;
  });
  return { accounts, start, cancel, finished, receiveCallback };
});

/** One pending OAuth callback per provider for the engine's account store. */
export class OAuthAccountLogins extends Context.Service<
  OAuthAccountLogins,
  Effect.Success<ReturnType<typeof createOAuthAccountLoginManager>>
>()("memory-agent/oauth/account-login/OAuthAccountLogins") {
  static readonly layer = OAuthAccounts.pipe(
    Effect.service,
    Effect.flatMap((accounts) => createOAuthAccountLoginManager({ accounts })),
    Layer.effect(OAuthAccountLogins),
  );
}
