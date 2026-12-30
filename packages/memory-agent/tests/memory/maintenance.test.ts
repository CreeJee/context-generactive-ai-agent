import { Effect, Scope } from "effect";
import { expect } from "vite-plus/test";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { nativeVectorIndexLayer } from "../../src/memory/embedding/native-vector-index.ts";
import { EmbeddingSetup } from "../../src/memory/embedding/setup.ts";
import { MemoryLinkSearch } from "../../src/memory/link-search.ts";
import { MemoryEntries, type MemoryEntry } from "../../src/memory/entries.ts";
import { MemorySearch } from "../../src/memory/search.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { type AgentServices, TestEnv, testAgent } from "../support/test-env.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import {
  asOlderStore,
  indexAll,
  legacy,
  overview,
  run,
  vectorCount,
} from "../support/memory-maintenance.ts";

/** Repairs scan and rewrite the whole store, so each test owns its agent. */
const alone = <E>(
  name: string,
  test: () => Effect.Effect<void, E, AgentServices | TestEnv | Scope.Scope>,
) =>
  testAgent({ vectorIndex: nativeVectorIndexLayer })("automatic memory maintenance", (it) =>
    it.effect(name, test),
  );

alone("repairs already embedded memory entries while preserving originals and useful vectors", () =>
  Effect.gen(function* () {
    const env = yield* TestEnv;
    const c = yield* legacy;
    yield* indexAll;
    const original = yield* sqlAll("SELECT * FROM memory_entries ORDER BY seq");
    const before = yield* vectorCount;
    yield* sqlRun("INSERT INTO memory_entry_vectors VALUES (?, 'inactive-model')", c.topic.seq);
    yield* asOlderStore;
    yield* run;
    expect(
      (yield* (yield* MemoryLinkSearch).trace(c.result.id))?.chain.map(
        (memoryEntry) => memoryEntry.id,
      ),
    ).toEqual([c.result.id, c.call.id, c.empty.id, c.user.id]);
    expect(yield* sqlAll("SELECT * FROM memory_entries ORDER BY seq")).toEqual(original);
    expect(yield* sqlAll("SELECT memory_entry_seq FROM suppressed_memory_entries")).toEqual([
      { memory_entry_seq: c.topic.seq },
    ]);
    expect(yield* vectorCount).toBe(before - 1);
    expect(yield* sqlAll("SELECT * FROM memory_vector_removals")).toEqual([
      { memory_entry_seq: c.topic.seq, embedder: "inactive-model" },
    ]);
    expect(yield* indexAll).toBe(0);
    expect(
      yield* sqlGet("SELECT * FROM interpret_jobs WHERE memory_entry_id = ?", c.empty.id),
    ).toBeUndefined();
    expect(yield* sqlAll("PRAGMA foreign_key_check")).toEqual([]);
    expect(yield* sqlGet("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
    const state = yield* overview;
    expect(state).toMatchObject({
      status: "completed",
      repairedLinks: 1,
      suppressedLinks: 3,
      retiredTopics: 1,
    });
    const found = yield* (yield* MemorySearch).find({
      query: c.topic.text,
      projectId: env.project.id,
    });
    expect(found.matches.some((match) => match.id === c.topic.id || match.id === c.empty.id)).toBe(
      false,
    );
    // A second pass over a repaired store changes nothing, before or after reopening.
    yield* run;
    expect(yield* overview).toEqual(state);
    yield* env.reopen;
    expect(yield* env.use(indexAll)).toBe(0);
    expect(yield* env.use(vectorCount)).toBe(before - 1);
  }),
);

alone("an older store is repaired when the agent starts, without a manual command", () =>
  Effect.gen(function* () {
    const env = yield* TestEnv;
    yield* legacy;
    yield* asOlderStore;
    yield* env.reopen;
    // Wait on the same pass permit, rather than guessing how long a background job takes.
    yield* env.use(run);
    expect(yield* env.use(Effect.flatMap(EmbeddingSetup, (setup) => setup.overview))).toMatchObject(
      { maintenance: { status: "completed", repairedLinks: 1 } },
    );
  }),
);

alone(
  "cross-session corrections keep their interpretation, and version 1 demotions come back",
  () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const c = yield* legacy;
      const another = yield* (yield* Sessions).create(project.id);
      const cross = yield* c.memoryEntries.append({
        projectId: project.id,
        sessionId: another.id,
        kind: "user",
        text: "도구 없이 1부터 60까지 써줘",
      });
      const same = yield* c.memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "아니 SQLite 대신 Postgres로 바꾸자",
      });
      const demoted = yield* c.memoryEntries.append({
        projectId: project.id,
        sessionId: another.id,
        kind: "user",
        text: "SQLite 말고 DuckDB로 하자",
      });
      yield* c.link(cross, c.user, "corrects");
      yield* c.link(same, c.user, "corrects");
      yield* c.link(demoted, c.user, "corrects");
      // What version 1 did to a cross-session correction: archive it, demote it, drop the memory link.
      yield* sqlRun(
        "INSERT INTO memory_link_repairs (version, from_id, to_id, kind, origin, weight, created_at, action) VALUES (1, ?, ?, 'corrects', 'llm', 0.8, ?, 'suppress')",
        demoted.id,
        c.user.id,
        demoted.createdAt,
      );
      yield* sqlRun(
        "INSERT INTO memory_interpretation_repairs SELECT 1, id, status FROM interpretations WHERE memory_entry_id = ?",
        demoted.id,
      );
      yield* sqlRun(
        "UPDATE interpretations SET status = 'unconfirmed' WHERE memory_entry_id = ?",
        demoted.id,
      );
      yield* sqlRun("DELETE FROM memory_links WHERE from_id = ?", demoted.id);
      yield* asOlderStore;
      yield* run;
      const status = (memoryEntry: MemoryEntry) =>
        sqlGet(
          "SELECT status FROM interpretations WHERE memory_entry_id = ? AND kind = 'corrects'",
          memoryEntry.id,
        );
      expect(yield* status(cross)).toEqual({ status: "applied" });
      expect(yield* status(same)).toEqual({ status: "applied" });
      expect(yield* status(demoted)).toEqual({ status: "applied" });
      expect(
        yield* sqlAll(
          "SELECT kind FROM memory_links WHERE from_id = ? AND to_id = ?",
          demoted.id,
          c.user.id,
        ),
      ).toEqual([{ kind: "corrects" }]);
    }),
);

