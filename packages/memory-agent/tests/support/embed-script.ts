/**
 * Stands in for `embed-worker.ts` in a process of its own: the same server without a model. What
 * it does goes to the `notes` file of the cache folder it is started with, a line each.
 */
import { NodeFileSystem } from "@effect/platform-node";
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import { Effect, FileSystem, Layer, Stream } from "effect";
import { RpcServer, RpcWorker } from "effect/rpc";
import {
  EmbeddingRpcs,
  EmbeddingWorkerData,
  EmbeddingWorkerFailed,
  LoadEvent,
} from "../../src/memory/embedding/embedding-rpc.ts";
import { serveModel } from "../../src/memory/model-process-script.ts";

const handlers = EmbeddingRpcs.toLayer(
  Effect.gen(function* () {
    const { cacheDir } = yield* Effect.orDie(RpcWorker.initialMessage(EmbeddingWorkerData));
    const fs = yield* FileSystem.FileSystem;
    const note = (line: string) =>
      Effect.orDie(fs.writeFileString(`${cacheDir}/notes`, `${line}\n`, { flag: "a" }));
    yield* Effect.acquireRelease(note("started"), () => note("released"));
    return EmbeddingRpcs.of({
      Load: () => Stream.succeed(LoadEvent.cases.loaded.make({ device: "cpu" })),
      CountTokens: () =>
        Effect.fail(EmbeddingWorkerFailed.make({ stage: "run", reason: "no tokenizer" })).pipe(
          Effect.withSpan("EmbeddingWorker.count", { attributes: { texts: 1 } }),
        ),
      // Runs to its end whoever stops waiting, as a session's run does.
      Embed: ({ texts }) =>
        Effect.gen(function* () {
          yield* note("batch began");
          yield* Effect.sleep("150 millis");
          yield* note("batch ended");
          return Float32Array.from(texts, (text) => text.length);
        }).pipe(Effect.uninterruptible),
      Chunk: () => Effect.sync(() => process.exit(3)),
    });
  }),
);

serveModel(
  RpcServer.layer(EmbeddingRpcs, { concurrency: 1 }).pipe(
    Layer.provide(handlers),
    Layer.provide(NodeFileSystem.layer),
    Layer.provide(RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer))),
  ),
);
