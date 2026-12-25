import { NodePath } from "@effect/platform-node";
import {
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Path,
  Ref,
  ScopedRef,
  Semaphore,
  Stream,
} from "effect";
import { RpcClient, type RpcClientError } from "effect/rpc";
import { StorageRoot } from "../../config/storage-root.ts";
import { logFailure } from "../../runtime/logged-failures.ts";
import { modelProcess } from "../model-process.ts";
import { releaseWhenIdle } from "../idle-release.ts";
import {
  type DownloadReport,
  ModelDownloads,
  modelDownloadsAllowed,
} from "../embedding/downloads.ts";
import { Embedder, EmbedderRuntime } from "../embedding/embedder.ts";
import { PairCut } from "./pairs.ts";
import { RerankLoadEvent, RerankRpcs, RerankWorkerData, RerankWorkerFailed } from "./rerank-rpc.ts";

/**
 * The reranker the app runs: nlpai-lab/KURE-Reranker-nano, a Korean and English cross-encoder,
 * exported to ONNX because the original publishes only safetensors. Its fp16 file on WebGPU with
 * 192 tokens per pair took the search set's nDCG@10 from 0.400 to 0.581 at p50 ~1 s
 * (docs/decisions.md, 2026-11-06).
 */
export const rerankModel = {
  id: "CreeJee/KURE-Reranker-nano-ONNX",
  file: "model_fp16",
  maxTokens: 192,
  // The query is read whole and the text gets what is left, from the part closest to the query.
  // Cutting a long query to make room for the text scored below not reranking at all, and reading
  // the text's beginning scored below its closest part (docs/memory-search-measurements.md,
  // "rerank 입력 방식" and "rerank 속도").
  pairCut: PairCut.cases["closest-part"].make({}),
} as const;

/**
 * How long a search waits for the scores: the time a search's native read gets. A batch past it
 * runs to its end in the worker, and the search keeps its own order.
 */
const rerankBudget = Duration.seconds(2);

/**
 * How long a search waits for a reranker that was released after no use to load again, about 1.5 s
 * on the machine measured. Unlike a first load, it never waits for a download.
 */
const wakeBudget = Duration.seconds(6);

export interface RerankerApi {
  /**
   * One relevance score per text for the query, in order, higher is more relevant. None when the
   * reranker cannot answer in time: still loading, not running on this machine, failed, or past
   * its budget.
   */
  readonly score: (
    query: string,
    texts: readonly string[],
  ) => Effect.Effect<Option.Option<readonly number[]>>;
  /** Loads the model again, in the background, when it is off after a failed load. */
  readonly retry: Effect.Effect<void>;
  /**
   * Loads the model again, in the background, when it was released after no use. A search says so
   * before it has the texts to score, so the load runs beside its reads.
   */
  readonly wake: Effect.Effect<void>;
}

