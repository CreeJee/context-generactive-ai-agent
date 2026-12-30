import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import { MemoryEntries } from "../src/memory/entries.ts";
import type { StoredMessage } from "../src/chat-store/schema.ts";
import type { ScriptedResponder } from "../src/testing/scripted-model.ts";
import { readDeferredToolsName } from "../src/tools/deferred.ts";
import { sendStatement, toolResults } from "./support/chat-client.ts";
import { selectTestModel } from "./support/provider.ts";
import { freshSession, TestEnv, testAgent } from "./support/test-env.ts";

const textOf = (message: StoredMessage | undefined) =>
  Schema.is(Schema.String)(message?.content)
    ? message.content
    : (message?.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.content] : []))
        .join("");

/** Asks for read_outside_file, reads the file the user names, then answers with its text. */
const responder: ScriptedResponder = (invocation) => {
  const results = invocation.history.filter((message) => message.role === "tool");
  const path = /(\/\S+\.txt)/.exec(textOf(invocation.history.findLast((m) => m.role === "user")));
  if (results.length === 0)
    return {
      toolCalls: [
        {
          id: "call-read-deferred",
          name: readDeferredToolsName,
          arguments: JSON.stringify({ toolNames: ["read_outside_file"] }),
        },
      ],
    };
  if (results.length === 1)
    return {
      toolCalls: [
        {
          id: "call-read",
          name: "read_outside_file",
          arguments: JSON.stringify({ path: path?.[1] }),
        },
      ],
    };
  return { text: `read: ${textOf(results.at(-1))}` };
};

testAgent({ testProvider: { responder } })("deferred tools", (it) => {
  it.effect("an outside tool is sent by name until the model asks for it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { base, provider } = yield* TestEnv;
      const file = path.join(base, "outside.txt");
      yield* fs.writeFileString(file, "OUTSIDE CONTENT\n");
      yield* selectTestModel();
      const session = yield* freshSession;
      const events = yield* sendStatement(session, `${session}:read`, `read ${file}`);
      const invocations = (provider?.invocations ?? []).filter(
        (invocation) => invocation.run.threadId === session,
      );
      expect(invocations[0]?.toolNames).toContain(readDeferredToolsName);
      expect(invocations[0]?.toolNames).not.toContain("read_outside_file");
      expect(invocations[1]?.toolNames).toContain("read_outside_file");
      expect(toolResults(events).join("\n")).toContain("OUTSIDE CONTENT");
      // Asking for a tool is not work the memory keeps.
      const calls = (yield* (yield* MemoryEntries).session(session)).filter(
        (memoryEntry) => memoryEntry.kind === "tool_call",
      );
      expect(calls.map((memoryEntry) => memoryEntry.detail.toolName)).toEqual([
        "read_outside_file",
      ]);
    }),
  );
});
