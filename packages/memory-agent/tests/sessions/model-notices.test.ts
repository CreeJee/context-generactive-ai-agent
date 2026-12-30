import { Effect, HashSet } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vite-plus/test";
import { EngineMessagesToModel, Sessions } from "memory-agent";
import type { NoticeDelivery } from "../../src/agent/notice-delivery.ts";
import { plannerRequestWrites, delegationStatusWrites } from "../../src/sessions/model-notices.ts";
import type { DelegationStatusChange } from "../../src/agent-delegations/status.ts";
import { AgentDelegations } from "../../src/agent-delegations/store.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";

/** The status change that tells the end of the task `delegationId`. */
const delegationEnd = (delegationId: string, summary = "Done"): DelegationStatusChange => ({
  _tag: "DelegationStatus",
  delegationId,
  parentRunId: "run-1",
  kind: "completed",
  summary,
  detail: { attemptId: "a-1" },
});

/**
 * A new conversation of the test project, its notices and the writes that put one there.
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
  const putDelegationEnd = (name: string, delivery: NoticeDelivery, summary?: string) =>
    Effect.as(
      delegationStatusWrites(sql).putOnce({
        id: idOf(name),
        sessionId: to.id,
        delivery,
        payload: delegationEnd(name, summary),
      }),
      idOf(name),
    );
  const notices = env.use(EngineMessagesToModel);
  return {
    env,
    to,
    notices,
    idOf,
    putDelegationEnd,
    redact: delegationStatusWrites(sql).redact,
    replacePlannerRequest: plannerRequestWrites(sql).replace,
    /** The agent delegation rows that wait and that messages telling `told` do not tell. */
    untold: (told: ReadonlyArray<string>) =>
      env.use(
        Effect.flatMap(notices, (store) =>
          store.untoldDelegationNotices(to.id, HashSet.fromIterable(told)),
        ),
      ),
    hold: env.use(Effect.flatMap(AgentDelegations, (trace) => trace.suspendParentNotices(to.id))),
    resume: env.use(Effect.flatMap(AgentDelegations, (trace) => trace.resumeParentNotices(to.id))),
  };
});

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);

const stateOf = (id: string) =>
  sqlGet("SELECT state, delivered_run_id FROM model_notices WHERE id = ?", id);

