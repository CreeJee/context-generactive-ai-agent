import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Match,
  MutableHashMap,
  Option,
  Path,
  Schema,
} from "effect";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { Database } from "../src/db/database.ts";
import {
  createAccountCredentialStore,
  OAuthAccounts,
  type OAuthAccountRejected,
  type OAuthAccountStoreFailed,
} from "../src/oauth/accounts.ts";
import type { OAuthProvider } from "../src/oauth/protocol.ts";
import {
  SubscriptionOAuthError,
  OAuthKeychain,
  type CredentialStore,
  type CredentialStoreStage,
  type StoredCredential,
} from "../src/oauth/subscription-oauth.ts";
import { withTestPlatform } from "./support/platform.ts";

/** The rejection code, or the keychain failure's code and stage when the vault failed. */
const failureText = (error: OAuthAccountRejected | OAuthAccountStoreFailed) =>
  Match.valueTags(error, {
    OAuthAccountRejected: (rejected) => rejected.reason,
    OAuthAccountStoreFailed: (failed) =>
      Schema.is(SubscriptionOAuthError)(failed.cause)
        ? `${failed.cause.code}:${failed.cause.credentialStage}`
        : String(failed.cause),
  });
const rejects = Effect.fn("oauthAccounts.rejects")(function* <A>(
  operation: Effect.Effect<A, OAuthAccountRejected | OAuthAccountStoreFailed>,
  message: string,
) {
  expect(failureText(yield* Effect.flip(operation))).toContain(message);
});
/** The vault refused the operation at `stage`. */
const unavailable = (stage: CredentialStoreStage) =>
  Effect.fail(
    SubscriptionOAuthError.fromCode("credential_store_unavailable", null, {
      provider: "openai",
      operation: "credential_store",
      credentialStage: stage,
    }),
  );
const serialize = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const providers: OAuthProvider[] = ["openai", "anthropic"];
const token = (value: string): StoredCredential => ({
  accessToken: `access-${value}`,
  refreshToken: `refresh-${value}`,
  expiresAt: 123,
});
/** An account store over a fresh database at `file`. */
const openAccounts = Effect.fn("oauthAccounts.open")(function* (file: string) {
  const services = yield* Layer.build(
    OAuthAccounts.layer.pipe(
      Layer.provide(Layer.merge(Database.layer(file), OAuthKeychain.memory)),
    ),
  );
  return Context.get(services, OAuthAccounts);
});
const fixture = Effect.fn("oauthAccounts.fixture")(function* () {
  const accounts = yield* openAccounts(":memory:");
  const legacySecrets = MutableHashMap.empty<OAuthProvider, StoredCredential>();
  const accountSecrets = MutableHashMap.empty<string, StoredCredential>();
  const legacy: CredentialStore = {
    read: (provider) =>
      Effect.sync(() => Option.getOrNull(MutableHashMap.get(legacySecrets, provider))),
    write: (provider, value) =>
      Effect.sync(() => {
        MutableHashMap.set(legacySecrets, provider, value);
      }),
    remove: (provider) =>
      Effect.sync(() => {
        MutableHashMap.remove(legacySecrets, provider);
      }),
  };
  const accountCredentials = createAccountCredentialStore((id) =>
    Effect.succeed({
      read: (provider) =>
        Effect.sync(() =>
          Option.getOrNull(MutableHashMap.get(accountSecrets, `${provider}:${id}`)),
        ),
      write: (provider, value) =>
        Effect.sync(() => {
          MutableHashMap.set(accountSecrets, `${provider}:${id}`, value);
        }),
      remove: (provider) =>
        Effect.sync(() => {
          MutableHashMap.remove(accountSecrets, `${provider}:${id}`);
        }),
    }),
  );
  return { accounts, legacy, accountCredentials, legacySecrets, accountSecrets };
});
const selectedIds = (
  accounts: ReadonlyArray<{ readonly id: string; readonly selected: boolean }>,
) => accounts.filter((account) => account.selected).map((account) => account.id);

