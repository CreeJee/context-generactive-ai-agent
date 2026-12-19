import {
  Cause,
  Clock,
  Config,
  Data,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Function as EffectFunction,
  MutableHashMap,
  Option,
  Path,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { Base64 } from "effect/encoding";
import { nativePromise } from "./native-effect.ts";
import { requireRuntime } from "./resources.ts";
import { sha256 } from "./synchronous-crypto.ts";

/** The encrypted secret directory could not be used. Never answered by falling back to the OS keychain. */
export class SecretFileStoreFailed extends Schema.TaggedError<
  SecretFileStoreFailed,
  { readonly brand: unique symbol }
>()("SecretFileStoreFailed", {
  reason: Schema.Literals(["key_missing", "key_invalid", "read", "write", "delete", "decrypt"]),
}) {}
type FailureReason = SecretFileStoreFailed["reason"];

/** A keychain call failed, or the encrypted secret directory could not be used. */
export type KeyringFailure = SecretFileStoreFailed | Cause.UnknownError;

/** The entry operations the app uses, over `@napi-rs/keyring`'s `AsyncEntry` or an encrypted file. */
export interface KeyringEntry {
  /** Null when nothing is stored. */
  readonly getPassword: Effect.Effect<string | null, KeyringFailure>;
  readonly setPassword: (password: string) => Effect.Effect<void, KeyringFailure>;
  readonly deletePassword: Effect.Effect<boolean, KeyringFailure>;
  readonly deleteCredential: Effect.Effect<boolean, KeyringFailure>;
}

/**
 * Where secrets live. `keychain` is the OS keychain (macOS Keychain, Windows Credential Manager,
 * Secret Service). `file` is one AES-GCM encrypted file per entry, for hosts without a keychain such as
 * containers. Only `CONTEXT_AGENT_SECRET_DIRECTORY` selects it, and its key comes from outside that
 * directory: `CONTEXT_AGENT_SECRET_KEY`, or the file named by `CONTEXT_AGENT_SECRET_KEY_FILE`.
 */
export type SecretBackend = Data.TaggedEnum<{
  keychain: {};
  file: {
    readonly directory: string;
    readonly key: Option.Option<string>;
    readonly keyFile: Option.Option<string>;
  };
}>;
export const SecretBackend = Data.taggedEnum<SecretBackend>();

const failure = (reason: FailureReason) => SecretFileStoreFailed.make({ reason });
const failWith = (reason: FailureReason) => () => failure(reason);
const fail = (reason: FailureReason) => Effect.fail(failure(reason));

const setting = (name: string) => Config.option(Config.String(name));
// Native host/SDK configuration boundary reads or forwards the host environment.
const configuredBackend: Config.Config<SecretBackend> = Config.all({
  directory: setting("CONTEXT_AGENT_SECRET_DIRECTORY"),
  key: setting("CONTEXT_AGENT_SECRET_KEY"),
  keyFile: setting("CONTEXT_AGENT_SECRET_KEY_FILE"),
}).pipe(
  Config.map(({ directory, key, keyFile }) =>
    Option.match(directory, {
      onNone: (): SecretBackend => SecretBackend.keychain(),
      onSome: (directory): SecretBackend => SecretBackend.file({ directory, key, keyFile }),
    }),
  ),
);

const base64 = (
  text: string,
  reason: FailureReason,
): Effect.Effect<Uint8Array<ArrayBuffer>, SecretFileStoreFailed> =>
  Result.match(Base64.decode(text), {
    // Web Crypto takes ArrayBuffer-backed views only.
    onSuccess: (bytes) => Effect.succeed(new Uint8Array(bytes)),
    onFailure: () => fail(reason),
  });

type FileBackend = Data.TaggedEnum.Value<SecretBackend, "file">;

const fileEntry = Effect.fnUntraced(function* (
  backend: FileBackend,
  service: string,
  account: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory } = backend;
  const file = path.join(directory, `${sha256(`${service}\n${account}`)}.secret`);
  // Binds each ciphertext to its entry, so a file copied over another entry does not decrypt.
  const additionalData = new TextEncoder().encode(`${service}\n${account}`);

  /** 32 random bytes in Base64, e.g. `openssl rand -base64 32`. Read on use, so a rotated key file applies. */
  const fileKey = Effect.fn("keyring.fileKey")(function* () {
    const encoded = yield* Option.match(backend.key, {
      onSome: Effect.succeed,
      onNone: () =>
        Option.match(backend.keyFile, {
          onSome: (keyFile) =>
            fs.readFileString(keyFile).pipe(Effect.mapError(failWith("key_missing"))),
          onNone: () => fail("key_missing"),
        }),
    });
    const bytes = yield* base64(encoded.trim(), "key_invalid").pipe(
      Effect.filterOrFail((key) => key.length === 32, failWith("key_invalid")),
    );
    return yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]),
      catch: failWith("key_invalid"),
    });
  });

  const read = Effect.gen(function* () {
    const stored = yield* fs.readFileString(file).pipe(Effect.mapError(failWith("read")));
    const [iv, ciphertext] = yield* Effect.succeed(stored.trim().split(":")).pipe(
      Effect.filterOrFail((parts) => parts.length === 3 && parts[0] === "v1", failWith("decrypt")),
      Effect.flatMap(([, iv = "", ciphertext = ""]) =>
        Effect.all([base64(iv, "decrypt"), base64(ciphertext, "decrypt")], { concurrency: 1 }),
      ),
    );
    const key = yield* fileKey();
    const plain = yield* Effect.tryPromise({
      try: () => crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext),
      catch: failWith("decrypt"),
    });
    return new TextDecoder().decode(plain);
  });

  const write = (password: string) =>
    Effect.gen(function* () {
      const key = yield* fileKey();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = yield* Effect.tryPromise({
        try: () =>
          crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData },
            key,
            new TextEncoder().encode(password),
          ),
        catch: failWith("write"),
      });
      const temporary = `${file}.tmp-${process.pid}`;
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(
          fs.writeFileString(
            temporary,
            `v1:${Base64.encode(iv)}:${Base64.encode(new Uint8Array(ciphertext))}\n`,
            { mode: 0o600 },
          ),
        ),
        Effect.andThen(fs.rename(temporary, file)),
        Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
        Effect.mapError(failWith("write")),
      );
    });

  const remove = fs.exists(file).pipe(
    Effect.tap(() => fs.remove(file, { force: true })),
    Effect.mapError(failWith("delete")),
  );

  return {
    getPassword: read.pipe(
      Effect.when(fs.exists(file).pipe(Effect.mapError(failWith("read")))),
      Effect.map(Option.getOrNull),
    ),
    setPassword: write,
    deletePassword: remove,
    deleteCredential: remove,
  } satisfies KeyringEntry;
});

