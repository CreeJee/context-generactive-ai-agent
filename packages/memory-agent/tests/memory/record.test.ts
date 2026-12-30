import * as Num from "effect/Number";
import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, MutableRef, Ref, Schema } from "effect";
import { Tool } from "effect/ai";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { Attachments } from "../../src/attachments/attachments.ts";
import { migrateDatabase } from "../../src/db/database.ts";
import { boardRunNodesMigration, migrations } from "../../src/db/migrations.ts";
import type { JsonValue } from "../../src/json.ts";
import { Embedder, EmbedderRuntime } from "../../src/memory/embedding/embedder.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { makeRecordingHook, Recorder } from "../../src/memory/record.ts";
import { ApprovalDecisions } from "../../src/approvals/reviews.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { SkillSearch } from "../../src/skills/skill-search.ts";
import { ToolFailed } from "../../src/tools/failure.ts";
import { runTool } from "../../src/tools/run-tool.ts";
import { modelFailed, scriptedRun } from "../support/scripted-run.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/** A one-rectangle SVG; each fill makes a picture of its own. */
const drawing = (fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${fill}"/></svg>`;

const secret = `ghp_Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2`;

const readFile = runTool({
  name: "read_file",
  description: "Read a project file",
  parameters: Schema.Struct({ path: Schema.String }),
  handler: ({ path }) => Effect.succeed({ path, content: "# Vite+\r\n사용법" }),
});

const runTests = runTool({
  name: "run_tests",
  description: "Run the test suite",
  parameters: Tool.EmptyParams,
  handler: () =>
    Effect.fail(ToolFailed.make({ code: "tests_failed", tag: "TestsFailed", detail: "2 tests" })),
});

/** A fresh session in the open agent, with the user statement a run answers. */
const userStatement = Effect.fnUntraced(function* (text: string) {
  const { project } = yield* TestEnv;
  const session = yield* (yield* Sessions).create(project.id);
  const user = yield* (yield* MemoryEntries).append({
    projectId: project.id,
    sessionId: session.id,
    kind: "user",
    text,
  });
  return { project, session, user };
});

/** What the recorder keeps for a run_skill call whose skill returned `result`. */
const recordedSkillResult = Effect.fnUntraced(function* (result: JsonValue) {
  const { project, session, user } = yield* userStatement("테스트 돌려줘");
  const runId = `${session.id}:run`;
  const skill = runTool({
    name: "run_skill",
    description: "Run a project code skill",
    parameters: Schema.Struct({ name: Schema.String }),
    handler: () => Effect.succeed(result),
  });
  yield* scriptedRun({
    responses: [
      {
        text: "",
        toolCalls: [{ id: "call-1", name: "run_skill", arguments: '{"name":"test-failures"}' }],
      },
      { text: "테스트가 실패했어요." },
    ],
    runId,
    conversation: [{ role: "user", content: user.text }],
    tools: [skill],
    hooks: [
      yield* (yield* Recorder).hookFor({
        projectId: project.id,
        sessionId: session.id,
        runId,
        replyTo: Effect.succeedSome(user.id),
      }),
    ],
  });
  return (yield* (yield* MemoryEntries).toolEntry(session.id, "tool_result", "call-1"))?.detail;
});

testAgent()("Recorder", (it) => {
  it.effect("stores every message of a tool-using run with structural memory links", () =>
    Effect.gen(function* () {
      const { project, session, user } = yield* userStatement("README 읽고 테스트 돌려줘");
      const memoryEntries = yield* MemoryEntries;
      const runId = `${session.id}:run`;
      yield* scriptedRun({
        responses: [
          {
            text: "먼저 README를 읽고 테스트를 실행할게요.",
            toolCalls: [
              { id: "call-1", name: "read_file", arguments: '{"path":"README.md"}' },
              { id: "call-2", name: "run_tests", arguments: "{}" },
            ],
          },
          { text: "README는 Vite+ 사용법이고, 테스트 2개가 실패했습니다." },
        ],
        runId,
        conversation: [{ role: "user", content: user.text }],
        tools: [readFile, runTests],
        hooks: [
          yield* (yield* Recorder).hookFor({
            projectId: project.id,
            sessionId: session.id,
            runId,
            replyTo: Effect.succeedSome(user.id),
          }),
        ],
      });

      const stored = yield* memoryEntries.session(session.id);
      expect(
        stored.map((memoryEntry) => [memoryEntry.kind, memoryEntry.text, memoryEntry.detail]),
      ).toEqual([
        ["user", "README 읽고 테스트 돌려줘", {}],
        ["assistant", "먼저 README를 읽고 테스트를 실행할게요.", {}],
        [
          "tool_call",
          'read_file {"path":"README.md"}',
          { toolName: "read_file", toolCallId: "call-1" },
        ],
        [
          "tool_result",
          '{"path":"README.md","content":"# Vite+\\r\\n사용법"}',
          { toolName: "read_file", toolCallId: "call-1", ok: true },
        ],
        ["tool_call", "run_tests {}", { toolName: "run_tests", toolCallId: "call-2" }],
        [
          "tool_result",
          "tests_failed: 2 tests",
          { toolName: "run_tests", toolCallId: "call-2", ok: false },
        ],
        ["assistant", "README는 Vite+ 사용법이고, 테스트 2개가 실패했습니다.", {}],
      ]);
      expect(
        stored.every((memoryEntry) => memoryEntry.runId === runId || memoryEntry.kind === "user"),
      ).toBe(true);

      const [, firstAnswer, readCall, readResult, testCall, testResult, finalAnswer] = stored;
      const kindsFrom = (id: string) =>
        Effect.map(memoryEntries.linksOf(id), (memoryLinks) =>
          memoryLinks
            .filter((memoryLink) => memoryLink.fromId === id)
            .map((memoryLink) => [memoryLink.kind, memoryLink.toId]),
        );
      expect(yield* kindsFrom(firstAnswer.id)).toEqual(
        expect.arrayContaining([
          ["reply", user.id],
          ["calls", readCall.id],
          ["calls", testCall.id],
          ["next", readCall.id],
        ]),
      );
      expect(yield* kindsFrom(readCall.id)).toEqual(
        expect.arrayContaining([["returns", readResult.id]]),
      );
      expect(yield* kindsFrom(testCall.id)).toEqual(
        expect.arrayContaining([["returns", testResult.id]]),
      );
      expect(yield* kindsFrom(finalAnswer.id)).toEqual([["reply", user.id]]);
    }),
  );

  it.effect("a sh skill run that exits non-zero is not recorded as ok", () =>
    Effect.gen(function* () {
      const detail = yield* recordedSkillResult({
        workdir: ".",
        command: "test-failures",
        shell: "zsh",
        status: "failed",
        exitCode: 1,
        signal: null,
        durationMs: 10,
        stdout: "",
        stderr: "2 failed",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      expect(detail).toMatchObject({ toolName: "run_skill", ok: false });
    }),
  );

  it.effect("a ts skill program that timed out is not recorded as ok", () =>
    Effect.gen(function* () {
      const detail = yield* recordedSkillResult({ status: "timed_out", logs: ["checked 3 files"] });
      expect(detail).toMatchObject({ toolName: "run_skill", ok: false });
    }),
  );

  it.effect("links memory entries that refer to the same file across runs", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const memoryEntries = yield* MemoryEntries;
      const recorder = yield* Recorder;
      yield* Effect.forEach(
        ["a", "b"],
        Effect.fnUntraced(function* (run) {
          const runId = `${session.id}:${run}`;
          const user = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: session.id,
            kind: "user",
            text: `${run}: README 확인`,
          });
          yield* scriptedRun({
            responses: [
              {
                toolCalls: [
                  { id: `${run}-call`, name: "read_file", arguments: '{"path":"README.md"}' },
                ],
              },
              { text: "확인했습니다." },
            ],
            runId,
            conversation: [{ role: "user", content: user.text }],
            tools: [readFile],
            hooks: [
              yield* recorder.hookFor({
                projectId: project.id,
                sessionId: session.id,
                runId,
                replyTo: Effect.succeedSome(user.id),
              }),
            ],
          });
        }),
        { discard: true, concurrency: 1 },
      );

      const calls = (yield* memoryEntries.session(session.id)).filter(
        (memoryEntry) => memoryEntry.kind === "tool_call",
      );
      expect(calls).toHaveLength(2);
      const touches = (yield* memoryEntries.linksOf(calls[1].id)).filter(
        (memoryLink) => memoryLink.kind === "touches",
      );
      expect(touches.map((memoryLink) => [memoryLink.fromId, memoryLink.toId])).toEqual([
        [calls[1].id, calls[0].id],
      ]);
    }),
  );

  it.effect("keeps the partial answer when the model call fails mid-run", () =>
    Effect.gen(function* () {
      const { project, session, user } = yield* userStatement("길게 설명해줘");
      const runId = `${session.id}:fail`;
      yield* scriptedRun({
        responses: [{ text: "설명을 시작하면, 먼저", failAfterText: "provider connection reset" }],
        runId,
        conversation: [{ role: "user", content: user.text }],
        hooks: [
          yield* (yield* Recorder).hookFor({
            projectId: project.id,
            sessionId: session.id,
            runId,
            replyTo: Effect.succeedSome(user.id),
          }),
        ],
      });

      expect((yield* (yield* MemoryEntries).session(session.id)).at(-1)).toMatchObject({
        kind: "assistant",
        text: "설명을 시작하면, 먼저",
        detail: { partial: true, reason: modelFailed },
      });
    }),
  );

  it.effect("recording hooks isolate reused call IDs and defer the user binding", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const memoryEntries = yield* MemoryEntries;
      const reviews = yield* ApprovalDecisions;
      const sessions = yield* Sessions;
      const first = yield* sessions.create(project.id);
      const second = yield* sessions.create(project.id);
      const executions = [
        { session: first, runId: `${first.id}:failed`, fail: true, decision: "denied" },
        { session: second, runId: `${second.id}:ok`, fail: false, decision: "approved" },
      ] as const;
      yield* Effect.forEach(
        executions,
        Effect.fnUntraced(function* (entry) {
          const user = yield* memoryEntries.append({
            projectId: project.id,
            sessionId: entry.session.id,
            kind: "user",
            text: "test",
          });
          const reads = yield* Ref.make(0);
          const currentUserId = yield* Ref.make("not-yet-bound");
          const hook = yield* makeRecordingHook({
            projectId: project.id,
            sessionId: entry.session.id,
            runId: entry.runId,
            replyTo: Ref.update(reads, Num.increment).pipe(
              Effect.andThen(Ref.get(currentUserId)),
              Effect.asSome,
            ),
          });
          expect(yield* Ref.get(reads)).toBe(0);
          yield* Ref.set(currentUserId, user.id);
          yield* reviews.record({
            sessionId: entry.session.id,
            toolCallId: "shared-call",
            toolName: "probe",
            input: "{}",
            decision: entry.decision,
            decidedBy: "user",
            reason: entry.runId,
          });
          const probe = runTool({
            name: "probe",
            description: "Deterministic recording probe",
            parameters: Tool.EmptyParams,
            handler: () =>
              entry.fail
                ? Effect.fail(
                    ToolFailed.make({
                      code: "probe_failed",
                      tag: "ProbeFailed",
                      detail: `failed ${secret}`,
                    }),
                  )
                : Effect.succeed(`success ${secret}`),
          });
          yield* scriptedRun({
            responses: [
              {
                text: `starting ${secret}`,
                toolCalls: [{ id: "shared-call", name: "probe", arguments: "{}" }],
              },
              { text: `finished ${secret}` },
            ],
            runId: entry.runId,
            conversation: [{ role: "user", content: user.text }],
            tools: [probe],
            hooks: [hook],
          });
          expect(yield* Ref.get(reads)).toBeGreaterThan(0);
          const stored = yield* memoryEntries.session(entry.session.id);
          expect(
            yield* memoryEntries.toolEntry(entry.session.id, "tool_result", "shared-call"),
          ).toMatchObject({
            runId: entry.runId,
            text: entry.fail
              ? "probe_failed: failed [redacted:github]"
              : "success [redacted:github]",
            detail: {
              ok: !entry.fail,
              approvalDecision: {
                decision: entry.decision,
                decidedBy: "user",
                reason: entry.runId,
              },
            },
          });
          expect(stored.filter((memoryEntry) => memoryEntry.kind === "tool_result")).toHaveLength(
            1,
          );
          expect(stored.filter((memoryEntry) => memoryEntry.kind === "tool_call")).toHaveLength(1);
          expect(stored.map((memoryEntry) => memoryEntry.text).join("\n")).not.toContain(secret);
          yield* Effect.forEach(
            stored.filter((memoryEntry) => memoryEntry.kind === "assistant"),
            (assistant) =>
              Effect.map(memoryEntries.linksOf(assistant.id), (memoryLinks) =>
                expect(memoryLinks).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({
                      kind: "reply",
                      fromId: assistant.id,
                      toId: user.id,
                    }),
                  ]),
                ),
              ),
            { discard: true, concurrency: 1 },
          );
        }),
        { concurrency: "unbounded" },
      );
    }),
  );

  it.effect("a result's picture stays through attachment cleanup", () =>
    Effect.gen(function* () {
      const { project, session, user } = yield* userStatement("고양이 그려줘");
      const attachments = yield* Attachments;
      const memoryEntries = yield* MemoryEntries;
      const picture = yield* attachments.saveDrawing(Buffer.from(drawing("#ff0000")));
      const runId = `${session.id}:run`;
      const writeFile = runTool({
        name: "write_file",
        description: "Write a project file",
        parameters: Tool.EmptyParams,
        handler: () =>
          Effect.succeed({
            path: "a.svg",
            preview: { attachmentId: picture.id, mimeType: picture.mimeType },
          }),
      });
      yield* scriptedRun({
        responses: [
          { text: "", toolCalls: [{ id: "call-1", name: "write_file", arguments: "{}" }] },
          { text: "그렸어요." },
        ],
        runId,
        conversation: [{ role: "user", content: user.text }],
        tools: [writeFile],
        hooks: [
          yield* (yield* Recorder).hookFor({
            projectId: project.id,
            sessionId: session.id,
            runId,
            replyTo: Effect.succeedSome(user.id),
          }),
        ],
      });

      expect(yield* attachments.purgeOrphans).toBe(0);
      expect(yield* attachments.get(picture.id)).not.toBeNull();
      const result = yield* memoryEntries.toolEntry(session.id, "tool_result", "call-1");
      expect((yield* attachments.forEntry(result!.id)).map(({ id }) => id)).toEqual([picture.id]);
    }),
  );

  it.effect("a picture no result names is removed by cleanup", () =>
    Effect.gen(function* () {
      const attachments = yield* Attachments;
      const picture = yield* attachments.saveDrawing(Buffer.from(drawing("#0000ff")));
      expect(yield* attachments.purgeOrphans).toBe(1);
      expect(yield* attachments.get(picture.id)).toBeNull();
    }),
  );
});

