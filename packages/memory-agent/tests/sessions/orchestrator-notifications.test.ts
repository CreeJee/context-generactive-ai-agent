import { Effect, HashSet } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { OrchestratorNotifications, Sessions, type MessageDelivery } from "memory-agent";
import {
  boardCallWrites,
  taskStatusWrites,
} from "../../src/sessions/orchestrator-notifications.ts";
import { WorkTraceStore } from "../../src/work-trace/store.ts";
import { sqlGet } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/**
 * A new conversation of the test project and what puts one message of another conversation, or
 * the end of one background task, in its notifications. Tests in a block share the agent, so
 * every test takes its own target.
 */
const target = Effect.gen(function* () {
  const env = yield* TestEnv;
  const { project, session } = env;
  const to = yield* env.use(Effect.flatMap(Sessions, (sessions) => sessions.create(project.id)));
  const put = (body: string) =>
    env.use(
      Effect.flatMap(OrchestratorNotifications, (notifications) =>
        notifications.put({
          sessionId: to.id,
          sender: "conversation",
          delivery: "next_run",
          payload: { projectId: project.id, fromSessionId: session.id, fromRunId: "run-1", body },
        }),
      ),
    );
  const putTask = (taskId: string, delivery: MessageDelivery) =>
    env.use(
      Effect.flatMap(OrchestratorNotifications, (notifications) =>
        notifications.put({
          sessionId: to.id,
          sender: "task",
          delivery,
          payload: {
            _tag: "BackgroundEnd",
            taskId,
            parentRunId: "run-1",
            kind: "shell",
            title: "ls",
            status: "completed",
          },
        }),
      ),
    );
  return { env, to, put, putTask };
});

const stateOf = (id: string) =>
  sqlGet("SELECT state, delivered_run_id FROM orchestrator_notifications WHERE id = ?", id);

