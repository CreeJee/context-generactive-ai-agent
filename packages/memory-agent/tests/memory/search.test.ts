import {
  Clock,
  Effect,
  FileSystem,
  Iterable,
  Layer,
  MutableHashMap,
  Option,
  Path,
  Random,
  Schema,
} from "effect";
import { expect } from "vite-plus/test";
import { EmbedderRuntime, Embedder, EmbeddingError } from "../../src/memory/embedding/embedder.ts";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { VectorIndex } from "../../src/memory/embedding/vector-index.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { readStructuredEvidence } from "../../src/memory/evidence.ts";
import { Reranker } from "../../src/memory/rerank/reranker.ts";
import { Recorder } from "../../src/memory/record.ts";
import { type FindInput, MemorySearch, searchTuning } from "../../src/memory/search.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { MemoryTools, MemoryToolScope } from "../../src/tools/memory.ts";
import { scriptedRun } from "../support/scripted-run.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { sqlRun } from "../support/sql.ts";

/**
 * A new project with one session. Search ranks within a project, so each test gets its own and
 * never sees what another test in the block stored.
 */
const freshProject = Effect.gen(function* () {
  const { base } = yield* TestEnv;
  const root = (yield* Path.Path).join(
    base,
    `project-${(yield* Random.next).toString(36).slice(2)}`,
  );
  yield* (yield* FileSystem.FileSystem).makeDirectory(root);
  const project = yield* (yield* Projects).add(root);
  const session = yield* (yield* Sessions).create(project.id);
  return { project, session };
});

/** A fresh project whose only memory entry is a user statement. */
const otherProject = Effect.fnUntraced(function* (text: string) {
  const { project, session } = yield* freshProject;
  const memoryEntry = yield* (yield* MemoryEntries).append({
    projectId: project.id,
    sessionId: session.id,
    kind: "user",
    text,
  });
  return { project, memoryEntry };
});

/** An earlier session in a fresh project: a decision, then the assistant reads a file about it. */
const earlierSession = Effect.gen(function* () {
  const { project, session } = yield* freshProject;
  const memoryEntries = yield* MemoryEntries;
  const at = { projectId: project.id, sessionId: session.id };
  const runId = `${session.id}:old-run`;
  const decision = yield* memoryEntries.append({
    ...at,
    kind: "user",
    text: "저장소는 SQLite로 결정했다. Postgres는 과하다.",
  });
  const answer = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "assistant",
    text: "스키마를 확인할게요.",
    links: [{ kind: "reply", memoryEntryId: decision.id }],
  });
  const call = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "tool_call",
    text: 'read_file {"path":"schema.sql"}',
    links: [{ kind: "calls", memoryEntryId: answer.id }],
    refs: ["schema.sql"],
  });
  const result = yield* memoryEntries.append({
    ...at,
    runId,
    kind: "tool_result",
    text: "CREATE TABLE memory_entries (seq INTEGER PRIMARY KEY)",
    links: [{ kind: "returns", memoryEntryId: call.id }],
  });
  return { project, session, decision, answer, call, result };
});

/** Applies every stored change to the lexical index, as the end of a run does. */
const lexicalAll = Effect.flatMap(Indexer, (indexer) => indexer.lexicalAll());
/** Everything stored so far in the lexical index and embedded. */
const indexAll = Effect.andThen(
  lexicalAll,
  Effect.flatMap(Indexer, (indexer) => indexer.indexAll()),
);

const find = Effect.fnUntraced(function* (input: FindInput) {
  return yield* (yield* MemorySearch).find(input);
});

