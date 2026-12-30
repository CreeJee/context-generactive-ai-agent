/**
 * The single engine owner of one storage folder: `<storage>/backend.lock`.
 *
 * The engine's server and the writing CLI commands take the same lock over the same file, so two
 * writers never open one storage folder at once. The file keeps the name of earlier releases, so an
 * old engine and a new one exclude each other too. A lock whose owner is alive is never taken over,
 * a record with this process's pid but another start time belongs to an earlier run whose pid was
 * reused, and the release removes the file only while this instance still owns it.
 *
 * Read-only commands never take this lock: they open the storage read-only and leave the engine's
 * owner alone.
 */
import { Effect, FileSystem, Match, Option, Schema } from "effect";
import { path as hostPath } from "./synchronous-path.ts";

const { join } = hostPath;

/** What the lock file holds. Both the engine and the CLI write this shape. */
export const StorageLockRecord = Schema.Struct({
  pid: Schema.Finite,
  /** The owner's start time; tells this process apart from an earlier one given the same pid. */
  startedAt: Schema.optional(Schema.Finite),
  instanceId: Schema.String,
  port: Schema.Finite,
});
export type StorageLockRecord = typeof StorageLockRecord.Type;

const lockJson = Schema.fromJsonString(StorageLockRecord);
const decodeLock = Schema.decodeUnknownOption(lockJson);

/** The lock file of a storage folder. */
export const storageLockFile = (storageFolder: string) => join(storageFolder, "backend.lock");

/** Another live engine owns this storage folder; the caller must not preempt it. */
export class StorageLockHeld extends Schema.TaggedError<
  StorageLockHeld,
  { readonly brand: unique symbol }
>()("StorageLockHeld", {
  storageFolder: Schema.String,
  /** The owner's port, as it wrote it. A CLI owner writes 0: it serves nothing. */
  port: Schema.Finite,
  instanceId: Schema.String,
  pid: Schema.Finite,
}) {}

/** The lock file could not be written or read; the storage folder itself is the problem. */
export class StorageLockFailed extends Schema.TaggedError<
  StorageLockFailed,
  { readonly brand: unique symbol }
>()("StorageLockFailed", {
  storageFolder: Schema.String,
  cause: Schema.Defect(),
}) {}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const NativeError = Schema.Struct({ code: Schema.String });
    return Schema.is(NativeError)(error) && error.code === "EPERM";
  }
}

/**
 * Whether the recorded owner still runs. A record with this process's pid but another start time
 * was left by an earlier run whose pid was reused, as a restarted container's entrypoint gets the
 * same pid every time.
 */
const isLiveOwner = (held: StorageLockRecord) =>
  Match.value(held.pid === process.pid).pipe(
    Match.when(true, () => held.startedAt === performance.timeOrigin),
    Match.when(false, () => processIsAlive(held.pid)),
    Match.exhaustive,
  );

/**
 * The port of the live app that owns this storage folder, or none: no lock, a stale one, or a CLI
 * owner, which serves nothing (port 0). `--port auto` finds the running engine with it.
 */
export const servingEnginePort = Effect.fnUntraced(function* (storageFolder: string) {
  const fs = yield* FileSystem.FileSystem;
  const held = yield* fs
    .readFileString(storageLockFile(storageFolder))
    .pipe(Effect.map(decodeLock), Effect.orElseSucceed(Option.none<StorageLockRecord>));
  return held.pipe(
    Option.filter((owner) => owner.port > 0 && isLiveOwner(owner)),
    Option.map((owner) => owner.port),
  );
});

/**
 * Takes the storage folder's lock for the calling Scope and releases it when the Scope closes.
 *
 * Fails with {@link StorageLockHeld} while another live engine owns the folder: the caller
 * reports it instead of taking the storage from a running engine.
 */
export const lockStorageFolder = Effect.fnUntraced(function* (options: {
  readonly storageFolder: string;
  readonly port: number;
  readonly instanceId: string;
}) {
  const { storageFolder, port, instanceId } = options;
  const fs = yield* FileSystem.FileSystem;
  const file = storageLockFile(storageFolder);
  const failed = <C>(cause: C) => StorageLockFailed.make({ storageFolder, cause });
  const record: StorageLockRecord = {
    pid: process.pid,
    startedAt: performance.timeOrigin,
    instanceId,
    port,
  };
  yield* fs
    .makeDirectory(storageFolder, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(failed));
  const encoded = yield* Schema.encodeEffect(lockJson)(record).pipe(Effect.mapError(failed));
  const create = fs.writeFileString(file, encoded, { flag: "wx", mode: 0o600 });
  const takeOverStale = fs.readFileString(file).pipe(
    Effect.map(decodeLock),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (held) =>
          Effect.fail(
            StorageLockHeld.make({
              storageFolder,
              port: held.port,
              instanceId: held.instanceId,
              pid: held.pid,
            }),
          ).pipe(Effect.when(Effect.succeed(isLiveOwner(held)))),
      }),
    ),
    Effect.andThen(fs.remove(file)),
    Effect.andThen(create),
  );
  yield* create.pipe(
    Effect.catchReason("PlatformError", "AlreadyExists", () => takeOverStale),
    Effect.mapError((error) => (Schema.is(StorageLockHeld)(error) ? error : failed(error))),
  );
  // The release removes the file only while this instance still owns it: a lock another owner
  // took over in the meantime is theirs to remove.
  yield* Effect.addFinalizer(() =>
    fs.readFileString(file).pipe(
      Effect.map(decodeLock),
      Effect.flatMap((held) =>
        fs
          .remove(file)
          .pipe(
            Effect.when(
              Effect.succeed(Option.exists(held, (owner) => owner.instanceId === instanceId)),
            ),
          ),
      ),
      Effect.ignore,
    ),
  );
});
