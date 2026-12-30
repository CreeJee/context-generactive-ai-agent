import { layer } from "@effect/vitest";
import { SqlClient } from "effect/sql";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import {
  Cause,
  Config,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Scope,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { describe, expect } from "vite-plus/test";
import { StorageFolder, defaultStorageFolder } from "../../src/settings/storage-folder.ts";
import { GlobalSettings, type Settings } from "../../src/settings/global.ts";
import { migrations } from "../../src/db/migrations.ts";
import {
  EmbedderRuntime,
  Embedder,
  EmbeddingError,
  embedderIdentity,
} from "../../src/memory/embedding/embedder.ts";
import { localModel, modelFile } from "../../src/memory/embedding/models.ts";
import { Indexer, IndexingError } from "../../src/memory/embedding/indexer.ts";
import { nativeVectorIndexLayer } from "../../src/memory/embedding/native-vector-index.ts";
import { VectorIndex } from "../../src/memory/embedding/vector-index.ts";
import { MemoryEntries, type MemoryEntryKind } from "../../src/memory/entries.ts";
import { MemorySearch } from "../../src/memory/search.ts";
import { readStructuredEvidence } from "../../src/memory/evidence.ts";
import { memoryAgentLayer } from "../../src/layers.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { fakeEmbedderLayer, fakeVector } from "../../src/testing/fake-embedder.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { sqlAll, sqlRun, sqlExec, sqlTransaction } from "../support/sql.ts";

const texts = [
  "저장소는 SQLite로 결정했다",
  "UI에서 프로젝트를 추가하고 선택한다",
  "", // empty assistant text before tool calls: nothing to embed
  "cargo build failed: cargo not found on PATH",
];

const said = (kind: MemoryEntryKind) => (text: string) => ({ kind, text });

/**
 * Index whatever earlier tests left pending, then append `memory entries` to a fresh session. The vector
 * index belongs to the whole agent, so a test sharing it counts from the returned `size`.
 */
const seeded = Effect.fnUntraced(function* (
  memoryEntries: ReadonlyArray<{ readonly kind: MemoryEntryKind; readonly text: string }>,
) {
  const { project } = yield* TestEnv;
  yield* (yield* Indexer).indexAll();
  const session = yield* (yield* Sessions).create(project.id);
  const append = yield* MemoryEntries;
  const size = (yield* VectorIndex).size();
  const stored = yield* Effect.forEach(
    memoryEntries,
    ({ kind, text }) => append.append({ projectId: project.id, sessionId: session.id, kind, text }),
    { concurrency: 1 },
  );
  return { session, size, stored };
});

const nearest = Effect.fnUntraced(function* (query: string) {
  const hits = yield* (yield* VectorIndex).search(fakeVector(query), 1);
  return hits[0]?.seq;
});

testAgent({ vectorIndex: nativeVectorIndexLayer })("Indexer + VectorIndex", (it) => {
  it.effect("indexes non-empty memory entries once and finds the closest one", () =>
    Effect.gen(function* () {
      const { stored } = yield* seeded(texts.map(said("user")));
      const indexer = yield* Indexer;
      expect(yield* indexer.indexAll(2)).toBe(3);
      expect(yield* indexer.indexAll()).toBe(0);
      expect(yield* nearest("cargo not found")).toBe(stored[3].seq);
    }),
  );

  it.effect("embeds statements only; tool calls and results are left to text search", () =>
    Effect.gen(function* () {
      const kinds = ["user", "assistant", "tool_call", "tool_result"] as const;
      const { size } = yield* seeded(kinds.map((kind) => said(kind)(`${kind} 원문`)));
      const indexer = yield* Indexer;
      expect(yield* indexer.indexAll()).toBe(2);
      expect(yield* indexer.pending).toBe(0);
      expect((yield* VectorIndex).size() - size).toBe(2);
    }),
  );

  it.effect("counts what this embedder has not embedded, whatever others did", () =>
    Effect.gen(function* () {
      const { stored } = yield* seeded(
        ["결제 모듈은 토스로 연동한다", "회의는 금요일에 한다", "배포는 화요일에 한다"].map(
          said("user"),
        ),
      );
      const indexer = yield* Indexer;
      expect(yield* indexer.pending).toBe(3);
      // A vector from another model (the other mode) does not make a memory entry indexed for this one.
      yield* sqlRun("INSERT INTO memory_entry_vectors VALUES (?, 'another-model')", stored[0].seq);
      expect(yield* indexer.pending).toBe(3);
      yield* indexer.indexAll();
      expect(yield* indexer.pending).toBe(0);
    }),
  );
});

// Each reopening block owns its agent: reopening replaces it, so later services come from `env.use`.
testAgent({ vectorIndex: nativeVectorIndexLayer })("a reopened index", (it) => {
  it.effect("reopens the saved index without re-embedding", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { stored } = yield* seeded(texts.map(said("user")));
      yield* (yield* Indexer).indexAll();
      yield* env.reopen;
      const reopened = yield* env.use(
        Effect.gen(function* () {
          const size = (yield* VectorIndex).size();
          const indexed = yield* (yield* Indexer).indexAll();
          return { size, indexed, nearest: yield* nearest("SQLite 결정") };
        }),
      );
      expect(reopened).toEqual({ size: 3, indexed: 0, nearest: stored[0].seq });
    }),
  );
});