testAgent()("MemorySearch.find", (it) => {
  it.effect(
    "seeds from vector and text matches, then reaches linked evidence through the link",
    () =>
      Effect.gen(function* () {
        const earlier = yield* earlierSession;
        yield* indexAll;
        const result = yield* find({
          query: "SQLite로 결정했던 이유",
          projectId: earlier.project.id,
        });
        const byId = MutableHashMap.fromIterable(
          Iterable.map(result.matches, (match) => [match.id, match]),
        );
        const match = (id: string) => Option.getOrUndefined(MutableHashMap.get(byId, id));
        expect(result.degraded).toEqual([]);
        expect(result.coverage?.unindexed).toBe(0);
        expect(match(earlier.decision.id)?.foundBy).toMatch(/vector|text/);
        expect(match(earlier.result.id)).toMatchObject({
          foundBy: "link",
          fromOtherProject: false,
        });
        expect(match(earlier.result.id)?.path.map((hop) => hop.kind)).toEqual([
          "reply",
          "calls",
          "returns",
        ]);
      }),
  );

  it.effect("includes other projects unless they opted out of cross-project memory search", () =>
    Effect.gen(function* () {
      const { project } = yield* freshProject;
      const shared = yield* otherProject("다른 프로젝트도 SQLite를 쓰기로 했다");
      const excluded = yield* otherProject("비공개 프로젝트의 SQLite 설정");
      yield* (yield* Projects).setCrossProjectMemorySearchExcluded(excluded.project.id, true);
      yield* indexAll;
      const across = yield* find({ query: "SQLite", projectId: project.id, crossProject: true });
      expect(across.matches.find((match) => match.id === shared.memoryEntry.id)).toMatchObject({
        fromOtherProject: true,
        projectId: shared.project.id,
      });
      expect(across.matches.map((match) => match.id)).not.toContain(excluded.memoryEntry.id);
      expect(
        (yield* find({ query: "SQLite", projectId: project.id, crossProject: false })).matches,
      ).toEqual([]);
    }),
  );

  it.effect("reads memory as it was before a memory entry was stored, through the link too", () =>
    Effect.gen(function* () {
      const earlier = yield* earlierSession;
      yield* indexAll;
      const question = {
        query: "SQLite로 결정했던 이유",
        projectId: earlier.project.id,
        crossProject: false,
      };
      const ids = (result: { readonly matches: ReadonlyArray<{ readonly id: string }> }) =>
        result.matches.map((match) => match.id);
      // Now the decision leads through the answer and its call to the file it read.
      expect(ids(yield* find(question))).toContain(earlier.result.id);
      // Before the answer was stored, the decision was all there was.
      expect(ids(yield* find({ ...question, beforeSeq: earlier.answer.seq }))).toEqual([
        earlier.decision.id,
      ]);
    }),
  );

  it.effect("keeps the project's matches when reading the other projects fails, and says why", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const own = yield* (yield* MemoryEntries).append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "이 프로젝트도 SQLite를 쓰기로 했다",
      });
      const shared = yield* otherProject("다른 프로젝트도 SQLite를 쓰기로 했다");
      yield* indexAll;
      const index = yield* VectorIndex;
      const failingElsewhere = Layer.succeed(VectorIndex, {
        ...index,
        backend: {
          ...index.backend,
          read: (input) =>
            Effect.map(index.backend.read(input), (read) =>
              input.allowedProjects.includes(project.id)
                ? read
                : {
                    ...read,
                    result: {
                      ...read.result,
                      kind: "index-failed" as const,
                      failedStage: "text" as const,
                    },
                  },
            ),
        },
      });
      const result = yield* MemorySearch.layer.pipe(
        Layer.provide(failingElsewhere),
        Layer.build,
        Effect.flatMap((search) =>
          Effect.provideContext(find({ query: "SQLite", projectId: project.id }), search),
        ),
        Effect.scoped,
      );
      expect(result.degraded).toEqual(["other-projects"]);
      expect(result.otherProjectsSkipped).toEqual({
        reason: "index-failed",
        stage: "text",
        elapsedMs: expect.any(Number),
      });
      expect(result.matches.map((match) => match.id)).toContain(own.id);
      expect(result.matches.map((match) => match.id)).not.toContain(shared.memoryEntry.id);
    }),
  );

  it.effect("answers without the coverage counts when they do not come in time", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const own = yield* (yield* MemoryEntries).append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "검색 결과는 coverage 없이도 돌아온다",
      });
      yield* indexAll;
      const index = yield* VectorIndex;
      // A count that never answers, as one held up behind a busy disk.
      const stuckCount = Layer.succeed(VectorIndex, {
        ...index,
        backend: { ...index.backend, coverage: () => Effect.never },
      });
      const result = yield* MemorySearch.layer.pipe(
        Layer.provide(stuckCount),
        Layer.build,
        Effect.flatMap((search) =>
          Effect.provideContext(find({ query: "coverage", projectId: project.id }), search),
        ),
        Effect.scoped,
      );
      expect(result.matches.map((match) => match.id)).toContain(own.id);
      expect(result.coverage).toBeUndefined();
    }),
  );

  it.effect("leaves out a read that a later read of the changed file superseded", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id };
      const read = Effect.fnUntraced(function* (content: string, sha256: string) {
        const call = yield* memoryEntries.append({
          ...at,
          kind: "tool_call",
          text: 'read_file {"path":"config.toml"}',
          detail: { toolName: "read_file" },
          refs: ["config.toml"],
        });
        return yield* memoryEntries.append({
          ...at,
          kind: "tool_result",
          text: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            path: "config.toml",
            sha256,
            content,
          }),
          detail: { toolName: "read_file", ok: true },
          links: [{ kind: "returns", memoryEntryId: call.id }],
        });
      });
      const found = Effect.map(
        Effect.andThen(
          lexicalAll,
          find({ query: "retries", projectId: project.id, crossProject: false }),
        ),
        (result) => result.matches.map((match) => match.id),
      );
      const first = yield* read("retries = 2", "a".repeat(64));
      const unchanged = yield* read("retries = 2", "a".repeat(64));
      expect(yield* found).toEqual(expect.arrayContaining([first.id, unchanged.id]));
      const changed = yield* read("retries = 5", "b".repeat(64));
      const after = yield* found;
      expect(after).toContain(changed.id);
      expect(after).not.toContain(first.id);
      expect(after).not.toContain(unchanged.id);
      expect((yield* memoryEntries.get(first.id))?.text).toContain("retries = 2");
    }),
  );

  it.effect("finds a memory entry whatever particles and endings the question uses", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const append = (text: string) =>
        memoryEntries.append({ projectId: project.id, sessionId: session.id, kind: "user", text });
      const target = yield* append("결제모듈은 토스페이먼츠로 연동하기로 했다");
      yield* append("회의실 예약은 금요일까지");
      yield* append("디자인 시안은 다음 주에 공유");
      yield* indexAll;
      // "결제모듈을" never occurs as text, so only the morpheme terms tie the question to it.
      const result = yield* find({
        query: "결제모듈을 어디로 정했지",
        projectId: project.id,
        crossProject: false,
      });
      expect(result.degraded).toEqual([]);
      expect(result.matches[0]?.id).toBe(target.id);
    }),
  );

  it.effect(
    "says which subagent's session a match comes from, and nothing for the conversation's own",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const memoryEntries = yield* MemoryEntries;
        // A Goal task's agent: a named subagent whose session sits under the Goal's conversation.
        yield* sqlRun(
          `INSERT INTO subagents
 (id, session_id, name, status, parent_run_id, last_request, created_at, updated_at)
         VALUES ('goal-task-agent', ?,'goal-task-c1-g1', 'completed', 'run', 'task', 1, 1)`,
          session.id,
        );
        yield* sqlRun(
          `INSERT INTO sessions (id, project_id, created_at, parent_session_id)
         VALUES ('subagent-goal-task-agent', ?, 'now', ?)`,
          project.id,
          session.id,
        );
        const own = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "배포 스크립트는 블루그린으로 바꾸자",
        });
        const goalTask = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: "subagent-goal-task-agent",
          kind: "assistant",
          text: "블루그린 배포 스크립트를 deploy.sh에 넣었다",
        });
        yield* indexAll;
        const result = yield* find({
          query: "블루그린 배포 스크립트",
          projectId: project.id,
          crossProject: false,
        });
        const byId = (id: string) => result.matches.find((match) => match.id === id);
        expect(byId(goalTask.id)).toMatchObject({
          sessionId: "subagent-goal-task-agent",
          parentSessionId: session.id,
          agent: "goal-task-c1-g1",
        });
        expect(byId(own.id)).toMatchObject({ parentSessionId: null, agent: null });
      }),
  );

  it.effect(
    "a memo entry it finds is labelled the agent's, with its evidence and replacement",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const memoryEntries = yield* MemoryEntries;
        const at = { projectId: project.id, sessionId: session.id };
        const read = yield* memoryEntries.append({
          ...at,
          kind: "tool_result",
          text: "retries: 3",
          detail: { toolName: "read_file", toolCallId: "call-1", ok: true },
        });
        const first = yield* memoryEntries.append({
          ...at,
          kind: "note",
          text: "재시도 횟수는 세 번이다",
          detail: { memo: "found" },
          inFlow: false,
          links: [{ kind: "cites", memoryEntryId: read.id }],
        });
        const later = yield* memoryEntries.append({
          ...at,
          kind: "note",
          text: "재시도 횟수는 호출마다 세 번이다",
          detail: { memo: "found" },
          inFlow: false,
          links: [
            { kind: "cites", memoryEntryId: read.id },
            { kind: "supersedes", memoryEntryId: first.id },
          ],
        });
        yield* indexAll;
        const result = yield* find({
          query: "재시도 횟수",
          projectId: project.id,
          crossProject: false,
        });
        const byId = (id: string) => result.matches.find((match) => match.id === id);
        expect(byId(first.id)?.memo).toEqual({
          label: "agent memo, not user-confirmed",
          evidence: [read.id],
          replacedBy: later.id,
        });
        expect(byId(later.id)?.memo).toEqual({
          label: "agent memo, not user-confirmed",
          evidence: [read.id],
          replacedBy: null,
        });
        expect(byId(read.id)?.memo).toBeUndefined();
      }),
  );

  it.effect("memory tools let the model find, read and trace earlier evidence in a chat run", () =>
    Effect.gen(function* () {
      const earlier = yield* earlierSession;
      const { project } = earlier;
      const hidden = yield* otherProject("비공개 메모");
      yield* (yield* Projects).setCrossProjectMemorySearchExcluded(hidden.project.id, true);
      yield* indexAll;
      const newSession = yield* (yield* Sessions).create(project.id);
      const memoryEntries = yield* MemoryEntries;
      const question = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: newSession.id,
        kind: "user",
        text: "우리 DB 뭐로 하기로 했었지?",
      });
      const call = (id: string, name: string, args: Readonly<Record<string, string>>) => ({
        id,
        name,
        arguments: JSON.stringify(args),
      });
      const runId = `${newSession.id}:run`;
      const binding = {
        projectId: project.id,
        sessionId: newSession.id,
        runId,
        replyTo: Effect.succeedSome(question.id),
      };
      yield* scriptedRun({
        responses: [
          { toolCalls: [call("c1", "find_memory", { query: "SQLite 결정" })] },
          {
            toolCalls: [
              call("c2", "read_evidence", { id: earlier.decision.id }),
              call("c3", "trace_evidence", { id: earlier.result.id }),
              call("c4", "read_evidence", { id: hidden.memoryEntry.id }),
            ],
          },
          { text: "이전 세션에서 SQLite로 결정했습니다." },
        ],
        runId,
        conversation: [{ role: "user", content: question.text }],
        tools: (yield* MemoryTools).toolsFor(binding, MemoryToolScope.Project()),
        hooks: [yield* (yield* Recorder).hookFor(binding)],
      });
      const results = MutableHashMap.fromIterable(
        Iterable.map(
          Iterable.filter(
            yield* memoryEntries.session(newSession.id),
            (memoryEntry) => memoryEntry.kind === "tool_result",
          ),
          (memoryEntry) => [memoryEntry.detail.toolCallId, memoryEntry.text],
        ),
      );
      const output = <S extends Schema.Top>(id: string, schema: S) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(
          Option.getOrUndefined(MutableHashMap.get(results, id)) ?? "{}",
        );
      const found = yield* output(
        "c1",
        Schema.Struct({ matches: Schema.Array(Schema.Struct({ id: Schema.String })) }),
      );
      const read = yield* output(
        "c2",
        Schema.Struct({
          text: Schema.String,
          nextOffset: Schema.Union([Schema.Null, Schema.Finite]),
          sessionId: Schema.String,
        }),
      );
      const traced = yield* output(
        "c3",
        Schema.Struct({ chain: Schema.Array(Schema.Struct({ id: Schema.String })) }),
      );
      const refused = yield* output(
        "c4",
        Schema.Struct({ error: Schema.String, id: Schema.String }),
      );
      expect(found.matches.map((match) => match.id)).toContain(earlier.decision.id);
      expect(read).toMatchObject({
        text: earlier.decision.text,
        nextOffset: null,
        sessionId: earlier.session.id,
      });
      expect(traced.chain.map((memoryEntry) => memoryEntry.id)).toEqual([
        earlier.result.id,
        earlier.call.id,
        earlier.answer.id,
        earlier.decision.id,
      ]);
      expect(refused).toEqual({ error: "not_found", id: hidden.memoryEntry.id });
    }),
  );

  it.effect("leaves out self-referential memory tool calls and results from search", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id };
      const decision = yield* memoryEntries.append({
        ...at,
        kind: "user",
        text: "브리지 인증은 OAuth 토큰 캐시를 쓰기로 결정했다.",
      });
      const findCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'find_memory {"query":"OAuth 토큰 캐시"}',
        detail: { toolName: "find_memory", toolCallId: "m-call-1" },
      });
      const findResult = yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: '{"matches":[{"snippet":"OAuth 토큰 캐시를 쓰기로 결정했다."}]}',
        detail: { toolName: "find_memory", toolCallId: "m-call-1", ok: true },
        links: [{ kind: "returns", memoryEntryId: findCall.id }],
      });
      const mcpCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'mcp__context-agent__read_evidence {"id":"123"}',
        detail: { toolName: "mcp__context-agent__read_evidence", toolCallId: "m-call-2" },
      });
      const mcpResult = yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: "OAuth 토큰 캐시 원문 결과",
        detail: { toolName: "mcp__context-agent__read_evidence", toolCallId: "m-call-2", ok: true },
        links: [{ kind: "returns", memoryEntryId: mcpCall.id }],
      });
      yield* indexAll;
      const result = yield* find({
        query: "OAuth 토큰 캐시",
        projectId: project.id,
        crossProject: false,
      });
      const ids = result.matches.map((match) => match.id);
      expect(ids).toEqual([decision.id]);
      expect(ids).not.toContain(findCall.id);
      expect(ids).not.toContain(findResult.id);
      expect(ids).not.toContain(mcpCall.id);
      expect(ids).not.toContain(mcpResult.id);
      expect(
        (yield* memoryEntries.session(session.id)).map((memoryEntry) => memoryEntry.id),
      ).toEqual([decision.id, findCall.id, findResult.id, mcpCall.id, mcpResult.id]);
    }),
  );

  it.effect(
    "blocks sibling tool-call fan-out and prioritizes direct seeds over link-expanded tools",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const otherSession = yield* (yield* Sessions).create(project.id);
        const memoryEntries = yield* MemoryEntries;
        const userEntry = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "스택 크래시 원인 확인해 줘",
        });
        const assistant = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "assistant",
          text: "로그를 먼저 살펴볼게요.",
          links: [{ kind: "reply", memoryEntryId: userEntry.id }],
        });
        const matchedCall = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "tool_call",
          text: 'read_file {"path":"crash.log"}',
          detail: { toolName: "read_file", toolCallId: "c-crash" },
          links: [{ kind: "calls", memoryEntryId: assistant.id }],
        });
        const matchedResult = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "tool_result",
          text: "E_UNIQUE_STACK_CRASH at worker startup",
          detail: { toolName: "read_file", toolCallId: "c-crash", ok: true },
          links: [{ kind: "returns", memoryEntryId: matchedCall.id }],
        });
        const siblingCalls = yield* Effect.forEach(
          [1, 2, 3, 4],
          (index) =>
            Effect.gen(function* () {
              const call = yield* memoryEntries.append({
                projectId: project.id,
                sessionId: session.id,
                kind: "tool_call",
                text: `run_shell {"command":"unrelated-${index}"}`,
                detail: { toolName: "run_shell", toolCallId: `c-sib-${index}` },
                links: [{ kind: "calls", memoryEntryId: assistant.id }],
              });
              const result = yield* memoryEntries.append({
                projectId: project.id,
                sessionId: session.id,
                kind: "tool_result",
                text: `unrelated output ${index}`,
                detail: { toolName: "run_shell", toolCallId: `c-sib-${index}`, ok: true },
                links: [{ kind: "returns", memoryEntryId: call.id }],
              });
              return { call, result };
            }),
          { concurrency: 1 },
        );
        const directStatement = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: otherSession.id,
          kind: "user",
          text: "E_UNIQUE_STACK_CRASH 재현 조건 정리",
        });
        yield* indexAll;
        const exact = yield* find({
          query: "E_UNIQUE_STACK_CRASH",
          projectId: project.id,
          crossProject: false,
          limit: 10,
        });
        const exactIds = exact.matches.map((match) => match.id);
        expect(exactIds).toContain(matchedResult.id);
        expect(exactIds).toContain(directStatement.id);
        expect(exactIds).toContain(userEntry.id);
        siblingCalls.forEach((sibling) => {
          expect(exactIds).not.toContain(sibling.call.id);
          expect(exactIds).not.toContain(sibling.result.id);
        });

        // Expanding from `assistant` must not let link-expanded tools crowd out direct seeds.
        const directInFocused = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: otherSession.id,
          kind: "assistant",
          text: "로그를 먼저 살펴볼게요, 두 번째 대화입니다.",
        });
        yield* indexAll;
        const limited = yield* find({
          query: "로그를 먼저 살펴볼게요",
          projectId: project.id,
          crossProject: false,
          limit: 3,
        });
        expect(limited.matches.length).toBeLessThanOrEqual(3);
        expect(limited.matches.slice(0, 2).map((match) => match.id)).toEqual(
          expect.arrayContaining([assistant.id, directInFocused.id]),
        );
      }),
  );

  it.effect("aligns snippet and matchedSpan to the matched region of a long lexical hit", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const longOutput = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "tool_result",
        text: `${"앞부분 빌드 로그 출력입니다.\n".repeat(40)}UNIQUE_TAIL_NEEDLE=42\n끝부분`,
        detail: { toolName: "run_shell", toolCallId: "c-long", ok: true },
      });
      yield* indexAll;
      const result = yield* find({
        query: "UNIQUE_TAIL_NEEDLE",
        projectId: project.id,
        crossProject: false,
      });
      const match = result.matches.find((item) => item.id === longOutput.id);
      expect(match).toBeDefined();
      expect(match?.foundBy).toBe("text");
      expect(match?.snippet).toContain("UNIQUE_TAIL_NEEDLE=42");
      expect(match?.matchedSpan?.unit).toBe("utf16");
      expect(match?.matchedSpan?.start).toBeGreaterThan(300);
      const evidence = yield* readStructuredEvidence(
        longOutput.id,
        match!.matchedSpan!.start,
        project.id,
        false,
      );
      expect(evidence?.text).toContain("UNIQUE_TAIL_NEEDLE=42");
    }),
  );

  it.effect(
    "retains link-expanded tool evidence even when noise statements fill the vector list",
    () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const memoryEntries = yield* MemoryEntries;
        const at = { projectId: project.id, sessionId: session.id };
        yield* Effect.forEach(
          Array.from({ length: 15 }, (_, index) => index + 1),
          (index) =>
            memoryEntries.append({
              ...at,
              kind: "user",
              text: `오늘 일정과 작업 메모 #${index} sqlite decision background context`,
            }),
          { concurrency: 1 },
        );
        const decision = yield* memoryEntries.append({
          ...at,
          kind: "user",
          text: "SQLite로 결정했던 이유",
        });
        const answer = yield* memoryEntries.append({
          ...at,
          kind: "assistant",
          text: "테이블 구조를 확인하고 답할게요.",
          links: [{ kind: "reply", memoryEntryId: decision.id }],
        });
        const call = yield* memoryEntries.append({
          ...at,
          kind: "tool_call",
          text: 'run_shell {"command":"sqlite3 .schema"}',
          detail: { toolName: "run_shell", toolCallId: "c-h1" },
          links: [{ kind: "calls", memoryEntryId: answer.id }],
        });
        const result = yield* memoryEntries.append({
          ...at,
          kind: "tool_result",
          text: "CREATE TABLE memory_entries (seq INTEGER PRIMARY KEY)",
          detail: { toolName: "run_shell", toolCallId: "c-h1", ok: true },
          links: [{ kind: "returns", memoryEntryId: call.id }],
        });
        yield* indexAll;
        const found = yield* find({
          query: "SQLite로 결정했던 이유",
          projectId: project.id,
          crossProject: false,
          limit: 12,
        });
        expect(found.matches.map((match) => match.id)).toContain(result.id);
      }),
  );

  it.effect("follows 1:1 returns(out) through touches memory links across tool calls", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id };
      const firstCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'read_file {"path":"src/config.ts"}',
        detail: { toolName: "read_file", toolCallId: "c-touch-1" },
        refs: ["src/config.ts"],
      });
      yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: "UNIQUE_FIRST_REF_TOKEN=1",
        detail: { toolName: "read_file", toolCallId: "c-touch-1", ok: true },
        links: [{ kind: "returns", memoryEntryId: firstCall.id }],
      });
      const laterCall = yield* memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'edit_file {"path":"src/config.ts"}',
        detail: { toolName: "edit_file", toolCallId: "c-touch-2" },
        refs: ["src/config.ts"],
      });
      const laterResult = yield* memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: "Updated timeout in src/config.ts",
        detail: { toolName: "edit_file", toolCallId: "c-touch-2", ok: true },
        links: [{ kind: "returns", memoryEntryId: laterCall.id }],
      });
      yield* indexAll;
      const found = yield* find({
        query: "UNIQUE_FIRST_REF_TOKEN",
        projectId: project.id,
        crossProject: false,
      });
      expect(found.matches.map((match) => match.id)).toContain(laterResult.id);
    }),
  );

  it.effect("excludes removed progress-memo tombstones from search results", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id };
      const memo = yield* memoryEntries.append({
        ...at,
        kind: "note",
        text: "배포 포트는 8080이다",
        detail: { memo: "open" },
      });
      const tombstone = yield* memoryEntries.append({
        ...at,
        kind: "note",
        text: "removed",
        detail: { memo: "removed" },
        links: [{ kind: "supersedes", memoryEntryId: memo.id }],
      });
      yield* memoryEntries.append({
        ...at,
        kind: "user",
        text: "배포 포트 8080 확정",
      });
      yield* indexAll;
      const byTopic = yield* find({
        query: "배포 포트 8080",
        projectId: project.id,
        crossProject: false,
      });
      expect(byTopic.matches.map((match) => match.id)).not.toContain(tombstone.id);
      const byRemoved = yield* find({
        query: "removed",
        projectId: project.id,
        crossProject: false,
      });
      expect(byRemoved.matches.map((match) => match.id)).not.toContain(tombstone.id);
    }),
  );
});

