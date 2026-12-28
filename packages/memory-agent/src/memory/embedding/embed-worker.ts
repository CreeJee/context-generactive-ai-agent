import { Array as Arr, Cause, Effect, Layer, Option, Result, Schema, Scope, Stream } from "effect";
import { RpcServer } from "effect/rpc";
import { nativePromise } from "../../runtime/native-effect.ts";
import { ignoreLogged } from "../../runtime/logged-failures.ts";
import {
  loadedModel,
  loadReports,
  modelFiles,
  nativeReason,
  serveUntilClosed,
  transformers,
} from "../onnx-worker-thread.ts";
import { ChunkingFailed, chunkText } from "./chunks.ts";
import type { LoadReport } from "./download-progress.ts";
import {
  EmbeddingRpcs,
  EmbeddingWorkerData,
  EmbeddingWorkerFailed,
  LoadEvent,
} from "./embedding-rpc.ts";
import type { EmbeddingOutput } from "./models.ts";
import { memoryPrompts } from "../prompts.ts";
// The embedding model in a worker thread (`onnx-worker-thread.ts`).
import { workerData } from "node:worker_threads";
import type { Tensor } from "@huggingface/transformers";

const { AutoConfig, AutoModel } = transformers;

const failure =
  (stage: EmbeddingWorkerFailed["stage"]) =>
  <C>(cause: C) =>
    EmbeddingWorkerFailed.make({ stage, reason: nativeReason(cause) });

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const load = Effect.fn("EmbeddingWorker.load")(function* (
  setup: EmbeddingWorkerData,
  report: (each: LoadReport) => void,
  scope: Scope.Scope,
) {
  const files = modelFiles({ setup, report });
  // Read before the download is sized, which asks for it; a few kilobytes, not counted. Not read,
  // it was not cached and could not be downloaded: the download could not be sized either.
  const config = yield* nativePromise(() =>
    AutoConfig.from_pretrained(setup.modelId, { local_files_only: files.localFilesOnly }),
  ).pipe(Effect.tapError(() => Effect.sync(() => report({ status: "unplanned" }))));
  // A text-only load: without these configs the model loads no vision or audio encoder.
  if (setup.textOnly) Object.assign(config, { vision_config: null, audio_config: null });
  yield* files.reportPlan({
    config,
    dtype: "fp32",
    model_file_name: setup.modelFileName,
    device: setup.devices[0],
  });
  const tokenizer = yield* files.tokenizer;
  /** The model on `device`, once it has run. */
  const onDevice = (device: EmbeddingWorkerData["devices"][number]) =>
    loadedModel({
      scope,
      files,
      report,
      load: (options) =>
        AutoModel.from_pretrained(setup.modelId, {
          ...options,
          config,
          model_file_name: setup.modelFileName,
          device,
        }),
      warmUp: (model) =>
        nativePromise(() =>
          model(tokenizer([memoryPrompts.warmUp], { padding: true, truncation: true })),
        ),
      ignoreDisposeFailure: ignoreLogged("embedding_model_dispose_failed", { device }),
    }).pipe(
      Effect.mapBoth({
        onSuccess: (model) => ({ tokenizer, model, device }) as const,
        onFailure: (cause) => `${device}: ${nativeReason(cause)}`,
      }),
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
    const setup = yield* Schema.decodeUnknownEffect(EmbeddingWorkerData)(workerData).pipe(
      Effect.mapError(failure("load")),
    );
    // Loaded once per worker; a failed load stays failed, and the host starts a new worker.
    // The worker's scope disposes of the model when the host closes the worker, so the
    // onnxruntime session is released before the thread exits rather than left to process exit.
    const scope = yield* Scope.Scope;
    const { report, events } = yield* loadReports;
    const model = yield* Effect.cached(
      load(setup, report, scope).pipe(Effect.mapError(failure("load"))),
    );
    const run = <A, E>(work: (loaded: LoadedModel) => Effect.Effect<A, E>) =>
      Effect.flatMap(model, (loaded) => work(loaded).pipe(Effect.mapError(failure("run"))));
    return EmbeddingRpcs.of({
      // Ends when the model has loaded, with its device.
      Load: () =>
        events<LoadEvent, EmbeddingWorkerFailed>({
          downloading: (each) => LoadEvent.cases.downloading.make(each),
          loaded: Effect.map(model, ({ device }) => LoadEvent.cases.loaded.make({ device })),
        }),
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

// One request at a time: the session runs synchronously, and the host bounds requests the same way.
await serveUntilClosed(
  RpcServer.layer(EmbeddingRpcs, { concurrency: 1 }).pipe(Layer.provide(handlers)),
);
