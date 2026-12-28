import { it } from "@effect/vitest";
import { Array as Arr, Effect, Fiber, FileSystem, Layer, Path, Stream, Tracer } from "effect";
import { TestClock } from "effect/testing";
import { withTestPlatform } from "../../tests/support/platform.ts";
// SQLite retains its native synchronous transaction contract.
import { isTruthy } from "../../src/truthy.ts";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { callOutputEvent } from "../../src/loop/call-output.ts";
import type { AgUiEvent } from "../../src/loop/chunks.ts";
import { memoryRunLogs } from "../../src/loop/run-log.ts";
import { endCutRunLogs, RunLogSignals, sqliteRunLog } from "../../src/workflow/durable-stream.ts";
import { connectionContext } from "../../src/db/database.ts";
import { migrations } from "../../src/db/migrations.ts";

function owner(path: string) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA foreign_keys = ON");
  if (!isTruthy(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'projects'").get())) {
    migrations.forEach((migration) => sqlite.exec(migration));
    sqlite.exec(`
      INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now');
      INSERT INTO sessions (id, project_id, created_at) VALUES ('session', 'project', 'now');
      INSERT INTO workflow_goal_identities VALUES ('session', 'goal', 'now');
      INSERT INTO workflow_state_revisions
        (session_id, goal_version, plan_version, provenance, created_at, goal_instance_id)
        VALUES ('session', 1, NULL, 'recorded', 'now', 'goal');
      INSERT INTO workflow_run_bindings VALUES ('run', 'session', 'goal', 1, NULL, 1, 'now');
    `);
  }
  return sqlite;
}
const binding = { sessionId: "session", runId: "run" };
/** The log over `sqlite` for `input`, as the owner composition root supplies it. */
const runLog = (sqlite: DatabaseSync, input: Parameters<typeof sqliteRunLog>[0] = binding) =>
  Effect.flatMap(connectionContext(sqlite), (context) =>
    Effect.provideContext(sqliteRunLog(input), context),
  );
const lifecycle = (type: "RUN_STARTED" | "RUN_FINISHED", runId = "run"): AgUiEvent => ({
  type,
  runId,
  threadId: "session",
  timestamp: 1,
});
const scopedOwner = Effect.acquireRelease(
  Effect.sync(() => owner(":memory:")),
  (db) => Effect.sync(() => db.close()),
);
/** The test platform, with one `RunLogSignals` for every log a test opens, as `AgentChat` has. */
const withOwnerLogs = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  RunLogSignals.layer.pipe(
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(program, context)),
    withTestPlatform,
  );
/** Lets the forked reader run up to its next wait on the test clock. */
const letFibersRun = Effect.repeat(Effect.yieldNow, { times: 50 });
/** A tracer over the reader, and how many pages it has read so far. */
const pageReads = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const count = () =>
    Arr.countBy(spans, (span) => String(span.attributes.get("db.query.text")).includes("cursor >"));
  return { tracer, count, spans: () => spans };
};

