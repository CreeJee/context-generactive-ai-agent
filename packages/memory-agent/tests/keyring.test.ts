import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import {
  cachedKeychainEntry,
  keyringEntry,
  type NativeKeyringEntry,
  resetKeychainCacheForTest,
  SecretBackend,
  SecretFileStoreFailed,
} from "../src/runtime/keyring.ts";
import { withTestPlatform } from "./support/platform.ts";

const key = (fill: number) => Option.some(Buffer.alloc(32, fill).toString("base64"));
const secretDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "memory-agent-keyring-" });
  const entry = (account: string, encodedKey: Option.Option<string>) =>
    keyringEntry(
      "service",
      account,
      SecretBackend.file({ directory, key: encodedKey, keyFile: Option.none() }),
    );
  return { directory, entry };
});

describe("encrypted secret directory", () => {
  it.live("stores, reads and deletes an entry without writing the plaintext", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, entry } = yield* secretDirectory;
      const account = yield* entry("account", key(1));
      expect(yield* account.getPassword).toBeNull();
      yield* account.setPassword("plain-secret");
      expect(yield* account.getPassword).toBe("plain-secret");
      const [file = ""] = yield* fs.readDirectory(directory);
      expect(yield* fs.readFileString(`${directory}/${file}`)).not.toContain("plain-secret");
      expect(yield* account.deletePassword).toBe(true);
      expect(yield* account.getPassword).toBeNull();
    }).pipe(withTestPlatform),
  );

  it.live("refuses a different key and an entry file moved to another account", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, entry } = yield* secretDirectory;
      yield* (yield* entry("a", key(1))).setPassword("secret-a");
      const [fileA = ""] = yield* fs.readDirectory(directory);
      yield* (yield* entry("b", key(1))).setPassword("secret-b");
      const fileB = (yield* fs.readDirectory(directory)).find((name) => name !== fileA) ?? "";
      yield* fs.copyFile(`${directory}/${fileA}`, `${directory}/${fileB}`);
      const decrypt = SecretFileStoreFailed.make({ reason: "decrypt" });
      expect(yield* Effect.flip((yield* entry("b", key(1))).getPassword)).toEqual(decrypt);
      expect(yield* Effect.flip((yield* entry("a", key(2))).getPassword)).toEqual(decrypt);
    }).pipe(withTestPlatform),
  );

  it.live("fails without a key instead of using the OS keychain", () =>
    Effect.gen(function* () {
      const { entry } = yield* secretDirectory;
      expect(
        yield* Effect.flip((yield* entry("account", Option.none())).setPassword("secret")),
      ).toEqual(SecretFileStoreFailed.make({ reason: "key_missing" }));
    }).pipe(withTestPlatform),
  );

  it.live(
    "imports an existing keychain entry once, caches it encrypted on disk, and does not re-read after restart or deletion",
    () =>
      Effect.gen(function* () {
        resetKeychainCacheForTest();
        const fs = yield* FileSystem.FileSystem;
        const { directory } = yield* secretDirectory;
        const openMigrating = (account: string, fixture: ReturnType<typeof countingEntry>) =>
          keyringEntry(
            "service",
            account,
            SecretBackend.file({
              directory,
              key: key(1),
              keyFile: Option.none(),
              migrateFromKeychain: true,
              legacyEntry: () => Effect.succeed(fixture.open()),
            }),
          );

        const initial = countingEntry("service", "migrated", () =>
          Promise.resolve("from-keychain"),
        );
        const first = yield* openMigrating("migrated", initial);
        expect(yield* first.getPassword).toBe("from-keychain");
        expect(initial.counts.gets).toBe(1);

        const files = (yield* fs.readDirectory(directory)).filter((name) =>
          name.endsWith(".secret"),
        );
        expect(files).toHaveLength(1);
        expect(yield* fs.readFileString(`${directory}/${files[0] ?? ""}`)).not.toContain(
          "from-keychain",
        );

        resetKeychainCacheForTest();
        const failing = countingEntry("service", "migrated", () =>
          Promise.reject(new Error("should not probe keychain")),
        );
        const reopened = yield* openMigrating("migrated", failing);
        expect(yield* reopened.getPassword).toBe("from-keychain");
        expect(failing.counts.gets).toBe(0);

        expect(yield* reopened.deleteCredential).toBe(true);
        resetKeychainCacheForTest();
        const stale = countingEntry("service", "migrated", () => Promise.resolve("stale-keychain"));
        const afterDelete = yield* openMigrating("migrated", stale);
        expect(yield* afterDelete.getPassword).toBeNull();
        expect(stale.counts.gets).toBe(0);
      }).pipe(withTestPlatform),
  );

  it.live(
    "records empty legacy slots so missing secrets probe the OS keychain at most once, and fails on missing key before touching the OS keychain",
    () =>
      Effect.gen(function* () {
        resetKeychainCacheForTest();
        const { directory } = yield* secretDirectory;
        const missingKeyFixture = countingEntry("service", "empty-slot", () =>
          Promise.resolve("should-not-read"),
        );
        const withoutKey = yield* keyringEntry(
          "service",
          "empty-slot",
          SecretBackend.file({
            directory,
            key: Option.none(),
            keyFile: Option.none(),
            migrateFromKeychain: true,
            legacyEntry: () => Effect.succeed(missingKeyFixture.open()),
          }),
        );
        expect(yield* Effect.flip(withoutKey.getPassword)).toEqual(
          SecretFileStoreFailed.make({ reason: "key_missing" }),
        );
        expect(missingKeyFixture.counts.gets).toBe(0);

        const emptyFixture = countingEntry("service", "empty-slot", () => Promise.resolve(null));
        const openEmpty = () =>
          keyringEntry(
            "service",
            "empty-slot",
            SecretBackend.file({
              directory,
              key: key(1),
              keyFile: Option.none(),
              migrateFromKeychain: true,
              legacyEntry: () => Effect.succeed(emptyFixture.open()),
            }),
          );
        expect(yield* (yield* openEmpty()).getPassword).toBeNull();
        expect(emptyFixture.counts.gets).toBe(1);

        resetKeychainCacheForTest();
        expect(yield* (yield* openEmpty()).getPassword).toBeNull();
        expect(emptyFixture.counts.gets).toBe(1);
      }).pipe(withTestPlatform),
  );
});

