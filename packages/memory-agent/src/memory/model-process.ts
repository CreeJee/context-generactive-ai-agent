// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { type ChildProcess, spawn } from "node:child_process";
import { isSea } from "node:sea";
import { Deferred, Effect, Exit, Layer, MutableRef, Option, type Schema, Scope } from "effect";
import { RpcClient, RpcWorker } from "effect/rpc";
import * as EffectWorker from "effect/workers/Worker";
import { WorkerError, WorkerReceiveError } from "effect/workers/WorkerError";
import { failedSpanRelay } from "../runtime/failed-spans.ts";
import { modelProcessArgument } from "../runtime/model-process-entry.ts";
import { runtimeWorker } from "../runtime/resources.ts";

/** Starts a model script: `node <script>`, or the executable told to run it. */
const start = (script: string): ChildProcess =>
  spawn(process.execPath, isSea() ? [modelProcessArgument, script] : [script], {
    // stdout can be a protocol (ACP) or a command's answer, so the script writes to stderr only.
    stdio: ["ignore", 2, 2, "ipc"],
    // Structured clone, as between threads: vectors cross as they are, not as JSON.
    serialization: "advanced",
    windowsHide: true,
    // Native host/SDK configuration boundary reads or forwards the host environment.
    env: {
      ...process.env,
      // macOS keeps large freed blocks for reuse. After a load those were the whole model file,
      // counted against the process for as long as it lived: 700 MB of the embedder's 2.5 GB.
      MallocLargeCache: "0",
    },
  });

const received = <C>(message: string, cause?: C) =>
  Exit.fail(WorkerError.make({ reason: WorkerReceiveError.make({ message, cause }) }));

/**
 * Child processes as RPC workers. `@effect/platform-node`'s `NodeWorker.layer` runs them too, but
 * takes every message for the protocol's; a model process also sends its failed spans, which go
 * to `isFailedSpan`.
 */
const processPlatform = (isFailedSpan: <M>(message: M) => boolean) =>
  EffectWorker.makePlatform<ChildProcess>()({
    setup: ({ scope, worker }) =>
      Effect.gen(function* () {
        const closeTimeout = yield* EffectWorker.CloseTimeout;
        const ended = Deferred.makeUnsafe<void>();
        worker.on("exit", () => Deferred.doneUnsafe(ended, Exit.void));
        // A process that never started has no exit to wait for.
        worker.on("error", () => {
          if (worker.pid === undefined) Deferred.doneUnsafe(ended, Exit.void);
        });
        // Asked to close, the script ends its running batch and releases the model. A process that
        // takes too long is killed, which harms nothing outside it.
        yield* Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            worker.ref();
            if (worker.connected) worker.send([1]);
            return Deferred.await(ended);
          }).pipe(
            Effect.timeoutOrElse({
              duration: closeTimeout,
              orElse: () => Effect.sync(() => void worker.kill("SIGKILL")),
            }),
          ),
        );
        return {
          postMessage: (message: Parameters<ChildProcess["send"]>[0]) => worker.send(message),
          worker,
        };
      }),
    listen: ({ deferred, emit, port: { worker } }) =>
      Effect.sync(() => {
        worker.on("message", (message) => {
          if (!isFailedSpan(message)) emit(message);
        });
        worker.on("error", (cause) =>
          Deferred.doneUnsafe(deferred, received("the process failed", cause)),
        );
        worker.on("exit", (code, signal) =>
          Deferred.doneUnsafe(deferred, received(`the process ended: ${signal ?? code}`)),
        );
      }),
  });

/**
 * A model script in a process of its own, as an RPC client's protocol, until the Scope closes.
 *
 * A process rather than a worker thread (2026-12-25), because ending it is what gives a model's
 * memory back. A thread that ended returned the GPU's buffers, but the native allocator kept up to
 * 1.5 GB of the 3 GB, more after each load. A crash in `onnxruntime-node` also ends only the
 * script, where it ended the app.
 */
export const modelProcess = Effect.fnUntraced(function* <S extends Schema.Constraint>(options: {
  readonly script: "embed-worker" | "rerank-worker";
  /** What the script is started with. */
  readonly schema: S;
  readonly data: S["Type"];
}) {
  const script = yield* runtimeWorker(options.script);
  const running = MutableRef.make(Option.none<ChildProcess>());
  const users = MutableRef.make(0);
  /** An idle script does not keep the app's process alive; one at work does. */
  const keepAlive = () => {
    const method = MutableRef.get(users) > 0 ? "ref" : "unref";
    Option.map(MutableRef.get(running), (child) => {
      child[method]();
      child.channel?.[method]();
    });
  };
  const spawner = EffectWorker.layerSpawner(() => {
    const child = start(script);
    MutableRef.set(running, Option.some(child));
    keepAlive();
    return child;
  });
  const platform = Layer.succeed(
    EffectWorker.WorkerPlatform,
    processPlatform(yield* failedSpanRelay),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolWorker({ size: 1, concurrency: 1 }).pipe(
      Layer.provide([
        spawner,
        platform,
        RpcWorker.layerInitialMessage(options.schema, Effect.succeed(options.data)),
      ]),
    ),
  );
  return {
    protocol,
    /** Keeps the app's process alive while `work` runs. */
    busy: <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          MutableRef.increment(users);
          keepAlive();
        }),
        () => work,
        () =>
          Effect.sync(() => {
            MutableRef.decrement(users);
            keepAlive();
          }),
      ),
  };
});