const KEYCHAIN_FAILURE_COOLDOWN_MS = 60_000;

export interface NativeKeyringEntry {
  readonly getPassword: () => Promise<string | null | undefined>;
  readonly setPassword: (password: string) => Promise<void>;
  readonly deletePassword: () => Promise<boolean>;
  readonly deleteCredential: () => Promise<boolean>;
}

interface ReadFlight {
  readonly generation: number;
  readonly done: Deferred.Deferred<string | null, KeyringFailure>;
}

type ReadClaim = Data.TaggedEnum<{
  Cached: { readonly password: string | null };
  Cooldown: { readonly error: KeyringFailure };
  Join: { readonly done: Deferred.Deferred<string | null, KeyringFailure> };
  Owner: { readonly flight: ReadFlight };
}>;
const ReadClaim = Data.taggedEnum<ReadClaim>();

interface KeychainSlot {
  readonly lock: Semaphore.Semaphore;
  generation: number;
  cached: Option.Option<string | null>;
  failedAt: Option.Option<number>;
  lastFailure: Option.Option<KeyringFailure>;
  inFlight: Option.Option<ReadFlight>;
}

const keychainSlots = MutableHashMap.empty<string, KeychainSlot>();

const slotFor = (service: string, account: string): KeychainSlot => {
  const key = `${service}\n${account}`;
  return Option.getOrElse(MutableHashMap.get(keychainSlots, key), () => {
    const created: KeychainSlot = {
      lock: Semaphore.makeUnsafe(1),
      generation: 0,
      cached: Option.none(),
      failedAt: Option.none(),
      lastFailure: Option.none(),
      inFlight: Option.none(),
    };
    MutableHashMap.set(keychainSlots, key, created);
    return created;
  });
};

