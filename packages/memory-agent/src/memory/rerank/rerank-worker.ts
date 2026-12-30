import { Effect, Layer, Schema, Scope } from "effect";
import { RpcServer } from "effect/rpc";
import { nativePromise } from "../../runtime/native-effect.ts";
import { ignoreLogged } from "../../runtime/logged-failures.ts";
import type { LoadReport } from "../embedding/download-progress.ts";
import {
  loadedModel,
  loadReports,
  modelFiles,
  nativeReason,
  serveUntilClosed,
  transformers,
} from "../onnx-worker-thread.ts";
import { paddedBatch, type PairTokens, pairTokens, scoredInBatches } from "./pairs.ts";
import { RerankLoadEvent, RerankRpcs, RerankWorkerData, RerankWorkerFailed } from "./rerank-rpc.ts";
import { memoryPrompts } from "../prompts.ts";
// The reranker in a worker thread (`onnx-worker-thread.ts`).
import { workerData } from "node:worker_threads";
import type {
  PreTrainedModel,
  PreTrainedTokenizer,
  Tensor as TensorType,
} from "@huggingface/transformers";

const { AutoModelForSequenceClassification, Tensor } = transformers;

const failure =
  (stage: RerankWorkerFailed["stage"]) =>
  <C>(cause: C) =>
    RerankWorkerFailed.make({ stage, reason: nativeReason(cause) });

interface LoadedModel {
  readonly tokenizer: PreTrainedTokenizer;
  readonly model: PreTrainedModel;
  readonly pairs: PairTokens;
}

/** The model did not return one logit per pair: not a single-score reranker. */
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
  if (dims[0] !== pairs.length || dims[1] !== 1) return yield* NotOneLogit.make({ dims });
  return Array.from(logits.to("float32").data, Number);
});

/** The model's relevance logits for the query and each text, in order. */
const score = Effect.fn("RerankWorker.score")(function* (
  { tokenizer, model, pairs }: LoadedModel,
  query: string,
  texts: readonly string[],
) {
  return yield* scoredInBatches(pairs(query, texts), (batch) =>
    batchScores({ tokenizer, model }, batch),
  );
});

// Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
const load = Effect.fn("RerankWorker.load")(function* (
  setup: RerankWorkerData,
  report: (each: LoadReport) => void,
  scope: Scope.Scope,
) {
  const files = modelFiles({ setup, report });
  // WebGPU only: on the CPU a read's batch takes seconds, past the time a search can wait.
  const device = "webgpu";
  yield* files.reportPlan({ dtype: "fp32", model_file_name: setup.modelFileName, device });
  const tokenizer = yield* files.tokenizer;
  const pairs = pairTokens({ tokenizer, maxTokens: setup.maxTokens, cut: setup.pairCut });
  const model = yield* loadedModel({
    scope,
    files,
    report,
    load: (options) =>
      AutoModelForSequenceClassification.from_pretrained(setup.modelId, {
        ...options,
        model_file_name: setup.modelFileName,
        device,
      }),
    warmUp: (loaded) =>
      score({ tokenizer, model: loaded, pairs }, memoryPrompts.warmUp, [memoryPrompts.warmUp]),
    ignoreDisposeFailure: ignoreLogged("rerank_model_dispose_failed"),
  });
  return { tokenizer, model, pairs } satisfies LoadedModel;
});

const handlers = RerankRpcs.toLayer(
  Effect.gen(function* () {
    const setup = yield* Schema.decodeUnknownEffect(RerankWorkerData)(workerData).pipe(
      Effect.mapError(failure("load")),
    );
    // Loaded once per worker. The worker's scope disposes of the model when the host closes the
    // worker, so the onnxruntime session is released before the thread exits.
    const scope = yield* Scope.Scope;
    const { report, events } = yield* loadReports;
    const model = yield* Effect.cached(
      load(setup, report, scope).pipe(Effect.mapError(failure("load"))),
    );
    return RerankRpcs.of({
      // Ends when the model has loaded.
      Load: () =>
        events<RerankLoadEvent, RerankWorkerFailed>({
          downloading: (each) => RerankLoadEvent.cases.downloading.make(each),
          loaded: Effect.as(model, RerankLoadEvent.cases.loaded.make({})),
        }),
      Score: ({ query, texts }) =>
        Effect.flatMap(model, (loaded) =>
          score(loaded, query, texts).pipe(Effect.mapError(failure("run"))),
        ),
    });
  }),
);

// One request at a time: the session runs synchronously, and the host bounds requests the same way.
await serveUntilClosed(
  RpcServer.layer(RerankRpcs, { concurrency: 1 }).pipe(Layer.provide(handlers)),
);
