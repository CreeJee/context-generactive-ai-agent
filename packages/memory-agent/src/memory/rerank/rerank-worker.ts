import * as NodeWorkerRunner from "@effect/platform-node/NodeWorkerRunner";
import {
  Array as Arr,
  Cause,
  Effect,
  Exit,
  Fiber,
  HashMap,
  Layer,
  MutableRef,
  Option,
  PubSub,
  Schema,
  Scope,
  Stream,
} from "effect";
import { RpcServer } from "effect/rpc";
import { workerObservabilityLayer } from "../../runtime/worker-observability.ts";
import { nativeFailure, nativePromise, runNativeEffect } from "../../runtime/native-effect.ts";
import { ignoreLogged } from "../../runtime/logged-failures.ts";
import {
  downloadProgress,
  type LoadReport,
  plannedDownload,
} from "../embedding/download-progress.ts";
import { lengthBatches, paddedBatch, type PairTokens, pairTokens } from "./pairs.ts";
import { RerankLoadEvent, RerankRpcs, RerankWorkerData, RerankWorkerFailed } from "./rerank-rpc.ts";
import { memoryPrompts } from "../prompts.ts";
// The reranker in a worker thread: onnxruntime-node runs a session synchronously, so on the main
// thread a batch would hold up the requests the server is answering meanwhile.
import { createRequire } from "node:module";
import { workerData } from "node:worker_threads";
import type { Tensor as TensorType } from "@huggingface/transformers";

// The CommonJS build, resolved next to this file: in the package in a checkout, in the runtime
// folder in the executable.
const {
  AutoModelForSequenceClassification,
  AutoTokenizer,
  ModelRegistry,
  Tensor,
  env,
}: typeof import("@huggingface/transformers") = createRequire(import.meta.url)(
  "@huggingface/transformers",
);

const failure =
  (stage: RerankWorkerFailed["stage"]) =>
  <C>(cause: C) =>
    RerankWorkerFailed.make({ stage, reason: String(nativeFailure(Cause.fail(cause)).cause) });

/** The model returned more than one logit per pair: not a single-score reranker. */
class NotOneLogit extends Schema.TaggedError<NotOneLogit, { readonly brand: unique symbol }>()(
  "NotOneLogit",
  { dims: Schema.Array(Schema.Finite) },
) {}

/** The model's relevance logits for one batch of pairs, one per pair. */
// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const batchScores = Effect.fn("RerankWorker.batch")(function* (
  { tokenizer, model }: Pick<LoadedModel, "tokenizer" | "model">,
  pairs: ReadonlyArray<ReadonlyArray<number>>,
) {
  const batch = paddedBatch({ pairs, padId: tokenizer.pad_token_id });
  // An interrupted request still waits for its session run, so the worker never disposes of the
  // model while a run is in flight.
  const { logits } = yield* Effect.uninterruptible(
    nativePromise<{ readonly logits: TensorType }>(() =>
      model({
        input_ids: new Tensor("int64", batch.ids, [...batch.dims]),
        attention_mask: new Tensor("int64", batch.mask, [...batch.dims]),
      }),
    ),
  );
  const dims: ReadonlyArray<number> = logits.dims;
  if (dims[1] !== 1) return yield* NotOneLogit.make({ dims });
  return Array.from(logits.to("float32").data, Number);
});