testAgent({ vectorIndex: nativeVectorIndexLayer })(
  "an index file that no longer matches the database",
  (it) => {
    it.effect("is rebuilt on open", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        yield* seeded(texts.map(said("user")));
        yield* (yield* Indexer).indexAll();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vectors = path.join(env.storage, "vectors");
        const [directory] = yield* fs.readDirectory(vectors);
        yield* fs.remove(path.join(vectors, directory, "index.tvim"));
        yield* env.reopen;
        const reopened = yield* env.use(
          Effect.gen(function* () {
            const size = (yield* VectorIndex).size();
            return { size, indexed: yield* (yield* Indexer).indexAll() };
          }),
        );
        expect(reopened).toEqual({ size: 0, indexed: 3 });
      }),
    );
  },
);

testAgent({ vectorIndex: nativeVectorIndexLayer })(
  "an index an older build filled with tool memory entries",
  (it) => {
    it.effect("keeps only the statements", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const {
          stored: [statement, call],
        } = yield* seeded([
          said("user")("저장소는 SQLite로 결정했다"),
          said("tool_call")('Read {"file_path":"src/db.ts"}'),
        ]);
        // What an older build did: embed the tool call too.
        const embedder = yield* Embedder;
        const vectors = yield* VectorIndex;
        const [first, second] = yield* embedder.embed([statement.text, call.text], "document");
        yield* vectors.add([statement.seq, call.seq], [first, second]);
        yield* vectors.save;
        const mark = "INSERT INTO memory_entry_vectors VALUES (?, ?)";
        yield* sqlRun(mark, statement.seq, embedder.identity);
        yield* sqlRun(mark, call.seq, embedder.identity);
        // The migration that stopped embedding tool memory entries, as an upgrade runs it.
        const cleanup = migrations.find((step) => step.includes("DELETE FROM node_vectors"));
        expect(cleanup).toBeDefined();
        yield* sqlExec(
          cleanup!
            .replaceAll("node_vectors", "memory_entry_vectors")
            .replaceAll("node_seq", "memory_entry_seq")
            .replaceAll("nodes", "memory_entries"),
        );

        yield* env.reopen;
        // The tool call's vector is dropped on open; the statement keeps its own.
        const reopened = yield* env.use(
          Effect.gen(function* () {
            const pending = yield* (yield* Indexer).pending;
            const size = (yield* VectorIndex).size();
            return { pending, size, nearest: yield* nearest("SQLite 결정") };
          }),
        );
        expect(reopened).toEqual({ pending: 0, size: 1, nearest: statement.seq });
      }),
    );
  },
);

/** What a second engine server reports when it opens the first one's storage. */
class SecondServer extends Context.Service<SecondServer, { readonly opened: string }>()(
  "memory-agent/tests/engine/embedding.test/SecondServer",
) {}

// Layers memoize by reference, so the second server gets its own memo map; otherwise it would reuse
// the first agent's services instead of opening the storage again.
const secondServer = Layer.effect(
  SecondServer,
  Effect.gen(function* () {
    const { storage } = yield* TestEnv;
    // The first agent holds the index open.
    (yield* VectorIndex).size();
    const exit = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.buildWithMemoMap(
            memoryAgentLayer(storage, { embedder: fakeEmbedderLayer }),
            yield* Layer.makeMemoMap,
            yield* Scope.Scope,
          );
          return Context.get(services, VectorIndex).size();
        }),
      ),
    );
    return { opened: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened" };
  }),
);

