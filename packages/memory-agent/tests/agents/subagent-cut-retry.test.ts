import { Effect, HashMap, MutableHashMap, Option, Schema } from "effect";
import { AiError } from "effect/ai";
import type { ScriptedInvocation, ScriptedResponse } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { messageText } from "../../src/agent/compaction.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll, sqlGet, sqlRun, sqlTransaction } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { waitUntil } from "../support/wait-until.ts";
import {
  current,
  delegate,
  freshProject,
  heldDefaultResponse,
  send,
  delegatedWorkEnded,
  until,
} from "./agent-env.ts";

const outage: ScriptedResponse = {
  failWith: AiError.InternalProviderError.make({ description: "503" }),
};
const loginLost: ScriptedResponse = {
  failWith: AiError.AuthenticationError.make({ kind: "ExpiredKey" }),
};
const weather: ScriptedResponse = {
  toolCalls: [{ id: "call-weather", name: "get_weather", arguments: '{"city":"Seoul"}' }],
};
const answered: ScriptedResponse = { text: "child answered" };

/** What a child's model does at each request of its thread, by the task it was given. */
const scripts = HashMap.fromIterable<string, ReadonlyArray<ScriptedResponse>>(
  Object.entries({
    "child outage": [outage, answered],
    "child outage then progress": [outage, weather, outage, answered],
    "child outage twice": [outage, outage, answered],
    "child login lost": [loginLost, answered],
  }),
);

const asked = MutableHashMap.empty<string, number>();
const firstUserText = (invocation: ScriptedInvocation) =>
  Option.fromNullishOr(invocation.history.find((message) => message.role === "user")).pipe(
    Option.map(messageText),
    Option.getOrElse(() => ""),
  );
/** A child given a scripted task follows its script; every other request is the default model. */
const responder = (invocation: ScriptedInvocation) =>
  Option.match(HashMap.get(scripts, firstUserText(invocation)), {
    onNone: () => heldDefaultResponse(invocation),
    onSome: (script) => {
      const thread = invocation.run.threadId;
      const index = Option.getOrElse(MutableHashMap.get(asked, thread), () => 0);
      MutableHashMap.set(asked, thread, index + 1);
      return Effect.succeed(script[Math.min(index, script.length - 1)] ?? answered);
    },
  });

const AttemptRow = Schema.Struct({
  status: Schema.String,
  failure: Schema.NullOr(Schema.String),
  continues_cut: Schema.NullOr(Schema.Finite),
  saved_steps: Schema.NullOr(Schema.Finite),
});
/** The attempts of the session's tasks, oldest first, with their runs' marks. */
const attemptsOf = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT a.status, a.failure, r.continues_cut, r.saved_steps
       FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
       LEFT JOIN chat_runs r ON r.run_id = a.chat_run_id
       WHERE t.origin_session_id = ? ORDER BY a.created_at, a.attempt_number`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(Schema.Array(AttemptRow)),
  );

const NotificationRow = Schema.Struct({ kind: Schema.String });
/** What the session's parent was told of its tasks, oldest first. */
const toldOf = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT json_extract(payload, '$.kind') AS kind FROM orchestrator_notifications
       WHERE session_id = ? AND sender = 'task' ORDER BY rowid`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(Schema.Array(NotificationRow)),
  );

const providerFailed =
  '{"reason":{"type":"ProviderUnavailable","code":"provider_failed"},"stage":"model"}';

const parentSession = Effect.gen(function* () {
  yield* current(selectTestModel());
  return (yield* freshProject("full")).sessionId;
});

