import { Effect, FileSystem, Schema } from "effect";
import { expect } from "vite-plus/test";
import { Indexer } from "../../src/memory/embedding/indexer.ts";
import { Interpretations } from "../../src/memory/interpretations.ts";
import { Interpreter } from "../../src/memory/interpreter.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { MemorySearch } from "../../src/memory/search.ts";
import { Projects } from "../../src/projects/projects.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { MemoryTools, MemoryToolScope } from "../../src/tools/memory.ts";
import { selectTestModel } from "../support/provider.ts";
import { callTool } from "../support/run-tools.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";

const MemoryLinkRow = Schema.Struct({
  from_id: Schema.String,
  to_id: Schema.String,
  kind: Schema.String,
});
const JobRow = Schema.Struct({ status: Schema.String, attempts: Schema.Finite });

const Trace = Schema.Struct({
  challengedBy: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      relation: Schema.String,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
  unconfirmed: Schema.Array(
    Schema.Struct({ id: Schema.String, possibleRelation: Schema.String, reason: Schema.String }),
  ),
});

/**
 * A fresh project in the shared agent. Topics, search results and uninterpreted counts are
 * project-wide, so each test reads only its own.
 */
const freshProject = Effect.gen(function* () {
  const env = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const project = yield* (yield* Projects).add(
    yield* fs.makeTempDirectory({ directory: env.base }),
  );
  const session = yield* (yield* Sessions).create(project.id);
  const memoryEntries = yield* MemoryEntries;
  const say = (kind: "user" | "assistant", text: string) =>
    memoryEntries.append({ projectId: project.id, sessionId: session.id, kind, text });
  const memoryLinks = (kind: string) =>
    Effect.gen(function* () {
      return yield* Schema.decodeUnknownEffect(Schema.Array(MemoryLinkRow))(
        yield* sqlAll(
          `SELECT e.from_id, e.to_id, e.kind FROM memory_links e JOIN memory_entries n ON n.id = e.from_id
           WHERE e.kind = ? AND e.origin = 'llm' AND n.project_id = ?`,
          kind,
          project.id,
        ),
      );
    });
  const job = (memoryEntryId: string) =>
    Effect.gen(function* () {
      return yield* Schema.decodeUnknownEffect(JobRow)(
        yield* sqlGet(
          "SELECT status, attempts FROM interpret_jobs WHERE memory_entry_id = ?",
          memoryEntryId,
        ),
      );
    });
  const find = (query: string) =>
    Effect.flatMap(MemorySearch, (search) => search.find({ query, projectId: project.id }));
  const trace = Effect.fnUntraced(function* (id: string) {
    const tools = (yield* MemoryTools).toolsFor(
      {
        projectId: project.id,
        sessionId: session.id,
      },
      MemoryToolScope.Project(),
    );
    return yield* Schema.decodeUnknownEffect(Trace)(
      yield* callTool(tools, "trace_evidence", { id }),
    );
  });
  return { project, say, memoryLinks, job, find, trace };
});

const interpret = Effect.flatMap(Indexer, (indexer) => indexer.indexAll()).pipe(
  Effect.andThen(Effect.flatMap(Interpreter, (interpreter) => interpreter.runPending)),
);

