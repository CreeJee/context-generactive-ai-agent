// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import type { Worker as NodeThreadWorker } from "node:worker_threads";
import { Cause, Deferred, Effect, Exit, Layer, Scope } from "effect";
import * as EffectWorker from "effect/workers/Worker";
import { WorkerError, WorkerReceiveError } from "effect/workers/WorkerError";

/**
 * Worker platform for `onnxruntime-node` workers (`embed-worker`, `rerank-worker`).
 *
 * `@effect/platform-node`'s `NodeWorker.layer` calls `worker.terminate()` 5 s after sending the
 * close message (`[1]`). Terminating a thread (or exiting the host process) while an
 * `onnxruntime-node` native `loadModel` or `run` call is on the stack aborts the whole process
 * with an uncaught C++ `Napi::Error`. Closing here sends `[1]` and waits for the synchronous
 * native call and model disposal to finish cleanly.
 */
const onnxWorkerPlatform = Layer.succeed(EffectWorker.WorkerPlatform)(
  EffectWorker.makePlatform<NodeThreadWorker>()({
    setup({ scope, worker }) {
      const exitDeferred = Deferred.makeUnsafe<void>();
      worker.on("exit", () => {
        Deferred.doneUnsafe(exitDeferred, Exit.void);
      });
      return Effect.as(
        Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            if (Deferred.isDoneUnsafe(exitDeferred)) return Effect.void;
            worker.ref();
            return Effect.try({
              try: () => worker.postMessage([1]),
              catch: (cause) => new Cause.UnknownError(cause),
            }).pipe(Effect.ignoreCause, Effect.andThen(Deferred.await(exitDeferred)));
          }),
        ),
        worker,
      );
    },
    listen({ deferred, emit, port }) {
      port.on("message", (message) => {
        emit(message);
      });
      port.on("messageerror", (cause) => {
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(
            WorkerError.make({
              reason: WorkerReceiveError.make({
                message: "A messageerror event was emitted",
                cause,
              }),
            }),
          ),
        );
      });
      port.on("error", (cause) => {
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(
            WorkerError.make({
              reason: WorkerReceiveError.make({
                message: "An error event was emitted",
                cause,
              }),
            }),
          ),
        );
      });
      port.on("exit", (code) => {
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(
            WorkerError.make({
              reason: WorkerReceiveError.make({
                message: `The worker has exited with code: ${String(code)}`,
              }),
            }),
          ),
        );
      });
      return Effect.void;
    },
  }),
);

export const onnxWorkerLayer = (spawn: (id: number) => NodeThreadWorker) =>
  Layer.merge(EffectWorker.layerSpawner(spawn), onnxWorkerPlatform);
