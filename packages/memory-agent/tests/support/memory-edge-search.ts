import { Effect } from "effect";
import { MemoryNodes } from "../../src/memory/nodes.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { TestEnv } from "./test-env.ts";

/** In a fresh session: user -> assistant -> tool_call -> tool_result, then a later user correction. */
export const conversation = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id);
  const memoryNodes = yield* MemoryNodes;
  const at = { projectId: project.id, sessionId: session.id };
  const runId = `${session.id}:run`;

  const user = yield* memoryNodes.append({ ...at, kind: "user", text: "저장소는 SQLite로 하자" });
  const assistant = yield* memoryNodes.append({
    ...at,
    runId,
    kind: "assistant",
    text: "스키마 파일을 확인할게요.",
    links: [{ kind: "reply", memoryNodeId: user.id }],
  });
  const call = yield* memoryNodes.append({
    ...at,
    runId,
    kind: "tool_call",
    text: 'read_file {"path":"schema.sql"}',
    links: [{ kind: "calls", memoryNodeId: assistant.id }],
    refs: ["schema.sql"],
  });
  const result = yield* memoryNodes.append({
    ...at,
    runId,
    kind: "tool_result",
    text: "CREATE TABLE memory_nodes (...)",
    links: [{ kind: "returns", memoryNodeId: call.id }],
  });
  const correction = yield* memoryNodes.append({
    ...at,
    kind: "user",
    text: "아니 Postgres로 바꾸자",
  });
  return { project, session, memoryNodes, user, assistant, call, result, correction };
});
