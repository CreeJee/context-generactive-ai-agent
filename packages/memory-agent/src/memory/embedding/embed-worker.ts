import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import {
  Array as Arr,
  Cause,
  Effect,
  Exit,
  Fiber,
  Layer,
  MutableRef,
  Option,
  PubSub,
  Result,
  Scope,
  Stream,
} from "effect";
import { RpcServer, RpcWorker } from "effect/rpc";
import { nativeFailure, nativePromise } from "../../runtime/native-effect.ts";
import { ignoreLogged } from "../../runtime/logged-failures.ts";
import { serveModel } from "../model-process-script.ts";
import { ChunkingFailed, chunkText } from "./chunks.ts";
import { downloadProgress, type LoadReport, plannedDownload } from "./download-progress.ts";
import {
  EmbeddingRpcs,
  EmbeddingWorkerData,
  EmbeddingWorkerFailed,
  LoadEvent,
} from "./embedding-rpc.ts";
import type { EmbeddingDevice } from "./contracts.ts";
import type { EmbeddingOutput } from "./models.ts";
import { memoryPrompts } from "../prompts.ts";
// The embedding model in a process of its own (`../model-process.ts`): onnxruntime-node runs a
// session synchronously, so in the app every batch would hold up the requests the server is
// answering meanwhile, and only a process gives the model's memory back when it ends.
import { createRequire } from "node:module";
import type { Tensor } from "@huggingface/transformers";

// The CommonJS build, resolved next to this file: in the package in a checkout, in the runtime
// folder in the executable.
const {
  AutoConfig,
  AutoModel,
  AutoTokenizer,
  ModelRegistry,
  env,
}: typeof import("@huggingface/transformers") = createRequire(import.meta.url)(
  "@huggingface/transformers",
);

type LoadOptions = NonNullable<Parameters<typeof AutoModel.from_pretrained>[1]>;
/**
 * How onnxruntime runs the model on each device. WebGPU keeps freed buffers for reuse, by default
 * in size buckets that a varied backfill filled to 1.5 GB of GPU memory; released after each run
 * they took 0.55 GB, at the same speed and with the same vectors (2026-12-25).
 */
const sessionOptions = {
  cpu: { enableCpuMemArena: false },
  webgpu: {
    enableCpuMemArena: false,
    executionProviders: [{ name: "webgpu", storageBufferCacheMode: "lazyRelease" }],
  },
} satisfies Record<EmbeddingDevice, LoadOptions["session_options"]>;

const failure =
  (stage: EmbeddingWorkerFailed["stage"]) =>
  <C>(cause: C) =>
    EmbeddingWorkerFailed.make({ stage, reason: String(nativeFailure(Cause.fail(cause)).cause) });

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

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const load = Effect.fn("EmbeddingWorker.load")(function* (
  setup: EmbeddingWorkerData,
  progress_callback: (report: LoadReport) => void,
  scope: Scope.Scope,
) {
  const localFilesOnly = !setup.allowDownloads;
  const markOfflineMissing = Effect.sync(() => {
    if (localFilesOnly) progress_callback({ status: "unplanned" });
  });
  env.cacheDir = setup.cacheDir;
  env.localModelPath = setup.cacheDir;
  env.allowLocalModels = localFilesOnly;
  env.allowRemoteModels = setup.allowDownloads;
  // Read before the download is sized, which asks for it; a few kilobytes, not counted. Not read,
  // it was not cached and could not be downloaded: the download could not be sized either.
  const config = yield* nativePromise(() =>
    AutoConfig.from_pretrained(setup.modelId, { local_files_only: localFilesOnly }),
  ).pipe(Effect.tapError(() => Effect.sync(() => progress_callback({ status: "unplanned" }))));
  // A text-only load: without these configs the model loads no vision or audio encoder.
  if (setup.textOnly) Object.assign(config, { vision_config: null, audio_config: null });
  if (setup.allowDownloads) {
    yield* Effect.flatMap(
      plannedDownload({
        registry: ModelRegistry,
        modelId: setup.modelId,
        files: {
          config,
          dtype: "fp32",
          model_file_name: setup.modelFileName,
          device: setup.devices[0],
        },
      }),
      (plan) => Effect.sync(() => progress_callback(plan)),
    );
  }
  const tokenizer = yield* nativePromise(() =>
    AutoTokenizer.from_pretrained(setup.modelId, {
      local_files_only: localFilesOnly,
      progress_callback,
    }),
  ).pipe(Effect.tapError(() => markOfflineMissing));
  /** The model on `device`, once it has run; one that loaded and then failed is disposed of. */
  const onDevice = (device: EmbeddingWorkerData["devices"][number]) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const deviceScope = yield* Scope.fork(scope);
        const active = MutableRef.make(true);
        const attemptProgress = (report: LoadReport) => {
          if (MutableRef.get(active)) progress_callback(report);
        };
        const dispose = (loaded: Awaited<ReturnType<typeof AutoModel.from_pretrained>>) =>
          nativePromise(() => loaded.dispose()).pipe(
            ignoreLogged("embedding_model_dispose_failed", { device }),
          );
        const loaded = yield* restore(
          awaitCancellable({
            work: nativePromise(() =>
              AutoModel.from_pretrained(setup.modelId, {
                config,
                dtype: "fp32",
                model_file_name: setup.modelFileName,
                device,
                local_files_only: localFilesOnly,
                // A copy: transformers.js fills in the rest on the object it gets.
                session_options: { ...sessionOptions[device] },
                progress_callback: attemptProgress,
              }),
            ),
            onCancelledSuccess: dispose,
          }),
        ).pipe(
          Effect.tapError(() => markOfflineMissing),
          Effect.onInterrupt(() => Effect.sync(() => MutableRef.set(active, false))),
        );
        yield* Scope.addFinalizer(deviceScope, dispose(loaded));
        yield* nativePromise(() =>
          loaded(tokenizer([memoryPrompts.warmUp], { padding: true, truncation: true })),
        ).pipe(Effect.onError((cause) => Scope.close(deviceScope, Exit.failCause(cause))));
        return { tokenizer, model: loaded, device } as const;
      }),
    ).pipe(
      Effect.mapError((cause) => `${device}: ${String(nativeFailure(Cause.fail(cause)).cause)}`),
      Effect.result,
    );
  // The devices are tried in order until one works.
  const tried = yield* Stream.fromIterable(setup.devices).pipe(
    Stream.mapEffect(onDevice),
    Stream.takeUntil(Result.isSuccess),
    Stream.runCollect,
  );
  return yield* Option.match(Arr.findFirst(tried, Result.isSuccess), {
    onSome: ({ success }) => Effect.succeed(success),
    onNone: () => Effect.fail(new Cause.UnknownError(new Error(Arr.getFailures(tried).join("; ")))),
  });
});
type LoadedModel = Effect.Success<ReturnType<typeof load>>;