alone(
  "suppresses legacy self-referential memory tool calls and results while preserving originals",
  () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id };
      const decision = yield* memoryEntries.append({
        ...at,
        kind: "user",
        text: "배포 전략은 카나리 방식으로 고정했다",
      });
      const legacyCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'find_memory {"query":"카나리"}',
        detail: { toolName: "find_memory", toolCallId: "legacy-1" },
      });
      const legacyResult = yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: '{"matches":[{"snippet":"카나리 방식"}]}',
        detail: { toolName: "find_memory", toolCallId: "legacy-1", ok: true },
        links: [{ kind: "returns", memoryEntryId: legacyCall.id }],
      });
      const legacyMcpCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'mcp__context-agent__find_memory {"query":"카나리"}',
        detail: { toolName: "mcp__context-agent__find_memory", toolCallId: "legacy-2" },
      });
      const legacyMcpResult = yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: '{"matches":[{"snippet":"카나리"}]}',
        detail: { toolName: "mcp__context-agent__find_memory", toolCallId: "legacy-2", ok: true },
        links: [{ kind: "returns", memoryEntryId: legacyMcpCall.id }],
      });
      const legacyRemovedMemo = yield* memoryEntries.append({
        ...at,
        kind: "note",
        text: "removed",
        detail: { memo: "removed" },
      });
      // Simulate pre-v5 rows before memory_tool_echo and removed_memo suppression existed.
      yield* sqlRun("DELETE FROM suppressed_memory_entries");
      yield* indexAll;
      yield* (yield* Indexer).lexicalAll();
      const beforeRepair = yield* (yield* MemorySearch).find({
        query: "카나리",
        projectId: project.id,
        crossProject: false,
      });
      expect(beforeRepair.matches.map((match) => match.id)).toContain(legacyResult.id);

      yield* sqlRun("DELETE FROM memory_maintenance");
      yield* run;

      const afterRepair = yield* (yield* MemorySearch).find({
        query: "카나리",
        projectId: project.id,
        crossProject: false,
      });
      expect(afterRepair.matches.map((match) => match.id)).toEqual([decision.id]);
      expect(
        yield* sqlAll(
          "SELECT memory_entry_seq, reason FROM suppressed_memory_entries ORDER BY memory_entry_seq",
        ),
      ).toEqual([
        { memory_entry_seq: legacyCall.seq, reason: "memory_tool_echo" },
        { memory_entry_seq: legacyResult.seq, reason: "memory_tool_echo" },
        { memory_entry_seq: legacyMcpCall.seq, reason: "memory_tool_echo" },
        { memory_entry_seq: legacyMcpResult.seq, reason: "memory_tool_echo" },
        { memory_entry_seq: legacyRemovedMemo.seq, reason: "removed_memo" },
      ]);
      expect((yield* memoryEntries.get(legacyResult.id))?.text).toContain("카나리 방식");
    }),
);
