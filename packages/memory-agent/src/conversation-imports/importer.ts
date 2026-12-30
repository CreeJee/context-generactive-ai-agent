import * as Num from "effect/Number";
import { NodeWorker } from "@effect/platform-node";
import { ignoreLogged, logDefect, logFailure } from "../runtime/logged-failures.ts";
import {
  healthyRetry,
  SupervisedStep,
  sameRetryHealth,
  superviseRetry,
  type SupervisedRetryHealth,
} from "../runtime/supervised-retry.ts";
import { isTruthy } from "../truthy.ts";
import { DateTime, Clock, Semaphore } from "effect";
// NodeWorker spawns the thread this constructor makes.
import { Worker } from "node:worker_threads";
import {
  Array as EffectArray,
  Cause,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  FiberHandle,
  HashMap,
  Iterable,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  ScopedRef,
  Stream,
  SynchronizedRef,
} from "effect";
import { RpcClient } from "effect/rpc";
import { GlobalSettings } from "../settings/global.ts";
import { StorageFolder } from "../settings/storage-folder.ts";
import { homeDirectory } from "../runtime/host-system.ts";
import { SqlClient, SqlSchema } from "effect/sql";
import { ChangeEvents } from "../events/changes.ts";
import { Indexer } from "../memory/embedding/indexer.ts";
import { BoardActivity } from "../memory/board-activity.ts";
import { Projects } from "../projects/projects.ts";
import { runtimeWorker, runtimeWorkerOptions } from "../runtime/resources.ts";
import { ConversationImportSourceName } from "./items.ts";
import type { ConversationImportOverview, PassProgress } from "./contracts.ts";
import type { TranscriptCounts } from "./pass.ts";
import { readSourceTotals } from "./source-totals.ts";
import { conversationImportSources } from "./sources.ts";
import {
  ConversationImportRpcs,
  ConversationImportWorkerFailed,
  type ConversationImportWorkerSetup,
  PassEvent,
} from "./worker-protocol.ts";

/** Transcripts only grow, and a stat of every file is cheap, so looking often costs nothing. */
const pollEvery = "5 minutes";
/** How many unreadable transcripts settings lists by name. */
const listedFailures = 20;

/** The pass running now, or the latest one this server ran (`contracts.ts`). */
export type ConversationImportActivity = NonNullable<ConversationImportOverview["activity"]>;
export const ConversationImportActivity = Data.taggedEnum<ConversationImportActivity>();

const progressOf = (reply: PassProgress): PassProgress => ({
  checked: reply.checked,
  total: reply.total,
  written: reply.written,
  failed: reply.failed,
});