export const resetKeychainCacheForTest = (): void => {
  for (const slot of MutableHashMap.values(keychainSlots)) {
    slot.generation += 1;
    slot.cached = Option.none();
    slot.failedAt = Option.none();
    slot.lastFailure = Option.none();
    slot.inFlight = Option.none();
  }
  MutableHashMap.clear(keychainSlots);
};

const toKeyringFailure = (cause: unknown): KeyringFailure =>
  cause instanceof Cause.UnknownError || Schema.is(SecretFileStoreFailed)(cause)
    ? cause
    : new Cause.UnknownError(cause);

const claimKeychainRead = (slot: KeychainSlot) =>
  slot.lock.withPermits(1)(
    Effect.gen(function* () {
      if (Option.isSome(slot.cached)) {
        return ReadClaim.Cached({ password: slot.cached.value });
      }
      const now = yield* Clock.currentTimeMillis;
      if (
        Option.isSome(slot.failedAt) &&
        Option.isSome(slot.lastFailure) &&
        now - slot.failedAt.value < KEYCHAIN_FAILURE_COOLDOWN_MS
      ) {
        return ReadClaim.Cooldown({ error: slot.lastFailure.value });
      }
      if (Option.isSome(slot.inFlight)) {
        return ReadClaim.Join({ done: slot.inFlight.value.done });
      }
      const done = yield* Deferred.make<string | null, KeyringFailure>();
      const flight: ReadFlight = { generation: slot.generation, done };
      slot.inFlight = Option.some(flight);
      return ReadClaim.Owner({ flight });
    }),
  );