layer(
  secondServer.pipe(Layer.provideMerge(TestEnv.layer({ vectorIndex: nativeVectorIndexLayer }))),
  { excludeTestServices: true },
)("a second engine server on the same storage", (it) => {
  it.effect("is told why it cannot open the index", () =>
    Effect.gen(function* () {
      expect((yield* SecondServer).opened).toContain(
        "held by another process using the same storage folder",
      );
    }),
  );
});

const lateEdits = Ref.makeUnsafe<Effect.Effect<void, EmbeddingError>>(Effect.void);
const lateIdentity = "late-publication-fixture";

/** An embedder that runs `lateEdits` while it embeds, as other writers would. */
const lateEmbedder = Layer.succeed(Embedder, {
  identity: lateIdentity,
  dimensions: 384,
  runtime: () => EmbedderRuntime.other(),
  chunks: (texts: readonly string[]) =>
    Effect.succeed(texts.map((text) => [{ start: 0, end: text.length }])),
  embed: Effect.fnUntraced(function* (texts: readonly string[]) {
    yield* yield* Ref.get(lateEdits);
    return texts.map(fakeVector);
  }),
});

testAgent({ embedder: lateEmbedder, vectorIndex: nativeVectorIndexLayer })(
  "late embedding",
  (it) => {
    it.effect(
      "revalidates late embedding once per batch and preserves vector positions for unchanged memory entries",
      () =>
        Effect.gen(function* () {
          const {
            stored: [stable, changed, emptied, suppressed, recorded],
          } = yield* seeded(
            [
              "unchanged SQLite statement",
              "old text before embedding",
              "text emptied during embedding",
              "suppressed during embedding",
              "recorded elsewhere during embedding",
            ].map(said("user")),
          );
          const index = yield* VectorIndex;
          /** Use the permitted text-redaction path; the immutable evidence triggers stay on. */
          const redact = Effect.fnUntraced(function* (seq: number, text: string) {
            yield* sqlRun("INSERT INTO secret_redaction_permits VALUES (?)", seq);
            yield* sqlRun("UPDATE memory_entries SET text=? WHERE seq=?", text, seq);
            yield* sqlRun("DELETE FROM secret_redaction_permits WHERE memory_entry_seq=?", seq);
          });
          const sql = yield* SqlClient.SqlClient;
          yield* Ref.set(
            lateEdits,
            Effect.gen(function* () {
              // Same index owner, saved before recording: no fake mapping without a vector.
              yield* index.add([recorded.seq], [fakeVector(recorded.text)]);
              yield* index.save;
              yield* Effect.gen(function* () {
                yield* redact(changed.seq, "new current text");
                // Referenced evidence keeps its FKs; redaction makes it no longer meaningful.
                yield* redact(emptied.seq, " \t\n");
                yield* sqlRun(
                  "INSERT INTO suppressed_memory_entries(memory_entry_seq,version,reason) VALUES(?,1,'fixture')",
                  suppressed.seq,
                );
                yield* sqlRun(
                  "INSERT INTO memory_entry_vectors VALUES(?,?)",
                  recorded.seq,
                  lateIdentity,
                );
              }).pipe(sqlTransaction, Effect.provideService(SqlClient.SqlClient, sql));
            }).pipe(Effect.mapError((cause) => EmbeddingError.make({ cause }))),
          );
          const indexer = yield* Indexer;
          expect(yield* indexer.indexBatch(16)).toBe(1);
          expect(index.size()).toBe(2);
          expect(yield* index.search(fakeVector(stable.text), 1)).toMatchObject([
            { seq: stable.seq },
          ]);
          expect(
            yield* sqlAll(
              "SELECT memory_entry_seq FROM memory_entry_vectors WHERE embedder=? ORDER BY memory_entry_seq",
              lateIdentity,
            ),
          ).toEqual([{ memory_entry_seq: stable.seq }, { memory_entry_seq: recorded.seq }]);
          expect(yield* sqlAll("SELECT memory_entry_seq FROM secret_redaction_permits")).toEqual(
            [],
          );
          yield* Ref.set(lateEdits, Effect.void);
          expect(yield* indexer.indexBatch(16)).toBe(1);
          expect(index.size()).toBe(3);
          expect(yield* index.search(fakeVector("new current text"), 1)).toMatchObject([
            { seq: changed.seq },
          ]);
          expect(yield* indexer.pending).toBe(0);
        }),
    );
  },
);

