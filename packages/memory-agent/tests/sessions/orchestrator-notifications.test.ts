import { Effect, HashSet } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { OrchestratorNotifications, Sessions } from "memory-agent";
import type { NotificationDelivery } from "../../src/agent/notification-delivery.ts";
import {
  boardCallWrites,
  taskStatusWrites,
} from "../../src/sessions/orchestrator-notifications.ts";
import type { TaskStatusChange } from "../../src/work-trace/task-status.ts";
import { WorkTraceStore } from "../../src/work-trace/store.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/** The status change that tells the end of the task `taskId`. */
const taskEnd = (taskId: string, summary = "Done"): TaskStatusChange => ({
  _tag: "TaskStatus",
  taskId,
  parentRunId: "run-1",
  kind: "completed",
  summary,
  detail: { attemptId: "a-1" },
});

/**
 * A new conversation of the test project, its notifications and the writes that put one there.
 * Tests in a block share the agent, so every test takes its own conversation and names its rows
 * after it.
 */
const target = Effect.gen(function* () {
  const env = yield* TestEnv;
  const to = yield* env.use(
    Effect.flatMap(Sessions, (sessions) => sessions.create(env.project.id)),
  );
  const sql = yield* env.use(SqlClient.SqlClient);
  const idOf = (name: string) => `${to.id}:${name}`;
  const putTaskEnd = (name: string, delivery: NotificationDelivery, summary?: string) =>
    Effect.as(
      taskStatusWrites(sql).putOnce({
        id: idOf(name),
        sessionId: to.id,
        delivery,
        payload: taskEnd(name, summary),
      }),
      idOf(name),
    );
  const notifications = env.use(OrchestratorNotifications);
  return {
    env,
    to,
    notifications,
    idOf,
    putTaskEnd,
    redact: taskStatusWrites(sql).redact,
    replaceBoardCall: boardCallWrites(sql).replace,
    /** The task rows that wait and that messages telling `told` do not tell. */
    untold: (told: ReadonlyArray<string>) =>
      env.use(
        Effect.flatMap(notifications, (store) =>
          store.untoldTaskNotifications(to.id, HashSet.fromIterable(told)),
        ),
      ),
    hold: env.use(Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(to.id))),
    resume: env.use(
      Effect.flatMap(WorkTraceStore, (trace) => trace.resumeParentNotifications(to.id)),
    ),
  };
});

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

const stateOf = (id: string) =>
  sqlGet("SELECT state, delivered_run_id FROM orchestrator_notifications WHERE id = ?", id);

