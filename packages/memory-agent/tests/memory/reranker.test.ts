import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect";
import { TestClock } from "effect/testing";
import { StorageRoot } from "../../src/config/storage-root.ts";
import { modelIdleTime } from "../../src/memory/idle-release.ts";
import { Reranker } from "../../src/memory/rerank/reranker.ts";
import { modelScripts } from "../support/model-scripts.ts";
import { waitUntil } from "../support/wait-until.ts";

layer(NodeServices.layer)("reranker", (it) => {
  it.effect("ends its process after no use, and the next search's score loads it again", () =>
    Effect.gen(function* () {
      const { root, notes } = yield* modelScripts;
      const models = (yield* Path.Path).join(root, "models");
      yield* (yield* FileSystem.FileSystem).makeDirectory(models);
      const reranker = Context.get(
        yield* Layer.build(Reranker.localGpu.pipe(Layer.provide(StorageRoot.layer(root)))),
        Reranker,
      );
      const score = reranker.score("query", ["a", "bbb"]);
      // Loading for the first time, which can be a download, it answers none at once.
      expect(yield* score).toEqual(Option.none());
      const loaded = score.pipe(Effect.map(Option.isSome));
      // A process starts, which takes seconds on a machine busy with other checks.
      yield* TestClock.withLive(waitUntil(loaded, "the model loaded", 10_000));
      expect(yield* score).toEqual(Option.some([1, 3]));

      yield* TestClock.adjust(modelIdleTime);
      const released = notes(models).pipe(Effect.map((lines) => lines.includes("released")));
      yield* TestClock.withLive(waitUntil(released, "the model was released"));

      expect(yield* score).toEqual(Option.some([1, 3]));
      expect(yield* notes(models)).toEqual(["started", "released", "started"]);
    }).pipe(Effect.scoped),
  );
});