testAgent({ searchTuning: { ...searchTuning, morph: false } })(
  "MemorySearch.find without morphemes",
  (it) => {
    it.effect("ranks vectors inside the allowed project before applying the result limit", () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const excluded = yield* otherProject("shared vector text");
        const memoryEntries = yield* MemoryEntries;
        const distractors = yield* Effect.forEach(
          Array.from({ length: 50 }),
          () =>
            memoryEntries.append({
              projectId: excluded.project.id,
              sessionId: excluded.memoryEntry.sessionId,
              kind: "user",
              text: "shared vector text",
            }),
          { concurrency: 1 },
        );
        const target = yield* memoryEntries.append({
          projectId: project.id,
          sessionId: session.id,
          kind: "user",
          text: "shared vector text",
        });
        yield* indexAll;
        const result = yield* find({
          query: "unrelated query",
          projectId: project.id,
          crossProject: false,
          limit: 1,
        });
        expect(result.degraded).toEqual([]);
        expect(result.matches[0]).toMatchObject({ id: target.id, foundBy: "vector" });
        expect(result.matches.map((match) => match.id)).not.toContain(distractors[0]?.id);
      }),
    );

    it.effect(
      "a query naming something exactly finds the tool output ahead of the nearest statement",
      () =>
        Effect.gen(function* () {
          const { project, session } = yield* freshProject;
          const memoryEntries = yield* MemoryEntries;
          const at = { projectId: project.id, sessionId: session.id };
          yield* memoryEntries.append({ ...at, kind: "user", text: "개발 서버를 띄워 줘" });
          const output = yield* memoryEntries.append({
            ...at,
            kind: "tool_result",
            text: "Error: listen EADDRINUSE: address already in use 127.0.0.1:5174",
          });
          yield* memoryEntries.append({ ...at, kind: "assistant", text: "다른 포트로 옮길게요." });
          yield* indexAll;
          // Only the statements have vectors, so the vector ranking is all statements.
          const result = yield* find({ query: "EADDRINUSE 5174", projectId: project.id });
          expect(result.matches[0]).toMatchObject({ id: output.id, foundBy: "text" });
        }),
    );
  },
);