/** The model's relevance logits for the query and each text, in order. */
const score = Effect.fn("RerankWorker.score")(function* (
  { tokenizer, model, pairs }: LoadedModel,
  query: string,
  texts: readonly string[],
) {
  // The tokens the model reads of each pair. Pairs that read the same are scored once.
  const read = pairs(query, texts);
  const keys = read.map((tokens) => tokens.join(","));
  const distinct = Arr.dedupe(keys);
  const unique = distinct.map((key) => read[keys.indexOf(key)]);
  const batches = lengthBatches(unique);
  const scored = yield* Effect.forEach(
    batches,
    (batch) =>
      batchScores(
        { tokenizer, model },
        batch.map((index) => unique[index]),
      ),
    { concurrency: 1 },
  );
  const scores = HashMap.fromIterable(
    batches.flatMap((batch, at) => batch.map((index, pair) => [index, scored[at][pair]] as const)),
  );
  yield* Effect.annotateCurrentSpan({ pairs: unique.length, batches: batches.length });
  return keys.map((key) =>
    Option.getOrElse(HashMap.get(scores, distinct.indexOf(key)), () => Number.NEGATIVE_INFINITY),
  );
});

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
const load = Effect.fn("RerankWorker.load")(function* (
  setup: RerankWorkerData,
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
  if (setup.allowDownloads) {
    yield* Effect.flatMap(
      plannedDownload({
        registry: ModelRegistry,
        modelId: setup.modelId,
        files: { dtype: "fp32", model_file_name: setup.modelFileName, device: "webgpu" },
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
  // WebGPU only: on the CPU a read's batch takes seconds, past the time a search can wait.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const modelScope = yield* Scope.fork(scope);
      const active = MutableRef.make(true);
      const attemptProgress = (report: LoadReport) => {
        if (MutableRef.get(active)) progress_callback(report);
      };
      const dispose = (
        loaded: Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>>,
      ) => nativePromise(() => loaded.dispose()).pipe(ignoreLogged("rerank_model_dispose_failed"));
      const model = yield* restore(
        awaitCancellable({
          work: nativePromise(() =>
            AutoModelForSequenceClassification.from_pretrained(setup.modelId, {
              dtype: "fp32",
              model_file_name: setup.modelFileName,
              device: "webgpu",
              local_files_only: localFilesOnly,
              session_options: { enableCpuMemArena: false },
              progress_callback: attemptProgress,
            }),
          ),
          onCancelledSuccess: dispose,
        }),
      ).pipe(
        Effect.tapError(() => markOfflineMissing),
        Effect.onInterrupt(() => Effect.sync(() => MutableRef.set(active, false))),
      );
      yield* Scope.addFinalizer(modelScope, dispose(model));
      const loaded = {
        tokenizer,
        model,
        pairs: pairTokens({ tokenizer, maxTokens: setup.maxTokens, cut: setup.pairCut }),
      };
      // The first run also compiles the device's kernels; a load that cannot run is no load.
      return yield* score(loaded, memoryPrompts.warmUp, [memoryPrompts.warmUp]).pipe(
        Effect.as(loaded),
        Effect.onError((cause) => Scope.close(modelScope, Exit.failCause(cause))),
      );
    }),
  );
});
interface LoadedModel {
  readonly tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
  readonly model: Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>>;
  readonly pairs: PairTokens;
}

const handlers = RerankRpcs.toLayer(
  Effect.gen(function* () {
    const setup = yield* Schema.decodeUnknownEffect(RerankWorkerData)(workerData).pipe(
      Effect.mapError(failure("load")),
    );
    // Loaded once per worker. The worker's scope disposes of the model when the host closes the
    // worker, so the onnxruntime session is released before the thread exits.
    const scope = yield* Scope.Scope;
    // transformers.js reports a load's progress synchronously; each report goes on to the `Load`
    // stream as it is.
    const reports = yield* PubSub.unbounded<LoadReport>();
    const progress = (report: LoadReport) => PubSub.publishUnsafe(reports, report);
    const model = yield* Effect.cached(
      load(setup, progress, scope).pipe(Effect.mapError(failure("load"))),
    );
    return RerankRpcs.of({
      Load: () =>
        downloadProgress(Stream.fromPubSub(reports)).pipe(
          Stream.map((each) => RerankLoadEvent.cases.downloading.make(each)),
          // Ends when the model has loaded.
          Stream.merge(Stream.fromEffect(Effect.as(model, RerankLoadEvent.cases.loaded.make({}))), {
            haltStrategy: "right",
          }),
        ),
      Score: ({ query, texts }) =>
        Effect.flatMap(model, (loaded) =>
          score(loaded, query, texts).pipe(Effect.mapError(failure("run"))),
        ),
    });
  }),
);

const protocol = RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(NodeWorkerRunner.layer));
// One request at a time: the session runs synchronously, and the host bounds requests the same way.
const server = RpcServer.layer(RerankRpcs, { concurrency: 1 }).pipe(
  Layer.provide(handlers),
  Layer.provide(protocol),
);

// The worker's failed spans go to the owner thread, which puts them in defect notices and
// reports under the run that caused them.
await runNativeEffect(Layer.launch(Layer.provide(server, workerObservabilityLayer)));
// Stop this worker thread once its Effect scope and ONNX finalizers have finished, so an
// interrupted download socket or detached transformers.js promise cannot keep the thread open
// or start a native session after shutdown.
process.exit(0);