testAgent({ vectorIndex: nativeVectorIndexLayer })("vector publication", (it) => {
  it.effect("native publication saves before host commit and preserves its typed failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* Digest.Digest;
      const vectors = yield* VectorIndex;
      const storage = yield* StorageFolder;
      const embedder = yield* Embedder;
      const sql = yield* SqlClient.SqlClient;
      expect(vectors.backend.kind).toBe("native");
      const {
        stored: [first, second],
      } = yield* seeded(["first publication", "failed host commit"].map(said("user")));
      const file = path.join(
        storage.path,
        "vectors",
        Hex.encode(
          yield* crypto.digest(Digest.sha256, new TextEncoder().encode(embedder.identity)),
        ).slice(0, 16),
        "index.tvim",
      );
      yield* vectors.publish(
        Effect.succeed({
          seqs: [first.seq],
          vectors: [fakeVector(first.text)],
          commit: fs.exists(file).pipe(
            Effect.flatMap((exists) =>
              Effect.sync(() => expect(exists).toBe(true)).pipe(
                Effect.andThen(
                  sqlRun(
                    "INSERT INTO memory_entry_vectors VALUES (?,?)",
                    first.seq,
                    embedder.identity,
                  ),
                ),
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.mapError(() => IndexingError.make({ reason: "mapping-commit-failed" })),
                Effect.asVoid,
              ),
            ),
          ),
        }),
      );
      const failure = yield* Effect.flip(
        vectors.publish(
          Effect.succeed({
            seqs: [second.seq],
            vectors: [fakeVector(second.text)],
            commit: Effect.fail(IndexingError.make({ reason: "mapping-commit-failed" })),
          }),
        ),
      );
      expect(failure).toBeInstanceOf(IndexingError);
      expect(failure).toMatchObject({ reason: "mapping-commit-failed" });
      // Saved ahead-of-DB; existing reopen recovery repairs this, not a fake rollback.
      expect(vectors.size()).toBe(2);
      expect(
        yield* sqlAll(
          "SELECT memory_entry_seq FROM memory_entry_vectors WHERE embedder=?",
          embedder.identity,
        ),
      ).toEqual([{ memory_entry_seq: first.seq }]);
    }),
  );
});

// The downloaded models are the user's; these tests run only where they are already cached.
const cachedModels = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(Layer.merge(NodeFileSystem.layer, NodePath.layer));
      return yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* Config.String("MEMORY_EMBEDDING_TEST_ROOT").pipe(
          Config.withDefault(yield* defaultStorageFolder),
        );
        const available = (file: string) =>
          fs
            .exists(path.join(root, "models", localModel.id, file))
            .pipe(Effect.orElseSucceed(() => false));
        return {
          root,
          cpu: yield* available(modelFile("cpu")),
          gpu: yield* available(modelFile("gpu")),
        };
      }).pipe(Effect.provideContext(services));
    }),
  ),
);
const models = StorageFolder.layer(cachedModels.root);
const dot = (a: Float32Array, b: Float32Array) =>
  a.reduce((sum, value, i) => sum + value * b[i], 0);

describe.skipIf(!cachedModels.cpu)("real model chunk retrieval", () => {
  testAgent({
    embedder: Embedder.localFile("cpu").pipe(Layer.provide(models)),
    vectorIndex: nativeVectorIndexLayer,
  })("the cpu file through the native 4-bit index and memory search", (it) => {
    it.effect(
      "ranks the late decision first and reads the original evidence",
      () =>
        Effect.gen(function* () {
          const { project, session } = yield* TestEnv;
          const memoryEntries = yield* MemoryEntries;
          const body =
            "창고의 재고와 주문 처리 상태를 확인했습니다. ".repeat(600) +
            "최종 결정: 다음 배포는 목요일 오전에 진행합니다.";
          const target = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: body,
          });
          yield* Effect.forEach(
            [
              "창고 재고 실사는 월요일 오전에 진행합니다.",
              "주문 배송 현황은 수요일에 확인합니다.",
              "빌드 오류를 해결하고 테스트를 통과했습니다.",
            ],
            (text) =>
              memoryEntries.append({
                projectId: project.id,
                sessionId: session.id,
                kind: "user",
                text,
              }),
            { discard: true, concurrency: 1 },
          );
          yield* (yield* Indexer).indexAll();
          const result = yield* (yield* MemorySearch).find({
            projectId: project.id,
            query: "다음 배포는 언제 하기로 결정했지?",
            crossProject: false,
            limit: 4,
          });
          const first = result.matches[0];
          expect(first.id).toBe(target.id);
          expect(first.matchedSpan!.start).toBeGreaterThan(2048);
          expect(body.slice(first.matchedSpan!.start, first.matchedSpan!.end)).toContain("목요일");
          const evidence = yield* readStructuredEvidence(
            first.id,
            first.matchedSpan!.start,
            project.id,
            false,
          );
          expect(evidence?.text).toContain("목요일 오전");
        }),
      120_000,
    );
  });
});

