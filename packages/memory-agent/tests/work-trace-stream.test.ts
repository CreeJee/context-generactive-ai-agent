import { it } from "@effect/vitest";
import { DateTime, Effect, Fiber, HashSet, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import { Database } from "../src/db/database.ts";
import { OrchestratorNotifications } from "../src/sessions/orchestrator-notifications.ts";
import { AttemptFailureReason } from "../src/work-trace/contracts.ts";
import {
  heartbeatIntervalMs,
  heartbeatLostMs,
  WorkTraceReadFailed,
  WorkTraceStore,
} from "../src/work-trace/store.ts";
import { sqlRun, sqlExec } from "./support/sql.ts";

const testLayer = () => {
  const database = Database.layer(":memory:");
  return Layer.mergeAll(
    database,
    WorkTraceStore.layer.pipe(Layer.provide(database)),
    OrchestratorNotifications.layer.pipe(Layer.provide(database)),
  );
};

const run = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const services = yield* Layer.build(testLayer());
  return yield* Effect.provideContext(effect, services);
});

const seed = Effect.fnUntraced(function* () {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(0));
  yield* sqlRun(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('p1', '/tmp/p1', 'p1', ?)",
    iso,
  );
  yield* sqlRun(
    "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', 'p1', NULL, ?)",
    iso,
  );
  yield* sqlRun(
    `INSERT INTO subagents
       (id, session_id, name, instructions, status, parent_run_id, last_task, created_at, updated_at)
       VALUES ('agent-1', 's1', 'researcher', 'research', 'interrupted', 'parent-1', 'task', 1, 1)`,
  );
});