testAgent({ testProvider: {} })("llm-interpret", (it) => {
  it.effect(
    "a clear correction links to the earlier decision and shows up in search and trace",
    () =>
      Effect.gen(function* () {
        yield* selectTestModel();
        const context = yield* freshProject;
        const decision = yield* context.say("user", "DB는 SQLite로 간다 #database");
        yield* context.say("assistant", "알겠습니다. SQLite로 진행할게요 #database");
        const change = yield* context.say(
          "user",
          "아니 Postgres로 바꾸자 [corrects:SQLite] #database",
        );

        // Only the user's two statements are jobs; the first has nothing earlier to relate to.
        expect(yield* interpret).toBe(2);
        expect(yield* context.job(decision.id)).toEqual({ status: "done", attempts: 1 });

        // One topic per label in the project, from the statement the model labelled.
        const topics = yield* sqlAll(
          "SELECT id FROM memory_entries WHERE kind = 'topic' AND text = 'database' AND project_id = ?",
          context.project.id,
        );
        expect(topics).toHaveLength(1);
        expect(yield* context.memoryLinks("about")).toHaveLength(1);
        expect(yield* context.memoryLinks("corrects")).toEqual([
          { from_id: change.id, to_id: decision.id, kind: "corrects" },
        ]);
        expect(yield* context.job(change.id)).toEqual({ status: "done", attempts: 1 });

        const found = yield* context.find("SQLite");
        const earlier = found.matches.find((match) => match.id === decision.id);
        expect(earlier?.supersededBy).toEqual([{ id: change.id, relation: "corrects" }]);
        expect(earlier?.projectName).toBe(context.project.name);
        expect(found.coverage?.uninterpreted).toBe(0);

        const trace = yield* context.trace(decision.id);
        expect(trace.challengedBy).toEqual([
          { ...trace.challengedBy[0], id: change.id, relation: "corrects", reason: "SQLite 관련" },
        ]);
      }),
  );

  it.effect("an unclear correction is kept as a question, not a memory link", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const context = yield* freshProject;
      const decision = yield* context.say("user", "캐시는 Redis로 하자");
      const vague = yield* context.say("user", "그거 그냥 빼자 [maybe-retracts:Redis]");
      yield* interpret;

      expect(yield* context.memoryLinks("retracts")).toEqual([]);
      const match = (yield* context.find("Redis")).matches.find(
        (entry) => entry.id === decision.id,
      );
      expect(match?.supersededBy).toEqual([]);
      expect(match?.unconfirmedChallenges).toBe(1);

      const trace = yield* context.trace(decision.id);
      expect(trace.unconfirmed).toEqual([
        { ...trace.unconfirmed[0], id: vague.id, possibleRelation: "retracts" },
      ]);
    }),
  );

  it.effect(
    "assistant words never correct anything, and only offered candidates can be linked",
    () =>
      Effect.gen(function* () {
        yield* selectTestModel();
        const context = yield* freshProject;
        yield* context.say("user", "배포는 금요일에 한다");
        const claim = yield* context.say(
          "assistant",
          "사실 배포는 월요일이 맞습니다 [corrects:배포는]",
        );
        const stray = yield* context.say("user", "다른 이야기 [bad-target]");
        yield* interpret;

        expect(yield* context.memoryLinks("corrects")).toEqual([]);
        // An assistant answer is a candidate, never a job of its own.
        expect(
          yield* sqlGet("SELECT 1 FROM interpret_jobs WHERE memory_entry_id = ?", claim.id),
        ).toBeUndefined();
        expect((yield* context.job(stray.id)).status).toBe("done");
      }),
  );

  it.effect("an unreadable answer is retried, then left failed without breaking search", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const context = yield* freshProject;
      // Something earlier to relate to, so the statement is sent to the model at all.
      yield* context.say("user", "이상한 문장 이전의 이야기");
      const broken = yield* context.say("user", "이상한 문장 [broken-interpret]");
      yield* Effect.repeat(interpret, { times: 2 });

      expect(yield* context.job(broken.id)).toEqual({ status: "failed", attempts: 3 });
      const found = yield* context.find("이상한 문장");
      expect(found.matches.map((match) => match.id)).toContain(broken.id);
      expect(found.coverage?.uninterpreted).toBe(1);
    }),
  );

  it.effect("a statement whose model call failed is interpreted once a later call answers", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const context = yield* freshProject;
      yield* context.say("user", "회의는 화요일에 한다");
      const stalled = yield* context.say("user", "회의는 수요일로 옮기자 [corrects:화요일]");
      // Failed before this build: only the settings' retry puts it back.
      const old = yield* context.say("user", "회의 장소 이야기");
      yield* sqlRun(
        `UPDATE interpret_jobs SET status = 'failed', attempts = 3, error = 'model_call_failed',
          automatic_retries = CASE WHEN memory_entry_id = ? THEN 3 ELSE 0 END WHERE memory_entry_id IN (?, ?)`,
        old.id,
        stalled.id,
        old.id,
      );
      yield* context.say("user", "회의록은 위키에 남긴다");
      yield* interpret;

      expect(yield* context.job(stalled.id)).toEqual({ status: "done", attempts: 4 });
      expect(yield* context.memoryLinks("corrects")).toHaveLength(1);
      expect(yield* context.job(old.id)).toEqual({ status: "failed", attempts: 3 });
    }),
  );

  it.effect("a statement whose model call keeps failing is retried a bounded number of times", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const context = yield* freshProject;
      yield* context.say("user", "배포 스크립트 이야기");
      const failing = yield* context.say("user", "배포 스크립트 수정 [failing-call-interpret]");
      yield* interpret;
      expect(yield* context.job(failing.id)).toEqual({ status: "failed", attempts: 3 });

      // Each answered call gives it one more try, three times; then it stays failed.
      yield* Effect.forEach(
        ["배포 일정은 매주 월요일", "배포 알림은 슬랙으로", "배포 담당은 돌아가며", "배포 기록"],
        (text) => Effect.andThen(context.say("user", text), interpret),
        { discard: true, concurrency: 1 },
      );
      expect(yield* context.job(failing.id)).toEqual({ status: "failed", attempts: 6 });

      // The settings' retry queues every failed statement again, with fresh attempts.
      const interpreter = yield* Interpreter;
      expect(yield* interpreter.failedCount).toBeGreaterThan(0);
      yield* interpreter.retryFailed;
      expect(yield* interpreter.failedCount).toBe(0);
      expect(yield* context.job(failing.id)).toEqual({ status: "pending", attempts: 0 });
    }),
  );

  it.effect("a statement answered in an unreadable shape fails alone, not its batch", () =>
    Effect.gen(function* () {
      yield* selectTestModel();
      const context = yield* freshProject;
      yield* context.say("user", "로그는 JSON으로 남긴다");
      const malformed = yield* context.say("user", "로그 형식 이야기 [malformed-interpret]");
      const fine = yield* context.say("user", "로그는 텍스트로 바꾸자 [corrects:JSON]");
      yield* interpret;

      // Retried in the run's later batches on its own, then left failed.
      expect(yield* context.job(malformed.id)).toEqual({ status: "failed", attempts: 3 });
      expect(yield* context.job(fine.id)).toEqual({ status: "done", attempts: 1 });
      expect(yield* context.memoryLinks("corrects")).toHaveLength(1);
    }),
  );
});