describe("OAuth per-account secret storage and non-destructive migration", () => {
  it.live("two accounts per provider have isolated secrets and secret-free metadata", () =>
    Effect.gen(function* () {
      const { accounts, accountCredentials, accountSecrets } = yield* fixture();
      const accountIds = providers.flatMap((provider, index) =>
        [1, 2].map((suffix) => ({
          provider,
          id: `00000000-0000-4000-8000-${String(index * 2 + suffix).padStart(12, "0")}`,
        })),
      );
      yield* Effect.forEach(
        accountIds,
        ({ provider, id }) =>
          Effect.andThen(
            accountCredentials.write(provider, id, token(`${provider}-${id}`)),
            accounts.publish(provider, id, `로컬 ${id}`, accountCredentials),
          ),
        { discard: true, concurrency: 1 },
      );
      yield* Effect.forEach(
        accountIds,
        ({ provider, id }) =>
          Effect.map(accountCredentials.read(provider, id), (credential) =>
            expect(credential).toEqual(token(`${provider}-${id}`)),
          ),
        { discard: true, concurrency: 1 },
      );
      expect(MutableHashMap.size(accountSecrets)).toBe(4);
      expect(yield* serialize(yield* accounts.list())).not.toContain("access-");
      expect(yield* serialize(yield* accounts.list())).not.toContain("refresh-");
    }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live.each(providers)(
    "copies %s legacy credential, verifies, retains original and survives repeat",
    (provider) =>
      Effect.gen(function* () {
        const { accounts, legacy, accountCredentials, legacySecrets } = yield* fixture();
        yield* legacy.write(provider, token(provider));
        const imported = yield* accounts.importLegacy(provider, accountCredentials, legacy);
        expect(imported).toMatchObject({ id: `legacy-${provider}`, provider, selected: true });
        expect(yield* accountCredentials.read(provider, `legacy-${provider}`)).toEqual(
          token(provider),
        );
        expect(yield* legacy.read(provider)).toEqual(token(provider));
        expect(yield* accounts.importLegacy(provider, accountCredentials, legacy)).toEqual(
          imported,
        );
        expect(yield* accounts.list(provider)).toHaveLength(1);
        expect(MutableHashMap.size(legacySecrets)).toBe(1);
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "a failed copy or readback never publishes metadata or removes legacy; retry succeeds",
    () =>
      Effect.gen(function* () {
        const { accounts, legacy, accountCredentials } = yield* fixture();
        yield* legacy.write("openai", token("original"));
        const failed = createAccountCredentialStore(() =>
          Effect.succeed({
            read: () => Effect.succeed(null),
            write: () => unavailable("write"),
            remove: () => Effect.die("must not delete"),
          }),
        );
        yield* rejects(
          accounts.importLegacy("openai", failed, legacy),
          "credential_store_unavailable:write",
        );
        expect(yield* accounts.list()).toEqual([]);
        expect(yield* legacy.read("openai")).toEqual(token("original"));
        const noReadback = createAccountCredentialStore(() =>
          Effect.succeed({
            read: () => Effect.succeed(null),
            write: () => Effect.void,
            remove: () => Effect.die("must not delete"),
          }),
        );
        yield* rejects(
          accounts.importLegacy("openai", noReadback, legacy),
          "oauth_account_copy_unverified",
        );
        expect(yield* accounts.list()).toEqual([]);
        expect(yield* accounts.importLegacy("openai", accountCredentials, legacy)).toMatchObject({
          selected: true,
        });
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "publishes verified accounts without replacing selection; scoped switch persists on reopen",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "oauth-accounts-" });
        const path = pathService.join(directory, "agent.db");
        const { accountCredentials, legacy } = yield* fixture();
        const chosen = "00000000-0000-4000-8000-000000000002";
        yield* Effect.gen(function* () {
          const accounts = yield* openAccounts(path);
          yield* Effect.forEach(
            providers,
            Effect.fnUntraced(function* (provider) {
              yield* legacy.write(provider, token(`original-${provider}`));
              yield* accounts.importLegacy(provider, accountCredentials, legacy);
              yield* Effect.forEach(
                [1, 2],
                Effect.fnUntraced(function* (suffix) {
                  const id = `00000000-0000-4000-8000-${String((provider === "openai" ? 0 : 2) + suffix).padStart(12, "0")}`;
                  yield* accountCredentials.write(provider, id, token(`${provider}-${suffix}`));
                  expect(
                    yield* accounts.publish(provider, id, `계정 ${suffix}`, accountCredentials),
                  ).toMatchObject({ selected: false });
                }),
                { discard: true, concurrency: 1 },
              );
            }),
            { discard: true, concurrency: 1 },
          );
          expect(selectedIds(yield* accounts.list("openai"))).toEqual(["legacy-openai"]);
          yield* accounts.select("openai", chosen, accountCredentials);
          expect(selectedIds(yield* accounts.list("openai"))).toEqual([chosen]);
          expect(selectedIds(yield* accounts.list("anthropic"))).toEqual(["legacy-anthropic"]);
          expect(yield* legacy.read("openai")).toEqual(token("original-openai"));
        }).pipe(Effect.scoped);
        const reopened = yield* openAccounts(path);
        expect(selectedIds(yield* reopened.list("openai"))).toEqual([chosen]);
        expect(yield* serialize(yield* reopened.list())).not.toContain("access-");
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "rejects missing credentials, invalid labels and cross-provider selection without altering active account",
    () =>
      Effect.gen(function* () {
        const { accounts, accountCredentials, legacy } = yield* fixture();
        const id = "00000000-0000-4000-8000-000000000001";
        yield* legacy.write("openai", token("original"));
        yield* accounts.importLegacy("openai", accountCredentials, legacy);
        yield* rejects(
          accounts.publish("openai", id, "unverified", accountCredentials),
          "missing_credential",
        );
        yield* accountCredentials.write("openai", id, token("new"));
        yield* rejects(
          accounts.publish("openai", id, " ", accountCredentials),
          "invalid_oauth_account",
        );
        yield* accounts.publish("openai", id, "새 계정", accountCredentials);
        expect((yield* accounts.rename("openai", id, "  두 번째  ")).label).toBe("두 번째");
        yield* rejects(accounts.rename("anthropic", id, "가짜"), "not_found");
        expect((yield* accounts.list("openai")).find((p) => p.id === id)?.label).toBe("두 번째");
        yield* rejects(accounts.select("anthropic", id, accountCredentials), "not_found");
        yield* accountCredentials.remove("openai", id);
        yield* rejects(accounts.select("openai", id, accountCredentials), "missing_credential");
        expect(selectedIds(yield* accounts.list("openai"))).toEqual(["legacy-openai"]);
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "removing selected account chooses an intact fallback and does not touch the other provider",
    () =>
      Effect.gen(function* () {
        const { accounts, legacy, accountCredentials } = yield* fixture();
        yield* Effect.forEach(
          providers,
          (provider) =>
            Effect.andThen(
              legacy.write(provider, token(`original-${provider}`)),
              accounts.importLegacy(provider, accountCredentials, legacy),
            ),
          { discard: true, concurrency: 1 },
        );
        const first = "00000000-0000-4000-8000-000000000001";
        const second = "00000000-0000-4000-8000-000000000002";
        yield* accountCredentials.write("openai", first, token("first"));
        yield* accountCredentials.write("openai", second, token("second"));
        yield* accounts.publish("openai", first, "first", accountCredentials);
        yield* accounts.publish("openai", second, "second", accountCredentials);
        yield* accounts.select("openai", second, accountCredentials);
        yield* rejects(
          accounts.remove("anthropic", second, accountCredentials, legacy),
          "not_found",
        );
        const remaining = yield* accounts.remove("openai", second, accountCredentials, legacy);
        expect(remaining.some((account) => account.id === second)).toBe(false);
        expect(remaining.filter((account) => account.selected)).toHaveLength(1);
        expect(yield* accountCredentials.read("openai", first)).toEqual(token("first"));
        expect(yield* accountCredentials.read("openai", second)).toBeNull();
        expect(yield* legacy.read("openai")).toEqual(token("original-openai"));
        expect(selectedIds(yield* accounts.list("anthropic"))).toEqual(["legacy-anthropic"]);
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "explicitly removing legacy account prevents silent re-import even if vault deletion fails",
    () =>
      Effect.gen(function* () {
        const { accounts, legacy, accountCredentials } = yield* fixture();
        yield* legacy.write("openai", token("original"));
        yield* accounts.importLegacy("openai", accountCredentials, legacy);
        const failed: CredentialStore = {
          read: (provider) => legacy.read(provider),
          write: (provider, value) => legacy.write(provider, value),
          remove: () => unavailable("delete"),
        };
        yield* rejects(
          accounts.remove("openai", "legacy-openai", accountCredentials, failed),
          "credential_store_unavailable:delete",
        );
        expect(yield* accounts.importLegacy("openai", accountCredentials, legacy)).toBeNull();
        expect(yield* legacy.read("openai")).toEqual(token("original"));
        expect(yield* accounts.list("openai")).toHaveLength(1);
        expect(
          yield* accounts.remove("openai", "legacy-openai", accountCredentials, legacy),
        ).toEqual([]);
        expect(yield* legacy.read("openai")).toBeNull();
        expect(yield* accountCredentials.read("openai", "legacy-openai")).toBeNull();
        expect(yield* accounts.importLegacy("openai", accountCredentials, legacy)).toBeNull();
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live(
    "a published account with a missing copied slot is safely restored from intact legacy",
    () =>
      Effect.gen(function* () {
        const { accounts, legacy, accountCredentials } = yield* fixture();
        yield* legacy.write("openai", token("original"));
        yield* accounts.importLegacy("openai", accountCredentials, legacy);
        yield* accountCredentials.remove("openai", "legacy-openai");
        const restored = yield* accounts.importLegacy("openai", accountCredentials, legacy);
        expect(restored).toMatchObject({ id: "legacy-openai", selected: true });
        expect(yield* accountCredentials.read("openai", "legacy-openai")).toEqual(
          token("original"),
        );
        expect(yield* legacy.read("openai")).toEqual(token("original"));
      }).pipe(Effect.scoped, withTestPlatform),
  );

  it.live("an orphaned conflicting keychain slot is never overwritten", () =>
    Effect.gen(function* () {
      const { accounts, legacy, accountCredentials } = yield* fixture();
      yield* legacy.write("anthropic", token("legacy"));
      yield* accountCredentials.write("anthropic", "legacy-anthropic", token("different"));
      yield* rejects(
        accounts.importLegacy("anthropic", accountCredentials, legacy),
        "oauth_account_conflicting_credential",
      );
      expect(yield* accountCredentials.read("anthropic", "legacy-anthropic")).toEqual(
        token("different"),
      );
      expect(yield* legacy.read("anthropic")).toEqual(token("legacy"));
      expect(yield* accounts.list()).toEqual([]);
    }).pipe(Effect.scoped, withTestPlatform),
  );
});
