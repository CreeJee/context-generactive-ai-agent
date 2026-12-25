/**
 * Stands in for `rerank-worker.ts` in a process of its own: the same server without a model, which
 * scores a text by its length. Each load and release is a line of the cache folder's `notes` file.
 */
import { NodeFileSystem } from "@effect/platform-node";
import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import { Effect, FileSystem, Layer, Stream } from "effect";
import { RpcServer, RpcWorker } from "effect/rpc";
import { serveModel } from "../../src/memory/model-process-script.ts";
import {
  RerankLoadEvent,
  RerankRpcs,
  RerankWorkerData,
} from "../../src/memory/rerank/rerank-rpc.ts";

const handlers = RerankRpcs.toLayer(
  Effect.gen(function* () {
    const { cacheDir } = yield* Effect.orDie(RpcWorker.initialMessage(RerankWorkerData));
    const fs = yield* FileSystem.FileSystem;
    const note = (line: string) =>
      Effect.orDie(fs.writeFileString(`${cacheDir}/notes`, `${line}\n`, { flag: "a" }));
    yield* Effect.acquireRelease(note("started"), () => note("released"));
    return RerankRpcs.of({
      Load: () => Stream.succeed(RerankLoadEvent.cases.loaded.make({})),
      Score: ({ texts }) => Effect.succeed(texts.map((text) => text.length)),
    });
  }),
);

serveModel(
  RpcServer.layer(RerankRpcs, { concurrency: 1 }).pipe(
    Layer.provide(handlers),
    Layer.provide(NodeFileSystem.layer),
    Layer.provide(RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer))),
  ),
);