const brokenEmbedder = Layer.succeed(Embedder, {
  identity: "broken",
  dimensions: 64,
  embed: () => Effect.fail(EmbeddingError.make({ cause: new Error("model not downloaded") })),
  runtime: () => EmbedderRuntime.other(),
});

testAgent({ embedder: brokenEmbedder })("MemorySearch.find with a failing embedder", (it) => {
  it.effect("falls back to text search, and says so", () =>
    Effect.gen(function* () {
      const earlier = yield* earlierSession;
      yield* lexicalAll;
      const result = yield* find({ query: "Postgres", projectId: earlier.project.id });
      expect(result.degraded).toEqual(["vector"]);
      // The two statements; tool calls and results are never embedded.
      expect(result.coverage?.unindexed).toBe(2);
      expect(result.matches[0]).toMatchObject({ id: earlier.decision.id, foundBy: "text" });
      // The same search without the coverage counts finds the same matches.
      const matches = yield* (yield* MemorySearch).findMatches({
        query: "Postgres",
        projectId: earlier.project.id,
      });
      expect(matches).toEqual({
        matches: result.matches,
        complete: result.complete,
        degraded: ["vector"],
      });
    }),
  );
});

/** An embedding batch that cannot be stopped and outlasts the search's wait, as on a busy machine. */
const slowEmbedder = Layer.succeed(Embedder, {
  identity: "slow",
  dimensions: 64,
  embed: () =>
    Effect.uninterruptible(Effect.sleep("3 seconds")).pipe(
      Effect.andThen(Effect.fail(EmbeddingError.make({ cause: new Error("too late") }))),
    ),
  runtime: () => EmbedderRuntime.other(),
});

