import { Worker as NodeThreadWorker } from "node:worker_threads";
import { it } from "@effect/vitest";
import { Context, Deferred, Effect, Fiber, Layer, MutableRef, Queue } from "effect";
import * as EffectWorker from "effect/workers/Worker";
import { expect } from "vite-plus/test";
import { onnxWorkerLayer } from "../onnx-worker.ts";
import type { ChunkSpan } from "./chunks.ts";
import { modelWorker, type ModelSession } from "./embedder.ts";

type Sent = {
  readonly session: number;
  readonly texts: readonly string[];
  readonly reply: Deferred.Deferred<readonly (readonly ChunkSpan[])[]>;
};

/** Sessions whose chunk requests wait for the test to answer them. */
const fixture = Effect.gen(function* () {
  const sent = yield* Queue.make<Sent>();
  const sessions = MutableRef.make(0);
  const connect = () =>
    Effect.sync((): ModelSession => {
      const session = MutableRef.getAndIncrement(sessions);
      return {
        device: "cpu",
        countTokens: () => Effect.succeed([]),
        embed: () => Effect.succeed(new Float32Array()),
        chunk: (texts) =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<readonly (readonly ChunkSpan[])[]>();
            yield* Queue.offer(sent, { session, texts, reply });
            return yield* Deferred.await(reply);
          }),
        busy: (work) => work,
      };
    });
  const model = yield* modelWorker(
    "/unused-test-model-cache",
    { mode: "cpu", devices: ["cpu"], purpose: "embedding" },
    connect,
  );
  return { sent, sessions: () => MutableRef.get(sessions), model };
});

