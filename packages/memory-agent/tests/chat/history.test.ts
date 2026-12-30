import { DateTime, Effect, Match } from "effect";
import { expect } from "vite-plus/test";
import { sessionMessages } from "../../src/agent/history.ts";
import { ChatState } from "../../src/chat-state/chat-state.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { sqlRun } from "../support/sql.ts";

/** A new session of the given origin with one user message appended. */
const sessionWithMessage = Effect.fnUntraced(function* (
  origin: "new" | "named" | "imported",
  text: string,
) {
  const { project } = yield* TestEnv;
  const sessions = yield* Sessions;
  const session = yield* Match.value(origin).pipe(
    Match.when("new", () => sessions.create(project.id)),
    Match.when("named", () => sessions.create(project.id, "직접 지정")),
    Match.when("imported", () =>
      Effect.flatMap(DateTime.now, (now) =>
        sessions.createImported(
          project.id,
          null,
          DateTime.formatIso(now),
          { source: "codex", externalId: "imported" },
          { worktreePath: null, branch: null },
        ),
      ),
    ),
    Match.exhaustive,
  );
  yield* (yield* MemoryEntries).append({
    projectId: project.id,
    sessionId: session.id,
    kind: "user",
    text,
  });
  return session.id;
});

testAgent()("session history", (it) => {
  it.effect(
    "splits a run's answer at each tool result, which follows the part that called it",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const sessionId = (yield* (yield* Sessions).create(project.id)).id;
        const memoryEntries = yield* MemoryEntries;
        const at = { projectId: project.id, sessionId };
        const runId = `${sessionId}-r1`;
        const user = yield* memoryEntries.append({ ...at, kind: "user", text: "DB 뭐로 했지?" });
        const empty = yield* memoryEntries.append({ ...at, runId, kind: "assistant", text: "" });
        yield* memoryEntries.append({
          ...at,
          runId,
          kind: "tool_call",
          text: 'find_memory {"query":"DB"}',
          detail: { toolName: "find_memory", toolCallId: "c1" },
        });
        yield* memoryEntries.append({
          ...at,
          runId,
          kind: "tool_result",
          text: '{"matches":[]}',
          detail: { toolName: "find_memory", toolCallId: "c1", ok: true },
        });
        yield* memoryEntries.append({ ...at, runId, kind: "assistant", text: "SQLite로 했어요." });
        yield* memoryEntries.append({ ...at, kind: "user", text: "고마워" });

        // Every part of the answer has the id of the run's first memory entry.
        const answer = { id: empty.id, createdAt: expect.any(String), role: "assistant" };
        expect(sessionMessages(yield* memoryEntries.session(sessionId), () => [])).toEqual([
          { id: user.id, role: "user", content: "DB 뭐로 했지?", createdAt: expect.any(String) },
          {
            ...answer,
            content: null,
            toolCalls: [
              {
                id: "c1",
                type: "function",
                function: { name: "find_memory", arguments: '{"query":"DB"}' },
              },
            ],
          },
          { role: "tool", content: '{"matches":[]}', toolCallId: "c1" },
          { ...answer, content: "SQLite로 했어요." },
          {
            id: expect.any(String),
            role: "user",
            content: "고마워",
            createdAt: expect.any(String),
          },
        ]);
      }),
  );

  it.effect("writes the thread of a session imported after startup when it is first read", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const sessionId = (yield* (yield* Sessions).create(project.id)).id;
      const question = yield* (yield* MemoryEntries).append({
        projectId: project.id,
        sessionId,
        kind: "user",
        text: "가져온 대화",
      });
      const chatState = yield* ChatState;
      const store = yield* RunStore;
      yield* chatState.prepare(sessionId);
      expect(yield* store.thread(sessionId)).toEqual([
        { id: question.id, role: "user", content: "가져온 대화", createdAt: expect.any(String) },
      ]);
      // A written thread is the conversation from then on; it is never rebuilt.
      yield* store.saveThread(sessionId, [{ role: "user", content: "kept" }]);
      yield* chatState.prepare(sessionId);
      expect(yield* store.thread(sessionId)).toEqual([{ role: "user", content: "kept" }]);
      yield* chatState.prepare("unknown");
      expect(yield* store.threadSaved("unknown")).toBe(false);
    }),
  );

  it.effect.each([
    { origin: "new", text: "  첫 질문\n  입니다  ", title: "첫 질문 입니다" },
    { origin: "new", text: "😀".repeat(61), title: "😀".repeat(60) + "…" },
    { origin: "new", text: "", title: "이미지 대화" },
    { origin: "named", text: "바꾸지 않음", title: "직접 지정" },
    { origin: "imported", text: "가져온 대화", title: null },
  ] as const)(
    "the first user message of a $origin session leaves the title $title",
    ({ origin, text, title }) =>
      Effect.gen(function* () {
        const sessions = yield* Sessions;
        const sessionId = yield* sessionWithMessage(origin, text);
        expect((yield* sessions.get(sessionId)).title).toBe(title);
        // Later messages never rename it.
        yield* (yield* MemoryEntries).append({
          projectId: (yield* TestEnv).project.id,
          sessionId,
          kind: "user",
          text: "다음 질문",
        });
        expect((yield* sessions.get(sessionId)).title).toBe(title);
      }),
  );

  it.effect(
    "old untitled conversations show their first message in active and archived lists",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const sessions = yield* Sessions;
        const sessionId = yield* sessionWithMessage("new", "첫 번째 질문");
        yield* (yield* MemoryEntries).append({
          projectId: project.id,
          sessionId,
          kind: "user",
          text: "두 번째 질문",
        });
        // Simulate a conversation written before automatic titles existed.
        yield* sqlRun("UPDATE sessions SET title = NULL WHERE id = ?", sessionId);
        const titleIn = (list: readonly { readonly id: string; readonly title: string | null }[]) =>
          list.find((session) => session.id === sessionId)?.title;
        expect(titleIn(yield* sessions.list(project.id))).toBe("첫 번째 질문");
        expect((yield* sessions.get(sessionId)).title).toBe("첫 번째 질문");
        expect((yield* sessions.setArchived(sessionId, true)).title).toBe("첫 번째 질문");
        expect(titleIn(yield* sessions.list(project.id, true))).toBe("첫 번째 질문");
        const empty = yield* sessions.create(project.id);
        expect((yield* sessions.get(empty.id)).title).toBeNull();
      }),
  );
});

// Restarting the agent affects every test of the block.
testAgent()("chat state at startup", (it) => {
  it.effect("writes the threads of sessions recorded before chat state and keeps saved ones", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { legacy, question, saved } = yield* env.use(
        Effect.gen(function* () {
          const sessions = yield* Sessions;
          const legacy = (yield* sessions.create(env.project.id)).id;
          const question = yield* (yield* MemoryEntries).append({
            projectId: env.project.id,
            sessionId: legacy,
            kind: "user",
            text: "예전 질문",
          });
          const saved = (yield* sessions.create(env.project.id)).id;
          yield* (yield* RunStore).saveThread(saved, [{ role: "assistant", content: "keep me" }]);
          return { legacy, question, saved };
        }),
      );
      yield* env.reopen;
      const threads = yield* env.use(
        Effect.flatMap(RunStore, (store) =>
          Effect.all([store.thread(legacy), store.thread(saved)], { concurrency: 1 }),
        ),
      );
      expect(threads).toEqual([
        [{ id: question.id, role: "user", content: "예전 질문", createdAt: expect.any(String) }],
        [{ role: "assistant", content: "keep me" }],
      ]);
    }),
  );
});