testAgent({ embedder: slowEmbedder })("MemorySearch.find with a slow embedder", (it) => {
  it.effect(
    "reads without the vector channel instead of waiting for the question's embedding",
    () =>
      Effect.gen(function* () {
        const earlier = yield* earlierSession;
        yield* lexicalAll;
        const started = yield* Clock.currentTimeMillis;
        const result = yield* find({ query: "Postgres", projectId: earlier.project.id });
        expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(3_000);
        expect(result.degraded).toEqual(["vector"]);
        expect(result.matches[0]).toMatchObject({ id: earlier.decision.id, foundBy: "text" });
      }),
  );
});

/** Scores a text 1 when it holds the answer's marker, 0 otherwise. */
const markerReranker = Layer.succeed(Reranker, {
  score: (_query, texts) =>
    Effect.succeedSome(texts.map((text) => (text.includes("정답") ? 1 : 0))),
  retry: Effect.void,
});

testAgent({ reranker: markerReranker })("MemorySearch.find with a reranker", (it) => {
  it.effect("reorders the matches by the reranker only when asked, keeping the fused scale", () =>
    Effect.gen(function* () {
      const { project, session } = yield* freshProject;
      const memoryEntries = yield* MemoryEntries;
      const at = { projectId: project.id, sessionId: session.id, kind: "user" as const };
      yield* memoryEntries.append({ ...at, text: "검색 설정 이야기를 했다" });
      yield* memoryEntries.append({ ...at, text: "검색 설정 이야기를 또 했다" });
      const answer = yield* memoryEntries.append({ ...at, text: "검색 설정의 정답" });
      yield* indexAll;
      const query = { query: "검색 설정 이야기", projectId: project.id, crossProject: false };
      const fused = yield* find(query);
      // The answer lacks a query word, so the fused order puts another statement first.
      expect(fused.matches[0]?.id).not.toBe(answer.id);
      const reranked = yield* find({ ...query, rerank: true });
      expect(reranked.matches[0]?.id).toBe(answer.id);
      expect(reranked.matches[0]?.utility).toBe(fused.matches[0]?.utility);
      expect(reranked.matches.map((match) => match.id).toSorted()).toEqual(
        fused.matches.map((match) => match.id).toSorted(),
      );
    }),
  );
});