const finishKeychainRead = (
  slot: KeychainSlot,
  flight: ReadFlight,
  exit: Exit.Exit<string | null, Cause.UnknownError>,
) =>
  slot.lock.withPermits(1)(
    Effect.gen(function* () {
      if (Option.exists(slot.inFlight, (active) => active === flight)) {
        slot.inFlight = Option.none();
      }
      yield* Exit.match(exit, {
        onSuccess: (password) =>
          Effect.sync(() => {
            if (slot.generation === flight.generation) {
              slot.cached = Option.some(password);
              slot.failedAt = Option.none();
              slot.lastFailure = Option.none();
            }
          }),
        onFailure: (cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.tap(Clock.currentTimeMillis, (now) =>
                Effect.sync(() => {
                  if (slot.generation === flight.generation) {
                    slot.failedAt = Option.some(now);
                    slot.lastFailure = cause.pipe(Cause.squash, toKeyringFailure, Option.some);
                  }
                }),
              ),
      });
      yield* Deferred.done(flight.done, exit);
    }),
  );

const invalidateSlot = (slot: KeychainSlot) =>
  Effect.sync(() => {
    slot.generation += 1;
    slot.inFlight = Option.none();
    slot.cached = Option.none();
    slot.failedAt = Option.none();
    slot.lastFailure = Option.none();
  });

const wrapKeychainEntry = (slot: KeychainSlot, entry: NativeKeyringEntry): KeyringEntry => {
  const getPassword: Effect.Effect<string | null, KeyringFailure> = Effect.flatMap(
    claimKeychainRead(slot),
    ReadClaim.$match({
      Cached: ({ password }) => Effect.succeed(password),
      Cooldown: ({ error }) => Effect.fail(error),
      Join: ({ done }) => Deferred.await(done),
      Owner: ({ flight }) =>
        // Detach the native keychain read so caller timeouts do not spawn another OS prompt
        // while the first prompt is still awaiting user input.
        nativePromise(() => entry.getPassword()).pipe(
          Effect.map((password) => password ?? null),
          Effect.onExit((exit) => finishKeychainRead(slot, flight, exit)),
          Effect.ignore,
          Effect.forkDetach({ startImmediately: true }),
          Effect.andThen(Deferred.await(flight.done)),
        ),
    }),
  );

  const setPassword = (password: string): Effect.Effect<void, KeyringFailure> =>
    slot.lock.withPermits(1)(
      invalidateSlot(slot).pipe(
        Effect.andThen(nativePromise(() => entry.setPassword(password))),
        Effect.tap(() =>
          Effect.sync(() => {
            slot.cached = Option.some(password);
          }),
        ),
      ),
    );

  const remove = (operation: () => Promise<boolean>): Effect.Effect<boolean, KeyringFailure> =>
    slot.lock.withPermits(1)(
      invalidateSlot(slot).pipe(
        Effect.andThen(nativePromise(operation)),
        Effect.tap(() =>
          Effect.sync(() => {
            slot.cached = Option.some(null);
          }),
        ),
      ),
    );

  return {
    getPassword,
    setPassword,
    deletePassword: remove(() => entry.deletePassword()),
    deleteCredential: remove(() => entry.deleteCredential()),
  };
};

/** Wraps an OS keychain entry with process-wide read caching, coalescing, and failure cooldown. */
export const cachedKeychainEntry: {
  (service: string, account: string): (entry: NativeKeyringEntry) => KeyringEntry;
} & typeof cachedKeychainEntryBody = EffectFunction.dual(3, cachedKeychainEntryBody);
function cachedKeychainEntryBody(
  entry: NativeKeyringEntry,
  service: string,
  account: string,
): KeyringEntry {
  return wrapKeychainEntry(slotFor(service, account), entry);
}

/** The OS keychain entry. Opening it loads the native addon, so a failure to load fails the open. */
const keychainEntry = (service: string, account: string) =>
  requireRuntime("@napi-rs/keyring").pipe(
    Effect.flatMap(({ AsyncEntry }) =>
      Effect.try({
        try: () => new AsyncEntry(service, account),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    ),
    Effect.map((entry) => cachedKeychainEntry(entry, service, account)),
  );

/** Opens one secret entry in the given backend. */
export const keyringEntry: {
  (account: string, backend: SecretBackend): (service: string) => OpenedEntry;
} & typeof keyringEntryBody = EffectFunction.dual(3, keyringEntryBody);
type OpenedEntry = Effect.Effect<
  KeyringEntry,
  Cause.UnknownError,
  FileSystem.FileSystem | Path.Path
>;
function keyringEntryBody(service: string, account: string, backend: SecretBackend): OpenedEntry {
  return SecretBackend.$match(backend, {
    keychain: (): OpenedEntry => keychainEntry(service, account),
    file: (file): OpenedEntry => fileEntry(file, service, account),
  });
}

/** Why an entry in the backend this process was started with could not be opened or used. */
export type KeyringOpenFailure = KeyringFailure | Config.ConfigError;

/** Opens one secret entry in the backend this process was started with. */
export const openKeyringEntry: {
  (account: string): (service: string) => ReturnType<typeof openKeyringEntryBody>;
} & typeof openKeyringEntryBody = EffectFunction.dual(2, openKeyringEntryBody);
function openKeyringEntryBody(service: string, account: string) {
  return Effect.flatMap(configuredBackend, (backend) => keyringEntry(service, account, backend));
}
