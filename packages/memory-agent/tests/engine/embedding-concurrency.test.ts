import { Deferred, Effect, Fiber, Layer, Ref, Schema } from "effect";
import { expect, vi } from "vite-plus/test";
import { NativeOwner } from "../../src/memory/native-search/client.ts";
import { OwnerCommand } from "../../src/memory/native-search/worker-protocol.ts";
import { EmbedderRuntime, Embedder } from "../../src/memory/embedding/embedder.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { nativeVectorIndexLayer } from "../../src/memory/embedding/native-vector-index.ts";
import { VectorIndex } from "../../src/memory/embedding/vector-index.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { MemorySearch } from "../../src/memory/search.ts";
import { fakeVector } from "../../src/testing/fake-embedder.ts";
import { LifecycleResult } from "../../src/agent-delegations/contracts.ts";
import { AgentDelegations } from "../../src/agent-delegations/store.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";

// Pause the real native save boundary without replacing its execution or publication protocol.
const beforeSave = Ref.makeUnsafe<Effect.Effect<void>>(Effect.void);
const openOwner = NativeOwner.layer.bind(NativeOwner);
vi.spyOn(NativeOwner, "layer").mockImplementation((setup, workerFile) =>
  Layer.effect(
    NativeOwner,
    Effect.map(NativeOwner, (owner) => ({
      ...owner,
      execute: (command) =>
        OwnerCommand.guards.save(command)
          ? Ref.get(beforeSave).pipe(Effect.flatten, Effect.andThen(owner.execute(command)))
          : owner.execute(command),
    })),
  ).pipe(Layer.provide(openOwner(setup, workerFile))),
);
const embedder = Layer.succeed(Embedder, {
  identity: "concurrent-chunks",
  dimensions: 384,
  runtime: () => EmbedderRuntime.other(),
  chunks: (texts) => Effect.succeed(texts.map((text) => [{ start: 0, end: text.length }])),
  embed: (texts) => Effect.succeed(texts.map(fakeVector)),
});

testAgent({ embedder, vectorIndex: nativeVectorIndexLayer })(
  "concurrent chunk publication",
  (it) => {
    it.effect("keeps removal intents created while another agent is saving a removal", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const memoryEntries = yield* MemoryEntries;
        const first = yield* memoryEntries.append({
          projectId: env.project.id,
          sessionId: env.session.id,
          kind: "user",
          text: "first removal",
        });
        const second = yield* memoryEntries.append({
          projectId: env.project.id,
          sessionId: env.session.id,
          kind: "user",
          text: "second removal",
        });
        yield* (yield* Indexer).indexAll();
        const vectors = yield* VectorIndex;
        const saving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          beforeSave,
          Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        yield* sqlRun("DELETE FROM memory_entry_vectors WHERE memory_entry_seq=?", first.seq);
        const flush = yield* vectors.flushRemovals.pipe(Effect.forkChild);
        yield* Deferred.await(saving);
        yield* sqlRun("DELETE FROM memory_entry_vectors WHERE memory_entry_seq=?", second.seq);
        yield* Ref.set(beforeSave, Effect.void);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(flush);
        expect((yield* sqlGet("SELECT count(*) AS n FROM memory_chunk_vector_removals"))!.n).toBe(
          1,
        );
        yield* vectors.flushRemovals;
        expect(vectors.size()).toBe(0);
        expect((yield* sqlGet("SELECT count(*) AS n FROM memory_chunk_vector_removals"))!.n).toBe(
          0,
        );
      }),
    );
  },
);

testAgent({ embedder, vectorIndex: nativeVectorIndexLayer })(
  "purge during chunk publication",
  (it) => {
    it.effect("rejects a purged parent at commit without stopping other agents' searches", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        yield* (yield* MemoryEntries).append({
          projectId: env.project.id,
          sessionId: env.session.id,
          kind: "user",
          text: "purge this while its vectors are saving",
        });
        const saving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          beforeSave,
          Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const indexer = yield* Indexer;
        const indexing = yield* indexer.indexAll().pipe(Effect.forkChild);
        yield* Deferred.await(saving);
        const trace = yield* AgentDelegations;
        const request = yield* trace.requestSessionLifecycle({
          sessionId: env.session.id,
          intent: "delete",
          idempotencyKey: "purge-during-save",
        });
        const { operationId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ operationId: Schema.String }),
        )(request);
        expect(
          LifecycleResult.guards.completed(yield* trace.finalizeSessionLifecycle(operationId)),
        ).toBe(true);
        yield* Ref.set(beforeSave, Effect.void);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(indexing)).toBe(0);
        const vectors = yield* VectorIndex;
        yield* vectors.flushRemovals;
        expect(vectors.size()).toBe(0);
        const result = yield* (yield* MemorySearch).find({
          projectId: env.project.id,
          query: "purge",
          crossProject: false,
        });
        expect(result.matches).toEqual([]);
      }),
    );
  },
);