const countingEntry = (
  service: string,
  account: string,
  read: () => Promise<string | null | undefined>,
) => {
  const counts = { gets: 0, sets: 0, deletes: 0, deleteCreds: 0 };
  let current: string | null | undefined = null;
  const native: NativeKeyringEntry = {
    getPassword: () => {
      counts.gets += 1;
      return read();
    },
    setPassword: (value) => {
      counts.sets += 1;
      current = value;
      return Promise.resolve();
    },
    deletePassword: () => {
      counts.deletes += 1;
      current = null;
      return Promise.resolve(true);
    },
    deleteCredential: () => {
      counts.deleteCreds += 1;
      current = null;
      return Promise.resolve(true);
    },
  };
  return {
    counts,
    current: () => current,
    open: () => cachedKeychainEntry(native, service, account),
  };
};

describe("keychain entry cache", () => {
  it.effect("caches reads across repeated and concurrent opens for the same key", () =>
    Effect.gen(function* () {
      resetKeychainCacheForTest();
      const services = yield* Effect.context();
      const runWithServices = Effect.runPromiseWith(services);
      const pending = yield* Deferred.make<string | null>();
      const fixture = countingEntry("service.test", "account-1", () =>
        runWithServices(Deferred.await(pending)),
      );
      const first = fixture.open();
      const second = fixture.open();
      const concurrent = yield* Effect.forkChild(
        Effect.all([first.getPassword, second.getPassword], { concurrency: "unbounded" }),
        { startImmediately: true },
      );
      yield* Effect.yieldNow;
      expect(fixture.counts.gets).toBe(1);
      yield* Deferred.succeed(pending, "secret-value");
      expect(yield* Fiber.join(concurrent)).toEqual(["secret-value", "secret-value"]);
      expect(yield* fixture.open().getPassword).toBe("secret-value");
      expect(fixture.counts.gets).toBe(1);
    }),
  );

  it.effect("updates the cached value on set and delete without extra reads", () =>
    Effect.gen(function* () {
      resetKeychainCacheForTest();
      const fixture = countingEntry("service.test", "account-2", () => Promise.resolve("initial"));
      const entry = fixture.open();
      expect(yield* entry.getPassword).toBe("initial");
      expect(fixture.counts.gets).toBe(1);

      yield* entry.setPassword("updated");
      expect(yield* entry.getPassword).toBe("updated");
      expect(fixture.counts.gets).toBe(1);
      expect(fixture.counts.sets).toBe(1);

      expect(yield* entry.deletePassword).toBe(true);
      expect(yield* entry.getPassword).toBeNull();
      expect(fixture.counts.gets).toBe(1);
      expect(fixture.counts.deletes).toBe(1);

      yield* entry.setPassword("readded");
      expect(yield* entry.deleteCredential).toBe(true);
      expect(yield* entry.getPassword).toBeNull();
      expect(fixture.counts.gets).toBe(1);
      expect(fixture.counts.deleteCreds).toBe(1);
    }),
  );

  it.effect("applies failure cooldown before retrying and clears it on write", () =>
    Effect.gen(function* () {
      resetKeychainCacheForTest();
      let shouldFail = true;
      const fixture = countingEntry("service.test", "account-3", () =>
        shouldFail ? Promise.reject(new Error("user cancelled")) : Promise.resolve("recovered"),
      );
      const entry = fixture.open();

      const firstExit = yield* Effect.exit(entry.getPassword);
      expect(Exit.isFailure(firstExit)).toBe(true);
      expect(fixture.counts.gets).toBe(1);

      const cooledDownExit = yield* Effect.exit(entry.getPassword);
      expect(Exit.isFailure(cooledDownExit)).toBe(true);
      expect(fixture.counts.gets).toBe(1);

      yield* TestClock.adjust("60 seconds");
      shouldFail = false;
      expect(yield* entry.getPassword).toBe("recovered");
      expect(fixture.counts.gets).toBe(2);

      // Verify write clears an active cooldown immediately.
      resetKeychainCacheForTest();
      shouldFail = true;
      const entryAfterReset = fixture.open();
      expect(Exit.isFailure(yield* Effect.exit(entryAfterReset.getPassword))).toBe(true);
      expect(fixture.counts.gets).toBe(3);

      yield* entryAfterReset.setPassword("written-after-fail");
      expect(yield* entryAfterReset.getPassword).toBe("written-after-fail");
      expect(fixture.counts.gets).toBe(3);
    }),
  );

  it.effect("does not start a duplicate read if the first caller is interrupted", () =>
    Effect.gen(function* () {
      resetKeychainCacheForTest();
      const services = yield* Effect.context();
      const runWithServices = Effect.runPromiseWith(services);
      const pending = yield* Deferred.make<string | null>();
      const fixture = countingEntry("service.test", "account-4", () =>
        runWithServices(Deferred.await(pending)),
      );
      const entry = fixture.open();
      const firstFiber = yield* Effect.forkChild(entry.getPassword, { startImmediately: true });
      expect(fixture.counts.gets).toBe(1);

      yield* Fiber.interrupt(firstFiber);
      const interrupted = yield* Fiber.await(firstFiber);
      expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);

      const secondFiber = yield* Effect.forkChild(entry.getPassword, { startImmediately: true });
      expect(fixture.counts.gets).toBe(1);

      yield* Deferred.succeed(pending, "later-value");
      expect(yield* Fiber.join(secondFiber)).toBe("later-value");
      expect(fixture.counts.gets).toBe(1);
    }),
  );
});