describe("central SQLite run log", () => {
  it.live("validates binding, minted offsets, lifecycle runs and close", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        const log = yield* runLog(db);
        expect(yield* Effect.flip(runLog(db, { ...binding, sessionId: "other" }))).toMatchObject({
          reason: "binding_denied",
        });
        expect(yield* Effect.flip(log.append(lifecycle("RUN_FINISHED", "other")))).toMatchObject({
          reason: "run_mismatch",
        });
        yield* log.append(lifecycle("RUN_STARTED"));
        const [first] = yield* Stream.runCollect(Stream.take(log.read("-1"), 1));
        yield* Effect.forEach(
          ["1", "sdk-stream:v1:other:1"],
          Effect.fnUntraced(function* (resumeOffset) {
            expect(yield* Effect.flip(runLog(db, { ...binding, resumeOffset }))).toMatchObject({
              reason: "invalid_offset",
            });
          }),
          { discard: true, concurrency: 1 },
        );
        yield* log.close;
        yield* log.close;
        expect(yield* Effect.flip(log.append(lifecycle("RUN_FINISHED")))).toMatchObject({
          reason: "closed",
        });
        const replay = yield* Stream.runCollect(log.read("-1"));
        expect(replay.map(({ offset }) => offset)).toEqual([first?.offset]);
      }),
    ),
  );

  it.live("tails across owner logs and interrupts open reads without closing them", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        const reader = yield* runLog(db);
        const tail = yield* reader
          .read("-1")
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
        const writer = yield* runLog(db);
        yield* writer.append(lifecycle("RUN_STARTED"));
        const [read] = yield* Fiber.join(tail);
        expect(read?.event.type).toBe("RUN_STARTED");
        const waiting = yield* Effect.forkChild(Stream.runDrain(reader.read(read.offset)));
        yield* Fiber.interrupt(waiting);
        yield* reader.append(lifecycle("RUN_FINISHED"));
      }),
    ),
  );

  it.effect(
    "wakes a reader when its run writes, and reads what follows in a frame as one page",
    () =>
      withOwnerLogs(
        Effect.gen(function* () {
          const db = yield* scopedOwner;
          const log = yield* runLog(db);
          const reads = pageReads();
          const tail = yield* log
            .read("-1")
            .pipe(
              Stream.take(2),
              Stream.runCollect,
              Effect.withTracer(reads.tracer),
              Effect.forkChild,
            );
          yield* letFibersRun;
          yield* log.append(lifecycle("RUN_STARTED"));
          yield* letFibersRun;
          yield* log.append({
            type: "TEXT_MESSAGE_START",
            messageId: "message",
            role: "assistant",
          });
          yield* TestClock.adjust("16 millis");
          yield* letFibersRun;
          // The clock moved a frame, not the fallback second, and both writes came in one page.
          expect(tail.pollUnsafe()?._tag).toBe("Success");
          expect(reads.count()).toBe(2);
        }),
      ),
  );

  it.effect(
    "writes piled-up events in order in one statement, and refuses them as append does",
    () =>
      withOwnerLogs(
        Effect.gen(function* () {
          const db = yield* scopedOwner;
          const log = yield* runLog(db);
          const reads = pageReads();
          const text = (delta: string): AgUiEvent => ({
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "message",
            delta,
          });
          yield* log
            .appendAll([lifecycle("RUN_STARTED"), text("a"), text("b")])
            .pipe(Effect.withTracer(reads.tracer));
          const inserts = Arr.countBy(reads.spans(), (span) =>
            String(span.attributes.get("db.query.text")).includes("INSERT"),
          );
          expect(inserts).toBe(1);
          yield* log.close;
          const written = yield* Stream.runCollect(log.read("-1"));
          expect(
            written.map(({ event }) =>
              event.type === "TEXT_MESSAGE_CONTENT" ? event.delta : event.type,
            ),
          ).toEqual(["RUN_STARTED", "a", "b"]);
          // A closed log refuses them with the reason `append` gives.
          expect(yield* Effect.flip(log.appendAll([text("c")]))).toMatchObject({
            reason: "closed",
          });
        }),
      ),
  );

  it.effect("reads the end of an open log at most once a second while nothing is written", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        const log = yield* runLog(db);
        const reads = pageReads();
        yield* Effect.forkChild(
          Stream.runDrain(log.read("-1")).pipe(Effect.withTracer(reads.tracer)),
        );
        yield* letFibersRun;
        yield* Effect.forEach(
          Array.from({ length: 10 }),
          () => Effect.andThen(TestClock.adjust("1 second"), letFibersRun),
          { discard: true, concurrency: 1 },
        );
        // The first read, then one per second.
        expect(reads.count()).toBe(11);
      }),
    ),
  );

  it.effect("reads a log past its time as gone, and drops its entries at the next close", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        db.exec(
          "INSERT INTO workflow_run_bindings VALUES ('next', 'session', 'goal', 1, NULL, 1, 'now')",
        );
        const entries = () =>
          db
            .prepare("SELECT run_id, count(*) AS n FROM workflow_run_log_entries GROUP BY run_id")
            .all();
        const log = yield* runLog(db);
        yield* log.append(lifecycle("RUN_STARTED"));
        yield* log.close;
        yield* TestClock.adjust("5 minutes");
        expect(yield* Stream.runCollect(log.read("-1"))).toHaveLength(1);
        yield* TestClock.adjust("1 millis");
        expect(yield* Effect.flip(Stream.runCollect(log.read("-1")))).toMatchObject({
          reason: "unknown_run",
        });
        expect(entries()).toEqual([{ run_id: "run", n: 1 }]);
        yield* (yield* runLog(db, { ...binding, runId: "next" })).close;
        expect(entries()).toEqual([]);
        expect(yield* Effect.flip(log.append(lifecycle("RUN_FINISHED")))).toMatchObject({
          reason: "closed",
        });
      }),
    ),
  );

  it.live("keeps the latest output of each running call, and a page resumes after any", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        const log = yield* runLog(db);
        const output = (toolCallId: string, text: string): AgUiEvent => ({
          type: "CUSTOM",
          name: callOutputEvent,
          value: { toolCallId, text },
        });
        yield* log.appendAll([output("a", "1"), output("b", "1")]);
        const [first] = yield* Stream.runCollect(Stream.take(log.read("-1"), 1));
        yield* log.appendAll([output("a", "12"), lifecycle("RUN_STARTED"), output("a", "123")]);
        yield* log.close;
        const kept = [output("b", "1"), lifecycle("RUN_STARTED"), output("a", "123")];
        const eventsAfter = (offset: string) =>
          Effect.map(Stream.runCollect(log.read(offset)), (read) => read.map(({ event }) => event));
        expect(yield* eventsAfter("-1")).toEqual(kept);
        expect(yield* eventsAfter(first?.offset ?? "")).toEqual(kept);

        const inMemory = yield* (yield* memoryRunLogs).open("run");
        yield* inMemory.appendAll([output("a", "1"), output("b", "1")]);
        yield* inMemory.appendAll([output("a", "12"), lifecycle("RUN_STARTED")]);
        yield* inMemory.append(output("a", "123"));
        yield* inMemory.close;
        const read = yield* Stream.runCollect(inMemory.read("-1"));
        expect(read.map(({ event }) => event)).toEqual(kept);
      }),
    ),
  );

  it.effect("ends the logs a restart cut, still read to their end until their time is up", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const db = yield* scopedOwner;
        const log = yield* runLog(db);
        yield* log.append(lifecycle("RUN_STARTED"));
        const endCut = Effect.flatMap(connectionContext(db), (context) =>
          Effect.provideContext(endCutRunLogs, context),
        );
        yield* endCut;
        // Closed, the reader ends at the partial output instead of waiting for more.
        const partial = yield* Stream.runCollect(log.read("-1"));
        expect(partial.map(({ event }) => event.type)).toEqual(["RUN_STARTED"]);
        expect(yield* Effect.flip(log.append(lifecycle("RUN_FINISHED")))).toMatchObject({
          reason: "closed",
        });
        yield* TestClock.adjust("6 minutes");
        yield* endCut;
        expect(db.prepare("SELECT count(*) AS n FROM workflow_run_log_entries").get()).toEqual({
          n: 0,
        });
        expect(yield* Effect.flip(Stream.runCollect(log.read("-1")))).toMatchObject({
          reason: "unknown_run",
        });
      }),
    ),
  );

  it.live("replays persisted offsets after an owner DB restart", () =>
    withOwnerLogs(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "run-log-" });
        const path = paths.join(directory, "owner.sqlite");
        const before = owner(path);
        const written = yield* runLog(before);
        yield* written.append(lifecycle("RUN_STARTED"));
        yield* written.append(lifecycle("RUN_FINISHED"));
        yield* written.close;
        const offsets = (yield* Stream.runCollect(written.read("-1"))).map(({ offset }) => offset);
        expect(offsets.every((offset) => offset.startsWith("sdk-stream:v1:run:"))).toBe(true);
        before.close();
        const after = yield* Effect.acquireRelease(
          Effect.sync(() => owner(path)),
          (db) => Effect.sync(() => db.close()),
        );
        const reopened = yield* runLog(after, { ...binding, resumeOffset: offsets[0] });
        const replay = yield* Stream.runCollect(reopened.read(offsets[0]));
        expect(replay.map(({ event }) => event.type)).toEqual(["RUN_FINISHED"]);
        expect(replay.map(({ offset }) => offset)).toEqual([offsets[1]]);
        expect(
          yield* Effect.flip(runLog(after, { ...binding, resumeOffset: "forged" })),
        ).toMatchObject({ reason: "invalid_offset" });
      }),
    ),
  );
});