it.effect("bounds concurrent requests and removes a cancelled waiter before dispatch", () =>
  Effect.gen(function* () {
    const { sent, sessions, model } = yield* fixture;
    const calls = yield* Effect.forEach(
      Array.from({ length: 8 }, (_, i) => i),
      (i) => Effect.forkChild(model.chunks([String(i)]), { startImmediately: true }),
      { concurrency: 1 },
    );
    expect(sessions()).toBe(1);
    expect(yield* Queue.size(sent)).toBe(1);
    yield* Fiber.interrupt(calls[1]);
    yield* Effect.forEach(
      [0, 2, 3, 4, 5, 6, 7],
      Effect.fnUntraced(function* (i) {
        const { texts, reply } = yield* Queue.take(sent);
        expect(texts).toEqual([String(i)]);
        yield* Deferred.succeed(reply, [[{ start: i, end: i + 1 }]]);
        expect(yield* Fiber.join(calls[i])).toEqual([[{ start: i, end: i + 1 }]]);
      }),
      { discard: true, concurrency: 1 },
    );
    expect(yield* Queue.size(sent)).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("a cancelled request waits for its worker call and leaves the worker to the next", () =>
  Effect.gen(function* () {
    const { sent, sessions, model } = yield* fixture;
    const first = yield* Effect.forkChild(model.chunks(["cancel me"]), {
      startImmediately: true,
    });
    const active = yield* Queue.take(sent);
    const second = yield* Effect.forkChild(model.chunks(["keep me"]), {
      startImmediately: true,
    });
    const cancelled = yield* Deferred.make<void>();
    const cancellation = yield* Effect.forkChild(
      Fiber.interrupt(first).pipe(Effect.andThen(Deferred.succeed(cancelled, undefined))),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    // Terminating the worker mid-call would abort the process: the call runs to its end first.
    expect(yield* Deferred.isDone(cancelled)).toBe(false);
    expect(yield* Queue.size(sent)).toBe(0);
    yield* Deferred.succeed(active.reply, [[{ start: 99, end: 100 }]]);
    yield* Fiber.join(cancellation);
    const next = yield* Queue.take(sent);
    expect(next.session).toBe(0);
    expect(next.texts).toEqual(["keep me"]);
    yield* Deferred.succeed(next.reply, [[{ start: 0, end: 7 }]]);
    expect(yield* Fiber.join(second)).toEqual([[{ start: 0, end: 7 }]]);
    expect(sessions()).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("a request still loading the model stops when it is cancelled", () =>
  Effect.gen(function* () {
    const loading = yield* Deferred.make<void>();
    const model = yield* modelWorker(
      "/unused-test-model-cache",
      { mode: "cpu", devices: ["cpu"], purpose: "embedding" },
      // A model load that never finishes, like a download that hangs.
      () => Deferred.succeed(loading, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const call = yield* Effect.forkChild(model.chunks(["text"]), { startImmediately: true });
    yield* Deferred.await(loading);
    yield* Fiber.interrupt(call);
  }).pipe(Effect.scoped),
);

it.effect(
  "a cancelled waiter leaves an active load running for the next caller without starting a second session",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sessions = MutableRef.make(0);
      const model = yield* modelWorker(
        "/unused-test-model-cache",
        { mode: "cpu", devices: ["cpu"], purpose: "embedding" },
        () =>
          Effect.gen(function* () {
            MutableRef.increment(sessions);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return {
              device: "cpu",
              countTokens: () => Effect.succeed([]),
              embed: () => Effect.succeed(new Float32Array()),
              chunk: () => Effect.succeed([[{ start: 1, end: 2 }]]),
              busy: (work) => work,
            } satisfies ModelSession;
          }),
      );
      const first = yield* Effect.forkChild(model.chunks(["first"]), { startImmediately: true });
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      const second = yield* Effect.forkChild(model.chunks(["second"]), { startImmediately: true });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(second)).toEqual([[{ start: 1, end: 2 }]]);
      expect(MutableRef.get(sessions)).toBe(1);
    }).pipe(Effect.scoped),
);

it.effect("onnxWorkerLayer waits for an active worker handler instead of terminating it", () =>
  Effect.gen(function* () {
    const signal = new SharedArrayBuffer(4);
    const flag = new Int32Array(signal);
    const handlerStarted = yield* Deferred.make<void>();
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      const shared = new Int32Array(workerData.signal);
      parentPort.on("message", (msg) => {
        if (Array.isArray(msg) && msg[0] === 0) {
          parentPort.postMessage([1, "started"]);
          Atomics.wait(shared, 0, 0, 120);
          Atomics.store(shared, 0, 1);
          parentPort.postMessage([1, "done"]);
        } else if (Array.isArray(msg) && msg[0] === 1) {
          parentPort.close();
        }
      });
      parentPort.postMessage([0]);
    `;
    const workerExited = yield* Deferred.make<number>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const services = yield* Layer.build(
          onnxWorkerLayer(() => {
            const spawned = new NodeThreadWorker(workerCode, {
              eval: true,
              workerData: { signal },
            });
            spawned.on("exit", (code) => {
              Deferred.doneUnsafe(workerExited, Effect.succeed(code));
            });
            return spawned;
          }),
        );
        const worker = yield* Context.get(services, EffectWorker.WorkerPlatform)
          .spawn<string, string>(0)
          .pipe(Effect.provideContext(services));
        yield* Effect.forkIn(
          worker.run((message) =>
            message === "started" ? Deferred.succeed(handlerStarted, undefined) : Effect.void,
          ),
          scope,
          { startImmediately: true },
        );
        yield* worker.send("run-sync");
        yield* Deferred.await(handlerStarted);
      }),
    );
    expect(yield* Deferred.await(workerExited)).toBe(0);
    expect(Atomics.load(flag, 0)).toBe(1);
  }),
);

it.effect("a question's count and batch run together, not around a backfill batch", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const firstBatch = yield* Deferred.make<void>();
    const firstBatchReached = yield* Deferred.make<void>();
    const model = yield* modelWorker(
      "/unused-test-model-cache",
      { mode: "cpu", devices: ["cpu"], purpose: "embedding" },
      () =>
        Effect.succeed<ModelSession>({
          device: "cpu",
          // Texts this long go one to a batch.
          countTokens: (texts) =>
            Effect.sync(() => {
              calls.push(`count ${texts.length}`);
              return texts.map((text) => (text.includes("backfill") ? 100_000 : 5));
            }),
          embed: (texts) =>
            Effect.gen(function* () {
              calls.push(`embed ${texts.map((text) => text.split(" ").at(-1)).join(",")}`);
              if (texts.some((text) => text.endsWith("backfill-1"))) {
                yield* Deferred.succeed(firstBatchReached, undefined);
                yield* Deferred.await(firstBatch);
              }
              return new Float32Array(4096);
            }),
          chunk: () => Effect.succeed([]),
          busy: (work) => work,
        }),
    );
    const backfill = yield* Effect.forkChild(
      model.embed(["backfill-1", "backfill-2"], "document"),
      { startImmediately: true },
    );
    yield* Deferred.await(firstBatchReached);
    const question = yield* Effect.forkChild(model.embed(["question"], "query"), {
      startImmediately: true,
    });
    yield* Deferred.succeed(firstBatch, undefined);
    yield* Fiber.join(question);
    yield* Fiber.join(backfill);
    expect(calls).toEqual([
      "count 2",
      "embed backfill-1",
      "count 1",
      "embed question",
      "embed backfill-2",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a question goes before background requests already waiting, which still finish", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const firstBatch = yield* Deferred.make<void>();
    const firstBatchReached = yield* Deferred.make<void>();
    const model = yield* modelWorker(
      "/unused-test-model-cache",
      { mode: "cpu", devices: ["cpu"], purpose: "embedding" },
      () =>
        Effect.succeed<ModelSession>({
          device: "cpu",
          // Backfill texts this long go one to a batch.
          countTokens: (texts) =>
            Effect.succeed(texts.map((text) => (text.includes("backfill") ? 100_000 : 5))),
          embed: (texts) =>
            Effect.gen(function* () {
              calls.push(texts.map((text) => text.split(" ").at(-1)).join(","));
              if (texts.some((text) => text.endsWith("backfill-1"))) {
                yield* Deferred.succeed(firstBatchReached, undefined);
                yield* Deferred.await(firstBatch);
              }
              return new Float32Array(4096 * texts.length);
            }),
          chunk: (texts) => Effect.succeed(texts.map(() => [])),
          busy: (work) => work,
        }),
    );
    const backfill = yield* Effect.forkChild(
      model.embed(["backfill-1", "backfill-2"], "document"),
      { startImmediately: true },
    );
    yield* Deferred.await(firstBatchReached);
    // Both wait for the worker before the question does.
    const chunking = yield* Effect.forkChild(model.chunks(["other"]), { startImmediately: true });
    const document = yield* Effect.forkChild(model.embed(["backfill-3"], "document"), {
      startImmediately: true,
    });
    const rules = yield* Effect.forkChild(model.embed(["rules"], "document", "interactive"), {
      startImmediately: true,
    });
    const question = yield* Effect.forkChild(model.embed(["question"], "query"), {
      startImmediately: true,
    });
    yield* Deferred.succeed(firstBatch, undefined);
    yield* Fiber.joinAll([backfill, chunking, document, rules, question]);
    expect(calls.slice(0, 3)).toEqual(["backfill-1", "rules", "question"]);
    expect(calls.toSorted()).toEqual([
      "backfill-1",
      "backfill-2",
      "backfill-3",
      "question",
      "rules",
    ]);
  }).pipe(Effect.scoped),
);