testAgent()(function (it) {
  it.effect(
    "an agent delegation's rows wait, oldest first, until the conversation tells them",
    () =>
      Effect.gen(function* () {
        const { putDelegationEnd, untold } = yield* target;
        const first = yield* putDelegationEnd("one", "next_run");
        const second = yield* putDelegationEnd("two", "next_run");
        expect(yield* untold([])).toEqual([
          { id: first, payload: delegationEnd("one"), createdAt: expect.any(String) },
          { id: second, payload: delegationEnd("two"), createdAt: expect.any(String) },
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
        `INSERT INTO model_notices (id, session_id, sender, delivery, payload, state,
          created_at)
        VALUES (?, ?, 'delegation', 'wake', ?, 'waiting', '2026-11-01T00:00:00.000Z')`,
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
      const { env, to, notices, putDelegationEnd, untold } = yield* target;
      const done = yield* putDelegationEnd("done", "next_run");
      const other = yield* putDelegationEnd("other", "next_run");
      const { heard } = yield* notices;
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

  it.effect("a conversation whose notices are on hold is given nothing until they resume", () =>
    Effect.gen(function* () {
      const { hold, resume, putDelegationEnd, untold } = yield* target;
      const row = yield* putDelegationEnd("wait-out", "next_run");
      yield* hold;
      expect(yield* untold([])).toEqual([]);
      yield* resume;
      expect(idsOf(yield* untold([]))).toEqual([row]);
    }),
  );

  it.effect("a waiting row survives the agent closing and opening again", () =>
    Effect.gen(function* () {
      const { env, putDelegationEnd, untold } = yield* target;
      const row = yield* putDelegationEnd("persist", "next_run");
      yield* env.reopen;
      expect(idsOf(yield* untold([]))).toEqual([row]);
    }),
  );

  it.effect(
    "a waiting row that wakes is reported until the model answers it, and not while notices are suspended",
    () =>
      Effect.gen(function* () {
        const { env, to, notices, hold, resume, putDelegationEnd, untold } = yield* target;
        const store = yield* notices;
        const wakes = env.use(store.wakes(to.id));
        // A row that waits for a run that starts anyway wakes nothing.
        yield* putDelegationEnd("later", "next_run");
        expect(yield* wakes).toBe(false);
        const waking = yield* putDelegationEnd("waking", "wake");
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
      const { env, to, notices, idOf, untold } = yield* target;
      yield* sqlRun(
        `INSERT INTO model_notices (id, session_id, sender, delivery, payload, state,
          created_at)
        VALUES (?, ?, 'conversation', 'wake', '{}', 'waiting', '2026-11-01T00:00:00.000Z')`,
        idOf("dispatch"),
        to.id,
      );
      // No run tells it any more, so a run started for it would start another for ever.
      expect(yield* env.use((yield* notices).wakes(to.id))).toBe(false);
      expect(yield* untold([])).toEqual([]);
    }),
  );

  it.effect(
    "delegationStatusWrites stores a change once and redacts a deleted agent delegation's words",
    () =>
      Effect.gen(function* () {
        const { env, to, notices, putDelegationEnd, redact, untold } = yield* target;
        const once = yield* putDelegationEnd("once", "wake");
        yield* putDelegationEnd("once", "wake", "Done again");
        const other = yield* putDelegationEnd("other", "wake", "Other");
        const payloads = Effect.map(untold([]), (rows) =>
          Object.fromEntries(rows.map((row) => [row.id, row.payload])),
        );
        expect(yield* payloads).toEqual({
          [once]: delegationEnd("once"),
          [other]: delegationEnd("other", "Other"),
        });
        yield* redact("once");
        expect(yield* payloads).toEqual({
          [once]: { ...delegationEnd("once", "Deleted agent delegation notice"), detail: {} },
          [other]: delegationEnd("other", "Other"),
        });
        // A row that was delivered stays delivered when its sender puts it again.
        yield* env.use((yield* notices).heard(to.id, "run-a", HashSet.make(once)));
        yield* putDelegationEnd("once", "wake");
        expect(yield* stateOf(once)).toEqual({ state: "delivered", delivered_run_id: "run-a" });
      }),
  );

  it.effect("plannerRequestWrites keeps one waiting request for a Goal", () =>
    Effect.gen(function* () {
      const { env, to, notices, idOf, replacePlannerRequest, untold } = yield* target;
      const store = yield* notices;
      const request = (
        name: string,
        goalInstanceId: string,
        reasons: ReadonlyArray<"expected_results_open" | "replan_requested" | "file_overlap">,
      ) =>
        replacePlannerRequest({
          id: idOf(name),
          sessionId: to.id,
          request: { _tag: "PlannerRequest", goalInstanceId, reasons },
        });
      const waiting = (goalInstanceId: string) =>
        env.use(store.plannerRequestsFor(to.id, goalInstanceId));

      yield* request("c-1", "g-1", ["expected_results_open"]);
      expect(yield* waiting("g-1")).toEqual([
        {
          id: idOf("c-1"),
          payload: {
            _tag: "PlannerRequest",
            goalInstanceId: "g-1",
            reasons: ["expected_results_open"],
          },
          createdAt: expect.any(String),
        },
      ]);
      // The delegation reader is not given the board's request.
      expect(yield* untold([])).toEqual([]);

      // A request the model answered stays; the new one waits beside it.
      yield* env.use(store.heard(to.id, "run-1", HashSet.make(idOf("c-1"))));
      yield* request("c-2", "g-1", ["replan_requested"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-2")]);
      expect(yield* stateOf(idOf("c-1"))).toEqual({
        state: "delivered",
        delivered_run_id: "run-1",
      });

      // A request that still waits is replaced.
      yield* request("c-3", "g-1", ["file_overlap"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-3")]);
      expect(yield* stateOf(idOf("c-2"))).toBeUndefined();

      // With no reasons no call waits for the Goal; another Goal's call stays.
      yield* request("c-4", "g-2", ["expected_results_open"]);
      yield* request("c-5", "g-1", []);
      expect(yield* waiting("g-1")).toEqual([]);
      expect(idsOf(yield* waiting("g-2"))).toEqual([idOf("c-4")]);
      expect(yield* stateOf(idOf("c-5"))).toBeUndefined();

      // A call that cannot be read stops only its own Goal.
      yield* sqlRun(
        `UPDATE model_notices SET payload = json_set(payload, '$.reasons', 'unknown')
         WHERE id = ?`,
        idOf("c-4"),
      );
      yield* request("c-6", "g-1", ["expected_results_open"]);
      expect(idsOf(yield* waiting("g-1"))).toEqual([idOf("c-6")]);
      yield* Effect.flip(waiting("g-2"));
    }),
  );

  it.effect("wakes does not count the board's planner request", () =>
    Effect.gen(function* () {
      const { env, to, notices, idOf, putDelegationEnd, replacePlannerRequest } = yield* target;
      const wakes = env.use((yield* notices).wakes(to.id));
      yield* replacePlannerRequest({
        id: idOf("call"),
        sessionId: to.id,
        request: {
          _tag: "PlannerRequest",
          goalInstanceId: "g-1",
          reasons: ["expected_results_open"],
        },
      });
      expect(yield* wakes).toBe(false);
      yield* putDelegationEnd("waking", "wake");
      expect(yield* wakes).toBe(true);
    }),
  );

  it.effect("wakesSince counts only waking rows stored after the given time", () =>
    Effect.gen(function* () {
      const { env, to, notices, hold, putDelegationEnd, untold } = yield* target;
      const store = yield* notices;
      yield* putDelegationEnd("waking", "wake");
      const createdAt = (yield* untold([])).map((row) => row.createdAt).join();
      const wakesSince = (since: string) => env.use(store.wakesSince(to.id, since));
      expect(yield* wakesSince(createdAt)).toBe(false);
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(true);
      yield* hold;
      expect(yield* wakesSince("2000-01-01T00:00:00.000Z")).toBe(false);
    }),
  );

  it.effect(
    "sessionsWithPlannerRequests lists the conversations a board's planner request waits in",
    () =>
      Effect.gen(function* () {
        const answered = yield* target;
        const waiting = yield* target;
        const store = yield* answered.notices;
        yield* Effect.forEach(
          [answered, waiting],
          ({ to, idOf, replacePlannerRequest }) =>
            replacePlannerRequest({
              id: idOf("call"),
              sessionId: to.id,
              request: {
                _tag: "PlannerRequest",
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
          (yield* answered.env.use(store.sessionsWithPlannerRequests)).filter(
            (sessionId) => sessionId === answered.to.id || sessionId === waiting.to.id,
          ),
        ).toEqual([waiting.to.id]);
      }),
  );
});
