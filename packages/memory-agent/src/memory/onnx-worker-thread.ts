import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import { Cause, Effect, Exit, Fiber, Layer, MutableRef, PubSub, Scope, Stream } from "effect";
import { RpcServer } from "effect/rpc";
import { nativeFailure, nativePromise, runNativeEffect } from "../runtime/native-effect.ts";
import { workerObservabilityLayer } from "../runtime/worker-observability.ts";
import type { DownloadProgress } from "./embedding/contracts.ts";
import {
  downloadProgress,
  type LoadReport,
  type PlannedFiles,
  plannedDownload,
} from "./embedding/download-progress.ts";
// What the model workers (`embed-worker`, `rerank-worker`) do alike inside their thread: load a
// model so that a cancelled load leaves nothing behind, report its download, and serve requests
// until the host closes the worker. onnxruntime-node runs a session synchronously, so on the main
// thread every batch would hold up the requests the server is answering meanwhile.
import { createRequire } from "node:module";
import type { PreTrainedModel, PretrainedModelOptions } from "@huggingface/transformers";

/**
 * The CommonJS build, resolved next to this file: in the package in a source checkout, in the runtime
 * folder in the executable.
 */
export const transformers: typeof import("@huggingface/transformers") = createRequire(
  import.meta.url,
)("@huggingface/transformers");

/** What a native call failed with, in words. */
export const nativeReason = <C>(cause: C) => String(nativeFailure(Cause.fail(cause)).cause);

/**
 * What a load reports, from transformers.js's synchronous callback to the worker's `Load` stream:
 * the download as it goes, until the model has loaded.
 */
export const loadReports = Effect.map(PubSub.unbounded<LoadReport>(), (reports) => ({
  report: (each: LoadReport): void => {
    PubSub.publishUnsafe(reports, each);
  },
  events: <Event, E>({
    downloading,
    loaded,
  }: {
    readonly downloading: (progress: DownloadProgress) => Event;
    readonly loaded: Effect.Effect<Event, E>;
  }) =>
    downloadProgress(Stream.fromPubSub(reports)).pipe(
      Stream.map(downloading),
      Stream.merge(Stream.fromEffect(loaded), { haltStrategy: "right" }),
    ),
}));

/** Points transformers.js at the worker's model files, and reads what every kind of model needs. */
export const modelFiles = ({
  setup,
  report,
}: {
  readonly setup: {
    readonly cacheDir: string;
    readonly allowDownloads: boolean;
    readonly modelId: string;
  };
  readonly report: (each: LoadReport) => void;
}) => {
  const { AutoTokenizer, ModelRegistry, env } = transformers;
  const localFilesOnly = !setup.allowDownloads;
  env.cacheDir = setup.cacheDir;
  env.localModelPath = setup.cacheDir;
  env.allowLocalModels = localFilesOnly;
  env.allowRemoteModels = setup.allowDownloads;
  /** A file that is not cached when nothing may be downloaded: the load has no size to report. */
  const reportMissing = Effect.sync(() => {
    if (localFilesOnly) report({ status: "unplanned" });
  });
  return {
    localFilesOnly,
    reportMissing,
    /** Reports the files the load will download, before it starts. */
    reportPlan: (files: PlannedFiles) =>
      setup.allowDownloads
        ? plannedDownload({ registry: ModelRegistry, modelId: setup.modelId, files }).pipe(
            Effect.map(report),
          )
        : Effect.void,
    tokenizer: nativePromise(() =>
      AutoTokenizer.from_pretrained(setup.modelId, {
        local_files_only: localFilesOnly,
        progress_callback: report,
      }),
    ).pipe(Effect.tapError(() => reportMissing)),
  };
};

/**
 * Waits for native work that cannot be stopped. A wait that is cancelled leaves the work to end on
 * its own, and hands what it then made to `onCancelledSuccess`.
 */
const awaitCancellable = <A, E>({
  work,
  onCancelledSuccess,
}: {
  readonly work: Effect.Effect<A, E>;
  readonly onCancelledSuccess: (value: A) => Effect.Effect<void>;
}) =>
  Effect.uninterruptibleMask((restore) => {
    const cancelled = MutableRef.make(false);
    return work.pipe(
      Effect.filterOrElse(
        () => !MutableRef.get(cancelled),
        (value) => Effect.andThen(onCancelledSuccess(value), Effect.interrupt),
      ),
      Effect.forkDetach,
      Effect.flatMap((fiber) =>
        restore(Fiber.join(fiber)).pipe(
          Effect.onInterrupt(() => Effect.sync(() => MutableRef.set(cancelled, true))),
        ),
      ),
    );
  });

/**
 * A model kept in `scope` once it has loaded and run: a load that cannot run is no load, and its
 * model is disposed of. The first run also compiles the device's kernels.
 */
export const loadedModel = <E>({
  scope,
  files,
  report,
  load,
  warmUp,
  ignoreDisposeFailure,
}: {
  readonly scope: Scope.Scope;
  readonly files: Pick<ReturnType<typeof modelFiles>, "localFilesOnly" | "reportMissing">;
  readonly report: (each: LoadReport) => void;
  readonly load: (options: PretrainedModelOptions) => Promise<PreTrainedModel>;
  readonly warmUp: (model: PreTrainedModel) => Effect.Effect<unknown, E>;
  readonly ignoreDisposeFailure: <A>(
    dispose: Effect.Effect<A, Cause.UnknownError>,
  ) => Effect.Effect<void>;
}) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const modelScope = yield* Scope.fork(scope);
      // A cancelled load goes on by itself, and what it still reports is of no load.
      const active = MutableRef.make(true);
      const dispose = (model: PreTrainedModel) =>
        ignoreDisposeFailure(nativePromise(() => model.dispose()));
      const model = yield* restore(
        awaitCancellable({
          work: nativePromise(() =>
            load({
              dtype: "fp32",
              local_files_only: files.localFilesOnly,
              session_options: { enableCpuMemArena: false },
              progress_callback: (each: LoadReport) => {
                if (MutableRef.get(active)) report(each);
              },
            }),
          ),
          onCancelledSuccess: dispose,
        }),
      ).pipe(
        Effect.tapError(() => files.reportMissing),
        Effect.onInterrupt(() => Effect.sync(() => MutableRef.set(active, false))),
      );
      yield* Scope.addFinalizer(modelScope, dispose(model));
      yield* warmUp(model).pipe(
        Effect.onError((cause) => Scope.close(modelScope, Exit.failCause(cause))),
      );
      return model;
    }),
  );

const protocol = RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer));

/** Serves the worker's requests until the host closes it, then ends the thread. */
export const serveUntilClosed = <E>(server: Layer.Layer<never, E, RpcServer.Protocol>) =>
  runNativeEffect(
    // The worker's failed spans go to the owner thread, which puts them in defect notices and
    // reports under the run that caused them.
    Layer.launch(server.pipe(Layer.provide(protocol), Layer.provide(workerObservabilityLayer))),
  ).then(() => {
    // Stop this worker thread once its Effect scope and ONNX finalizers have finished, so an
    // interrupted download socket or detached transformers.js promise cannot keep the thread open
    // or start a native session after shutdown.
    process.exit(0);
  });