/** The import worker as the importer uses it. Transport failures mean the worker is gone. */
interface WorkerSession {
  readonly count: Effect.Effect<TranscriptCounts, ConversationImportWorkerFailed>;
  readonly run: Stream.Stream<PassEvent, ConversationImportWorkerFailed>;
  /** Keeps the process alive while `work` runs; an idle worker must not. */
  readonly busy: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

const spawnWorker =
  (
    file: ConstructorParameters<typeof Worker>[0],
    options: ConstructorParameters<typeof Worker>[1],
    spawned: Deferred.Deferred<Worker, ConversationImportWorkerFailed>,
  ) =>
  () => {
    // A spawn that throws is only retried by the protocol; fail the wait below with it.
    try {
      const worker = new Worker(file, options);
      worker.unref();
      Deferred.doneUnsafe(spawned, Exit.succeed(worker));
      return worker;
    } catch (cause) {
      Deferred.doneUnsafe(
        spawned,
        Exit.fail(ConversationImportWorkerFailed.make({ reason: "start" })),
      );
      return Effect.runSync(Effect.die(cause));
    }
  };

/** The worker thread behind a session, over Effect RPC. Its Scope stops the worker. */
const rpcSession = (setup: ConversationImportWorkerSetup) =>
  Effect.gen(function* () {
    const spawned = yield* Deferred.make<Worker, ConversationImportWorkerFailed>();
    const file = yield* runtimeWorker("import-worker").pipe(
      Effect.mapError(() => ConversationImportWorkerFailed.make({ reason: "start" })),
    );
    const options = yield* runtimeWorkerOptions(setup);
    const workers = NodeWorker.layer(spawnWorker(file, options, spawned));
    // A count may be asked for while a pass streams; each holds a call until it is answered. The
    // pass's write slots hold two more calls, and one must not wait for a call while it holds the
    // server's connection.
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolWorker({ size: 1, concurrency: 8 }).pipe(Layer.provide(workers)),
    );
    const client = yield* RpcClient.make(ConversationImportRpcs).pipe(
      Effect.provideContext(protocol),
    );
    const worker = yield* Deferred.await(spawned);
    // Each piece of a pass is written while the server's connection is held for it, in line with
    // the server's own statements (`write-slots.ts`).
    const sql = yield* SqlClient.SqlClient;
    yield* client.WriteSlots().pipe(
      Stream.runForEach(() =>
        Effect.scoped(Effect.andThen(sql.reserve, client.WriteSlot())).pipe(
          // A slot not given only makes that piece wait out its timeout.
          Effect.ignore,
        ),
      ),
      // The worker is gone; the next request finds that out and replaces it.
      Effect.ignore,
      Effect.forkScoped,
    );
    const lost = () => ConversationImportWorkerFailed.make({ reason: "lost" });
    const inFlight = yield* Ref.make(0);
    return {
      count: client.Count().pipe(Effect.catchTag("RpcClientError", () => Effect.fail(lost()))),
      run: client.Run().pipe(Stream.catchTag("RpcClientError", () => Stream.fail(lost()))),
      busy: (work) =>
        Effect.acquireUseRelease(
          Ref.update(inFlight, Num.increment).pipe(Effect.andThen(Effect.sync(() => worker.ref()))),
          () => work,
          () =>
            Effect.sync(() => worker.unref()).pipe(
              Effect.when(
                Ref.updateAndGet(inFlight, Num.decrement).pipe(Effect.map((count) => count === 0)),
              ),
            ),
        ),
    } satisfies WorkerSession;
  }).pipe(
    Effect.catchTag("WorkerError", () =>
      Effect.fail(ConversationImportWorkerFailed.make({ reason: "start" })),
    ),
  );

/** Interprets statements that wait for it. Its errors are logged by tag. */
type Interpretation = Effect.Effect<unknown, { readonly _tag: string }>;