describe.skipIf(!cachedModels.cpu)("the local model (downloaded, its cpu file)", () => {
  layer(Embedder.localFile("cpu").pipe(Layer.provide(models)), {
    excludeTestServices: true,
    timeout: "120 seconds",
  })("cpu file", (it) => {
    it.effect(
      "produces normalized vectors of the model's dimensions that rank a paraphrase above an unrelated text",
      () =>
        Effect.gen(function* () {
          const embedder = yield* Embedder;
          // A long text between short ones lands in its own batch; vectors still come back in order.
          const [question] = yield* embedder.embed(["데이터베이스는 뭘 쓰기로 했지?"], "query");
          const [match, , unrelated] = yield* embedder.embed(
            [
              "저장소는 SQLite로 결정했다.",
              "빌드 로그 ".repeat(2000),
              "cargo build failed because cargo was not on PATH",
            ],
            "document",
          );
          const [alone] = yield* embedder.embed(["저장소는 SQLite로 결정했다."], "document");
          expect(question).toHaveLength(localModel.dimensions);
          expect(dot(question, question)).toBeCloseTo(1, 4);
          expect(dot(question, match)).toBeGreaterThan(dot(question, unrelated));
          // The cpu file quantizes activations per batch, so batch company moves a vector slightly (~0.01).
          expect(dot(match, alone)).toBeGreaterThan(0.95);
          expect(dot(match, alone)).toBeGreaterThan(dot(question, alone));
        }),
      120_000,
    );
  });
});

/** The gpu mode's file on the CPU, to compare the gpu mode against. */
class Reference extends Context.Service<Reference, Embedder["Service"]>()(
  "memory-agent/tests/engine/embedding.test/Reference",
) {}

// The user's own settings stay out of it: this block chooses the GPU itself.
const chooseGpu = Layer.succeed(GlobalSettings, {
  read: Effect.succeed<Settings>({ embeddingDevice: "gpu" }),
  update: () => Effect.succeed<Settings>({ embeddingDevice: "gpu" }),
});

describe.skipIf(!cachedModels.gpu)("the gpu mode (its downloaded file)", () => {
  layer(
    Layer.merge(
      Embedder.local.pipe(Layer.provide(chooseGpu)),
      Layer.effect(Reference, Effect.service(Embedder)).pipe(
        Layer.provide(Embedder.localFile("gpu", { allowDownloads: false })),
      ),
    ).pipe(Layer.provide(models)),
    { excludeTestServices: true, timeout: "120 seconds" },
  )("gpu", (it) => {
    it.effect(
      "runs on WebGPU or falls back to the CPU, with the gpu file's vectors either way",
      () =>
        Effect.gen(function* () {
          const embedder = yield* Embedder;
          const sentence = ["저장소는 SQLite로 결정했다."];
          const [vector] = yield* embedder.embed(sentence, "document");
          const runtime = embedder.runtime();
          const [reference] = yield* (yield* Reference).embed(sentence, "document");
          expect(EmbedderRuntime.$is("local")(runtime) && runtime.mode).toBe("gpu");
          expect(["webgpu", "cpu"]).toContain(
            EmbedderRuntime.$is("local")(runtime) ? runtime.device : null,
          );
          expect(embedder.identity).toBe(embedderIdentity("gpu"));
          expect(dot(vector, reference)).toBeGreaterThan(0.9999);
        }),
      120_000,
    );

    it.effect(
      "waits for an in-flight cold load instead of aborting when the scope closes early",
      () =>
        Effect.gen(function* () {
          const result = yield* Effect.scoped(
            Effect.gen(function* () {
              const services = yield* Layer.build(
                Embedder.localFile("gpu").pipe(Layer.provide(models)),
              );
              const embedder = Context.get(services, Embedder);
              return yield* embedder
                .embed(["cold load shutdown check"], "query")
                .pipe(Effect.timeoutOption("20 millis"));
            }),
          );
          expect(
            Option.match(result, {
              onNone: () => true,
              onSome: (vectors) => vectors.length === 1,
            }),
          ).toBe(true);
        }),
      120_000,
    );
  });
});