testAgent({ testProvider: { responder } })("subagent cut from outside", (it) => {
  it.effect(
    "a child a provider failure cut off runs again in a new attempt, and the parent is not told",
    () =>
      Effect.gen(function* () {
        const sessionId = yield* parentSession;
        yield* delegate(sessionId, 'call run_subagent {"task":"child outage"}');
        expect(yield* attemptsOf(sessionId)).toEqual([
          { status: "failed", failure: providerFailed, continues_cut: 0, saved_steps: 0 },
          { status: "completed", failure: null, continues_cut: 1, saved_steps: 1 },
        ]);
        expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).not.toContain("failed");
      }),
  );

  it.effect(
    "a retry that saved a step and was cut again runs again",
    () =>
      Effect.gen(function* () {
        const sessionId = yield* parentSession;
        yield* send(sessionId, 'call run_subagent {"task":"child outage then progress"}');
        // Two waits come before the attempt that answers.
        yield* waitUntil(
          Effect.map(attemptsOf(sessionId), (attempts) => attempts.length === 3),
          "the third attempt",
          15_000,
        );
        yield* delegatedWorkEnded(sessionId);
        expect(yield* attemptsOf(sessionId)).toMatchObject([
          { status: "failed", failure: providerFailed, continues_cut: 0, saved_steps: 0 },
          { status: "failed", failure: providerFailed, continues_cut: 1, saved_steps: 1 },
          { status: "completed", continues_cut: 1 },
        ]);
        expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).not.toContain("failed");
      }),
    20_000,
  );

  it.effect("a retry that saved no step and was cut again tells the parent it failed", () =>
    Effect.gen(function* () {
      const sessionId = yield* parentSession;
      yield* delegate(sessionId, 'call run_subagent {"task":"child outage twice"}');
      expect(yield* attemptsOf(sessionId)).toEqual([
        { status: "failed", failure: providerFailed, continues_cut: 0, saved_steps: 0 },
        { status: "failed", failure: providerFailed, continues_cut: 1, saved_steps: 0 },
      ]);
      expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).toContain("failed");
    }),
  );

  it.effect("a failure the user has to fix is not run again", () =>
    Effect.gen(function* () {
      const sessionId = yield* parentSession;
      yield* delegate(sessionId, 'call run_subagent {"task":"child login lost"}');
      expect(yield* attemptsOf(sessionId)).toEqual([
        {
          status: "failed",
          failure: '{"reason":{"type":"ModelRunError"},"stage":"model"}',
          continues_cut: 0,
          saved_steps: 0,
        },
      ]);
      expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).toContain("failed");
    }),
  );
});

const LatestAttempt = Schema.Struct({
  task_id: Schema.String,
  attempt_id: Schema.String,
  chat_run_id: Schema.String,
});

/**
 * A finished child task whose latest attempt the test makes look live, as a crash leaves it, with
 * its run marked as the server's own retry that saved `savedSteps` steps.
 */
const cutRetry = Effect.fnUntraced(function* (sessionId: string, savedSteps: number) {
  yield* delegate(sessionId, 'call run_subagent {"task":"restart facts"}');
  const ids = yield* Effect.flatMap(
    sqlGet(
      `SELECT t.id AS task_id, a.id AS attempt_id, a.chat_run_id
       FROM work_tasks t JOIN agent_run_attempts a ON a.task_id = t.id
       WHERE t.origin_session_id = ? ORDER BY a.created_at DESC LIMIT 1`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(LatestAttempt),
  );
  yield* sqlTransaction(
    Effect.gen(function* () {
      yield* sqlRun("UPDATE subagents SET status = 'running' WHERE session_id = ?", sessionId);
      yield* sqlRun(
        "UPDATE agent_run_attempts SET status = 'running', finished_at = NULL WHERE id = ?",
        ids.attempt_id,
      );
      yield* sqlRun(
        "UPDATE work_tasks SET status = 'running', active_attempt_id = ? WHERE id = ?",
        ids.attempt_id,
        ids.task_id,
      );
      yield* sqlRun(
        "UPDATE chat_runs SET continues_cut = 1, saved_steps = ? WHERE run_id = ?",
        savedSteps,
        ids.chat_run_id,
      );
    }),
  );
  return ids;
});

testAgent({ testProvider: { responder } })("subagent retry cut by a restart", (it) => {
  it.effect("a restart does not continue a retry that saved no step, and tells the parent", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const sessionId = yield* parentSession;
      const ids = yield* cutRetry(sessionId, 0);
      yield* env.reopen;
      yield* until(
        Effect.map(toldOf(sessionId), (told) => told.some(({ kind }) => kind === "interrupted")),
        "the parent to be told",
      );
      expect(
        yield* sqlGet(
          "SELECT count(*) AS attempts FROM agent_run_attempts WHERE task_id = ?",
          ids.task_id,
        ),
      ).toEqual({ attempts: 1 });
    }),
  );
});

