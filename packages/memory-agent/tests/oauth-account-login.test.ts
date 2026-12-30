import { testHttpClient } from "./support/http.ts";
import { it } from "@effect/vitest";
import { waitUntil } from "./support/wait-until.ts";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  MutableHashMap,
  MutableRef,
  Option,
  References,
} from "effect";
import type { Digest, SecureRandom } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import { describe, expect, vi } from "vite-plus/test";
import { Database } from "../src/db/database.ts";
import { AccountLoginState, createOAuthAccountLoginManager } from "../src/oauth/account-login.ts";
import {
  createAccountCredentialStore,
  OAuthAccounts,
  type OAuthAccountStoreFailed,
} from "../src/oauth/accounts.ts";
import { providerProtocols, type OAuthProvider } from "../src/oauth/protocol.ts";
import {
  createSubscriptionOAuthClient,
  SubscriptionOAuthError,
  type CallbackLoginAttempt,
  type CallbackLoginRefused,
  type CredentialStore,
  type OAuthConnectionStatus,
  type StoredCredential,
} from "../src/oauth/subscription-oauth.ts";
import { withOAuthTestPlatform } from "./support/platform.ts";

const credential = (suffix: string): StoredCredential => ({
  accessToken: `access-${suffix}`,
  refreshToken: `refresh-${suffix}`,
  expiresAt: 1000,
});
const fixture = Effect.fn("oauthLoginTest.fixture")(function* () {
  const accounts = Context.get(
    yield* Layer.build(OAuthAccounts.layer.pipe(Layer.provide(Database.layer(":memory:")))),
    OAuthAccounts,
  );
  const slots = MutableHashMap.empty<string, StoredCredential>();
  /** The keychain slot of one account. */
  const slot = (id: string): CredentialStore => ({
    read: (provider) =>
      Effect.sync(() => Option.getOrNull(MutableHashMap.get(slots, `${provider}:${id}`))),
    write: (provider, value) =>
      Effect.sync(() => {
        MutableHashMap.set(slots, `${provider}:${id}`, value);
      }),
    remove: (provider) =>
      Effect.sync(() => {
        MutableHashMap.remove(slots, `${provider}:${id}`);
      }),
  });
  const accountCredentials = createAccountCredentialStore((id) => Effect.succeed(slot(id)));
  const legacy = MutableHashMap.empty<OAuthProvider, StoredCredential>();
  const legacyStore: CredentialStore = {
    read: (provider) => Effect.sync(() => Option.getOrNull(MutableHashMap.get(legacy, provider))),
    write: (provider, value) =>
      Effect.sync(() => {
        MutableHashMap.set(legacy, provider, value);
      }),
    remove: (provider) =>
      Effect.sync(() => {
        MutableHashMap.remove(legacy, provider);
      }),
  };
  const attempts = MutableHashMap.empty<
    OAuthProvider,
    { id: string; succeed: Effect.Effect<void>; fail: Effect.Effect<void> }
  >();
  const start = Effect.fnUntraced(function* (provider: OAuthProvider, id: string) {
    const done = yield* Deferred.make<OAuthConnectionStatus, SubscriptionOAuthError>();
    const succeed = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Deferred.succeed(done, { provider, connected: true, expiresAt: now + 60000 }),
    ).pipe(Effect.asVoid);
    const fail = Effect.asVoid(Deferred.fail(done, SubscriptionOAuthError.fromCode("cancelled")));
    MutableHashMap.set(attempts, provider, { id, succeed, fail });
    const attempt: CallbackLoginAttempt = {
      provider,
      authorizationUrl: `https://login.example/${provider}`,
      completed: Deferred.await(done),
      cancel: fail,
      receiveCallback: () => Effect.die("unexpected pasted callback"),
    };
    return attempt;
  });
  return {
    accounts,
    accountCredentials,
    slot,
    slots,
    legacy,
    legacyStore,
    attempts,
    manager: yield* createOAuthAccountLoginManager({
      accounts,
      accountCredentials,
      startLogin: start,
    }),
  };
});

/** Labels the engine gives accounts imported from the earlier single-account login. */
const legacyLabels = {
  openai: "ChatGPT (이전 계정)",
  anthropic: "Claude (이전 계정)",
} satisfies Record<OAuthProvider, string>;

