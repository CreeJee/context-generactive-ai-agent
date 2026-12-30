import {
  Context,
  Data,
  DateTime,
  Effect,
  HashMap,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  SynchronizedRef,
} from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { isTruthy } from "../truthy.ts";
import { SubscriptionAccountProvider } from "../providers/contracts.ts";
import type { OAuthAccount } from "./contracts.ts";
import type { OAuthProvider } from "./protocol.ts";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";
import {
  OAuthKeychain,
  StoredCredentialSchema,
  type CredentialStore,
  type SubscriptionOAuthError,
  type OAuthAccountIdRejected,
  type StoredCredential,
} from "./subscription-oauth.ts";

export { OAuthAccount } from "./contracts.ts";

type AccountCredentialFailure = SubscriptionOAuthError | OAuthAccountIdRejected;

export interface AccountCredentialStore {
  readonly read: (
    provider: OAuthProvider,
    id: string,
  ) => Effect.Effect<StoredCredential | null, AccountCredentialFailure>;
  readonly write: (
    provider: OAuthProvider,
    id: string,
    credential: StoredCredential,
  ) => Effect.Effect<void, AccountCredentialFailure>;
  readonly remove: (
    provider: OAuthProvider,
    id: string,
  ) => Effect.Effect<void, AccountCredentialFailure>;
}

/** A distinct OS keychain account per local account; never place credentials in SQLite. */
export function createAccountCredentialStore(
  open: (id: string) => Effect.Effect<CredentialStore, OAuthAccountIdRejected>,
): AccountCredentialStore {
  return {
    read: (provider, id) => Effect.flatMap(open(id), (store) => store.read(provider)),
    write: (provider, id, credential) =>
      Effect.flatMap(open(id), (store) => store.write(provider, credential)),
    remove: (provider, id) => Effect.flatMap(open(id), (store) => store.remove(provider)),
  };
}

/** An account change the store refused; the reason is the stable code callers branch on. */
export class OAuthAccountRejected extends Schema.TaggedError<
  OAuthAccountRejected,
  { readonly brand: unique symbol }
>()("OAuthAccountRejected", {
  reason: Schema.Literals([
    "invalid_oauth_account",
    "oauth_account_missing_credential",
    "oauth_account_not_found",
    "oauth_account_removing",
    "oauth_account_in_use",
    "oauth_account_conflicting_credential",
    "oauth_account_copy_unverified",
  ]),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** The account table or a keychain slot could not be read or written. */
export class OAuthAccountStoreFailed extends Schema.TaggedError<
  OAuthAccountStoreFailed,
  { readonly brand: unique symbol }
>()("OAuthAccountStoreFailed", {
  operation: Schema.Literals(["database", "keychain"]),
  cause: Schema.Defect(),
}) {}

const rejected = (reason: OAuthAccountRejected["reason"]) => OAuthAccountRejected.make({ reason });
const keychain = <A>(operation: Effect.Effect<A, AccountCredentialFailure>) =>
  Effect.mapError(operation, (cause) =>
    OAuthAccountStoreFailed.make({ operation: "keychain", cause }),
  );
const databaseFailed = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(OAuthAccountStoreFailed.make({ operation: "database", cause }));

const accountIdPattern =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|legacy-(?:openai|anthropic))$/;

const decodeAccounts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      provider: SubscriptionAccountProvider,
      label: Schema.String,
      selected: Schema.BooleanFromBit,
      createdAt: Schema.Finite,
    }),
  ),
);
const decodeProviders = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ provider: SubscriptionAccountProvider })),
);
const encodeStoredCredential = Schema.encodeEffect(Schema.fromJsonString(StoredCredentialSchema));
/** Compares vault contents by their stored form; a credential that will not encode is a vault fault. */
const encodeCredential = (credential: StoredCredential) =>
  Effect.mapError(encodeStoredCredential(credential), (cause) =>
    OAuthAccountStoreFailed.make({ operation: "keychain", cause }),
  );

/** Committed account metadata, read by synchronous SDK admission. */
interface ProfileSnapshot {
  readonly accounts: ReadonlyArray<OAuthAccount>;
  readonly legacyRemoved: ReadonlyArray<OAuthProvider>;
}

/** One provider's part of a snapshot. */
const providerSnapshot = (snapshot: ProfileSnapshot, provider: OAuthProvider) => ({
  accounts: snapshot.accounts.filter((account) => account.provider === provider),
  legacyRemoved: snapshot.legacyRemoved.includes(provider),
});

