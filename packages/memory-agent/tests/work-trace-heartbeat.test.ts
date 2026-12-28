import { it } from "@effect/vitest";
import { DateTime, Effect, HashSet, Layer } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import { Database } from "../src/db/database.ts";
import { OrchestratorNotifications } from "../src/sessions/orchestrator-notifications.ts";
import { AttemptFailureReason } from "../src/work-trace/contracts.ts";
import { heartbeatIntervalMs, heartbeatLostMs, WorkTraceStore } from "../src/work-trace/store.ts";
import { sqlRun } from "./support/sql.ts";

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

/** An attempt of conversation `s1` that runs. */
const runningAttempt = Effect.fnUntraced(function* () {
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
  const trace = yield* WorkTraceStore;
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
  return handle;
});

describe("Work Trace heartbeats", () => {
  it.effect("fails a live attempt whose beats stopped as lost and notifies the parent", () =>
    run(
      Effect.gen(function* () {
        yield* runningAttempt();
        yield* TestClock.adjust(heartbeatLostMs + heartbeatIntervalMs);
        expect(yield* (yield* WorkTraceStore).tasks("s1")).toEqual([
          expect.objectContaining({
            status: "failed",
            latestFailure: {
              reason: AttemptFailureReason.cases.HeartbeatLost.make({}),
              stage: "model",
            },
          }),
        ]);
        expect(
          (yield* (yield* OrchestratorNotifications).untoldTaskNotifications(
            "s1",
            HashSet.empty(),
          )).flatMap(({ payload }) => (payload._tag === "TaskStatus" ? [payload.kind] : [])),
        ).toContain("failed");
      }),
    ),
  );

  it.effect("keeps a beating attempt live past the lost window", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* WorkTraceStore;
        yield* Effect.forkChild(trace.keepAlive(yield* runningAttempt()));
        yield* TestClock.adjust(heartbeatLostMs + 2 * heartbeatIntervalMs);
        expect(yield* trace.tasks("s1")).toEqual([expect.objectContaining({ status: "running" })]);
      }),
    ),
  );
});