/** The authorization URL of a login waiting for the browser. */
const authorizationUrl = (login: AccountLoginState) =>
  AccountLoginState.$is("pending")(login) ? login.authorizationUrl : undefined;

describe("multi-account OAuth login manager", () => {
  it.live.each(["openai", "anthropic"] as const)(
    "%s production callback admits one exchange and publishes one selected account",
    (provider) =>
      Effect.gen(function* () {
        const { accounts, accountCredentials, slot, slots } = yield* fixture();
        const platform = yield* Effect.context<
          SecureRandom.SecureRandom | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner
        >();
        const gate = yield* Deferred.make<void>();
        const exchanging = yield* Deferred.make<void>();
        const runNative = Effect.runPromiseWith(yield* Effect.context());
        const writes = MutableRef.make(0);
        const tokenFetch = vi.fn<typeof fetch>(() =>
          runNative(
            Effect.gen(function* () {
              yield* Deferred.succeed(exchanging, undefined);
              yield* Deferred.await(gate);
              return Response.json({
                access_token: "access-new",
                refresh_token: "refresh-new",
                expires_in: 3600,
              });
            }),
          ),
        );
        const manager = yield* createOAuthAccountLoginManager({
          accounts,
          accountCredentials: accountCredentials,
          startLogin: (p, id) =>
            createSubscriptionOAuthClient({
              protocol: {
                ...providerProtocols[p],
                callbackPort: null,
                callbackRedirectHost: "127.0.0.1",
              },
              fetch: tokenFetch,
              store: {
                ...slot(id),
                write: (key, value) =>
                  Effect.suspend(() => {
                    MutableRef.increment(writes);
                    return slot(id).write(key, value);
                  }),
              },
            }).pipe(
              Effect.flatMap((client) => client.startLogin()),
              Effect.provideContext(platform),
            ),
        });
        yield* Effect.addFinalizer(() => Effect.ignore(manager.cancel(provider)));
        yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined));
        const pending = yield* manager.start(provider, "concurrent account");
        const authorize = new URL(authorizationUrl(pending.login)!);
        const callback = new URL(authorize.searchParams.get("redirect_uri")!);
        callback.searchParams.set("code", "first-code");
        callback.searchParams.set("state", authorize.searchParams.get("state")!);
        const initiated = yield* Effect.forkChild(
          (yield* testHttpClient()).get(callback.toString()),
          { startImmediately: true },
        );
        yield* Deferred.await(exchanging);
        yield* Effect.forEach(
          [
            ["first-code", authorize.searchParams.get("state")!],
            ["second-code", authorize.searchParams.get("state")!],
            ["second-code", "wrong-state"],
          ],
          Effect.fnUntraced(function* ([code, state]) {
            const duplicate = new URL(callback);
            duplicate.searchParams.set("code", code);
            duplicate.searchParams.set("state", state);
            const rejected = yield* (yield* testHttpClient()).get(duplicate.toString());
            expect(rejected.status).toBe(410);
            yield* rejected.text;
          }),
          { discard: true, concurrency: 1 },
        );
        expect(tokenFetch).toHaveBeenCalledTimes(1);
        expect(MutableRef.get(writes)).toBe(0);
        expect((yield* manager.accounts(provider)).accounts).toEqual([]);
        yield* Deferred.succeed(gate, undefined);
        const response = yield* Fiber.join(initiated);
        expect(response.status).toBe(200);
        yield* response.text;
        yield* manager.finished(provider);
        yield* waitUntil(
          Effect.map(manager.accounts(provider), (state) =>
            AccountLoginState.$is("completed")(state.login),
          ),
          "login completion",
          1000,
        );
        expect(MutableRef.get(writes)).toBe(1);
        expect(MutableHashMap.size(slots)).toBe(1);
        expect((yield* manager.accounts(provider)).accounts).toEqual([
          expect.objectContaining({ label: "concurrent account", selected: true }),
        ]);
        expect(tokenFetch).toHaveBeenCalledTimes(1);
      }).pipe(withOAuthTestPlatform),
  );
  it.live.each(["openai", "anthropic"] as const)(
    "%s adds two accounts without changing the legacy active slot",
    (provider) =>
      Effect.gen(function* () {
        const { accounts, accountCredentials, slots, legacy, legacyStore, attempts, manager } =
          yield* fixture();
        yield* legacyStore.write(provider, credential("original"));
        yield* accounts.importLegacy(provider, accountCredentials, legacyStore);
        yield* Effect.forEach(
          [1, 2],
          Effect.fnUntraced(function* (suffix) {
            const pending = yield* manager.start(provider, `계정 ${suffix}`);
            expect(AccountLoginState.$is("pending")(pending.login)).toBe(true);
            const attempt = Option.getOrUndefined(MutableHashMap.get(attempts, provider))!;
            yield* accountCredentials.write(
              provider,
              attempt.id,
              credential(`${provider}-${suffix}`),
            );
            yield* attempt.succeed;
            yield* waitUntil(
              Effect.map(manager.accounts(provider), (state) =>
                AccountLoginState.$is("completed")(state.login),
              ),
              "login completion",
              1000,
            );
          }),
          { discard: true, concurrency: 1 },
        );
        expect(
          (yield* manager.accounts(provider)).accounts.map((account) => account.label).toSorted(),
        ).toEqual([legacyLabels[provider], "계정 1", "계정 2"].toSorted());
        expect(
          (yield* manager.accounts(provider)).accounts.filter((p) => p.selected).map((p) => p.id),
        ).toEqual([`legacy-${provider}`]);
        expect(Option.getOrUndefined(MutableHashMap.get(legacy, provider))).toEqual(
          credential("original"),
        );
        expect(MutableHashMap.size(slots)).toBe(3);
      }).pipe(withOAuthTestPlatform),
  );

  it.live("cancel discards only the pending slot, retains other accounts and leaves no error", () =>
    Effect.gen(function* () {
      const { accounts, accountCredentials, legacyStore, attempts, manager } = yield* fixture();
      yield* legacyStore.write("openai", credential("original"));
      yield* accounts.importLegacy("openai", accountCredentials, legacyStore);
      yield* manager.start("openai", "new account");
      const attempt = Option.getOrUndefined(MutableHashMap.get(attempts, "openai"))!;
      yield* accountCredentials.write("openai", attempt.id, credential("new"));
      expect((yield* Effect.flip(manager.start("openai", "overlap"))).message).toContain(
        "oauth_login_in_progress",
      );
      yield* manager.cancel("openai");
      expect(yield* accountCredentials.read("openai", attempt.id)).toBeNull();
      const after = yield* manager.accounts("openai");
      expect(after.accounts.map((p) => p.id)).toEqual(["legacy-openai"]);
      expect(after.login).toEqual(AccountLoginState.idle());
      expect(yield* legacyStore.read("openai")).toEqual(credential("original"));
    }).pipe(withOAuthTestPlatform),
  );
});

