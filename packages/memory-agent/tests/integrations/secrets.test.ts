import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import { ConversationImporter } from "../../src/conversation-imports/importer.ts";
import type { JsonValue } from "../../src/json.ts";
import { Embedder } from "../../src/memory/embedding/embedder.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { VectorIndex } from "../../src/memory/embedding/vector-index.ts";
import { embeddedKindFilter } from "../../src/memory/maintenance-rules.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { ApprovalDecisions } from "../../src/approvals/reviews.ts";
import { StoredSecretRedaction } from "../../src/secrets/redact-stored.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { sendStatement, toolResults, wireOf } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { threadText, writeThread } from "../support/chat-thread.ts";

const stringifyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const parseJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/** Assembled at run time so no key-shaped text sits in the repository. */
const githubToken = `ghp_Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2`;

const decodeCount = Schema.decodeUnknownEffect(Schema.Struct({ count: Schema.Finite }));
const decodeValue = Schema.decodeUnknownEffect(Schema.Struct({ value: Schema.String }));
const decodeRefs = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ ref: Schema.String })));

/** One string column of the single row a query returns. */
const value = Effect.fnUntraced(function* (sql: string, ...values: Array<string | number>) {
  return (yield* decodeValue(yield* sqlGet(sql, ...values))).value;
});

const sessionText = (sessionId: string) =>
  Effect.flatMap(MemoryEntries, (memoryEntries) =>
    Effect.map(memoryEntries.session(sessionId), (session) =>
      session.map((memoryEntry) => memoryEntry.text).join("\n"),
    ),
  );