testAgent()(function (it) {
  it.effect("a task's rows wait, oldest first, until the conversation tells them", () =>
    Effect.gen(function* () {
      const { putTaskEnd, untold } = yield* target;
      const first = yield* putTaskEnd("one", "next_run");
      const second = yield* putTaskEnd("two", "next_run");
      expect(yield* untold([])).toEqual([
        { id: first, payload: taskEnd("one"), createdAt: expect.any(String) },
        { id: second, payload: taskEnd("two"), createdAt: expect.any(String) },
      ]);
      expect(idsOf(yield* untold([first]))).toEqual([second]);
      // Being given the rows writes nothing: they are given again.
      expect(idsOf(yield* untold([]))).toEqual([first, second]);
    }),
  );

  it.effect("the end of a background task an older version stored is still given", () =>
    Effect.gen(function* () {
      const { to, idOf, untold } = yield* target;
      yield* sqlRun(
        `INSERT INTO orchestrator_notifications (id, session_id, sender, delivery, payload, state,
          created_at)
        VALUES (?, ?, 'task', 'wake', ?, 'waiting', '2026-11-01T00:00:00.000Z')`,
        idOf("shell"),
        to.id,
        '{"type":"BackgroundEnd","taskId":"shell","parentRunId":"run-1","kind":"shell","title":"ls","status":"completed"}',
      );
      expect(yield* untold([])).toEqual([
        {
          id: idOf("shell"),
          payload: {
            _tag: "BackgroundEnd",
            taskId: "shell",
            parentRunId: "run-1",
            kind: "shell",
            title: "ls",
            status: "completed",
          },
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("heard marks the rows the model answered delivered by that run", () =>
    Effect.gen(function* () {
      const { env, to, notifications, putTaskEnd, untold } = yield* target;
      const done = yield* putTaskEnd("done", "next_run");
      const other = yield* putTaskEnd("other", "next_run");
      const { heard } = yield* notifications;
      yield* env.use(heard(to.id, "run-a", HashSet.make(done)));
      expect(idsOf(yield* untold([]))).toEqual([other]);
      expect(yield* stateOf(done)).toEqual({ state: "delivered", delivered_run_id: "run-a" });
      // A row already delivered stays as it is, and no ids mark nothing.
      yield* env.use(heard(to.id, "run-b", HashSet.make(done)));
      yield* env.use(heard(to.id, "run-b", HashSet.empty()));
      expect(yield* stateOf(done)).toEqual({ state: "delivered", delivered_run_id: "run-a" });
      expect(idsOf(yield* untold([]))).toEqual([other]);
    }),
  );

  it.effect(
    "a conversation whose notifications are on hold is given nothing until they resume",
    () =>
      Effect.gen(function* () {
        const { hold, resume, putTaskEnd, untold } = yield* target;
        const row = yield* putTaskEnd("wait-out", "next_run");
        yield* hold;
        expect(yield* untold([])).toEqual([]);
        yield* resume;
        expect(idsOf(yield* untold([]))).toEqual([row]);
      }),
  );

  it.effect("a waiting row survives the agent closing and opening again", () =>
    Effect.gen(function* () {
      const { env, putTaskEnd, untold } = yield* target;
      const row = yield* putTaskEnd("persist", "next_run");
      yield* env.reopen;
      expect(idsOf(yield* untold([]))).toEqual([row]);
    }),
  );

  it.effect(
    "a waiting row that wakes is reported until the model answers it, and not while notifications are held",
    () =>
      Effect.gen(function* () {
        const { env, to, notifications, hold, resume, putTaskEnd, untold } = yield* target;
        const store = yield* notifications;
        const wakes = env.use(store.wakes(to.id));
        // A row that waits for a run that starts anyway wakes nothing.
        yield* putTaskEnd("later", "next_run");
        expect(yield* wakes).toBe(false);
        const waking = yield* putTaskEnd("waking", "wake");
        expect(yield* wakes).toBe(true);
        yield* hold;
        expect(yield* wakes).toBe(false);
        yield* resume;
        expect(yield* wakes).toBe(true);
        // Being given the row changes nothing.
        yield* untold([]);
        expect(yield* wakes).toBe(true);
        yield* env.use(store.heard(to.id, "run-a", HashSet.make(waking)));
        expect(yield* wakes).toBe(false);
      }),
  );

  it.effect("a message another conversation left with an older version wakes nothing", () =>
    Effect.gen(function* () {
      const { env, to, notifications, idOf, untold } = yield* target;
      yield* sqlRun(
        `INSERT INTO orchestrator_notifications (id, session_id, sender, delivery, payload, state,
          created_at)
        VALUES (?, ?, 'conversation', 'wake', '{}', 'waiting', '2026-11-01T00:00:00.000Z')`,
        idOf("dispatch"),
        to.id,
      );
      // No run tells it any more, so a run started for it would start another for ever.
      expect(yield* env.use((yield* notifications).wakes(to.id))).toBe(false);
      expect(yield* untold([])).toEqual([]);
    }),
  );

  it.effect("taskStatusWrites stores a change once and redacts a deleted task's words", () =>
    Effect.gen(function* () {
      const { env, to, notifications, putTaskEnd, redact, untold } = yield* target;
      const once = yield* putTaskEnd("once", "wake");
      yield* putTaskEnd("once", "wake", "Done again");
      const other = yield* putTaskEnd("other", "wake", "Other");
      const payloads = Effect.map(untold([]), (rows) =>
        Object.fromEntries(rows.map((row) => [row.id, row.payload])),
      );
      expect(yield* payloads).toEqual({
        [once]: taskEnd("once"),
        [other]: taskEnd("other", "Other"),
      });
      yield* redact("once");
      expect(yield* payloads).toEqual({
        [once]: { ...taskEnd("once", "Deleted task lifecycle notification"), detail: {} },
        [other]: taskEnd("other", "Other"),
      });
      // A row that was delivered stays delivered when its sender puts it again.
      yield* env.use((yield* notifications).heard(to.id, "run-a", HashSet.make(once)));
      yield* putTaskEnd("once", "wake");
      expect(yield* stateOf(once)).toEqual({ state: "delivered", delivered_run_id: "run-a" });
    }),
  );

  it.effect("boardCallWrites keeps one waiting call for a Goal", () =>
    Effect.gen(function* () {
      const { env, to, notifications, idOf, replaceBoardCall, untold } = yield* target;
      const store = yield* notifications;
      const call = (
        name: string,
        goalInstanceId: string,
        reasons: ReadonlyArray<"expected_results_open" | "replan_requested" | "file_overlap">,
      ) =>
        replaceBoardCall({
          id: idOf(name),
          sessionId: to.id,
          call: { _tag: "BoardCall", goalInstanceId, reasons },
        });
      const waiting = (goalInstanceId: string) =>
        env.use(store.boardCallsFor(to.id, goalInstanceId));

      yield* call("c-1", "g-1", ["expected_results_open"]);
      expect(yield* waiting("g-1")).toEqual([
        {
          id: idOf("c-1"),
          payload: { _tag: "BoardCall", goalInstanceId: "g-1", reasons: ["expected_results_open"] },
          createdAt: expect.any(String),
        },
      ]);
      // The task reader is not given the board's call.
      expect(yield* untold([])).toEqual([]);

      // A call the model answered stays; the new one waits beside it.
      yield* env.use(store.heard(to.id, "run-1", HashSet.make(idOf("c-1"))));
      yield* call("c-2", "g-1", ["replan_requested"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-2")]);
      expect(yield* stateOf(idOf("c-1"))).toEqual({
        state: "delivered",
        delivered_run_id: "run-1",
      });

      // A call that still waits is replaced.
      yield* call("c-3", "g-1", ["file_overlap"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-3")]);
      expect(yield* stateOf(idOf("c-2"))).toBeUndefined();

      // With no reasons no call waits for the Goal; another Goal's call stays.
      yield* call("c-4", "g-2", ["expected_results_open"]);
      yield* call("c-5", "g-1", []);
      expect(yield* waiting("g-1")).toEqual([]);
      expect(idsOf(yield* waiting("g-2"))).toEqual([idOf("c-4")]);
      expect(yield* stateOf(idOf("c-5"))).toBeUndefined();

      // A call that cannot be read stops only its own Goal.
      yield* sqlRun(
        `UPDATE orchestrator_notifications SET payload = json_set(payload, '$.reasons', 'unknown')
         WHERE id = ?`,
        idOf("c-4"),
      );
      yield* call("c-6", "g-1", ["expected_results_open"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-6")]);
      yield* Effect.flip(waiting("g-2"));
    }),
  );

  it.effect("wakes does not count the board's call", () =>
    Effect.gen(function* () {
      const { env, to, notifications, idOf, putTaskEnd, replaceBoardCall } = yield* target;
      const wakes = env.use((yield* notifications).wakes(to.id));
      yield* replaceBoardCall({
        id: idOf("call"),
        sessionId: to.id,
        call: { _tag: "BoardCall", goalInstanceId: "g-1", reasons: ["expected_results_open"] },
      });
      expect(yield* wakes).toBe(false);
      yield* putTaskEnd("waking", "wake");
      expect(yield* wakes).toBe(true);
    }),
  );

  it.effect("wakesSince counts only waking rows stored after the given time", () =>
    Effect.gen(function* () {
      const { env, to, notifications, hold, putTaskEnd, untold } = yield* target;
      const store = yield* notifications;
      yield* putTaskEnd("waking", "wake");
      const createdAt = (yield* untold([])).map((row) => row.createdAt).join();
      const wakesSince = (since: string) => env.use(store.wakesSince(to.id, since));
      expect(yield* wakesSince(createdAt)).toBe(false);
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(true);
      yield* hold;
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(false);
    }),
  );

  it.effect("sessionsWithBoardCalls lists the conversations a board's call waits in", () =>
    Effect.gen(function* () {
      const answered = yield* target;
      const waiting = yield* target;
      const store = yield* answered.notifications;
      yield* Effect.forEach(
        [answered, waiting],
        ({ to, idOf, replaceBoardCall }) =>
          replaceBoardCall({
            id: idOf("call"),
            sessionId: to.id,
            call: {
              _tag: "BoardCall",
              goalInstanceId: `${to.id}:goal`,
              reasons: ["expected_results_open"],
            },
          }),
        { discard: true, concurrency: 1 },
      );
      yield* answered.env.use(
        store.heard(answered.to.id, "run-1", HashSet.make(answered.idOf("call"))),
      );
      // The tests of this block share the table: only this test's two conversations are looked at.
      expect(
        (yield* answered.env.use(store.sessionsWithBoardCalls)).filter(
          (sessionId) => sessionId === answered.to.id || sessionId === waiting.to.id,
        ),
      ).toEqual([waiting.to.id]);
    }),
  );
});
