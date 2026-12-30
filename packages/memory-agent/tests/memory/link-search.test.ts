import { DateTime, Effect, MutableHashMap } from "effect";
import { expect } from "vite-plus/test";
import { MemoryLinkSearch } from "../../src/memory/link-search.ts";
import { evidencePageLength } from "../../src/memory/entries.ts";
import { conversation } from "../support/memory-link-search.ts";
import { testAgent } from "../support/test-env.ts";
import { sqlRun } from "../support/sql.ts";

const addLlmLink = Effect.fnUntraced(function* (
  fromId: string,
  toId: string,
  kind: string,
  weight: number,
) {
  yield* sqlRun(
    "INSERT INTO memory_links VALUES (?, ?, ?, 'llm', ?, ?)",
    fromId,
    toId,
    kind,
    weight,
    DateTime.formatIso(DateTime.nowUnsafe()),
  );
});

testAgent()("memory links", (it) => {
  it.effect(
    "empty memory entries bridge evidence paths without filling search results or bypassing the budget",
    () =>
      Effect.gen(function* () {
        const { project, memoryEntries, assistant, call, result, user } = yield* conversation;
        const empty = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: assistant.sessionId,
          kind: "assistant",
          text: "\n ",
          links: [{ kind: "reply", memoryEntryId: user.id }],
        });
        yield* sqlRun(
          "DELETE FROM memory_links WHERE from_id = ? AND to_id = ? AND kind = 'calls'",
          assistant.id,
          call.id,
        );
        yield* sqlRun(
          "INSERT INTO memory_links VALUES (?, ?, 'calls', 'structure', 0.95, ?)",
          empty.id,
          call.id,
          empty.createdAt,
        );
        const linkSearch = yield* MemoryLinkSearch;
        const walk = yield* linkSearch.traverse(MutableHashMap.fromIterable([[result.id, 1]]), {
          budget: 20,
          minUtility: 0.1,
          projectIds: [project.id],
          includeEmpty: false,
        });
        expect(walk.visits.some((visit) => visit.memoryEntry.id === empty.id)).toBe(false);
        expect(walk.visits.find((visit) => visit.memoryEntry.id === user.id)?.path).toContainEqual({
          memoryEntryId: empty.id,
          kind: "calls",
          direction: "in",
        });
        const bounded = yield* linkSearch.traverse(MutableHashMap.fromIterable([[empty.id, 1]]), {
          budget: 1,
          minUtility: 0.1,
          projectIds: [project.id],
          includeEmpty: false,
        });
        expect(bounded).toEqual({ visits: [], complete: false });
        expect(
          (yield* linkSearch.trace(result.id))?.chain.map((memoryEntry) => memoryEntry.id),
        ).toEqual([result.id, call.id, empty.id, user.id]);
      }),
  );

  it.effect("trace follows a tool result back to the user statement and surfaces corrections", () =>
    Effect.gen(function* () {
      const { user, assistant, call, result, correction } = yield* conversation;
      yield* addLlmLink(correction.id, user.id, "corrects", 0.95);
      const linkSearch = yield* MemoryLinkSearch;
      const provenance = yield* linkSearch.trace(result.id);
      expect(provenance?.chain.map((memoryEntry) => memoryEntry.id)).toEqual([
        result.id,
        call.id,
        assistant.id,
        user.id,
      ]);
      expect(provenance?.challengedBy).toEqual([
        {
          memoryEntry: expect.objectContaining({ id: correction.id }),
          kind: "corrects",
          target: user.id,
        },
      ]);
      expect(yield* linkSearch.trace("missing")).toBeNull();
    }),
  );

  it.effect("trace stops at a cause already in the chain and at a suppressed cause", () =>
    Effect.gen(function* () {
      const { memoryEntries, project, session, call, result } = yield* conversation;
      const loopResult = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "tool_result",
        text: "looped result",
      });
      const loopCall = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "tool_call",
        text: "looped call",
      });
      const loopAnswer = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "assistant",
        text: "looped answer",
      });
      yield* addLlmLink(loopAnswer.id, loopResult.id, "reply", 0.9);
      yield* addLlmLink(loopCall.id, loopResult.id, "returns", 0.9);
      yield* addLlmLink(loopAnswer.id, loopCall.id, "calls", 0.9);
      yield* sqlRun("INSERT INTO suppressed_memory_entries VALUES (?, 1, 'fixture')", call.seq);
      const linkSearch = yield* MemoryLinkSearch;
      expect(
        (yield* linkSearch.trace(loopAnswer.id))?.chain.map((memoryEntry) => memoryEntry.id),
      ).toEqual([loopAnswer.id, loopResult.id, loopCall.id]);
      expect(
        (yield* linkSearch.trace(result.id))?.chain.map((memoryEntry) => memoryEntry.id),
      ).toEqual([result.id]);
      expect((yield* linkSearch.trace(call.id))?.chain[0]?.id).toBe(call.id);
    }),
  );

  it.effect(
    "evidence pages split original text without breaking surrogate pairs or touching CRLF",
    () =>
      Effect.gen(function* () {
        const { memoryEntries, project, session } = yield* conversation;
        const text = `${"a".repeat(evidencePageLength - 1)}😀\r\n끝`;
        const memoryEntry = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "tool_result",
          text,
        });
        const first = yield* memoryEntries.page(memoryEntry);
        expect(first).toMatchObject({
          offset: 0,
          nextOffset: evidencePageLength - 1,
          length: text.length,
        });
        const second = yield* memoryEntries.page(memoryEntry, first.nextOffset!);
        expect(second).toMatchObject({ text: "😀\r\n끝", nextOffset: null });
        expect(first.text + second.text).toBe(text);
      }),
  );
});
