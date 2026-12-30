import {
  Context,
  Effect,
  Fiber,
  HashMap,
  Layer,
  Option,
  Ref,
  Scope,
  SynchronizedRef,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { ChildProcessSpawner } from "effect/process";
import {
  createAccountCredentialStore,
  OAuthAccounts,
  type OAuthAccount,
  type OAuthAccountRejected,
  type OAuthAccountStoreFailed,
  type AccountCredentialStore,
} from "./accounts.ts";
import { providerProtocols, type OAuthProvider } from "./protocol.ts";
import {
  createSubscriptionOAuthClient,
  SubscriptionOAuthError,
  OAuthKeychain,
  type CredentialStore,
  type LoginAttempt,
  type OAuthConnectionStatus,
  type SubscriptionOAuthClient,
} from "./subscription-oauth.ts";

const cleanupFailed = (annotations: Readonly<Record<string, string>>) =>
  Effect.logWarning("OAuth login cleanup failed", annotations);

const legacyKey = "__legacy__";

/** What adding an account fails with once the browser login itself has succeeded. */
export type AccountLoginFailure =
  | SubscriptionOAuthError
  | OAuthAccountRejected
  | OAuthAccountStoreFailed;

/** The selected account of a provider's committed accounts, and whether the legacy one may run. */
const selectionOf = (committed: {
  readonly accounts: ReadonlyArray<OAuthAccount>;
  readonly legacyRemoved: boolean;
}) => ({
  id: committed.accounts.find((account) => account.selected)?.id ?? null,
  legacyAllowed: committed.accounts.length === 0 && !committed.legacyRemoved,
  configured: committed.accounts,
});

/** Selection at request/run creation; each account owns its client and refresh lock. */
export const createAccountBoundSubscriptionClients = Effect.fnUntraced(function* (options: {
  readonly accounts: OAuthAccounts["Service"];
  readonly provider: OAuthProvider;
  readonly createClient?:
    | ((id: string | null) => Effect.Effect<SubscriptionOAuthClient>)
    | undefined;
  readonly accountCredentials?: AccountCredentialStore | undefined;
  readonly legacy?: CredentialStore | undefined;
}) {
  const { accounts, provider, legacy } = options;
  const vault = yield* OAuthKeychain;
  const crypto = yield* SecureRandom.SecureRandom;
  const platform = yield* Effect.context<
    SecureRandom.SecureRandom | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner
  >();
  const protocol = providerProtocols[provider];
  const createClient =
    options.createClient ??
    ((id: string | null) =>
      // The legacy account keeps the client's own credential entry; an account id is always valid.
      (id === null ? Effect.succeed(vault.store) : Effect.orDie(vault.accountStore(id))).pipe(
        Effect.flatMap((store) => createSubscriptionOAuthClient({ protocol, store })),
        Effect.provideContext(platform),
      ));
  const accountCredentials =
    options.accountCredentials ?? createAccountCredentialStore(vault.accountStore);
  const cache = yield* SynchronizedRef.make(HashMap.empty<string, SubscriptionOAuthClient>());
  const selection = Effect.map(accounts.snapshot(provider), selectionOf);
  const forget = (key: string) => SynchronizedRef.update(cache, HashMap.remove(key));
  const clientFor = (id: string | null) =>
    SynchronizedRef.modifyEffect(cache, (clients) =>
      Effect.flatMap(selection, ({ configured }) => {
        const key = id ?? legacyKey;
        // Clients of removed accounts go; the legacy one goes once any account is configured.
        const kept = HashMap.filter(clients, (_, cachedId) =>
          cachedId === legacyKey
            ? configured.length === 0
            : cachedId === key || configured.some((account) => account.id === cachedId),
        );
        return Option.match(HashMap.get(kept, key), {
          onSome: (client) => Effect.succeed([client, kept] as const),
          onNone: () =>
            Effect.map(
              createClient(id),
              (client) => [client, HashMap.set(kept, key, client)] as const,
            ),
        });
      }),
    );
  const current = Effect.flatMap(selection, ({ id, legacyAllowed }) =>
    id === null && !legacyAllowed
      ? Effect.fail(SubscriptionOAuthError.fromCode("not_connected"))
      : clientFor(id),
  );
  const signedOut: OAuthConnectionStatus = { provider, connected: false, expiresAt: null };

  /** Explicit login always creates a fresh slot, including after legacy account removal. */
  const startLogin = Effect.gen(function* () {
    const id = yield* crypto.uuidV4();
    const attempt = yield* Effect.flatMap(clientFor(id), (client) => client.startLogin()).pipe(
      Effect.onError(() => forget(id)),
    );
    const cancelled = yield* Ref.make(false);
    // The account is published when the login completes, whether or not anything waits for it.
    const completion = yield* Effect.forkDetach(
      attempt.completed.pipe(
        Effect.flatMap((connection) =>
          Effect.gen(function* () {
            yield* Effect.when(
              Effect.fail(SubscriptionOAuthError.fromCode("cancelled")),
              Ref.get(cancelled),
            );
            yield* Effect.when(
              Effect.fail(SubscriptionOAuthError.fromCode("not_connected")),
              Effect.succeed(!connection.connected),
            );
            yield* accounts.publish(
              provider,
              id,
              provider === "openai" ? "ChatGPT" : "Claude",
              accountCredentials,
            );
            yield* Effect.when(
              accounts.select(provider, id, accountCredentials),
              Effect.map(selection, (selected) => selected.id === null),
            );
            return connection;
          }),
        ),
        Effect.onError(() =>
          // A published account survives a selection failure or late cancellation.
          Effect.when(
            Effect.andThen(accountCredentials.remove(provider, id), forget(id)),
            Effect.map(
              accounts.list(provider),
              (listed) => !listed.some((account) => account.id === id),
            ),
          ).pipe(
            // Cleanup only: the login's own failure stands, so this one is logged by tag.
            Effect.catchTags({
              OAuthAccountStoreFailed: () => cleanupFailed({ error: "OAuthAccountStoreFailed" }),
              SubscriptionOAuthError: ({ code }) =>
                cleanupFailed({ error: "SubscriptionOAuthError", code }),
              OAuthAccountIdRejected: () => cleanupFailed({ error: "OAuthAccountIdRejected" }),
            }),
          ),
        ),
      ),
    );
    const login: LoginAttempt<AccountLoginFailure> = {
      provider: attempt.provider,
      authorizationUrl: attempt.authorizationUrl,
      completed: Fiber.join(completion),
      cancel: Effect.andThen(Ref.set(cancelled, true), attempt.cancel),
    };
    return login;
  });

  const disconnect = Effect.gen(function* () {
    const { id, legacyAllowed } = yield* selection;
    yield* Option.match(Option.fromNullishOr(id), {
      onSome: (selected) =>
        Effect.andThen(
          accounts.remove(provider, selected, accountCredentials, legacy),
          forget(selected),
        ),
      onNone: () =>
        legacyAllowed
          ? accounts.whileRemoving(
              provider,
              legacyKey,
              Effect.flatMap(clientFor(null), (client) => client.disconnect).pipe(
                Effect.tap(() => forget(legacyKey)),
              ),
            )
          : Effect.fail(SubscriptionOAuthError.fromCode("not_connected")),
    });
    return yield* Option.match(Option.fromNullishOr((yield* selection).id), {
      onSome: (next) => Effect.flatMap(clientFor(next), (client) => client.status),
      onNone: () => Effect.succeed(signedOut),
    });
  });

  // A run calls this once at adapter creation. Later global selection changes cannot move it.
  const forRun: Effect.Effect<
    SubscriptionOAuthClient,
    SubscriptionOAuthError | OAuthAccountRejected,
    Scope.Scope
  > = Effect.gen(function* () {
    const { id, legacyAllowed } = yield* selection;
    yield* Effect.when(
      Effect.fail(SubscriptionOAuthError.fromCode("not_connected")),
      Effect.succeed(id === null && !legacyAllowed),
    );
    yield* accounts.acquireRun(provider, id ?? legacyKey);
    return yield* clientFor(id);
  });

  /**
   * The named account's client, held for the run like `forRun`'s. A removed account no longer
   * runs anything, so its runs go to the selected account.
   */
  const forAccount = (id: string) =>
    Effect.flatMap(selection, ({ configured }) =>
      configured.some((account) => account.id === id)
        ? Effect.andThen(accounts.acquireRun(provider, id), clientFor(id))
        : forRun,
    );

  return {
    modelListKey: () => {
      const { id, legacyAllowed } = selectionOf(accounts.committed(provider));
      return id ?? (legacyAllowed ? legacyKey : "__none__");
    },
    /** The selected account's client, held for the run until its scope closes. */
    forRun,
    forAccount,
    /**
     * A stored account's own client, selected or not. It is the one its runs use, so a usage
     * lookup refreshes the account's token under the same lock as its model requests.
     */
    account: (id: string) => clientFor(id),
    client: {
      status: Effect.flatMap(selection, ({ id, legacyAllowed }) =>
        id !== null || legacyAllowed
          ? Effect.flatMap(current, (client) => client.status)
          : Effect.succeed(signedOut),
      ),
      modelList: Effect.flatMap(current, (client) => client.modelList),
      startLogin,
      disconnect,
    },
  };
});

type AccountBoundSubscriptionClients = Effect.Success<
  ReturnType<typeof createAccountBoundSubscriptionClients>
>;

/**
 * Both providers' account-bound clients, built once per app so the provider registry and the
 * subscription usage lookup share each account's client and its refresh lock.
 */
export class SubscriptionAccountClients extends Context.Service<
  SubscriptionAccountClients,
  Readonly<Record<OAuthProvider, AccountBoundSubscriptionClients>>
>()("memory-agent/oauth/account-bound/SubscriptionAccountClients") {
  static readonly layer = Layer.effect(
    SubscriptionAccountClients,
    Effect.gen(function* () {
      const accounts = yield* OAuthAccounts;
      return SubscriptionAccountClients.of({
        openai: yield* createAccountBoundSubscriptionClients({ accounts, provider: "openai" }),
        anthropic: yield* createAccountBoundSubscriptionClients({
          accounts,
          provider: "anthropic",
        }),
      });
    }),
  );
}