/** Simulates a cross-encoder that only reads the head of each candidate passage. */
const headWindowReranker = Layer.succeed(Reranker, {
  score: (_query, texts) =>
    Effect.succeedSome(
      texts.map((text) =>
        text.slice(0, 600).includes("정답") ? 2 : text.slice(0, 600).includes("5174") ? 1.5 : 0,
      ),
    ),
  retry: Effect.void,
});

testAgent({ reranker: headWindowReranker })(
  "MemorySearch.find with matched-window and kind-tiered reranker",
  (it) => {
    it.effect(
      "passes the matched late window to the reranker and keeps statements ahead of tools on semantic queries",
      () =>
        Effect.gen(function* () {
          const { project, session } = yield* freshProject;
          const memoryEntries = yield* MemoryEntries;
          const at = { projectId: project.id, sessionId: session.id };
          const toolHit = yield* memoryEntries.append({
            ...at,
            kind: "tool_result",
            text: "검색 설정 로그 출력 정답",
            detail: { toolName: "run_shell", toolCallId: "r-tool", ok: true },
          });
          yield* memoryEntries.append({ ...at, kind: "user", text: "검색 설정 이야기를 했다" });
          const lateAnswer = yield* memoryEntries.append({
            ...at,
            kind: "user",
            text: `${"앞부분은 다른 작업 메모입니다. ".repeat(120)}검색 설정의 정답`,
          });
          yield* indexAll;
          const result = yield* find({
            query: "검색 설정",
            projectId: project.id,
            crossProject: false,
            rerank: true,
          });
          const ids = result.matches.map((match) => match.id);
          expect(ids.indexOf(lateAnswer.id)).toBe(0);
          expect(ids.indexOf(lateAnswer.id)).toBeLessThan(ids.indexOf(toolHit.id));
        }),
    );

    it.effect("still lets exact identifier queries promote a matching tool output", () =>
      Effect.gen(function* () {
        const { project, session } = yield* freshProject;
        const memoryEntries = yield* MemoryEntries;
        const at = { projectId: project.id, sessionId: session.id };
        const statement = yield* memoryEntries.append({
          ...at,
          kind: "user",
          text: "개발 서버를 EADDRINUSE 때문에 확인해 줘",
        });
        const output = yield* memoryEntries.append({
          ...at,
          kind: "tool_result",
          text: "Error: listen EADDRINUSE: address already in use 127.0.0.1:5174",
          detail: { toolName: "run_shell", toolCallId: "r-exact", ok: true },
        });
        yield* indexAll;
        const result = yield* find({
          query: "EADDRINUSE 5174",
          projectId: project.id,
          crossProject: false,
          rerank: true,
        });
        const ids = result.matches.map((match) => match.id);
        expect(ids.indexOf(output.id)).toBe(0);
        expect(ids.indexOf(output.id)).toBeLessThan(ids.indexOf(statement.id));
      }),
    );
  },
);
