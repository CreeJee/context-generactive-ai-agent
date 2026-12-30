import { Array as Arr, Effect, FileSystem, HashMap, Option, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { git } from "../../src/testing/goal-board.ts";
import type { ScriptedResponder, ScriptedResponse } from "../../src/testing/scripted-model.ts";
import { openPage } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { freshSession, TestEnv, testAgent } from "../support/test-env.ts";

type Call = readonly [name: string, params: Record<string, string>];

/** The calls the model makes, one a step, for each user message a test sends. */
const scripts = HashMap.make<Array<[string, ReadonlyArray<Call>]>>(
  ["write once", [["write_file", { path: "once.txt", content: "written" }]]],
  [
    "write twice",
    [
      ["write_file", { path: "twice-1.txt", content: "written" }],
      ["write_file", { path: "twice-2.txt", content: "written" }],
    ],
  ],
  [
    "only look",
    [
      ["read_file", { path: "a.txt" }],
      ["run_command", { script: "git status --short" }],
    ],
  ],
  ["shell write", [["run_command", { script: "printf made > shell.txt" }]]],
);

const isUser = (message: StoredMessage) =>
  message.role === "user" && Schema.is(Schema.String)(message.content);

const responder: ScriptedResponder = ({ history, run }): ScriptedResponse => {
  const asked = history.findLastIndex(isUser);
  const said = history[asked]?.content;
  const calls = Schema.is(Schema.String)(said)
    ? Option.getOrElse(HashMap.get(scripts, said), (): ReadonlyArray<Call> => [])
    : [];
  const step = Arr.countBy(history.slice(asked + 1), (message) => message.role === "tool");
  const next = calls[step];
  return next === undefined
    ? { text: "done" }
    : {
        toolCalls: [
          {
            // Call ids are unique across the database, as a provider's are.
            id: `${next[0]}-${step}@${run.threadId}`,
            name: next[0],
            arguments: JSON.stringify(next[1]),
          },
        ],
      };
};

/** The test project as a git repository with one commit; the same one for every case. */
const repository = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(path.join(project.root, ".git"))) return project.root;
  yield* git(project.root, "init", "--quiet", "--initial-branch=main");
  yield* git(project.root, "config", "user.name", "Checkpoint Test");
  yield* git(project.root, "config", "user.email", "checkpoint@test.invalid");
  yield* git(project.root, "config", "commit.gpgsign", "false");
  yield* fs.writeFileString(path.join(project.root, "a.txt"), "one\n");
  yield* git(project.root, "add", "a.txt");
  yield* git(project.root, "commit", "--quiet", "-m", "start");
  return project.root;
});

/** A new conversation's page, and the points the conversation has. */
const conversation = Effect.gen(function* () {
  const root = yield* repository;
  yield* selectTestModel();
  const sessionId = yield* freshSession;
  const points = Effect.map(
    git(
      root,
      "for-each-ref",
      "--format=%(refname)",
      `refs/context-agent/checkpoints/${sessionId}/`,
    ),
    (text) => text.split("\n").filter((line) => line.length > 0),
  );
  return { root, sessionId, page: yield* openPage(sessionId), points };
});

testAgent({ testProvider: { responder } })("a chat run's point to go back to", (it) => {
  it.effect("is taken before the run's first write, with the folder as it was", () =>
    Effect.gen(function* () {
      const { root, page, points } = yield* conversation;
      yield* page.send("write once");
      const [point] = yield* points;
      expect(yield* points).toHaveLength(1);
      const files = yield* git(root, "ls-tree", "-r", "--name-only", point);
      expect(files).toContain("a.txt");
      expect(files).not.toContain("once.txt");
      expect(yield* git(root, "status", "--porcelain", "once.txt")).toBe("?? once.txt");
    }),
  );

  it.effect("is taken once in a run that writes twice", () =>
    Effect.gen(function* () {
      const { root, page, points } = yield* conversation;
      yield* page.send("write twice");
      expect(yield* points).toHaveLength(1);
      expect(yield* git(root, "status", "--porcelain", "twice-2.txt")).toBe("?? twice-2.txt");
    }),
  );

  it.effect(
    "is not taken by a run that only looks",
    () =>
      Effect.gen(function* () {
        const { sessionId, page, points } = yield* conversation;
        yield* page.send("only look");
        // Both calls were let through to run.
        const results = (yield* (yield* MemoryEntries).session(sessionId)).filter(
          (memoryEntry) => memoryEntry.kind === "tool_result",
        );
        expect(results).toHaveLength(2);
        expect(yield* points).toEqual([]);
      }),
    { timeout: 30_000 },
  );

  it.effect("is not taken for a command the user declined", () =>
    Effect.gen(function* () {
      const { page, points } = yield* conversation;
      yield* page.send("shell write");
      expect(page.pending()).toHaveLength(1);
      expect(yield* points).toEqual([]);
      yield* page.resolve(() => false);
      expect(yield* points).toEqual([]);
    }),
  );

  it.effect(
    "is taken by the run that goes on after the user approved a command",
    () =>
      Effect.gen(function* () {
        const { page, points } = yield* conversation;
        yield* page.send("shell write");
        expect(page.pending()).toHaveLength(1);
        expect(yield* points).toEqual([]);
        yield* page.resolve(() => true);
        expect(yield* points).toHaveLength(1);
      }),
    { timeout: 30_000 },
  );
});