const make = (watching: boolean, home: string, interpret: Interpretation) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* StorageFolder;
    const config = yield* GlobalSettings;
    const events = yield* ChangeEvents;
    const indexer = yield* Indexer;
    const projects = yield* Projects;
    const oneDrainAtATime = yield* Semaphore.make(1);

    const sourceTotals = readSourceTotals(sql);
    const skippedFolders = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({
        cwd: Schema.String,
        reason: Schema.String,
        transcripts: Schema.Finite,
      }),
      execute: () => sql`
        SELECT cwd, skipped AS reason, count(*) AS transcripts FROM import_cursors
        WHERE skipped IS NOT NULL AND cwd IS NOT NULL
        GROUP BY cwd, skipped ORDER BY transcripts DESC, cwd`,
    });
    const failedTranscripts = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({
        source: ConversationImportSourceName,
        path: Schema.String,
        reason: Schema.String,
      }),
      execute: () => sql`
        SELECT source, path, failure AS reason FROM import_cursors
        WHERE failure IS NOT NULL ORDER BY source, path LIMIT ${listedFailures}`,
    });

    // The worker: started on first use and kept. It is replaced when it is lost, and this layer's
    // Scope stops it.
    const setup: ConversationImportWorkerSetup = { storageFolder: storage.path, home };
    const session = yield* ScopedRef.make(() => Option.none<WorkerSession>());
    // Starting and replacing the worker happen one at a time; requests to a live one do not wait.
    const lifecycle = yield* Semaphore.make(1);
    const live = Effect.flatMap(
      ScopedRef.get(session),
      Option.match({
        onSome: Effect.succeed,
        onNone: () =>
          // `set` acquires uninterruptibly; starting a worker must still stop when the Scope closes.
          ScopedRef.set(session, Effect.interruptible(rpcSession(setup)).pipe(Effect.asSome)).pipe(
            Effect.andThen(ScopedRef.get(session)),
            // `set` just stored the session it acquired.
            Effect.map(Option.getOrThrow),
          ),
      }),
    ).pipe(lifecycle.withPermits(1));
    /** Drops a lost worker, unless another request already replaced it. */
    const discard = (lost: WorkerSession) =>
      ScopedRef.set(session, Effect.succeed(Option.none<WorkerSession>())).pipe(
        Effect.when(
          Effect.map(
            ScopedRef.get(session),
            Option.exists((current) => current === lost),
          ),
        ),
        lifecycle.withPermits(1),
      );
    const request = <A>(
      call: (current: WorkerSession) => Effect.Effect<A, ConversationImportWorkerFailed>,
    ) =>
      Effect.flatMap(live, (current) =>
        current
          .busy(call(current))
          .pipe(
            Effect.tapError((error) =>
              discard(current).pipe(Effect.when(Effect.succeed(error.reason === "lost"))),
            ),
          ),
      );

    /** Transcripts on disk per source, counted by the worker so the folders are walked there. */
    const latestCounts = yield* Ref.make<TranscriptCounts | null>(null);
    const countTranscripts = request((current) => current.count).pipe(
      Effect.tap((counts) => Ref.set(latestCounts, counts)),
    );

    const activity = yield* Ref.make<ConversationImportActivity | null>(null);
    /** Shows the pass as it is now in settings. */
    const showActivity = (next: ConversationImportActivity) =>
      Effect.andThen(Ref.set(activity, next), events.publishGlobal("conversation-imports"));
    const running = yield* SynchronizedRef.make(
      Option.none<Deferred.Deferred<number, ConversationImportWorkerFailed>>(),
    );

    const pass = (startedAt: string) =>
      request((current) =>
        current.run.pipe(
          Stream.runFoldEffect(
            () => Option.none<PassProgress>(),
            (result, event) =>
              PassEvent.match(event, {
                Progress: (progress) =>
                  Effect.as(
                    showActivity(
                      ConversationImportActivity.running({ startedAt, ...progressOf(progress) }),
                    ),
                    result,
                  ),
                Finished: (finished) =>
                  Effect.as(
                    Ref.set(latestCounts, finished.counts),
                    Option.some(progressOf(finished)),
                  ),
              }),
          ),
          // The worker ends every pass it answers with `Finished`; a stream without one was cut off.
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () => Effect.fail(ConversationImportWorkerFailed.make({ reason: "lost" })),
            }),
          ),
        ),
      ).pipe(
        Effect.tap(() =>
          Effect.andThen(
            events.publishGlobal("conversation-imports"),
            events.publishGlobal("projects"),
          ),
        ),
      );

    // Passes and the backlog after them run in this layer's scope, not a request's: a request that
    // starts a pass is answered at once, and the pass outlives it.
    const layerScope = yield* Effect.scope;

    const crashed = (startedAt: string, reason: ConversationImportWorkerFailed["reason"]) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        showActivity(
          ConversationImportActivity.crashed({
            startedAt,
            finishedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
            reason,
          }),
        ),
      );

    /**
     * The running pass, or a new one. Two passes would import a line twice before either marks it,
     * so the check and the start hold the ref together.
     */
    const begin = SynchronizedRef.modifyEffect(running, (current) =>
      Option.match(current, {
        onSome: (done) => Effect.succeed([done, current] as const),
        onNone: () =>
          Effect.gen(function* () {
            const done = yield* Deferred.make<number, ConversationImportWorkerFailed>();
            const startedAt = DateTime.formatIso(
              DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
            );
            yield* showActivity(
              ConversationImportActivity.running({
                startedAt,
                checked: 0,
                total: 0,
                written: 0,
                failed: 0,
              }),
            );
            yield* pass(startedAt).pipe(
              Effect.tap((progress) =>
                Effect.flatMap(Clock.currentTimeMillis, (now) =>
                  showActivity(
                    ConversationImportActivity.finished({
                      startedAt,
                      finishedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
                      ...progress,
                    }),
                  ),
                ),
              ),
              Effect.tap(() =>
                Effect.tap(projects.listAll, (list) =>
                  Effect.forEach(list, (project) => events.publishProject(project.id, "sessions"), {
                    discard: true,
                    concurrency: 1,
                  }),
                ).pipe(
                  // The pass is done either way; pages only miss the hint to reload their lists.
                  Effect.catch(logFailure("Imported sessions were not announced")),
                ),
              ),
              Effect.tapError((failure) => crashed(startedAt, failure.reason)),
              // A defect in the worker's pass stops it; the watcher reports it.
              Effect.tapDefect(() => crashed(startedAt, "pass")),
              Effect.map((progress) => progress.written),
              Effect.onExit((exit) =>
                Effect.andThen(
                  SynchronizedRef.set(running, Option.none()),
                  Deferred.done(done, exit),
                ),
              ),
              Effect.forkIn(layerScope),
            );
            return [done, Option.some(done)] as const;
          }),
      }),
    );

    /** One pass, waited for. Returns how many memory entries it wrote; embedding them is left to the caller. */
    const runOnce = Effect.flatMap(begin, Deferred.await);

    /**
     * Indexes what a migration added, taking as long as it takes. The indexer gives up its permit
     * between batches, so a conversation held meanwhile is still indexed first: its memory entries are the
     * newest by time, and that is the order pending memory entries come out in.
     */
    const backfill = <E extends { readonly _tag: string }>(drain: Effect.Effect<number, E>) =>
      // Pending memory entries stay pending; the next pass or start indexes them.
      drain.pipe(
        ignoreLogged("conversation_import_backfill_failed"),
        oneDrainAtATime.withPermits(1),
      );

    const interpreting = yield* FiberHandle.make();
    /**
     * Interprets some of what is waiting, unless imported statements are not to be. Its model calls
     * take longer than a pass may wait, so passes go on beside it; one asked for meanwhile is left
     * to the pass after.
     */
    const interpretInBackground = FiberHandle.run(
      interpreting,
      config.read.pipe(
        Effect.flatMap((settings) =>
          Effect.when(interpret, Effect.succeed(settings.interpretImportedConversations ?? true)),
        ),
        // Statements stay pending; a later pass or run interprets them. No one waits for this, so
        // the log is where a failure or a defect shows.
        Effect.catch(logFailure("conversation_import_interpret_failed")),
        Effect.catchDefect((defect) =>
          logDefect("conversation_import_interpret_failed")(Cause.die(defect)),
        ),
      ),
      { onlyIfMissing: true },
    );
    const afterBoardRuns = yield* (yield* BoardActivity).afterRuns;
    /**
     * What follows a pass that wrote memory entries. The words are searchable at once; embedding waits for
     * board runs. Interpretation searches the memory entries, so it comes last.
     */
    const indexWritten = Effect.andThen(
      backfill(indexer.lexicalAll()),
      backfill(indexer.indexAll()).pipe(
        Effect.andThen(interpretInBackground),
        Effect.asVoid,
        afterBoardRuns,
      ),
    );

    /** Starts a pass (or joins the running one) and returns at once; its backlog follows it. */
    const startPass = Effect.flatMap(begin, (done) =>
      Effect.forkIn(
        Deferred.await(done).pipe(
          Effect.flatMap((written) => (written > 0 ? indexWritten : Effect.void)),
          // The pass already recorded its result; settings shows it.
          ignoreLogged("conversation_import_pass_failed"),
        ),
        layerScope,
      ),
    ).pipe(Effect.asVoid);

    const conversationImportHealth = yield* Ref.make<SupervisedRetryHealth>(healthyRetry);
    const setConversationImportHealth = (next: SupervisedRetryHealth) =>
      Effect.asVoid(
        Effect.when(
          events.publishGlobal("conversation-imports"),
          Ref.modify(conversationImportHealth, (current) => [
            !sameRetryHealth(current, next),
            next,
          ]),
        ),
      );
    /**
     * Runs a pass every few minutes while migration is on. A failed round is retried with backoff;
     * when the retries run out, or a defect happens, the watcher stops and settings shows why
     * until the user restarts it (decided 2026-10-18).
     */
    const watchTranscripts = Effect.gen(function* () {
      const settings = yield* config.read;
      const pass = Effect.flatMap(runOnce, (written) =>
        Effect.when(indexWritten, Effect.succeed(written > 0)),
      );
      yield* Effect.when(pass, Effect.succeed(settings.conversationImportsEnabled === true));
    }).pipe(
      superviseRetry({
        message: "conversation_import_watch_failed",
        setHealth: setConversationImportHealth,
      }),
      Effect.repeat({
        schedule: Schedule.spaced(pollEvery),
        while: SupervisedStep.$is("Continued"),
      }),
    );
    const watcher = yield* FiberHandle.make();
    const startWatching = FiberHandle.run(watcher, watchTranscripts, { onlyIfMissing: true });
    yield* Effect.when(startWatching, Effect.succeed(watching));

    const overview = Effect.gen(function* () {
      // As it was when asked; counting below may take long enough for a short pass to end.
      const current = yield* Ref.get(activity);
      const settings = yield* config.read;
      const known = yield* Ref.get(latestCounts);
      // While a pass runs, the counts it started from are good enough and spare the worker a walk.
      const counts =
        ConversationImportActivity.$is("running")(current) && isTruthy(known)
          ? known
          : yield* countTranscripts.pipe(
              // The worker could not count: the last counts, or none, until it can.
              Effect.catchTag("ConversationImportWorkerFailed", (error) =>
                Effect.andThen(
                  Effect.logDebug("conversation_import_count_failed", { reason: error.reason }),
                  Effect.map(Ref.get(latestCounts), (last) => last ?? []),
                ),
              ),
            );
      const transcriptsBySource = HashMap.fromIterable(
        Iterable.map(counts, (entry) => [entry.source, entry.transcripts] as const),
      );
      return {
        enabled: settings.conversationImportsEnabled ?? false,
        interpret: settings.interpretImportedConversations ?? true,
        sources: EffectArray.zipWith(
          conversationImportSources,
          yield* sourceTotals(conversationImportSources.map((source) => source.name)),
          (source, totals) => ({
            name: source.name,
            root: source.root(home),
            transcripts: Option.getOrElse(HashMap.get(transcriptsBySource, source.name), () => 0),
            migrated: totals.migrated,
            memoryEntries: totals.memoryEntries,
            failed: totals.failed,
          }),
        ),
        unplaced: yield* skippedFolders(),
        failures: yield* failedTranscripts(),
        unindexed: yield* indexer.pending,
        activity: current,
        health: watching ? yield* Ref.get(conversationImportHealth) : null,
      } satisfies ConversationImportOverview;
    });

    return {
      runOnce,
      start: startPass,
      overview,
      /** How watching stands without counting transcripts; `null` when not watching. */
      conversationImportHealth: Effect.map(Ref.get(conversationImportHealth), (health) =>
        watching ? health : null,
      ),
      /** Turns migration on or off and, when turning it on, starts reading what is there now. */
      setEnabled: (enabled: boolean) =>
        Effect.andThen(
          config.update({ conversationImportsEnabled: enabled }),
          enabled ? startPass : Effect.void,
        ),
      /** Starts the watcher again after it stopped on exhausted retries or a defect. */
      restart: Effect.andThen(setConversationImportHealth(healthyRetry), startWatching).pipe(
        Effect.when(Effect.succeed(watching)),
        Effect.asVoid,
      ),
      setInterpret: (interpret: boolean) =>
        Effect.asVoid(config.update({ interpretImportedConversations: interpret })),
    };
  });

/**
 * Migrates other coding agents' local transcripts into this engine's memory, and keeps following them
 * as they grow. Reads only; the transcripts stay where their tool wrote them. The reading runs in a
 * worker thread; this service starts passes, reports on them, embeds what they wrote and has it
 * interpreted.
 */
export class ConversationImporter extends Context.Service<
  ConversationImporter,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/conversation-imports/importer/ConversationImporter") {
  /** `interpret` interprets statements waiting for it; none without a model to call, as in the CLI. */
  static readonly layer = (
    watching: boolean = true,
    home?: string,
    interpret: Interpretation = Effect.void,
  ) =>
    Layer.effect(
      ConversationImporter,
      Effect.flatMap(home === undefined ? homeDirectory : Effect.succeed(home), (home) =>
        make(watching, home, interpret),
      ),
    ).pipe(Layer.provide(BoardActivity.layer));
}