testAgent({ testProvider: { responder } })(
  "subagent retry with progress cut by a restart",
  (it) => {
    it.effect("a restart continues a retry that saved a step", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* parentSession;
        const ids = yield* cutRetry(sessionId, 1);
        yield* env.reopen;
        yield* until(
          Effect.map(
            sqlGet(
              `SELECT count(*) AS attempts FROM agent_run_attempts
             WHERE task_id = ? AND status = 'completed'`,
              ids.task_id,
            ),
            (row) => Schema.is(Schema.Struct({ attempts: Schema.Literal(1) }))(row),
          ),
          "the server to continue the task",
        );
        expect(yield* attemptsOf(sessionId)).toMatchObject([
          { status: "interrupted", continues_cut: 1, saved_steps: 1 },
          { status: "completed", continues_cut: 1 },
        ]);
        expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).not.toContain("interrupted");
      }),
    );
  },
);

const FailedEvents = Schema.Struct({ attempt_id: Schema.String, failures: Schema.Finite });

// The trigger stands in for a crash between recording the failure and opening the next attempt:
// it fails the claim, so only a single transaction rolls the failure record back with it.
testAgent({ testProvider: { responder } })("subagent retry claimed with its failure", (it) => {
  it.effect("the failure record and the next attempt are rolled back together", () =>
    Effect.gen(function* () {
      const sessionId = yield* parentSession;
      yield* sqlRun(
        `CREATE TRIGGER crash_before_retry BEFORE INSERT ON agent_invocations
         WHEN NEW.kind = 'resume'
         BEGIN SELECT RAISE(ABORT, 'crash between record and retry'); END`,
      );
      yield* delegate(sessionId, 'call run_subagent {"task":"child outage"}');
      const first = yield* Effect.flatMap(
        sqlGet(
          `SELECT a.id AS attempt_id,
             (SELECT count(*) FROM run_events e
              WHERE e.attempt_id = a.id AND e.kind = 'attempt_failed') AS failures
           FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
           WHERE t.origin_session_id = ? ORDER BY a.created_at LIMIT 1`,
          sessionId,
        ),
        Schema.decodeUnknownEffect(FailedEvents),
      );
      expect(first.failures).toBe(1);
      expect(
        yield* sqlGet(
          `SELECT count(*) AS outages FROM run_events
           WHERE attempt_id = ? AND kind = 'attempt_failed'
             AND payload LIKE '%ProviderUnavailable%'`,
          first.attempt_id,
        ),
      ).toEqual({ outages: 0 });
      expect(yield* attemptsOf(sessionId)).toHaveLength(1);
    }),
  );
});

/**
 * The state a crash leaves right after the failure and the next attempt were committed together:
 * the child's attempt failed from outside, and the new attempt is queued with no run yet.
 */
