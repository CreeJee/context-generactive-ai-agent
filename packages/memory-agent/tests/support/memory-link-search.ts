import { Effect } from "effect";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { TestEnv } from "./test-env.ts";

/** In a fresh session: user -> assistant -> tool_call -> tool_result, then a later user correction. */
export const conversation = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id);
  const memoryEntries = yield* MemoryEntries;
  const at = { projectId: project.id, sessionId: session.id };
  const runId = `${session.id}:run`;

  const user = yield* memoryEntries.append({ ...at, kind: "user", text: "저장소는 SQLite로 하자" });
  const assistant = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "assistant",
    text: "스키마 파일을 확인할게요.",
    links: [{ kind: "reply", memoryEntryId: user.id }],
  });
  const call = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "tool_call",
    text: 'read_file {"path":"schema.sql"}',
    links: [{ kind: "calls", memoryEntryId: assistant.id }],
    refs: ["schema.sql"],
  });
  const result = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "tool_result",
    text: "CREATE TABLE memory_entries (...)",
    links: [{ kind: "returns", memoryEntryId: call.id }],
  });
  const correction = yield* memoryEntries.append({
    ...at,
    kind: "user",
    text: "아니 Postgres로 바꾸자",
  });
  return { project, session, memoryEntries, user, assistant, call, result, correction };
});