/** The running worker as the host uses it. */
interface RerankSession {
  readonly score: (
    query: string,
    texts: readonly string[],
  ) => Effect.Effect<readonly number[], RerankWorkerFailed>;
  /** Keeps the app's process alive while `work` runs; an idle worker must not. */
  readonly busy: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * The worker process behind the reranker, with its model loaded; the load's download goes to
 * `report`. Transport failures mean it is gone.
 */
const rpcSession = (data: RerankWorkerData, report: DownloadReport) =>
  Effect.gen(function* () {
    const lost = <C>(cause: C) => RerankWorkerFailed.make({ stage: "lost", reason: String(cause) });
    const { protocol, busy } = yield* modelProcess({
      script: "rerank-worker",
      schema: RerankWorkerData,
      data,
    }).pipe(Effect.mapError(lost));
    const client = yield* RpcClient.make(RerankRpcs).pipe(Effect.provide(protocol));
    const call = <A>(
      effect: Effect.Effect<A, RerankWorkerFailed | RpcClientError.RpcClientError>,
    ) => effect.pipe(Effect.catchTag("RpcClientError", (error) => Effect.fail(lost(error))));
    yield* client
      .Load()
      .pipe(
        Stream.runForEach(
          RerankLoadEvent.match({ downloading: report.progress, loaded: () => Effect.void }),
        ),
        call,
        busy,
        Effect.onExit(report.ended),
      );
    return {
      score: (query, texts) => call(client.Score({ query, texts })),
      busy,
    } satisfies RerankSession;
  });

/**
 * Where the reranker is: loading in the background, ready, released after no use, loading again
 * after that, or not available until a restart.
 */
type RerankState = Data.TaggedEnum<{
  loading: {};
  ready: { readonly session: RerankSession };
  asleep: {};
  waking: { readonly ended: Deferred.Deferred<void> };
  unavailable: {};
}>;
const RerankState = Data.taggedEnum<RerankState>();

/**
 * The reranker in a worker process on WebGPU, loaded in the background when the layer is built: the
 * first start downloads the model, and a search never waits for that. After `modelIdleTime` without
 * a search the process ends, and the next search loads the model again and waits for it. A worker
 * that fails to load or is lost leaves the reranker off until the app restarts or a retry loads it
 * again.
 */
const makeLocal = Effect.gen(function* () {
  const storage = yield* StorageRoot;
  const paths = yield* Path.Path;
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<RerankState>(RerankState.loading());
  const sessionRef = yield* ScopedRef.make(() => Option.none<RerankSession>());
  const unavailable = (error: RerankWorkerFailed) =>
    Effect.andThen(
      logFailure("reranker_unavailable", { stage: error.stage })(error),
      ScopedRef.set(sessionRef, Effect.succeed(Option.none<RerankSession>())).pipe(
        Effect.andThen(Ref.set(state, RerankState.unavailable())),
      ),
    );
  const data: RerankWorkerData = {
    cacheDir: paths.join(storage.path, "models"),
    allowDownloads: yield* modelDownloadsAllowed,
    modelId: rerankModel.id,
    modelFileName: rerankModel.file,
    maxTokens: rerankModel.maxTokens,
    pairCut: rerankModel.pairCut,
  };
  const report = yield* ModelDownloads.report("rerank", rerankModel.id);
  // ONNX inference cannot be interrupted in place: a batch runs to its end, holding the worker.
  const oneRequest = yield* Semaphore.make(1);
  const used = yield* releaseWhenIdle(
    // Under the permit, so no batch is using the session it closes.
    Ref.modify(state, (current) =>
      RerankState.$is("ready")(current) ? [true, RerankState.asleep()] : [false, current],
    ).pipe(
      Effect.flatMap((idle) =>
        Effect.when(
          ScopedRef.set(sessionRef, Effect.succeed(Option.none<RerankSession>())),
          Effect.succeed(idle),
        ),
      ),
      Effect.asVoid,
      oneRequest.withPermits(1),
      Effect.withSpan("Reranker.releaseIdle"),
    ),
  );
  const load = ScopedRef.set(
    sessionRef,
    Effect.interruptible(rpcSession(data, report)).pipe(
      Effect.tap((session) => Ref.set(state, RerankState.ready({ session }))),
      Effect.asSome,
    ),
  ).pipe(Effect.catch(unavailable), Effect.ensuring(used));
  yield* Effect.forkIn(load, scope);
  const wake = Effect.uninterruptible(
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>();
      const asleep = yield* Ref.modify(state, (current) =>
        RerankState.$is("asleep")(current)
          ? [true, RerankState.waking({ ended })]
          : [false, current],
      );
      if (asleep)
        yield* Effect.forkIn(
          load.pipe(Effect.interruptible, Effect.ensuring(Deferred.succeed(ended, undefined))),
          scope,
        );
    }),
  );
  const run = (query: string, texts: readonly string[]) =>
    // Under the permit, so a session read here is not released before its batch ends.
    Effect.flatMap(
      Ref.get(state),
      RerankState.$match({
        ready: ({ session }) => Effect.asSome(session.busy(session.score(query, texts))),
        loading: () => Effect.succeedNone,
        asleep: () => Effect.succeedNone,
        waking: () => Effect.succeedNone,
        unavailable: () => Effect.succeedNone,
      }),
    ).pipe(
      Effect.ensuring(used),
      Effect.uninterruptible,
      oneRequest.withPermits(1),
      Effect.forkIn(scope),
      Effect.flatMap((fiber) => {
        const leave = Effect.forkIn(Fiber.interrupt(fiber), scope);
        return Fiber.join(fiber).pipe(
          Effect.timeoutOption(rerankBudget),
          Effect.map(Option.flatten),
          // Past the budget or an early caller interrupt, drop a waiter still in the queue; a
          // running batch ends on its own.
          Effect.tap((scores) => Effect.when(leave, Effect.succeed(Option.isNone(scores)))),
          Effect.onInterrupt(() => leave),
        );
      }),
      Effect.catch((error) =>
        error.stage === "run"
          ? Effect.as(logFailure("rerank_failed")(error), Option.none())
          : Effect.as(unavailable(error), Option.none()),
      ),
    );
  /** Whether there is a model to score with, once a released one has loaded again. */
  const ready = Effect.gen(function* () {
    yield* wake;
    const before = yield* Ref.get(state);
    if (RerankState.$is("waking")(before))
      yield* Effect.timeoutOption(Deferred.await(before.ended), wakeBudget);
    return RerankState.$is("ready")(yield* Ref.get(state));
  });
  return {
    score: Effect.fnUntraced(function* (query, texts) {
      if (!(yield* ready)) return Option.none();
      return texts.length === 0 ? Option.some([]) : yield* run(query, texts);
    }),
    wake,
    retry: Ref.modify(state, (current) =>
      RerankState.$is("unavailable")(current) ? [true, RerankState.loading()] : [false, current],
    ).pipe(
      Effect.flatMap((again) => Effect.when(Effect.forkIn(load, scope), Effect.succeed(again))),
      Effect.asVoid,
    ),
  } satisfies RerankerApi;
});

/** Orders a search's candidates by a cross-encoder's relevance to the question. */
export class Reranker extends Context.Service<Reranker, RerankerApi>()(
  "memory-agent/memory/rerank/reranker",
) {
  /** No reranker: searches keep their fused order. */
  static readonly none = Layer.succeed(Reranker, {
    score: () => Effect.succeedNone,
    retry: Effect.void,
    wake: Effect.void,
  });
  /** The local reranker on WebGPU, whatever the embedder; evaluations use it over a copy. */
  static readonly localGpu = Layer.effect(Reranker, makeLocal).pipe(Layer.provide(NodePath.layer));
  /**
   * The local reranker where the local embedder runs in gpu mode. A user who chose the CPU for the
   * embedder keeps the GPU unused, and test and evaluation embedders get no reranker.
   */
  static readonly local = Layer.unwrap(
    Effect.gen(function* () {
      const runtime = (yield* Embedder).runtime();
      return EmbedderRuntime.$is("local")(runtime) && runtime.mode === "gpu"
        ? Reranker.localGpu
        : Reranker.none;
    }),
  );
}