const committedRetry = Effect.fnUntraced(function* (sessionId: string) {
  yield* delegate(sessionId, 'call run_subagent {"task":"restart facts"}');
  const ids = yield* Effect.flatMap(
    sqlGet(
      `SELECT t.id AS task_id, a.id AS attempt_id, a.chat_run_id
       FROM work_tasks t JOIN agent_run_attempts a ON a.task_id = t.id
       WHERE t.origin_session_id = ? ORDER BY a.created_at DESC LIMIT 1`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(LatestAttempt),
  );
  yield* sqlTransaction(
    Effect.gen(function* () {
      yield* sqlRun(
        `INSERT INTO agent_invocations
           (id, task_id, parent_run_id, parent_tool_call_id, kind, status, message,
            target_attempt_id, idempotency_key, created_at)
         SELECT 'queued-invocation', i.task_id, i.parent_run_id, 'failure:' || a.id, 'resume',
           'accepted', i.message, a.id, i.parent_run_id || ':failure:' || a.id, a.created_at + 1
         FROM agent_run_attempts a JOIN agent_invocations i ON i.id = a.invocation_id
         WHERE a.id = ?`,
        ids.attempt_id,
      );
      yield* sqlRun(
        `INSERT INTO agent_run_attempts
           (id, task_id, invocation_id, attempt_number, chat_run_id, thread_id, status,
            resumed_from_attempt_id, resume_reason, heartbeat_state, heartbeat_step, heartbeat_at,
            created_at, updated_at)
         SELECT 'queued-attempt', task_id, 'queued-invocation', attempt_number + 1, 'queued-run',
           thread_id, 'queued', id, 'provider_failed', 'idle', 'Queued for retry',
           created_at + 1, created_at + 1, created_at + 1
         FROM agent_run_attempts WHERE id = ?`,
        ids.attempt_id,
      );
      yield* sqlRun(
        `UPDATE agent_run_attempts SET status = 'failed', failure = ?,
           superseded_by_attempt_id = 'queued-attempt' WHERE id = ?`,
        providerFailed,
        ids.attempt_id,
      );
      yield* sqlRun(
        "UPDATE work_tasks SET status = 'resuming', active_attempt_id = 'queued-attempt' WHERE id = ?",
        ids.task_id,
      );
      yield* sqlRun("UPDATE subagents SET status = 'running' WHERE session_id = ?", sessionId);
    }),
  );
  return ids;
});

const completedAttempts = (taskId: string) =>
  Effect.map(
    sqlGet(
      `SELECT count(*) AS attempts FROM agent_run_attempts
       WHERE task_id = ? AND status = 'completed'`,
      taskId,
    ),
    (row) => Schema.is(Schema.Struct({ attempts: Schema.Literal(1) }))(row),
  );

testAgent({ testProvider: { responder } })("subagent retry committed before a crash", (it) => {
  it.effect("the next start runs the queued retry, and the parent is not told it failed", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const sessionId = yield* parentSession;
      const ids = yield* committedRetry(sessionId);
      yield* env.reopen;
      yield* until(completedAttempts(ids.task_id), "the server to run the queued retry");
      expect(yield* attemptsOf(sessionId)).toMatchObject([
        { status: "failed", failure: providerFailed },
        { status: "interrupted" },
        { status: "completed" },
      ]);
      expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).not.toContain("failed");
    }),
  );
});

const QueuedRetry = Schema.Struct({ task_id: Schema.String });

testAgent({ testProvider: { responder } })("subagent retry left by a shutdown", (it) => {
  it.effect(
    "a shutdown while the retry waits leaves it for the next start, which runs it",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* parentSession;
        yield* send(sessionId, 'call run_subagent {"task":"child outage"}');
        // The failure and the retry are committed; the retry waits before it runs.
        yield* waitUntil(
          Effect.map(
            attemptsOf(sessionId),
            (attempts) => attempts.length === 2 && attempts[1]?.status === "queued",
          ),
          "the retry to be queued",
          15_000,
        );
        const queued = yield* Effect.flatMap(
          sqlGet(
            `SELECT a.task_id FROM agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id
             WHERE t.origin_session_id = ? AND a.status = 'queued'`,
            sessionId,
          ),
          Schema.decodeUnknownEffect(QueuedRetry),
        );
        yield* env.reopen;
        yield* until(completedAttempts(queued.task_id), "the next start to run the retry");
        expect(yield* attemptsOf(sessionId)).toMatchObject([
          { status: "failed", failure: providerFailed, continues_cut: 0, saved_steps: 0 },
          { status: "interrupted" },
          { status: "completed", continues_cut: 1 },
        ]);
        expect((yield* toldOf(sessionId)).map(({ kind }) => kind)).not.toContain("failed");
      }),
    20_000,
  );
});