testAgent()(function (it) {
  it.effect("notifications put for a conversation wait there, oldest first", () =>
    Effect.gen(function* () {
      const { env, to, put } = yield* target;
      const first = yield* put("one");
      const second = yield* put("two");
      expect(first).toEqual({
        id: expect.any(String),
        sessionId: to.id,
        sender: "conversation",
        delivery: "next_run",
        payload: {
          projectId: env.project.id,
          fromSessionId: env.session.id,
          fromRunId: "run-1",
          body: "one",
        },
        state: "waiting",
        deliveredRunId: null,
        createdAt: expect.any(String),
        deliveredAt: null,
      });
      expect(
        yield* env.use(
          Effect.flatMap(OrchestratorNotifications, (notifications) =>
            notifications.pending(to.id),
          ),
        ),
      ).toEqual([first, second]);
    }),
  );

  it.effect("untold gives the waiting rows the conversation does not tell", () =>
    Effect.gen(function* () {
      const { env, to, put } = yield* target;
      const first = yield* put("one");
      const second = yield* put("two");
      const notifications = yield* env.use(OrchestratorNotifications);
      const untold = (told: HashSet.HashSet<string>) =>
        env.use(notifications.untold(to.id, "conversation", told));
      expect(yield* untold(HashSet.empty())).toEqual([first, second]);
      expect(yield* untold(HashSet.make(first.id))).toEqual([second]);
      // Being given the rows writes nothing: they are given again.
      expect(yield* untold(HashSet.empty())).toEqual([first, second]);
    }),
  );

  it.effect("heard marks the rows the model answered delivered by that run", () =>
    Effect.gen(function* () {
      const { env, to, put } = yield* target;
      const done = yield* put("done");
      const other = yield* put("other");
      const notifications = yield* env.use(OrchestratorNotifications);
      const heard = (delivered: HashSet.HashSet<string>) =>
        env.use(notifications.heard(to.id, "run-a", delivered));
      expect(yield* heard(HashSet.make(done.id))).toEqual([done.id]);
      expect(yield* env.use(notifications.pending(to.id))).toEqual([other]);
      expect(yield* stateOf(done.id)).toEqual({ state: "delivered", delivered_run_id: "run-a" });
      // A row already delivered stays as it is, and no ids mark nothing.
      expect(yield* heard(HashSet.make(done.id))).toEqual([]);
      expect(yield* heard(HashSet.empty())).toEqual([]);
    }),
  );

  it.effect("a conversation whose notifications are on hold is given nothing", () =>
    Effect.gen(function* () {
      const { env, to, put } = yield* target;
      const row = yield* put("wait out");
      const notifications = yield* env.use(OrchestratorNotifications);
      yield* env.use(
        Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(to.id)),
      );
      expect(yield* env.use(notifications.untold(to.id, "conversation", HashSet.empty()))).toEqual(
        [],
      );
      expect(yield* env.use(notifications.pending(to.id))).toEqual([row]);
    }),
  );

  it.effect("a waiting row survives the agent closing and opening again", () =>
    Effect.gen(function* () {
      const { env, to, put } = yield* target;
      const row = yield* put("persist");
      yield* env.reopen;
      expect(
        yield* env.use(
          Effect.flatMap(OrchestratorNotifications, (notifications) =>
            notifications.pending(to.id),
          ),
        ),
      ).toEqual([row]);
    }),
  );

  it.effect("untold gives only the named sender's rows", () =>
    Effect.gen(function* () {
      const { env, to, put, putTask } = yield* target;
      const message = yield* put("one");
      const end = yield* putTask("task-a", "next_run");
      const notifications = yield* env.use(OrchestratorNotifications);
      expect(yield* env.use(notifications.untold(to.id, "task", HashSet.empty()))).toEqual([end]);
      expect(yield* env.use(notifications.untold(to.id, "conversation", HashSet.empty()))).toEqual([
        message,
      ]);
    }),
  );

  it.effect(
    "a waiting row that wakes is reported until the model answers it, and not while notifications are held",
    () =>
      Effect.gen(function* () {
        const { env, to, putTask } = yield* target;
        const notifications = yield* env.use(OrchestratorNotifications);
        const wakes = env.use(notifications.wakes(to.id));
        // A row that waits for a run that starts anyway wakes nothing.
        yield* putTask("task-later", "next_run");
        expect(yield* wakes).toBe(false);
        const waking = yield* putTask("task-waking", "wake");
        expect(yield* wakes).toBe(true);
        yield* env.use(
          Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(to.id)),
        );
        expect(yield* wakes).toBe(false);
        yield* env.use(
          Effect.flatMap(WorkTraceStore, (trace) => trace.resumeParentNotifications(to.id)),
        );
        expect(yield* wakes).toBe(true);
        // Being given the row changes nothing.
        yield* env.use(notifications.untold(to.id, "task", HashSet.empty()));
        expect(yield* wakes).toBe(true);
        yield* env.use(notifications.heard(to.id, "run-a", HashSet.make(waking.id)));
        expect(yield* wakes).toBe(false);
      }),
  );

  it.effect("a row put once under an id is stored once", () =>
    Effect.gen(function* () {
      const { env, to } = yield* target;
      const notifications = yield* env.use(OrchestratorNotifications);
      const putOnce = (title: string) =>
        env.use(
          notifications.putOnce({
            id: "task-1",
            sessionId: to.id,
            sender: "task",
            delivery: "wake",
            payload: {
              _tag: "BackgroundEnd",
              taskId: "task-1",
              parentRunId: "run-1",
              kind: "shell",
              title,
              status: "completed",
            },
          }),
        );
      yield* putOnce("ls");
      yield* putOnce("pwd");
      const rows = yield* env.use(notifications.pending(to.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: "task-1", payload: { title: "ls" } });
      // A row that was delivered stays delivered when its sender puts it again.
      yield* env.use(notifications.deliver(to.id, "run-a", ["task-1"]));
      yield* putOnce("ls");
      expect(yield* stateOf("task-1")).toEqual({ state: "delivered", delivered_run_id: "run-a" });
    }),
  );

  it.effect("keeps a task's status change and gives it to the task sender's reader", () =>
    Effect.gen(function* () {
      const { env, to } = yield* target;
      const notifications = yield* env.use(OrchestratorNotifications);
      const payload = {
        _tag: "TaskStatus",
        taskId: "t-1",
        parentRunId: "run-1",
        kind: "completed",
        summary: "Done",
        detail: { attemptId: "a-1" },
      } as const;
      yield* env.use(
        notifications.putOnce({
          id: "status-kept",
          sessionId: to.id,
          sender: "task",
          delivery: "wake",
          payload,
        }),
      );
      expect(
        (yield* env.use(notifications.untold(to.id, "task", HashSet.empty()))).map(
          (entry) => entry.payload,
        ),
      ).toEqual([payload]);
    }),
  );

  it.effect("taskStatusWrites stores a change once and redacts a deleted task's words", () =>
    Effect.gen(function* () {
      const { env, to, putTask } = yield* target;
      const writes = taskStatusWrites(yield* env.use(SqlClient.SqlClient));
      const change = (id: string, taskId: string, summary: string) =>
        ({
          id,
          sessionId: to.id,
          delivery: "wake",
          payload: {
            _tag: "TaskStatus",
            taskId,
            parentRunId: "run-1",
            kind: "completed",
            summary,
            detail: { attemptId: "a-1" },
          },
        }) as const;
      const first = change("status-once", "t-1", "Done");
      const other = change("status-other", "t-2", "Other");
      yield* writes.putOnce(first);
      yield* writes.putOnce(change("status-once", "t-1", "Done again"));
      yield* writes.putOnce(other);
      // A background end of the same task id is not a status change: its words stay.
      const end = yield* putTask("t-1", "next_run");
      const notifications = yield* env.use(OrchestratorNotifications);
      const payloads = Effect.map(env.use(notifications.pending(to.id)), (rows) =>
        Object.fromEntries(rows.map((row) => [row.id, row.payload])),
      );
      expect(yield* payloads).toEqual({
        "status-once": first.payload,
        "status-other": other.payload,
        [end.id]: end.payload,
      });
      yield* writes.redact("t-1");
      expect(yield* payloads).toEqual({
        "status-once": {
          ...first.payload,
          summary: "Deleted task lifecycle notification",
          detail: {},
        },
        "status-other": other.payload,
        [end.id]: end.payload,
      });
    }),
  );

  it.effect("boardCallWrites keeps one waiting call for a Goal", () =>
    Effect.gen(function* () {
      const { env, to } = yield* target;
      const writes = boardCallWrites(yield* env.use(SqlClient.SqlClient));
      const notifications = yield* env.use(OrchestratorNotifications);
      const call = (
        id: string,
        goalInstanceId: string,
        reasons: ReadonlyArray<"outcomes_open" | "replan_requested" | "file_overlap">,
      ) =>
        writes.replace({
          id,
          sessionId: to.id,
          call: { _tag: "BoardCall", goalInstanceId, reasons },
        });
      const waiting = Effect.map(
        env.use(notifications.untold(to.id, "board", HashSet.empty())),
        (entries) => entries.map((entry) => entry.id),
      );

      yield* call("c-1", "g-1", ["outcomes_open"]);
      expect(
        (yield* env.use(notifications.untold(to.id, "board", HashSet.empty()))).map(
          (entry) => entry.payload,
        ),
      ).toEqual([{ _tag: "BoardCall", goalInstanceId: "g-1", reasons: ["outcomes_open"] }]);

      // A call the model answered stays; the new one waits beside it.
      yield* env.use(notifications.deliver(to.id, "run-1", ["c-1"]));
      yield* call("c-2", "g-1", ["replan_requested"]);
      expect(yield* waiting).toEqual(["c-2"]);
      expect(yield* stateOf("c-1")).toEqual({ state: "delivered", delivered_run_id: "run-1" });

      // A call that still waits is replaced.
      yield* call("c-3", "g-1", ["file_overlap"]);
      expect(yield* waiting).toEqual(["c-3"]);
      expect(yield* stateOf("c-2")).toBeUndefined();

      // With no reasons no call waits for the Goal; another Goal's call stays.
      yield* call("c-4", "g-2", ["outcomes_open"]);
      yield* call("c-5", "g-1", []);
      expect(yield* waiting).toEqual(["c-4"]);
      expect(yield* stateOf("c-5")).toBeUndefined();
    }),
  );

  it.effect("wakes does not count the board's call", () =>
    Effect.gen(function* () {
      const { env, to, putTask } = yield* target;
      const writes = boardCallWrites(yield* env.use(SqlClient.SqlClient));
      const notifications = yield* env.use(OrchestratorNotifications);
      yield* writes.replace({
        id: "call-not-waking",
        sessionId: to.id,
        call: { _tag: "BoardCall", goalInstanceId: "g-1", reasons: ["outcomes_open"] },
      });
      expect(yield* env.use(notifications.wakes(to.id))).toBe(false);
      yield* putTask("task-waking", "wake");
      expect(yield* env.use(notifications.wakes(to.id))).toBe(true);
    }),
  );

  it.effect("wakesSince counts only waking rows stored after the given time", () =>
    Effect.gen(function* () {
      const { env, to, putTask } = yield* target;
      const notifications = yield* env.use(OrchestratorNotifications);
      const { createdAt } = yield* putTask("task-waking", "wake");
      const wakesSince = (since: string) => env.use(notifications.wakesSince(to.id, since));
      expect(yield* wakesSince(createdAt)).toBe(false);
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(true);
      yield* env.use(
        Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(to.id)),
      );
      expect(yield* wakesSince(createdAt)).toBe(false);
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(false);
    }),
  );

  it.effect("waitingSessions lists the conversations a sender's rows wait in", () =>
    Effect.gen(function* () {
      const { env, to: answered } = yield* target;
      const { to: waiting } = yield* target;
      const writes = boardCallWrites(yield* env.use(SqlClient.SqlClient));
      const notifications = yield* env.use(OrchestratorNotifications);
      yield* writes.replace({
        id: "call-answered",
        sessionId: answered.id,
        call: { _tag: "BoardCall", goalInstanceId: "g-1", reasons: ["outcomes_open"] },
      });
      yield* writes.replace({
        id: "call-waiting",
        sessionId: waiting.id,
        call: { _tag: "BoardCall", goalInstanceId: "g-2", reasons: ["outcomes_open"] },
      });
      yield* env.use(notifications.deliver(answered.id, "run-1", ["call-answered"]));
      // The tests of this block share the table: only this test's two conversations are looked at.
      expect(
        (yield* env.use(notifications.waitingSessions("board", "wake"))).filter(
          (sessionId) => sessionId === answered.id || sessionId === waiting.id,
        ),
      ).toEqual([waiting.id]);
    }),
  );
});