type LoginManager = Effect.Success<ReturnType<typeof createOAuthAccountLoginManager>>;
/** A manager whose logins run the production callback listener; `tokenFetch` is the provider. */
const listenerLogins = Effect.fn("oauthLoginTest.listenerLogins")(function* (
  tokenFetch: typeof fetch,
) {
  const { accounts, accountCredentials, slot, slots } = yield* fixture();
  const platform = yield* Effect.context<
    SecureRandom.SecureRandom | Digest.Digest | ChildProcessSpawner.ChildProcessSpawner
  >();
  const manager: LoginManager = yield* createOAuthAccountLoginManager({
    accounts,
    accountCredentials,
    startLogin: (provider, id) =>
      createSubscriptionOAuthClient({
        protocol: {
          ...providerProtocols[provider],
          callbackPort: null,
          callbackRedirectHost: "127.0.0.1",
        },
        fetch: tokenFetch,
        store: slot(id),
      }).pipe(
        Effect.flatMap((client) => client.startLogin()),
        Effect.provideContext(platform),
      ),
  });
  return { manager, slots };
});
const issuedTokens = () =>
  vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json({
        access_token: "access-secret",
        refresh_token: "refresh-secret",
        expires_in: 3600,
      }),
    ),
  );
/** Where the browser ends after signing in: the login's redirect address with `parameters`. */
const redirectOf = (login: AccountLoginState) => {
  const authorize = new URL(authorizationUrl(login)!);
  const pasted = (parameters: Readonly<Record<string, string>>) => {
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    Object.entries(parameters).forEach(([key, value]) => callback.searchParams.set(key, value));
    return callback.toString();
  };
  return { state: authorize.searchParams.get("state")!, pasted };
};
/** Every log line of `program` and the fibers it starts, at every level, as JSON text. */
const loggedBy = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines = MutableRef.make<ReadonlyArray<string>>([]);
    const capture = Logger.make((options) => {
      MutableRef.update(lines, (logged) => [...logged, Logger.formatJson.log(options)]);
    });
    const loggers = yield* Layer.build(Logger.layer([capture]));
    const value = yield* program.pipe(
      Effect.provideContext(loggers),
      Effect.provideService(References.MinimumLogLevel, "Trace"),
    );
    return { value, logged: MutableRef.get(lines).join("\n") };
  });