const embedCalls = MutableRef.make(0);
const countingEmbedder = Layer.succeed(Embedder, {
  identity: "counting-test",
  dimensions: 4,
  embed: (texts) =>
    Effect.sync(() => {
      MutableRef.increment(embedCalls);
      return texts.map(() => Float32Array.from([1, 0, 0, 0]));
    }),
  runtime: () => EmbedderRuntime.other(),
});

testAgent({ embedder: countingEmbedder })("Goal embedding suppression", (it) => {
  it.effect(
    "keeps boardRun assistant memory entries searchable in SQL without embedding them",
    () =>
      Effect.gen(function* () {
        MutableRef.set(embedCalls, 0);
        const { project, session, user } = yield* userStatement("board child test");
        const memoryEntries = yield* MemoryEntries;
        const indexer = yield* Indexer;
        yield* scriptedRun({
          responses: [{ text: "intermediate Goal task reasoning" }],
          runId: "board:goal-1:goal-task-1:1",
          conversation: [{ role: "user", content: user.text }],
          tools: [],
          hooks: [
            yield* (yield* Recorder).hookFor({
              projectId: project.id,
              sessionId: session.id,
              runId: "board:goal-1:goal-task-1:1",
              replyTo: Effect.succeedSome(user.id),
              boardRun: true,
            }),
          ],
        });
        const recorded = yield* memoryEntries.session(session.id);
        expect(recorded.find(({ kind }) => kind === "assistant")?.detail).toEqual({
          boardRun: true,
        });
        // Only the user memory entry is embeddable; the board child's assistant memory entry is excluded.
        expect(yield* indexer.pending).toBe(1);
        expect(yield* indexer.indexAll()).toBe(1);
        expect(yield* indexer.pending).toBe(0);
      }),
  );

  it.effect("the migration marks the assistant memory entries of earlier board subagents", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => new DatabaseSync(":memory:")),
      (sqlite) =>
        Effect.gen(function* () {
          const before = migrations.indexOf(boardRunNodesMigration);
          migrations.slice(0, before).forEach((step) => sqlite.exec(step));
          sqlite.exec(`PRAGMA user_version = ${before};
            INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'now');
            INSERT INTO sessions (id, project_id, title, created_at)
              VALUES ('s', 'p', NULL, 'now'), ('subagent-sub-1', 'p', NULL, 'now');
            INSERT INTO subagents
              (id, session_id, name, instructions, status, parent_run_id, last_task, created_at, updated_at)
              VALUES ('sub-1', 's', 'card-1-g1', NULL, 'completed', 'kanban:goal-1:card-1:1', 'task', 1, 1);
            INSERT INTO nodes (id, project_id, session_id, kind, text, created_at)
              VALUES ('board', 'p', 'subagent-sub-1', 'assistant', 'legacy step', 'now'),
                ('chat', 'p', 's', 'assistant', 'an answer', 'now');`);
          yield* migrateDatabase(sqlite);
          expect(
            sqlite
              .prepare("SELECT id, detail ->> '$.boardRun' AS boardRun FROM memory_entries")
              .all(),
          ).toEqual([
            { id: "board", boardRun: 1 },
            { id: "chat", boardRun: null },
          ]);
        }),
      (sqlite) => Effect.sync(() => sqlite.close()),
    ),
  );

  it.effect("ranks skills by their words alone in a board run and while one is active", () =>
    Effect.gen(function* () {
      const { project, session } = yield* userStatement("goal board embedding pause");
      const sql = yield* SqlClient.SqlClient;
      const skillSearch = yield* SkillSearch;
      const boardProject = {
        ...project,
        toolScope: { userRoot: project.root, deniedRoots: [], boardRun: true as const },
      };
      MutableRef.set(embedCalls, 0);
      yield* skillSearch.find(boardProject, session.id, "test", 5);
      expect(MutableRef.get(embedCalls)).toBe(0);

      yield* sql`INSERT INTO subagents
        (id, session_id, status, parent_run_id, last_request, created_at, updated_at)
        VALUES ('verifier', ${session.id}, 'running', 'board:goal-1:goal-task-1:verify:x', 'task', 1, 1)`;
      yield* skillSearch.prepare(project, session.id);
      yield* skillSearch.find(project, session.id, "test", 5);
      expect(MutableRef.get(embedCalls)).toBe(0);

      // The board now waits, for a person or its next Goal task.
      yield* sql`UPDATE subagents SET status = 'completed' WHERE id = 'verifier'`;
      yield* skillSearch.find(project, session.id, "test", 5);
      expect(MutableRef.get(embedCalls)).toBeGreaterThan(0);
    }),
  );
});