describe("Work Trace durable stream source", () => {
  it.effect("replays visible events by durable cursor and redacts payloads", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research the code",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        yield* trace.appendEvent({
          handle,
          sessionId: "s1",
          kind: "steered",
          summary: "private reasoning",
          visibility: "internal",
          payload: { secret: "never-return" },
        });
        const redacted = yield* trace.appendEvent({
          handle,
          sessionId: "s1",
          kind: "steered",
          summary: "Sensitive tool activity",
          redaction: "redacted",
          payload: { secret: "never-return" },
        });
        const visible = yield* trace.appendEvent({
          handle,
          sessionId: "s1",
          kind: "steered",
          summary: "Checked source files",
          payload: { count: 3 },
        });

        const snapshot = yield* trace.events("s1", 0);
        expect(snapshot.map((event) => event.cursor)).toEqual([1, redacted.cursor, visible.cursor]);
        expect(snapshot[1]?.payload).toEqual({});
        expect(snapshot[2]?.payload).toEqual({ count: 3 });
        expect((yield* trace.events("s1", redacted.cursor)).map((event) => event.id)).toEqual([
          visible.id,
        ]);
        expect(yield* trace.latestCursor("s1")).toBe(visible.cursor);

        const omitted = yield* trace.appendEvent({
          handle,
          sessionId: "s1",
          kind: "steered",
          summary: "Omitted payload",
          redaction: "omitted",
        });
        const durableSnapshot = yield* trace.snapshot("s1", redacted.cursor);
        expect(durableSnapshot).toEqual({
          cursor: omitted.cursor,
          events: [expect.objectContaining({ id: visible.id })],
        });
        expect(yield* trace.taskTree("s1")).toEqual([
          expect.objectContaining({
            id: handle.taskId,
            parentRunId: "parent-1",
            parentToolCallId: "call-1",
            latestAttemptId: handle.id,
            latestAttemptStatus: "queued",
          }),
        ]);
        expect(yield* trace.taskDetail("s1", handle.taskId)).toEqual(
          expect.objectContaining({
            task: expect.objectContaining({ id: handle.taskId }),
            attempts: [expect.objectContaining({ id: handle.id, chatRunId: handle.chatRunId })],
          }),
        );
      }),
    ),
  );

  it.effect("task detail reads the task's newest events past the session's first 500", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const start = (parentToolCallId: string) =>
          trace.startAttempt({
            sessionId: "s1",
            parentRunId: "parent-1",
            parentToolCallId,
            agentId: "agent-1",
            title: "Research",
            request: "Research the code",
            kind: "start",
            threadId: `subagent-agent-1-${parentToolCallId}`,
          });
        const step = (handle: Effect.Success<ReturnType<typeof start>>, summary: string) =>
          trace.appendEvent({ handle, sessionId: "s1", kind: "steered", summary });
        const busy = yield* start("call-1");
        yield* Effect.forEach(
          Array.from({ length: 600 }, (_, index) => `step ${index}`),
          (summary) => step(busy, summary),
          { concurrency: 1 },
        );
        const quiet = yield* start("call-2");
        const last = yield* step(quiet, "answered");

        const quietDetail = yield* trace.taskDetail("s1", quiet.taskId);
        expect(quietDetail?.events.map((event) => event.id)).toContain(last.id);
        const busyDetail = yield* trace.taskDetail("s1", busy.taskId);
        expect(busyDetail?.events).toHaveLength(500);
        expect(busyDetail?.events.at(-1)?.summary).toBe("step 599");
      }),
    ),
  );

  it.effect("wakes a live tail on an appended event and emits an idle heartbeat", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research the code",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        const cursor = yield* trace.latestCursor("s1");
        const waiting = yield* trace
          .waitForChangeEffect({
            sessionId: "s1",
            afterCursor: cursor,
            heartbeatMs: 1_000,
          })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* trace.appendEvent({
          handle,
          sessionId: "s1",
          kind: "steered",
          summary: "Continued",
        });
        expect(yield* Fiber.join(waiting)).toBe("event");
        const latest = yield* trace.latestCursor("s1");
        expect(yield* trace.events("s1", cursor)).toHaveLength(1);
        const heartbeat = yield* trace
          .waitForChangeEffect({
            sessionId: "s1",
            afterCursor: latest,
            heartbeatMs: 5,
          })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(5);
        expect(yield* Fiber.join(heartbeat)).toBe("heartbeat");
      }),
    ),
  );

  it.effect("wakes a live tail on a child's beat without writing an event", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research the code",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        const cursor = yield* trace.latestCursor("s1");
        const waiting = yield* trace
          .waitForChangeEffect({ sessionId: "s1", afterCursor: cursor, heartbeatMs: 1_000 })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* trace.beat(handle, "s1", { state: "working", step: "Reading files" });
        expect(yield* Fiber.join(waiting)).toBe("progress");
        expect(yield* trace.latestCursor("s1")).toBe(cursor);
        expect((yield* trace.taskTree("s1"))[0]?.heartbeat).toMatchObject({
          state: "working",
          step: "Reading files",
        });
      }),
    ),
  );

  it.effect("fails a live attempt whose beats stopped as lost and notifies the parent", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research the code",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
        yield* TestClock.adjust(heartbeatLostMs + heartbeatIntervalMs);
        const task = (yield* trace.taskTree("s1"))[0];
        expect(task?.status).toBe("failed");
        expect(task?.latestFailure).toEqual({
          reason: AttemptFailureReason.cases.HeartbeatLost.make({}),
          stage: "model",
        });
        expect(
          (yield* (yield* OrchestratorNotifications).untold("s1", "task", HashSet.empty())).flatMap(
            ({ payload }) => (payload._tag === "TaskStatus" ? [payload.kind] : []),
          ),
        ).toContain("failed");
      }),
    ),
  );

  it.effect("keeps a beating attempt live past the lost window", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* seed();
        const handle = yield* trace.startAttempt({
          sessionId: "s1",
          parentRunId: "parent-1",
          parentToolCallId: "call-1",
          agentId: "agent-1",
          title: "Research",
          request: "Research the code",
          kind: "start",
          threadId: "subagent-agent-1",
        });
        yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
        yield* Effect.forkChild(trace.keepAlive(handle));
        yield* TestClock.adjust(heartbeatLostMs + 2 * heartbeatIntervalMs);
        expect((yield* trace.taskTree("s1"))[0]?.status).toBe("running");
      }),
    ),
  );

  it.effect("reports a durable cursor read failure in the typed error channel", () =>
    run(
      Effect.gen(function* () {
        yield* seed();
        yield* sqlExec("DROP TABLE run_events");
        const trace = yield* WorkTraceStore;
        const failure = yield* trace
          .waitForChangeEffect({
            sessionId: "s1",
            afterCursor: 0,
          })
          .pipe(Effect.flip);
        expect(failure).toBeInstanceOf(WorkTraceReadFailed);
        expect(failure.operation).toBe("latest_cursor");
        expect(Schema.is(WorkTraceReadFailed.fields.reason)(failure.reason)).toBe(true);
      }),
    ),
  );
});