/** Why a pasted URL was refused; a URL that was taken fails the test. */
const refusalOf = <A, R>(
  pasted: Effect.Effect<A, CallbackLoginRefused | OAuthAccountStoreFailed, R>,
) =>
  pasted.pipe(
    Effect.flatMap(() => Effect.die("the pasted URL was taken")),
    Effect.catchTag("CallbackLoginRefused", (refused) => Effect.succeed(refused.reason)),
  );
const loginOf = (manager: LoginManager, provider: OAuthProvider) =>
  Effect.map(manager.accounts(provider), (accounts) => accounts.login._tag);

describe("finishing a login with a pasted callback URL", () => {
  it.live.each(["openai", "anthropic"] as const)(
    "%s exchanges the pasted code once, publishes the selected account and stops the listener",
    (provider) =>
      Effect.gen(function* () {
        const tokenFetch = issuedTokens();
        const { manager, slots } = yield* listenerLogins(tokenFetch);
        yield* Effect.addFinalizer(() => Effect.ignore(manager.cancel(provider)));
        const { value: checked, logged } = yield* loggedBy(
          Effect.gen(function* () {
            const pending = yield* manager.start(provider, "phone login");
            const { state, pasted } = redirectOf(pending.login);
            const callbackUrl = pasted({ code: "pasted-code-secret", state });
            // The engine publishes `auth` once this is done; it starts waiting when `add` answers.
            const announced = yield* Effect.forkChild(manager.finished(provider), {
              startImmediately: true,
            });
            const accounts = yield* manager.receiveCallback(provider, callbackUrl);
            yield* Fiber.join(announced);
            // The listener closed with the login, so the same code cannot reach it again.
            const replay = yield* Effect.exit(
              Effect.flatMap(testHttpClient(), (client) => client.get(callbackUrl)),
            );
            const again = yield* refusalOf(manager.receiveCallback(provider, callbackUrl));
            return { accounts, replay, again, state };
          }),
        );
        expect(checked.accounts.login._tag).toBe("completed");
        expect(checked.accounts.accounts).toEqual([
          expect.objectContaining({ label: "phone login", selected: true }),
        ]);
        expect(MutableHashMap.size(slots)).toBe(1);
        expect(tokenFetch).toHaveBeenCalledTimes(1);
        expect(checked.replay._tag).toBe("Failure");
        expect(checked.again._tag).toBe("AlreadyCompleted");
        [checked.state, "pasted-code-secret", "access-secret", "refresh-secret"].forEach((secret) =>
          expect(logged).not.toContain(secret),
        );
      }).pipe(withOAuthTestPlatform),
  );

  it.live("refuses a malformed or foreign URL and keeps the login waiting for the right one", () =>
    Effect.gen(function* () {
      const tokenFetch = issuedTokens();
      const { manager } = yield* listenerLogins(tokenFetch);
      yield* Effect.addFinalizer(() => Effect.ignore(manager.cancel("openai")));
      const pending = yield* manager.start("openai", "phone login");
      const { state, pasted } = redirectOf(pending.login);
      const wrongPort = new URL(pasted({ code: "pasted-code-secret", state }));
      wrongPort.port = String(Number(wrongPort.port) + 1);
      const refusals = yield* Effect.forEach(
        [
          "not a url",
          wrongPort.toString(),
          pasted({ state }),
          pasted({ code: "pasted-code-secret" }),
          pasted({ code: "pasted-code-secret", state: "another-login-state" }),
        ],
        (callbackUrl) => refusalOf(manager.receiveCallback("openai", callbackUrl)),
        { concurrency: 1 },
      );
      expect(refusals.map((reason) => reason._tag)).toEqual([
        "InvalidUrl",
        "InvalidUrl",
        "InvalidUrl",
        "StateMismatch",
        "StateMismatch",
      ]);
      expect(yield* loginOf(manager, "openai")).toBe("pending");
      expect(tokenFetch).not.toHaveBeenCalled();
      const accounts = yield* manager.receiveCallback(
        "openai",
        pasted({ code: "pasted-code-secret", state }),
      );
      expect(accounts.login._tag).toBe("completed");
      expect(tokenFetch).toHaveBeenCalledTimes(1);
    }).pipe(withOAuthTestPlatform),
  );

  it.live("ends the login as denied when the pasted URL carries the provider's error", () =>
    Effect.gen(function* () {
      const tokenFetch = issuedTokens();
      const { manager, slots } = yield* listenerLogins(tokenFetch);
      const pending = yield* manager.start("openai", "phone login");
      const { state, pasted } = redirectOf(pending.login);
      const { value: refused, logged } = yield* manager
        .receiveCallback(
          "openai",
          pasted({ error: "access_denied", error_description: "description-secret", state }),
        )
        .pipe(refusalOf, loggedBy);
      expect(refused).toEqual({ _tag: "ProviderDenied", providerCode: "access_denied" });
      yield* manager.finished("openai");
      expect(yield* manager.accounts("openai")).toEqual({
        accounts: [],
        login: AccountLoginState.error({ error: "login_failed" }),
      });
      expect(MutableHashMap.size(slots)).toBe(0);
      expect(tokenFetch).not.toHaveBeenCalled();
      expect(logged).not.toContain("description-secret");
    }).pipe(withOAuthTestPlatform),
  );

  it.live("ends the login as failed when the provider refuses the pasted code", () =>
    Effect.gen(function* () {
      const tokenFetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(Response.json({ error: "invalid_grant" }, { status: 400 })),
      );
      const { manager, slots } = yield* listenerLogins(tokenFetch);
      const pending = yield* manager.start("anthropic", "phone login");
      const { state, pasted } = redirectOf(pending.login);
      const refused = yield* refusalOf(
        manager.receiveCallback("anthropic", pasted({ code: "expired-code", state })),
      );
      expect(refused._tag).toBe("LoginFailed");
      yield* manager.finished("anthropic");
      expect(yield* loginOf(manager, "anthropic")).toBe("error");
      expect(MutableHashMap.size(slots)).toBe(0);
      expect(tokenFetch).toHaveBeenCalledTimes(1);
    }).pipe(withOAuthTestPlatform),
  );

  it.live("answers that a login the listener already finished is done", () =>
    Effect.gen(function* () {
      const tokenFetch = issuedTokens();
      const { manager } = yield* listenerLogins(tokenFetch);
      const pending = yield* manager.start("openai", "desk login");
      const { state, pasted } = redirectOf(pending.login);
      const callbackUrl = pasted({ code: "listener-code", state });
      const response = yield* Effect.flatMap(testHttpClient(), (client) => client.get(callbackUrl));
      expect(response.status).toBe(200);
      yield* response.text;
      yield* manager.finished("openai");
      expect((yield* refusalOf(manager.receiveCallback("openai", callbackUrl)))._tag).toBe(
        "AlreadyCompleted",
      );
      expect(tokenFetch).toHaveBeenCalledTimes(1);
      expect((yield* manager.accounts("openai")).accounts).toHaveLength(1);
    }).pipe(withOAuthTestPlatform),
  );

  it.live("refuses a URL when no login waits for one", () =>
    Effect.gen(function* () {
      const tokenFetch = issuedTokens();
      const { manager } = yield* listenerLogins(tokenFetch);
      const neverStarted = yield* refusalOf(
        manager.receiveCallback("openai", "http://127.0.0.1:1455/auth/callback?code=a&state=b"),
      );
      const pending = yield* manager.start("openai", "phone login");
      const { state, pasted } = redirectOf(pending.login);
      yield* manager.cancel("openai");
      const cancelled = yield* refusalOf(
        manager.receiveCallback("openai", pasted({ code: "late-code", state })),
      );
      expect([neverStarted._tag, cancelled._tag]).toEqual(["NotPending", "NotPending"]);
      expect(tokenFetch).not.toHaveBeenCalled();
    }).pipe(withOAuthTestPlatform),
  );
});