// Local server process only: no token or account label is retained. SQLite remains the source
// for persisted accounts; this transient guard protects vault removal during a live model run.
type ProfileRunState = Data.TaggedEnum<{
  active: { readonly count: number };
  removing: {};
}>;
const ProfileRunState = Data.taggedEnum<ProfileRunState>();
/** Labels of accounts imported from the earlier single-account login, keyed by provider. */
const legacyLabels: Readonly<Record<OAuthProvider, MessageDescriptor>> = {
  openai: msg({
    message: "ChatGPT (이전 계정)",
    comment: "Name of an account carried over from the earlier single-account login",
  }),
  anthropic: msg({
    message: "Claude (이전 계정)",
    comment: "Name of an account carried over from the earlier single-account login",
  }),
};

const runKey = (provider: OAuthProvider, id: string) => `${provider}:${id}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const vault = yield* OAuthKeychain;
  const keychainAccounts = createAccountCredentialStore(vault.accountStore);
  type DatabaseFailure = SqlError.SqlError | Schema.SchemaError;

  const load = Effect.gen(function* () {
    const accounts = yield* decodeAccounts(
      yield* sql`SELECT id, provider, label, selected, created_at AS "createdAt" FROM accounts
        ORDER BY provider, created_at, id`,
    );
    const removed = yield* decodeProviders(
      yield* sql`SELECT provider FROM oauth_legacy_removed ORDER BY provider`,
    );
    const snapshot: ProfileSnapshot = {
      accounts,
      legacyRemoved: removed.map((row) => row.provider),
    };
    return snapshot;
  });
  const committed = yield* Ref.make(
    yield* Effect.catchTags(load, {
      SqlError: databaseFailed,
      SchemaError: databaseFailed,
    }),
  );
  /** Writes and the snapshot they publish commit together. */
  const commit = <A>(body: Effect.Effect<A, DatabaseFailure | OAuthAccountRejected>) =>
    body.pipe(
      Effect.tap(() => Effect.flatMap(load, (next) => Ref.set(committed, next))),
      sql.withTransaction,
      Effect.catchTags({ SqlError: databaseFailed, SchemaError: databaseFailed }),
    );
  const read = Effect.catchTags(load, { SqlError: databaseFailed, SchemaError: databaseFailed });

  const list = (provider?: OAuthProvider) =>
    Effect.map(read, (snapshot) =>
      provider === undefined
        ? [...snapshot.accounts]
        : snapshot.accounts.filter((account) => account.provider === provider),
    );
  const find = (provider: OAuthProvider, id: string) =>
    Effect.map(list(provider), (accounts) => accounts.find((account) => account.id === id));

  const runs = yield* SynchronizedRef.make(HashMap.empty<string, ProfileRunState>());
  const runState = (provider: OAuthProvider, id: string) =>
    Effect.map(SynchronizedRef.get(runs), (states) =>
      Option.getOrUndefined(HashMap.get(states, runKey(provider, id))),
    );
  const inUse = (provider: OAuthProvider, id: string) =>
    Effect.map(runState(provider, id), ProfileRunState.$is("active"));
  const removing = (provider: OAuthProvider, id: string) =>
    Effect.map(runState(provider, id), ProfileRunState.$is("removing"));

  /** Admission at run creation; the run holds the account until its scope closes. */
  const acquireRun = (
    provider: OAuthProvider,
    id: string,
  ): Effect.Effect<void, OAuthAccountRejected, Scope.Scope> => {
    const name = runKey(provider, id);
    return Effect.acquireRelease(
      SynchronizedRef.modifyEffect(runs, (states) => {
        const current = Option.getOrUndefined(HashMap.get(states, name));
        const count = ProfileRunState.$is("active")(current) ? current.count : 0;
        return ProfileRunState.$is("removing")(current)
          ? Effect.fail(rejected("oauth_account_removing"))
          : Effect.succeed([
              undefined,
              HashMap.set(states, name, ProfileRunState.active({ count: count + 1 })),
            ] as const);
      }),
      () =>
        SynchronizedRef.update(runs, (states) =>
          states.pipe(
            HashMap.get(name),
            Option.filter(ProfileRunState.$is("active")),
            Option.match({
              onNone: () => states,
              onSome: (active) =>
                active.count <= 1
                  ? HashMap.remove(states, name)
                  : HashMap.set(states, name, ProfileRunState.active({ count: active.count - 1 })),
            }),
          ),
        ),
    );
  };

  /** Holds the removal gate for `use`; a live run or another removal of the provider refuses it. */
  const whileRemoving = <A, E, R>(
    provider: OAuthProvider,
    id: string,
    use: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      SynchronizedRef.modifyEffect(runs, (states) => {
        const state: ProfileRunState = ProfileRunState.removing();
        return Effect.gen(function* () {
          yield* Effect.when(
            Effect.fail(rejected("oauth_account_in_use")),
            states.pipe(
              HashMap.get(runKey(provider, id)),
              Option.getOrUndefined,
              ProfileRunState.$is("active"),
              Effect.succeed,
            ),
          );
          yield* Effect.when(
            Effect.fail(rejected("oauth_account_removing")),
            Effect.succeed(
              HashMap.some(
                states,
                (gate, entry) =>
                  entry.startsWith(`${provider}:`) && ProfileRunState.$is("removing")(gate),
              ),
            ),
          );
          return [state, HashMap.set(states, runKey(provider, id), state)] as const;
        });
      }),
      () => use,
      // Removes only this gate by identity; run states compare equal by structure.
      (state) =>
        SynchronizedRef.update(runs, (states) =>
          Option.exists(HashMap.get(states, runKey(provider, id)), (gate) => gate === state)
            ? HashMap.remove(states, runKey(provider, id))
            : states,
        ),
    );

  /** Publish an already-authenticated per-account vault slot; leave the current selection untouched. */
  const publish = Effect.fn("OAuthAccounts.publish")(function* (
    provider: OAuthProvider,
    id: string,
    label: string,
    accounts: AccountCredentialStore = keychainAccounts,
  ) {
    if (
      !accountIdPattern.test(id) ||
      id.startsWith("legacy-") ||
      !isTruthy(label.trim()) ||
      label.length > 80
    )
      return yield* rejected("invalid_oauth_account");
    yield* keychain(accounts.read(provider, id)).pipe(
      Effect.filterOrFail(isTruthy, () => rejected("oauth_account_missing_credential")),
    );
    const createdAt = DateTime.toEpochMillis(yield* DateTime.now);
    yield* commit(
      sql`INSERT INTO accounts(id, provider, label, selected, created_at)
        VALUES (${id}, ${provider}, ${label.trim()}, 0, ${createdAt})`,
    );
    return (yield* find(provider, id))!;
  });

  /** Selection is provider-scoped and committed atomically; vault contents are never copied. */
  const select = Effect.fn("OAuthAccounts.select")(function* (
    provider: OAuthProvider,
    id: string,
    accounts: AccountCredentialStore = keychainAccounts,
  ) {
    const target = yield* find(provider, id).pipe(
      Effect.filterOrFail(isTruthy, () => rejected("oauth_account_not_found")),
    );
    const refuseRemoving = Effect.when(
      Effect.fail(rejected("oauth_account_removing")),
      removing(provider, id),
    );
    yield* refuseRemoving;
    yield* keychain(accounts.read(provider, id)).pipe(
      Effect.filterOrFail(isTruthy, () => rejected("oauth_account_missing_credential")),
    );
    yield* commit(
      Effect.gen(function* () {
        yield* refuseRemoving;
        yield* sql`SELECT id FROM accounts
          WHERE id = ${id} AND provider = ${provider}`.pipe(
          Effect.filterOrFail(
            (found) => found.length > 0,
            () => rejected("oauth_account_not_found"),
          ),
        );
        yield* sql`UPDATE accounts SET selected = 0
          WHERE provider = ${provider} AND selected = 1`;
        yield* sql`UPDATE accounts SET selected = 1 WHERE provider = ${provider} AND id = ${id}`;
      }),
    );
    const selected: OAuthAccount = { ...target, selected: true };
    return selected;
  });

  const rename = Effect.fn("OAuthAccounts.rename")(function* (
    provider: OAuthProvider,
    id: string,
    label: string,
  ) {
    if (!isTruthy(label.trim()) || label.length > 80)
      return yield* rejected("invalid_oauth_account");
    yield* commit(
      sql`UPDATE accounts SET label = ${label.trim()}
        WHERE id = ${id} AND provider = ${provider} RETURNING id`.pipe(
        Effect.filterOrFail(
          (updated) => updated.length === 1,
          () => rejected("oauth_account_not_found"),
        ),
      ),
    );
    return (yield* find(provider, id))!;
  });

  const remove = Effect.fn("OAuthAccounts.remove")(function* (
    provider: OAuthProvider,
    id: string,
    accounts: AccountCredentialStore = keychainAccounts,
    legacy: CredentialStore = vault.store,
  ) {
    const account = yield* find(provider, id).pipe(
      Effect.filterOrFail(isTruthy, () => rejected("oauth_account_not_found")),
    );
    return yield* whileRemoving(
      provider,
      id,
      Effect.gen(function* () {
        // A removed selection moves to the first other account whose credential is still there.
        const fallback = Option.flatten(
          yield* Effect.when(
            Effect.flatMap(list(provider), (listed) =>
              Effect.findFirst(
                listed.filter((item) => item.id !== id),
                (candidate) =>
                  Effect.map(keychain(accounts.read(provider, candidate.id)), isTruthy),
              ),
            ),
            Effect.succeed(account.selected),
          ),
        );
        yield* Effect.when(
          Effect.gen(function* () {
            // Persist explicit removal before touching either vault slot: auth polling must not
            // re-import the legacy credential if a keychain operation fails mid-removal.
            const removedAt = DateTime.toEpochMillis(yield* DateTime.now);
            yield* commit(
              sql`INSERT OR IGNORE INTO oauth_legacy_removed(provider, removed_at)
                VALUES (${provider}, ${removedAt})`,
            );
            yield* keychain(legacy.remove(provider));
          }),
          Effect.succeed(id === `legacy-${provider}`),
        );
        yield* keychain(accounts.remove(provider, id));
        yield* commit(
          Effect.gen(function* () {
            yield* sql`DELETE FROM accounts WHERE id = ${id} AND provider = ${provider}`;
            yield* Option.match(fallback, {
              onNone: () => Effect.void,
              onSome: (next) => sql`UPDATE accounts SET selected = 1
                WHERE id = ${next.id} AND provider = ${provider}`,
            });
          }),
        );
        return yield* list(provider);
      }),
    );
  });

  /** Copy first, verify the new slot, then publish secret-free metadata. Never delete the legacy slot. */
  const importLegacy = Effect.fn("OAuthAccounts.importLegacy")(function* (
    provider: OAuthProvider,
    accounts: AccountCredentialStore = keychainAccounts,
    legacy: CredentialStore = vault.store,
  ) {
    const id = `legacy-${provider}`;
    if ((yield* read).legacyRemoved.includes(provider)) return null;
    const existing = yield* find(provider, id);
    const stored = yield* keychain(accounts.read(provider, id));
    if (isTruthy(existing) && isTruthy(stored)) return existing;
    const credential = yield* keychain(legacy.read(provider));
    if (!isTruthy(credential)) {
      if (isTruthy(existing)) return yield* rejected("oauth_account_missing_credential");
      return null;
    }
    const expected = yield* encodeCredential(credential);
    if (isTruthy(stored) && (yield* encodeCredential(stored)) !== expected)
      return yield* rejected("oauth_account_conflicting_credential");
    yield* Effect.when(
      keychain(accounts.write(provider, id, credential)),
      Effect.succeed(!isTruthy(stored)),
    );
    const verified = yield* keychain(accounts.read(provider, id));
    if (!isTruthy(verified) || (yield* encodeCredential(verified)) !== expected)
      return yield* rejected("oauth_account_copy_unverified");
    const createdAt = DateTime.toEpochMillis(yield* DateTime.now);
    // No asynchronous work in this transaction. A second importer may win; the legacy slot survives either way.
    yield* commit(
      sql`INSERT OR IGNORE INTO accounts(id, provider, label, selected, created_at)
        SELECT ${id}, ${provider}, ${i18n._(legacyLabels[provider])},
          NOT EXISTS (SELECT 1 FROM accounts WHERE provider = ${provider} AND selected = 1),
          ${createdAt}`,
    );
    return (yield* find(provider, id)) ?? null;
  });

  return {
    list,
    publish,
    select,
    rename,
    remove,
    importLegacy,
    /** SDK boundary: the last committed accounts of a provider, without a database read. */
    committed: (provider: OAuthProvider) => providerSnapshot(Ref.getUnsafe(committed), provider),
    /** The last committed accounts of a provider, without a database read. */
    snapshot: (provider: OAuthProvider) =>
      Effect.map(Ref.get(committed), (snapshot) => providerSnapshot(snapshot, provider)),
    acquireRun,
    inUse,
    removing,
    whileRemoving,
  };
});

/** Subscription account accounts: SQLite metadata, OS keychain slots and live-run guards. */
export class OAuthAccounts extends Context.Service<OAuthAccounts, Effect.Success<typeof make>>()(
  "memory-agent/oauth/accounts/OAuthAccounts",
) {
  static readonly layer = Layer.effect(OAuthAccounts, make);
}
