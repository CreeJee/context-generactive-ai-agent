import { Effect } from "effect";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { VectorIndex } from "../../src/memory/embedding/vector-index.ts";
import { MemoryMaintenance } from "../../src/memory/maintenance.ts";
import { MemoryEntries, type MemoryEntry } from "../../src/memory/entries.ts";
import { TestEnv } from "./test-env.ts";
import { sqlRun } from "./sql.ts";

/**
 * A store written by an older version: a reversed `returns` memory link, an empty answer linked to topics
 * by the model, and a pending interpretation of that empty answer.
 */
export const legacy = Effect.gen(function* () {
  const { project, session } = yield* TestEnv;
  const memoryEntries = yield* MemoryEntries;
  const at = { projectId: project.id, sessionId: session.id };
  const user = yield* memoryEntries.append({ ...at, kind: "user", text: "원문 SQLite 결정" });
  const empty = yield* memoryEntries.append({
    ...at,
    kind: "assistant",
    text: " \n\t",
    links: [{ kind: "reply", memoryEntryId: user.id }],
  });
  const call = yield* memoryEntries.append({
    ...at,
    kind: "tool_call",
    text: "read_file",
    links: [{ kind: "calls", memoryEntryId: empty.id }],
  });
  const result = yield* memoryEntries.append({
    ...at,
    kind: "tool_result",
    text: "CREATE TABLE",
    links: [{ kind: "returns", memoryEntryId: call.id }],
  });
  yield* sqlRun(
    "DELETE FROM memory_links WHERE from_id = ? AND to_id = ? AND kind = 'returns'",
    call.id,
    result.id,
  );
  yield* sqlRun(
    "INSERT INTO memory_links VALUES (?, ?, 'returns', 'structure', 0.95, ?)",
    result.id,
    call.id,
    result.createdAt,
  );
  const topic = { projectId: project.id, sessionId: null, kind: "topic" } as const;
  const emptyTopic = yield* memoryEntries.append({ ...topic, text: "내용 없는 응답" });
  const shared = yield* memoryEntries.append({ ...topic, text: "SQLite 저장소" });
  const protectedTopic = yield* memoryEntries.append({
    ...topic,
    text: "사용자가 저장한 기억",
    detail: { authorizedByUserEntryId: user.id },
  });
  yield* memoryEntries.append({ ...topic, text: "다른 독립 주제" });
  const link = Effect.fnUntraced(function* (
    source: MemoryEntry,
    target: MemoryEntry,
    kind = "about",
  ) {
    yield* sqlRun(
      "INSERT INTO memory_links VALUES (?, ?, ?, 'llm', 0.8, ?)",
      source.id,
      target.id,
      kind,
      source.createdAt,
    );
    yield* sqlRun(
      "INSERT INTO interpretations (memory_entry_id, kind, target_id, status, reason, model, created_at) VALUES (?, ?, ?, 'applied', 'legacy', 'old', ?)",
      source.id,
      kind,
      target.id,
      source.createdAt,
    );
  });
  yield* link(empty, emptyTopic);
  yield* link(empty, shared);
  yield* link(user, shared);
  yield* link(empty, protectedTopic);
  yield* sqlRun(
    "INSERT INTO interpret_jobs (memory_entry_id, status, updated_at) VALUES (?, 'pending', ?)",
    empty.id,
    empty.createdAt,
  );
  return { memoryEntries, user, empty, call, result, topic: emptyTopic, link };
});

export const run = Effect.flatMap(MemoryMaintenance, (maintenance) => maintenance.run);
/**
 * The pass the agent starts on its own saw the store before `legacy` wrote into it. Forget it, as
 * if the store came from a version without repairs.
 */
export const asOlderStore = run.pipe(Effect.andThen(sqlRun("DELETE FROM memory_maintenance")));
export const overview = Effect.flatMap(MemoryMaintenance, (maintenance) => maintenance.overview);
export const indexAll = Effect.flatMap(Indexer, (indexer) => indexer.indexAll());
export const vectorCount = Effect.map(VectorIndex, (vectors) => vectors.size());
