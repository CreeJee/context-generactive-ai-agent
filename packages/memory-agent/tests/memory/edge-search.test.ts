import { DateTime, Effect, MutableHashMap } from "effect";
import { expect } from "vite-plus/test";
import { MemoryEdgeSearch } from "../../src/memory/edge-search.ts";
import { evidencePageLength } from "../../src/memory/nodes.ts";
import { conversation } from "../support/memory-edge-search.ts";
import { testAgent } from "../support/test-env.ts";
import { sqlRun } from "../support/sql.ts";

const addLlmLink = Effect.fnUntraced(function* (
  fromId: string,
  toId: string,
  kind: string,
  weight: number,
) {
  yield* sqlRun(
    "INSERT INTO memory_edges VALUES (?, ?, ?, 'llm', ?, ?)",
    fromId,
    toId,
    kind,
    weight,
    DateTime.formatIso(DateTime.nowUnsafe()),
  );
});

testAgent()("memory edges", (it) => {
  it.effect(
    "empty memory nodes bridge evidence paths without filling search results or bypassing the budget",
    () =>
      Effect.gen(function* () {
        const { project, memoryNodes, assistant, call, result, user } = yield* conversation;
        const empty = yield* memoryNodes.append({
          projectId: project.id,
          sessionId: assistant.sessionId,
          kind: "assistant",
          text: "\n ",
          links: [{ kind: "reply", memoryNodeId: user.id }],
        });
        yield* sqlRun(
          "DELETE FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = 'calls'",
          assistant.id,
          call.id,
        );
        yield* sqlRun(
          "INSERT INTO memory_edges VALUES (?, ?, 'calls', 'structure', 0.95, ?)",
          empty.id,
          call.id,
          empty.createdAt,
        );
        const linkSearch = yield* MemoryEdgeSearch;
        const walk = yield* linkSearch.traverse(MutableHashMap.fromIterable([[result.id, 1]]), {
          budget: 20,
          minUtility: 0.1,
          projectIds: [project.id],
          includeEmpty: false,
        });
        expect(walk.visits.some((visit) => visit.memoryNode.id === empty.id)).toBe(false);
        expect(walk.visits.find((visit) => visit.memoryNode.id === user.id)?.path).toContainEqual({
          memoryNodeId: empty.id,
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
          (yield* linkSearch.trace(result.id))?.chain.map((memoryNode) => memoryNode.id),
        ).toEqual([result.id, call.id, empty.id, user.id]);
      }),
  );

  it.effect("trace follows a tool result back to the user statement and surfaces corrections", () =>
    Effect.gen(function* () {
      const { user, assistant, call, result, correction } = yield* conversation;
      yield* addLlmLink(correction.id, user.id, "corrects", 0.95);
      const linkSearch = yield* MemoryEdgeSearch;
      const provenance = yield* linkSearch.trace(result.id);
      expect(provenance?.chain.map((memoryNode) => memoryNode.id)).toEqual([
        result.id,
        call.id,
        assistant.id,
        user.id,
      ]);
      expect(provenance?.challengedBy).toEqual([
        {
          memoryNode: expect.objectContaining({ id: correction.id }),
          kind: "corrects",
          target: user.id,
        },
      ]);
      expect(yield* linkSearch.trace("missing")).toBeNull();
    }),
  );

  it.effect("trace stops at a cause already in the chain and at a suppressed cause", () =>
    Effect.gen(function* () {
      const { memoryNodes, project, session, call, result } = yield* conversation;
      const loopResult = yield* memoryNodes.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "tool_result",
        text: "looped result",
      });
      const loopCall = yield* memoryNodes.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "tool_call",
        text: "looped call",
      });
      const loopAnswer = yield* memoryNodes.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "assistant",
        text: "looped answer",
      });
      yield* addLlmLink(loopAnswer.id, loopResult.id, "reply", 0.9);
      yield* addLlmLink(loopCall.id, loopResult.id, "returns", 0.9);
      yield* addLlmLink(loopAnswer.id, loopCall.id, "calls", 0.9);
      yield* sqlRun("INSERT INTO suppressed_memory_nodes VALUES (?, 1, 'fixture')", call.seq);
      const linkSearch = yield* MemoryEdgeSearch;
      expect(
        (yield* linkSearch.trace(loopAnswer.id))?.chain.map((memoryNode) => memoryNode.id),
      ).toEqual([loopAnswer.id, loopResult.id, loopCall.id]);
      expect(
        (yield* linkSearch.trace(result.id))?.chain.map((memoryNode) => memoryNode.id),
      ).toEqual([result.id]);
      expect((yield* linkSearch.trace(call.id))?.chain[0]?.id).toBe(call.id);
    }),
  );

  it.effect(
    "evidence pages split original text without breaking surrogate pairs or touching CRLF",
    () =>
      Effect.gen(function* () {
        const { memoryNodes, project, session } = yield* conversation;
        const text = `${"a".repeat(evidencePageLength - 1)}😀\r\n끝`;
        const memoryNode = yield* memoryNodes.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "tool_result",
          text,
        });
        const first = yield* memoryNodes.page(memoryNode);
        expect(first).toMatchObject({
          offset: 0,
          nextOffset: evidencePageLength - 1,
          length: text.length,
        });
        const second = yield* memoryNodes.page(memoryNode, first.nextOffset!);
        expect(second).toMatchObject({ text: "😀\r\n끝", nextOffset: null });
        expect(first.text + second.text).toBe(text);
      }),
  );
});