// Every query here is scoped to the test's session, so a sweep run by one test is harmless to
// the others.
testAgent({ testProvider: {} })("secrets on their way in", (it) => {
  it.effect("a tool result is hidden before the model, the page or memory sees it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { project } = yield* TestEnv;
      const session = yield* freshSession;
      yield* selectTestModel();
      yield* fs.writeFileString(
        path.join(project.root, "deploy.txt"),
        `remote: origin\ntoken: ${githubToken}\n`,
      );
      // The fake model repeats the result it got; the stream itself is never filtered, so what it
      // repeats is what it was given.
      const stream = yield* wireOf(
        yield* sendStatement(session, `${session}:read`, 'call read_file {"path":"deploy.txt"}'),
      );
      expect(stream).not.toContain(githubToken);
      expect(stream).toContain("[redacted:github]");
      const stored = yield* sessionText(session);
      expect(stored).not.toContain(githubToken);
      expect(stored).toContain("[redacted:github]");
    }),
  );

  it.effect("a failed tool gives the model its code, tag and redacted text", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      yield* selectTestModel();
      const events = yield* sendStatement(
        session,
        `${session}:missing`,
        `call read_file {"path":"missing/${githubToken}.txt"}`,
      );
      expect(yield* parseJson(toolResults(events)[0] ?? "")).toEqual({
        error: "not_found",
        cause: expect.any(String),
        detail: "missing/[redacted:github].txt. Nothing exists at that path.",
      });
    }),
  );

  it.effect("a key the user pastes is not kept in memory", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      yield* selectTestModel();
      yield* sendStatement(session, `${session}:paste`, `이 토큰으로 배포해줘 ${githubToken}`);
      expect((yield* (yield* MemoryEntries).latestOfKind(session, "user"))?.text).toBe(
        "이 토큰으로 배포해줘 [redacted:github]",
      );
    }),
  );

  it.effect("another agent's shell output is migrated without the key it printed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { project, home } = yield* TestEnv;
      const directory = path.join(home, ".claude", "projects", "encoded");
      yield* fs.makeDirectory(directory, { recursive: true });
      const entry = (
        uuid: string,
        timestamp: string,
        message: { readonly [key: string]: JsonValue },
      ) =>
        stringifyJson({
          type: message.role,
          uuid,
          timestamp,
          cwd: project.root,
          sessionId: "cc-9",
          message,
        });
      const lines = [
        yield* entry("u-1", "2026-05-01T09:00:00.000Z", {
          role: "user",
          content: "환경 변수 보여줘",
        }),
        yield* entry("a-1", "2026-05-01T09:00:01.000Z", {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "c-1",
              name: "WebPageReader",
              input: { url: `https://api.example.com/?token=${githubToken}` },
            },
          ],
        }),
        yield* entry("u-2", "2026-05-01T09:00:02.000Z", {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "c-1",
              content: `HOME=/x\nGITHUB_TOKEN=${githubToken}`,
            },
          ],
        }),
      ];
      yield* fs.writeFileString(path.join(directory, "cc-9.jsonl"), lines.join("\n") + "\n");
      yield* (yield* ConversationImporter).runOnce;
      const migrated = (yield* (yield* Sessions).list(project.id)).find(
        (session) => session.importedFrom === "claude-code",
      );
      const migratedId = migrated?.id ?? "";
      const text = yield* sessionText(migratedId);
      expect(text).not.toContain(githubToken);
      expect(text).toContain("GITHUB_TOKEN=[redacted:github]");
      // The URL the call named is remembered as a reference, without its token.
      const refs = yield* decodeRefs(
        yield* sqlAll(
          "SELECT ref FROM memory_entry_refs WHERE memory_entry_id IN (SELECT id FROM memory_entries WHERE session_id = ?)",
          migratedId,
        ),
      );
      expect(refs.map((row) => row.ref)).toEqual([
        "https://api.example.com/?token=[redacted:github]",
      ]);
    }),
  );

  it.effect(
    "the sweep hides the saved conversation, approvals, references and queued messages",
    () =>
      Effect.gen(function* () {
        const { project } = yield* TestEnv;
        const session = yield* freshSession;
        const queued = `${session}:queued`;
        const call = yield* (yield* MemoryEntries).append({
          projectId: project.id,
          sessionId: session,
          kind: "tool_call",
          text: "fetch",
          refs: [`https://api.example.com/?token=${githubToken}`],
        });
        yield* writeThread({
          threadId: session,
          messages: yield* stringifyJson([
            { role: "tool", content: `token: ${githubToken}`, toolCallId: "c-1" },
          ]),
          updatedAt: 0,
        });
        yield* sqlRun(
          "INSERT INTO approval_decisions (session_id, tool_call_id, tool_name, input, decision, decided_by, reason, created_at) VALUES (?, 'c-2', 'run_shell', ?, 'ask', 'user', 'x', '2026')",
          session,
          yield* stringifyJson({ command: `GITHUB_TOKEN=${githubToken} gh pr list` }),
        );
        yield* sqlRun(
          "INSERT INTO queued_messages (id, session_id, seq, text, state, created_at, updated_at) VALUES (?, ?, 1, ?, 'suspended', 0, 0)",
          queued,
          session,
          `이걸로 해줘 ${githubToken}`,
        );
        // A call of a step that was cut stays in its table until the thread's next run.
        yield* sqlRun(
          "INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at, ended_at, end_status, result) VALUES (?, 'c-3', 'run-1', 'run_shell', ?, 0, 0, 'returned', ?)",
          session,
          yield* stringifyJson({ command: `GITHUB_TOKEN=${githubToken} gh pr list` }),
          `token: ${githubToken}`,
        );

        const sweep = yield* StoredSecretRedaction;
        yield* sweep.run;
        // A second pass finds nothing more to hide.
        expect(yield* sweep.run).toBe(0);
        expect((yield* sweep.progress).every((entry) => entry.done)).toBe(true);
        expect(
          yield* value(
            "SELECT ref AS value FROM memory_entry_refs WHERE memory_entry_id = ?",
            call.id,
          ),
        ).toBe("https://api.example.com/?token=[redacted:github]");
        expect(yield* parseJson(yield* threadText(session))).toEqual([
          { role: "tool", content: "token: [redacted:github]", toolCallId: "c-1" },
        ]);
        expect(
          yield* parseJson(
            yield* value(
              "SELECT input AS value FROM approval_decisions WHERE session_id = ?",
              session,
            ),
          ),
        ).toEqual({ command: "GITHUB_TOKEN=[redacted:github] gh pr list" });
        expect(yield* value("SELECT text AS value FROM queued_messages WHERE id = ?", queued)).toBe(
          "이걸로 해줘 [redacted:github]",
        );
        expect(
          yield* parseJson(
            yield* value(
              "SELECT arguments AS value FROM run_tool_calls WHERE thread_id = ?",
              session,
            ),
          ),
        ).toEqual({ command: "GITHUB_TOKEN=[redacted:github] gh pr list" });
        expect(
          yield* value("SELECT result AS value FROM run_tool_calls WHERE thread_id = ?", session),
        ).toBe("token: [redacted:github]");
      }),
  );

  it.effect("the sweep catches what arrives after a finished pass, on the next one", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const sweep = yield* StoredSecretRedaction;
      yield* sweep.run;

      // A review keeps the arguments as the model wrote them, so a key it wrote arrives as is.
      yield* (yield* ApprovalDecisions).record({
        sessionId: session,
        toolCallId: "c-1",
        toolName: "run_shell",
        input: yield* stringifyJson({ command: `GITHUB_TOKEN=${githubToken} gh pr list` }),
        decision: "ask",
        decidedBy: "auto_review",
        reason: "uses a credential",
      });

      yield* sweep.run;
      expect(
        yield* parseJson(
          yield* value(
            "SELECT input AS value FROM approval_decisions WHERE session_id = ?",
            session,
          ),
        ),
      ).toEqual({ command: "GITHUB_TOKEN=[redacted:github] gh pr list" });
    }),
  );

  it.effect("the sweep reads a conversation again only after it was written", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const sweep = yield* StoredSecretRedaction;
      /** Whether the conversation waits for the next sweep. */
      const marked = Effect.flatMap(
        sqlGet(
          `SELECT count(*) AS count FROM secret_redaction_changes WHERE target = 'chat_thread_messages'
            AND row_key IN (SELECT rowid FROM chat_thread_messages WHERE thread_id = ?)`,
          session,
        ),
        (row) => Effect.map(decodeCount(row), ({ count }) => count > 0),
      );
      const messages = (content: string) => stringifyJson([{ role: "user", content, id: "u-1" }]);
      yield* writeThread({ threadId: session, messages: yield* messages("plain"), updatedAt: 0 });
      expect(yield* marked).toBe(true);
      yield* sweep.run;
      expect(yield* marked).toBe(false);

      // The message is written again with what the run added to it.
      yield* writeThread({
        threadId: session,
        messages: yield* messages(`token: ${githubToken}`),
        updatedAt: 0,
      });
      expect(yield* marked).toBe(true);
      yield* sweep.run;
      expect(yield* marked).toBe(false);
      expect(yield* parseJson(yield* threadText(session))).toEqual([
        { role: "user", content: "token: [redacted:github]", id: "u-1" },
      ]);
    }),
  );

  it.effect("a detector that has not swept a table reads all of it", () =>
    Effect.gen(function* () {
      const session = yield* freshSession;
      const sweep = yield* StoredSecretRedaction;
      yield* writeThread({
        threadId: session,
        messages: yield* stringifyJson([
          { role: "user", content: `token: ${githubToken}`, id: "u-1" },
        ]),
        updatedAt: 0,
      });
      // As a database from before rows were marked: none is, and the table has no progress.
      yield* sqlRun("DELETE FROM secret_redaction_changes WHERE target = 'chat_thread_messages'");
      yield* sqlRun("DELETE FROM secret_redactions WHERE target = 'chat_thread_messages'");
      yield* sweep.run;
      expect(yield* parseJson(yield* threadText(session))).toEqual([
        { role: "user", content: "token: [redacted:github]", id: "u-1" },
      ]);
    }),
  );
});

