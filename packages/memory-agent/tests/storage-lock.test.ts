import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option, Schema, Scope, Exit } from "effect";
import { layer } from "@effect/vitest";
import { expect } from "vite-plus/test";
import {
  StorageLockRecord,
  lockStorageFolder,
  servingEnginePort,
  storageLockFile,
} from "../src/runtime/storage-lock.ts";

layer(NodeServices.layer)((it) => {
  it.effect("finds the port of the live app that owns the storage, and none once it lets go", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const storage = yield* fs.makeTempDirectoryScoped();
      expect(yield* servingEnginePort(storage)).toEqual(Option.none());
      const owner = yield* Scope.make();
      yield* Scope.provide(
        lockStorageFolder({ storageFolder: storage, port: 5180, instanceId: "app" }),
        owner,
      );
      expect(yield* servingEnginePort(storage)).toEqual(Option.some(5180));
      yield* Scope.close(owner, Exit.void);
      expect(yield* servingEnginePort(storage)).toEqual(Option.none());
    }).pipe(Effect.scoped),
  );

  it.effect("finds no engine behind a command's lock or a dead owner's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const storage = yield* fs.makeTempDirectoryScoped();
      // A writing memory command owns the storage but serves nothing.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* lockStorageFolder({ storageFolder: storage, port: 0, instanceId: "cli" });
          expect(yield* servingEnginePort(storage)).toEqual(Option.none());
        }),
      );
      // No process has this pid, so the record is stale.
      const stale = yield* Schema.encodeEffect(Schema.fromJsonString(StorageLockRecord))({
        pid: 2_147_483_646,
        instanceId: "gone",
        port: 5181,
      });
      yield* fs.writeFileString(storageLockFile(storage), stale);
      expect(yield* servingEnginePort(storage)).toEqual(Option.none());
    }).pipe(Effect.scoped),
  );
});
