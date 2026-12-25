import { fork } from "node:child_process";
import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect, Exit, HashMap, Layer, Path, Queue, Scope } from "effect";
import { RpcClient } from "effect/rpc";
import { EmbeddingRpcs, EmbeddingWorkerData } from "../../src/memory/embedding/embedding-rpc.ts";
import { modelProcess } from "../../src/memory/model-process.ts";
import { FailedSpans, failedSpansLayer, runSpanAttribute } from "../../src/runtime/failed-spans.ts";
import { modelProcessArgument } from "../../src/runtime/model-process-entry.ts";
import { modelScripts } from "../support/model-scripts.ts";
import { waitUntil } from "../support/wait-until.ts";

/** A client of the stand-in embedding script, running in a process of its own. */
const embedScript = Effect.fnUntraced(function* (cacheDir: string) {
  const { protocol } = yield* modelProcess({
    script: "embed-worker",
    schema: EmbeddingWorkerData,
    data: {
      cacheDir,
      allowDownloads: false,
      modelId: "none",
      modelFileName: "none",
      output: "cls",
      textOnly: true,
      maxTokens: 1,
      devices: ["cpu"],
    },
  });
  return yield* RpcClient.make(EmbeddingRpcs).pipe(Effect.provide(protocol));
});

// Live services: the scripts are real processes.
layer(Layer.merge(NodeServices.layer, failedSpansLayer), { excludeTestServices: true })(
  "model process",
  (it) => {
    it.effect("closing waits for the running batch and the model's release", () =>
      Effect.gen(function* () {
        const { root, notes } = yield* modelScripts;
        const scope = yield* Scope.make();
        const client = yield* Scope.provide(embedScript(root), scope);
        // Vectors cross the process boundary as they are.
        expect(yield* client.Embed({ texts: ["세 글자", "b"] })).toEqual(Float32Array.of(4, 1));
        yield* Effect.forkChild(client.Embed({ texts: ["again"] }), { startImmediately: true });
        yield* waitUntil(
          Effect.map(notes(root), (lines) => lines.length === 4),
          "the second batch began",
        );
        yield* Scope.close(scope, Exit.void);
        expect(yield* notes(root)).toEqual([
          "started",
          "batch began",
          "batch ended",
          "batch began",
          "batch ended",
          "released",
        ]);
      }),
    );

    it.effect("a process that dies fails its request instead of leaving it waiting", () =>
      Effect.gen(function* () {
        const { root } = yield* modelScripts;
        const client = yield* embedScript(root);
        expect(yield* Effect.flip(client.Chunk({ texts: ["x"] }))).toMatchObject({
          _tag: "RpcClientError",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("a failure in the process is recorded under the run that caused it", () =>
      Effect.gen(function* () {
        const { root } = yield* modelScripts;
        const client = yield* embedScript(root);
        yield* Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan(runSpanAttribute, "run-of-a-model");
          yield* client.CountTokens({ texts: ["x"] });
        }).pipe(Effect.withSpan("AgentChat.start"), Effect.exit);
        const recorder = yield* FailedSpans;
        const failed = Effect.map(recorder.ofRuns(["run-of-a-model"]), (runs) =>
          Arr.fromOption(HashMap.get(runs, "run-of-a-model"))
            .flat()
            .filter(({ path }) => path.at(-1) === "EmbeddingWorker.count"),
        );
        yield* waitUntil(Effect.map(failed, Arr.isArrayNonEmpty), "the failed span arrived");
        expect(yield* failed).toMatchObject([
          { failure: "EmbeddingWorkerFailed", attributes: { texts: 1 } },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("the executable runs a script it is told to, until its owner is gone", () =>
      Effect.gen(function* () {
        const { root } = yield* modelScripts;
        const path = yield* Path.Path;
        const entry = path.join(import.meta.dirname, "..", "support", "model-process-entry.ts");
        const seen = yield* Queue.unbounded<string>();
        const started = (args: readonly string[]) => {
          const child = fork(entry, args, { serialization: "advanced" });
          child.on("message", (message) => Queue.offerUnsafe(seen, JSON.stringify(message)));
          child.on("exit", (code, signal) => Queue.offerUnsafe(seen, String(signal ?? code)));
          return child;
        };
        const child = started([modelProcessArgument, path.join(root, "embed-worker.mjs")]);
        // The worker protocol's greeting: the script serves.
        expect(yield* Queue.take(seen)).toBe("[0]");
        child.disconnect();
        expect(yield* Queue.take(seen)).toBe("SIGKILL");
        // Without the argument it is the app that would start.
        started(["--port", "5174"]);
        expect(yield* Queue.take(seen)).toBe("9");
      }).pipe(Effect.scoped),
    );
  },
);