// Selecting a model is global configuration, so the unselected agent is its own.
testAgent({ testProvider: {} })("interpretation without a model", (it) => {
  it.effect("without a selected model nothing is interpreted and the jobs wait", () =>
    Effect.gen(function* () {
      const { project, session } = yield* TestEnv;
      yield* (yield* MemoryEntries).append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "모델 없이",
      });
      expect(yield* (yield* Interpreter).runPending).toBe(0);
    }),
  );

  it.effect("new empty memory entries create no interpretation jobs or semantic memory links", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      const session = yield* (yield* Sessions).create(project.id);
      const memoryEntries = yield* MemoryEntries;
      const indexer = yield* Indexer;
      // Earlier tests' memory entries are indexed first, so the count below is only this test's.
      yield* indexer.indexAll();
      const meaningful = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "user",
        text: "SQLite",
      });
      const empty = yield* memoryEntries.append({
        projectId: project.id,
        sessionId: session.id,
        kind: "assistant",
        text: " \n",
      });
      yield* (yield* Interpretations).record({
        memoryEntryId: empty.id,
        targetId: meaningful.id,
        kind: "related",
        status: "applied",
        reason: "invalid",
        model: "test",
      });
      expect(
        yield* sqlGet("SELECT * FROM interpret_jobs WHERE memory_entry_id = ?", empty.id),
      ).toBeUndefined();
      expect(
        yield* sqlAll("SELECT * FROM interpretations WHERE memory_entry_id = ?", empty.id),
      ).toEqual([]);
      expect(yield* indexer.indexAll()).toBe(1);
    }),
  );
});