/**
 * The outputs the readers below use; a model has the ones its output kind reads. A half-precision
 * model's are 16-bit floats.
 */
interface ModelOutputs {
  readonly last_hidden_state: Tensor;
  readonly sentence_embedding: Tensor;
}

/** One row of the model's dimensions per text, read from the outputs. */
const vectors = {
  cls: ({ last_hidden_state: hidden }) => {
    const [batch, tokens, dimensions] = hidden.dims;
    const { data } = hidden.to("float32");
    // CLS pooling: the first token's hidden state is the sentence vector.
    return Float32Array.from({ length: batch * dimensions }, (_, at) =>
      Number(data[Math.trunc(at / dimensions) * tokens * dimensions + (at % dimensions)]),
    );
  },
  "sentence-embedding": ({ sentence_embedding: pooled }) =>
    Float32Array.from(pooled.to("float32").data, Number),
} satisfies Record<EmbeddingOutput, (outputs: ModelOutputs) => Float32Array>;

/** The batch's sentence vectors, one row per text, not yet normalized. */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const embed = Effect.fn("EmbeddingWorker.embed")(function* (
  { tokenizer, model }: LoadedModel,
  texts: readonly string[],
  { maxTokens, output }: EmbeddingWorkerData,
) {
  const inputs = tokenizer([...texts], { padding: true, truncation: true, max_length: maxTokens });
  // An interrupted request still waits for its session run, so the worker never disposes of the
  // model while a run is in flight.
  const outputs = yield* Effect.uninterruptible(nativePromise<ModelOutputs>(() => model(inputs)));
  // A model without the output its kind reads fails the request.
  return yield* Effect.try({
    try: () => vectors[output](outputs),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

const handlers = EmbeddingRpcs.toLayer(
  Effect.gen(function* () {
    const setup = yield* RpcWorker.initialMessage(EmbeddingWorkerData).pipe(
      Effect.mapError(failure("load")),
    );
    // Loaded once per worker; a failed load stays failed, and the host starts a new worker.
    // The worker's scope disposes of the model when the host closes the worker, so the
    // onnxruntime session is released before the process exits.
    const scope = yield* Scope.Scope;
    // transformers.js reports a load's progress synchronously; each report goes on to the `Load`
    // stream as it is.
    const reports = yield* PubSub.unbounded<LoadReport>();
    const progress = (report: LoadReport) => PubSub.publishUnsafe(reports, report);
    const model = yield* Effect.cached(
      load(setup, progress, scope).pipe(Effect.mapError(failure("load"))),
    );
    const run = <A, E>(work: (loaded: LoadedModel) => Effect.Effect<A, E>) =>
      Effect.flatMap(model, (loaded) => work(loaded).pipe(Effect.mapError(failure("run"))));
    return EmbeddingRpcs.of({
      Load: () =>
        downloadProgress(Stream.fromPubSub(reports)).pipe(
          Stream.map((each) => LoadEvent.cases.downloading.make(each)),
          // Ends when the model has loaded, with its device.
          Stream.merge(
            Stream.fromEffect(
              Effect.map(model, (loaded) => LoadEvent.cases.loaded.make({ device: loaded.device })),
            ),
            { haltStrategy: "right" },
          ),
        ),
      CountTokens: ({ texts }) =>
        run((loaded) =>
          Effect.try({
            try: () =>
              texts.map(
                (text) =>
                  loaded
                    .tokenizer(text, { truncation: true, max_length: setup.maxTokens })
                    .input_ids.dims.at(-1) ?? 0,
              ),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
      Embed: ({ texts }) => run((loaded) => embed(loaded, texts, setup)),
      // The tokenizer is synchronous: one text after another, nothing to overlap.
      Chunk: ({ texts }) =>
        run((loaded) =>
          Effect.forEach(
            texts,
            (text) =>
              chunkText(text, (part, specialTokens) =>
                Effect.try({
                  try: () =>
                    loaded.tokenizer.encode(part, { add_special_tokens: specialTokens }).length,
                  catch: () => ChunkingFailed.make({ reason: "tokenization-failed" }),
                }),
              ),
            { concurrency: 1 },
          ),
        ),
    });
  }),
);

const protocol = RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer));
// One request at a time: the session runs synchronously, and the host bounds requests the same way.
const server = RpcServer.layer(EmbeddingRpcs, { concurrency: 1 }).pipe(
  Layer.provide(handlers),
  Layer.provide(protocol),
);

serveModel(server);