// The search indexes are counted across the whole database, so this sweep owns an agent.
testAgent()("StoredSecretRedaction of stored memory entries", (it) => {
  it.effect(
    "hides secrets stored before redaction, in the text and in everything made from it",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* TestEnv;
        const memoryEntries = yield* MemoryEntries;
        const indexer = yield* Indexer;
        // Written the way it was before redaction existed: straight in. A statement, so it has a
        // vector to drop and make again.
        const leaked = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: `GITHUB_TOKEN=${githubToken}\ndeploy ok`,
        });
        const clean = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "assistant",
          text: "배포가 끝났어요",
        });
        yield* indexer.lexicalAll();
        yield* indexer.indexAll();

        const count = Effect.fnUntraced(function* (sql: string, ...values: Array<string | number>) {
          return (yield* decodeCount(yield* sqlGet(sql, ...values))).count;
        });
        // A text-only read of the lexical index: the memory entries holding `phrase`, and those sharing a
        // morph term with `question`.
        const lexical = Effect.fnUntraced(function* (phrase: string, question: string) {
          const { result } = yield* (yield* VectorIndex).backend.read({
            allowedProjects: [project.id],
            // The read serves only the running embedder; with no query vector it reads no vectors.
            embedder: (yield* Embedder).identity,
            trigramTerms: [phrase],
            shortTerms: [],
            morphQuery: question,
            vectorK: 0,
            textK: 10,
            morphK: 10,
            textEnabled: true,
            morphEnabled: true,
            remainingMs: 2000,
            inputBudgetBytes: 1048576,
            outputBudgetBytes: 1048576,
          });
          return { text: result.textIds, morph: result.morphIds };
        });
        // Latin runs are morph terms of their own, so the token's body is one term.
        const tokenHits = lexical(githubToken.slice(4, 20), githubToken.slice(4));
        // The index held the token before the sweep, so the checks below mean something.
        expect(yield* tokenHits).toEqual({ text: [leaked.id], morph: [leaked.id] });

        expect(yield* (yield* StoredSecretRedaction).run).toBe(1);
        const text = (id: string) =>
          value("SELECT text AS value FROM memory_entries WHERE id = ?", id);
        expect(yield* text(leaked.id)).toBe("GITHUB_TOKEN=[redacted:github]\ndeploy ok");
        expect(yield* text(clean.id)).toBe("배포가 끝났어요");
        // The search index lost the old text and holds the new one.
        expect(yield* tokenHits).toEqual({ text: [], morph: [] });
        expect((yield* lexical("redacted:github", "redacted")).text).toEqual([leaked.id]);
        // Re-embedding and the lexical update ran inside the sweep; nothing is left pending.
        expect(
          yield* count(
            `SELECT count(*) AS count FROM memory_entries memory_entry LEFT JOIN memory_entry_vectors v ON v.memory_entry_seq = memory_entry.seq WHERE v.memory_entry_seq IS NULL AND length(memory_entry.text) > 0 AND ${embeddedKindFilter}`,
          ),
        ).toBe(0);
        expect(yield* count("SELECT count(*) AS count FROM lexical_changes")).toBe(0);
      }),
  );

  it.effect("memory entries stay immutable outside a sweep", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      const memoryEntry = yield* (yield* MemoryEntries).append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "원문",
      });
      expect(
        String(
          (yield* Effect.flip(
            sqlRun("UPDATE memory_entries SET text = 'changed' WHERE seq = ?", memoryEntry.seq),
          )).reason.cause,
        ),
      ).toContain("memory entries are immutable evidence");
      // Even with a permit, only the text may change.
      yield* sqlRun("INSERT INTO secret_redaction_permits VALUES (?)", memoryEntry.seq);
      expect(
        String(
          (yield* Effect.flip(
            sqlRun("UPDATE memory_entries SET kind = 'assistant' WHERE seq = ?", memoryEntry.seq),
          )).reason.cause,
        ),
      ).toContain("memory entries are immutable evidence");
      yield* sqlRun(
        "DELETE FROM secret_redaction_permits WHERE memory_entry_seq = ?",
        memoryEntry.seq,
      );
    }),
  );
});
