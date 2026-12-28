import { Effect, HashMap, MutableHashMap, Option, Schema } from "effect";
import { AiError } from "effect/ai";
import type { ScriptedInvocation, ScriptedResponse } from "memory-agent/testing";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import { goalInput } from "../../src/testing/kanban.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { isTruthy } from "../../src/truthy.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { selectTestModel } from "../support/provider.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { WorkTraceStore } from "../../src/work-trace/store.ts";
import { OrchestratorNotifications } from "../../src/sessions/orchestrator-notifications.ts";
import { MessageQueue } from "../../src/queue/queue.ts";
import { QueueEdit } from "../../src/queue/queue-state.ts";
import { ProviderRetries } from "../../src/workflow/provider-retry.ts";
import { sqlAll } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, freshSession, send, until } from "./agent-env.ts";

const retryPrompt = "The model provider failed or could not be reached";

const outage: ScriptedResponse = {
  failWith: AiError.InternalProviderError.make({ description: "503" }),
};
const loginLost: ScriptedResponse = {
  failWith: AiError.AuthenticationError.make({ kind: "ExpiredKey" }),
};
const weather: ScriptedResponse = {
  toolCalls: [{ id: "call-weather", name: "get_weather", arguments: '{"city":"Seoul"}' }],
};
const answered: ScriptedResponse = { text: "answered" };

/** What the model does at each request of a conversation, by its first user message. */
const scripts = HashMap.fromIterable<string, ReadonlyArray<ScriptedResponse>>(
  Object.entries({
    "outage once": [outage, answered],
    "outage then progress": [outage, weather, outage, answered],
    "outage twice": [outage, outage, answered],
    "login lost": [loginLost, answered],
    "outage before a new question": [outage, answered, answered],
    "outage across a restart": [outage, answered],
    "outage with a board call waiting": [outage, answered, answered],
    "outage while signed out": [outage, answered],
    "outage due across a restart": [outage, answered],
    "outage before an archive": [outage, answered],
    "outage cancelled when due": [outage, answered],
    "login lost then told": [loginLost, answered],
    "login lost with a held message": [loginLost, answered],
    "login lost then held": [loginLost, answered],
    "outage then told": [outage, answered],
    "login lost then a board call": [loginLost, answered],
    "told before login lost": [loginLost, answered],
  }),
);

const asked = MutableHashMap.empty<string, number>();
const firstUserText = (invocation: ScriptedInvocation) =>
  Option.fromNullishOr(invocation.history.find((message) => message.role === "user")).pipe(
    Option.map(messageText),
    Option.getOrElse(() => ""),
  );
const responder = (invocation: ScriptedInvocation): ScriptedResponse => {
  const script = Option.getOrElse(HashMap.get(scripts, firstUserText(invocation)), () => [
    answered,
  ]);
  const thread = invocation.run.threadId;
  const index = Option.getOrElse(MutableHashMap.get(asked, thread), () => 0);
  MutableHashMap.set(asked, thread, index + 1);
  return script[Math.min(index, script.length - 1)] ?? answered;
};

const RunRow = Schema.Struct({
  status: Schema.String,
  error_code: Schema.NullOr(Schema.String),
  continues_cut: Schema.Finite,
  saved_steps: Schema.Finite,
});
const runsOf = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT status, error_code, continues_cut, saved_steps FROM chat_runs
       WHERE thread_id = ? ORDER BY started_at, rowid`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(Schema.Array(RunRow)),
  );

/** The model requests of the session that a retry the server started made. */
const retries = Effect.fnUntraced(function* (sessionId: string) {
  const { provider } = yield* TestEnv;
  return provider!.invocations.filter(
    (invocation) =>
      invocation.run.threadId === sessionId &&
      invocation.history.some(
        (message) => message.role === "user" && messageText(message).includes(retryPrompt),
      ),
  );
});

const started = Effect.fnUntraced(function* (text: string) {
  yield* current(selectTestModel());
  const sessionId = yield* freshSession;
  yield* send(sessionId, text);
  return sessionId;
});

const runsEnded = (sessionId: string, count: number) =>
  until(
    Effect.map(
      runsOf(sessionId),
      (runs) => runs.length === count && runs.every((run) => run.status !== "running"),
    ),
    `${count} ended runs`,
  );

/**
 * A new conversation whose Goal runs as a kanban board, with a call of the board waiting for its
 * planner. The board's loop is not started, so the call stays as the test stored it.
 */
const boardCallWaiting = Effect.gen(function* () {
  const { project } = yield* TestEnv;
  yield* current(selectTestModel());
  return yield* current(
    Effect.gen(function* () {
      const session = yield* (yield* Sessions).create(project.id);
      const workflows = yield* Workflows;
      yield* workflows.move(session.id, "goal");
      yield* workflows.updateGoal(session.id, goalInput);
      const goalInstanceId = Option.getOrThrow(
        Option.fromNullishOr(yield* workflows.goalInstanceId(session.id)),
      );
      const attempts = yield* CardAttempts;
      yield* attempts.registerGoal({
        goalInstanceId,
        projectRoot: project.root,
        mode: "sequential",
        goalVersion: 1,
      });
      yield* attempts.recordPlanner(
        { goalInstanceId, sessionId: session.id },
        { rounds: 0, met: 0, situation: "s-1" },
        Option.some(["outcomes_open"]),
      );
      return session.id;
    }),
  );
});

const WaitRow = Schema.Struct({ status: Schema.String });
/** The retry waits stored for the session, oldest first. */
const waitsOf = (sessionId: string) =>
  Effect.flatMap(
    sqlAll(
      `SELECT status FROM owner_workflow_executions
       WHERE workflow_name = 'ProviderRetryWait' AND json_extract(payload_json, '$.sessionId') = ?
       ORDER BY json_extract(payload_json, '$.sequence')`,
      sessionId,
    ),
    Schema.decodeUnknownEffect(Schema.Array(WaitRow)),
  );

const BoardCallRow = Schema.Struct({ delivered_run_id: Schema.NullOr(Schema.String) });

/** The run ids of the session, oldest first. */
const runIdsOf = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlAll(
        "SELECT run_id FROM chat_runs WHERE thread_id = ? ORDER BY started_at, rowid",
        sessionId,
      ),
      Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String }))),
    ),
    (rows) => rows.map((row) => row.run_id),
  );

/** The run that delivered the notification, or null while it waits. */
const deliveredBy = (id: string) =>
  Effect.map(
    Effect.flatMap(
      sqlAll("SELECT delivered_run_id FROM orchestrator_notifications WHERE id = ?", id),
      Schema.decodeUnknownEffect(Schema.Array(BoardCallRow)),
    ),
    ([row]) => row?.delivered_run_id ?? null,
  );

/** Waits until the notification was delivered by the session's run at `index`. */
const deliveredByRun = (sessionId: string, id: string, index: number) =>
  until(
    Effect.zipWith(
      deliveredBy(id),
      runIdsOf(sessionId),
      (delivered, runIds) => delivered !== null && delivered === runIds[index],
    ),
    `the notification to be delivered by run ${index + 1}`,
  );

/** Puts a message another conversation of the project left for the session, waking it. */
const told = Effect.fnUntraced(function* (sessionId: string) {
  const { project } = yield* TestEnv;
  const from = yield* freshSession;
  const entry = yield* current(
    Effect.flatMap(OrchestratorNotifications, (notifications) =>
      notifications.put({
        sessionId,
        sender: "conversation",
        delivery: "wake",
        payload: { projectId: project.id, fromSessionId: from, fromRunId: "run-1", body: "done" },
      }),
    ),
  );
  return entry.id;
});

/** Wakes the conversation as a page does when it removes a queued message. */
const wake = (sessionId: string) =>
  current(
    Effect.gen(function* () {
      const item = yield* (yield* MessageQueue).add(sessionId, "poke", [], "wake");
      yield* (yield* AgentChat).editQueued(sessionId, item.id, QueueEdit.remove());
    }),
  );

/** Waits until the session's only run failed because the login is gone. */
const loginFailed = (sessionId: string) =>
  until(
    Effect.map(
      runsOf(sessionId),
      (runs) =>
        runs.length === 1 &&
        runs[0]?.status === "failed" &&
        runs[0]?.error_code === "provider_auth_failed",
    ),
    "the run to fail",
  );

// Some tests restart the agent, so services are read through `current`.
testAgent({ testProvider: { responder } })("retry of a run cut from outside", (it) => {
  it.effect("a run a provider failure cut off runs again by itself after a short wait", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("outage once");
      const agent = yield* current(AgentChat);
      yield* until(
        Effect.map(agent.status(sessionId), (state) => isTruthy(state.providerRetry)),
        "the wait to be stored",
      );
      yield* runsEnded(sessionId, 2);
      expect(yield* runsOf(sessionId)).toEqual([
        { status: "failed", error_code: "provider_failed", continues_cut: 0, saved_steps: 0 },
        { status: "completed", error_code: null, continues_cut: 1, saved_steps: 1 },
      ]);
      expect(yield* retries(sessionId)).toHaveLength(1);
      expect((yield* agent.status(sessionId)).providerRetry).toBeNull();
    }),
  );

  it.effect("a retry that saved a step and was cut again runs again", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("outage then progress");
      yield* runsEnded(sessionId, 3);
      expect(yield* runsOf(sessionId)).toMatchObject([
        { status: "failed", continues_cut: 0, saved_steps: 0 },
        { status: "failed", error_code: "provider_failed", continues_cut: 1, saved_steps: 1 },
        { status: "completed", continues_cut: 1 },
      ]);
    }),
  );

  it.effect("a retry that saved no step and was cut again stops with its failure", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("outage twice");
      yield* runsEnded(sessionId, 2);
      yield* Effect.sleep("300 millis");
      expect(yield* runsOf(sessionId)).toEqual([
        { status: "failed", error_code: "provider_failed", continues_cut: 0, saved_steps: 0 },
        { status: "failed", error_code: "provider_failed", continues_cut: 1, saved_steps: 0 },
      ]);
      const state = yield* (yield* current(AgentChat)).status(sessionId);
      expect(state.providerRetry).toBeNull();
      expect(state.lastRun).toMatchObject({
        status: "failed",
        error: { code: "provider_failed" },
      });
    }),
  );

  it.effect("a failure the user has to fix is not run again", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("login lost");
      yield* Effect.sleep("300 millis");
      expect(yield* runsOf(sessionId)).toMatchObject([
        { status: "failed", error_code: "provider_auth_failed" },
      ]);
      expect((yield* (yield* current(AgentChat)).status(sessionId)).providerRetry).toBeNull();
    }),
  );

  it.effect("a message the user sends while the retry waits goes on instead of the retry", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("outage before a new question");
      yield* send(sessionId, "a new question");
      yield* Effect.sleep("3 seconds");
      expect(yield* runsOf(sessionId)).toMatchObject([
        { status: "failed", continues_cut: 0 },
        { status: "completed", continues_cut: 0 },
      ]);
      expect(yield* retries(sessionId)).toEqual([]);
    }),
  );

  it.effect("a board call waiting does not keep a cut run from running again", () =>
    Effect.gen(function* () {
      const sessionId = yield* boardCallWaiting;
      yield* send(sessionId, "outage with a board call waiting");
      yield* runsEnded(sessionId, 3);
      const runs = yield* runsOf(sessionId);
      expect(runs).toMatchObject([
        { status: "failed", error_code: "provider_failed", continues_cut: 0 },
        { status: "completed", continues_cut: 1 },
        { status: "completed", continues_cut: 0 },
      ]);
      // The board's call waits for the retry run and goes to the run after it.
      const [call] = yield* Effect.flatMap(
        sqlAll(
          `SELECT delivered_run_id FROM orchestrator_notifications
           WHERE session_id = ? AND sender = 'board'`,
          sessionId,
        ),
        Schema.decodeUnknownEffect(Schema.Array(BoardCallRow)),
      );
      const [, retryRun, boardRun] = yield* Effect.flatMap(
        sqlAll(
          "SELECT run_id FROM chat_runs WHERE thread_id = ? ORDER BY started_at, rowid",
          sessionId,
        ),
        Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String }))),
      );
      expect(call?.delivered_run_id).toBe(boardRun?.run_id);
      expect(call?.delivered_run_id).not.toBe(retryRun?.run_id);
    }),
  );

  it.effect(
    "a retry whose start is refused for good stops, and its wait ends",
    () =>
      Effect.gen(function* () {
        const sessionId = yield* started("outage while signed out");
        const auth = yield* current(
          Effect.flatMap(ProviderRegistry, (registry) =>
            Effect.map(registry.get("openai"), (provider) => provider.auth),
          ),
        );
        // The login is gone before the wait is due: the retry's start needs the user.
        yield* auth.disconnect;
        yield* until(
          Effect.map(waitsOf(sessionId), (waits) =>
            waits.every((wait) => wait.status === "interrupted"),
          ),
          "the wait to end",
        );
        yield* auth.connect;
        yield* Effect.sleep("3 seconds");
        expect(yield* waitsOf(sessionId)).toEqual([{ status: "interrupted" }]);
        expect(yield* runsOf(sessionId)).toHaveLength(1);
        expect((yield* (yield* current(AgentChat)).status(sessionId)).providerRetry).toBeNull();
      }),
    20_000,
  );

  it.effect(
    "a retry that was due when the server restarted runs after the restart",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* started("outage due across a restart");
        // Held notifications keep the due retry from starting before the restart.
        yield* current(
          Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(sessionId)),
        );
        yield* Effect.sleep("3 seconds");
        yield* env.reopen;
        const state = yield* (yield* current(AgentChat)).status(sessionId);
        expect(state.providerRetry?.runId).toBe(state.lastRun?.runId);
        expect(yield* waitsOf(sessionId)).toEqual([{ status: "suspended" }]);
        yield* current(
          Effect.flatMap(WorkTraceStore, (trace) => trace.resumeParentNotifications(sessionId)),
        );
        yield* env.reopen;
        yield* runsEnded(sessionId, 2);
        expect(yield* runsOf(sessionId)).toMatchObject([
          { status: "failed", continues_cut: 0 },
          { status: "completed", continues_cut: 1 },
        ]);
        yield* until(
          Effect.map(waitsOf(sessionId), (waits) =>
            waits.every((wait) => wait.status === "interrupted"),
          ),
          "the spent wait to end",
        );
      }),
    30_000,
  );

  it.effect(
    "archiving a conversation stops its waiting retry",
    () =>
      Effect.gen(function* () {
        const sessionId = yield* started("outage before an archive");
        const agent = yield* current(AgentChat);
        yield* until(
          Effect.map(agent.status(sessionId), (state) => isTruthy(state.providerRetry)),
          "the wait to be stored",
        );
        yield* agent.archive(sessionId, true);
        expect(yield* waitsOf(sessionId)).toEqual([{ status: "interrupted" }]);
        yield* agent.archive(sessionId, false);
        yield* Effect.sleep("3 seconds");
        expect(yield* runsOf(sessionId)).toHaveLength(1);
      }),
    20_000,
  );

  it.effect(
    "a cancel after the retry is due takes it back, across a restart",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* started("outage cancelled when due");
        const holding = (hold: boolean) =>
          current(
            Effect.flatMap(WorkTraceStore, (trace) =>
              hold
                ? trace.holdParentNotifications(sessionId)
                : trace.resumeParentNotifications(sessionId),
            ),
          );
        yield* holding(true);
        yield* Effect.sleep("3 seconds");
        // Nothing runs, so the cancel only takes the retry back.
        yield* Effect.ignore((yield* current(AgentChat)).cancel(sessionId));
        yield* holding(false);
        yield* env.reopen;
        yield* Effect.sleep("3 seconds");
        expect(yield* waitsOf(sessionId)).toEqual([{ status: "interrupted" }]);
        expect(yield* runsOf(sessionId)).toHaveLength(1);
      }),
    30_000,
  );

  it.effect(
    "a retry whose wait a restart found pending runs once the wait fires",
    () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* started("outage across a restart");
        const agent = yield* current(AgentChat);
        yield* until(
          Effect.map(agent.status(sessionId), (state) => isTruthy(state.providerRetry)),
          "the wait to be stored",
        );
        yield* env.reopen;
        yield* runsEnded(sessionId, 2);
        expect(yield* runsOf(sessionId)).toMatchObject([
          { status: "failed", continues_cut: 0 },
          { status: "completed", continues_cut: 1 },
        ]);
      }),
    20_000,
  );

  it.effect("a message that comes after a failure the user has to fix wakes the conversation", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("login lost then told");
      yield* loginFailed(sessionId);
      expect(yield* runsOf(sessionId)).toMatchObject([
        { status: "failed", error_code: "provider_auth_failed" },
      ]);
      const id = yield* told(sessionId);
      yield* wake(sessionId);
      yield* runsEnded(sessionId, 2);
      expect(yield* runsOf(sessionId)).toMatchObject([
        { status: "failed" },
        { status: "completed", continues_cut: 0 },
      ]);
      yield* deliveredByRun(sessionId, id, 1);
    }),
  );

  it.effect("a message that comes while a failed run waits to run again goes with the retry", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("outage then told");
      const agent = yield* current(AgentChat);
      yield* until(
        Effect.map(agent.status(sessionId), (state) => isTruthy(state.providerRetry)),
        "the wait to be stored",
      );
      const id = yield* told(sessionId);
      yield* wake(sessionId);
      yield* runsEnded(sessionId, 2);
      yield* Effect.sleep("1 second");
      const runs = yield* runsOf(sessionId);
      expect(runs).toMatchObject([
        { status: "failed", error_code: "provider_failed", continues_cut: 0 },
        { status: "completed", continues_cut: 1 },
      ]);
      expect(runs).toHaveLength(2);
      yield* deliveredByRun(sessionId, id, 1);
      const [failedRun] = yield* runIdsOf(sessionId);
      const waits = yield* current(
        Effect.flatMap(ProviderRetries, (retries) => retries.waitsFor(failedRun ?? "")),
      );
      expect(waits.length).toBeGreaterThan(0);
    }),
  );

  it.effect("a stopped conversation is not woken after a failure", () =>
    Effect.gen(function* () {
      const sessionId = yield* started("login lost then held");
      yield* loginFailed(sessionId);
      yield* current(
        Effect.flatMap(WorkTraceStore, (trace) => trace.holdParentNotifications(sessionId)),
      );
      yield* told(sessionId);
      yield* wake(sessionId);
      yield* Effect.sleep("1 second");
      expect(yield* runsOf(sessionId)).toHaveLength(1);
    }),
  );

  it.effect(
    "a message held after a failure stays held when a notification wakes the conversation",
    () =>
      Effect.gen(function* () {
        const { provider } = yield* TestEnv;
        const sessionId = yield* started("login lost with a held message");
        yield* loginFailed(sessionId);
        // As the failure holds the messages that waited for the run.
        yield* current(
          Effect.gen(function* () {
            const queue = yield* MessageQueue;
            yield* queue.add(sessionId, "later", [], "wake");
            yield* queue.holdWaiting(sessionId);
          }),
        );
        yield* told(sessionId);
        yield* wake(sessionId);
        yield* runsEnded(sessionId, 2);
        const [, second] = provider!.invocations.filter(
          (invocation) => invocation.run.threadId === sessionId,
        );
        expect(second).toBeDefined();
        expect(
          second?.history.some(
            (message) => message.role === "user" && messageText(message) === "later",
          ),
        ).toBe(false);
        const { items } = yield* current(
          Effect.flatMap(MessageQueue, (queue) => queue.snapshot(sessionId)),
        );
        expect(items.find((item) => item.text === "later")?.state).toEqual({
          _tag: "held",
          draft: null,
        });
      }),
  );

  it.effect("a board call that comes after a failed planner run wakes the conversation", () =>
    Effect.gen(function* () {
      const { project } = yield* TestEnv;
      yield* current(selectTestModel());
      const { sessionId, goalInstanceId } = yield* current(
        Effect.gen(function* () {
          const session = yield* (yield* Sessions).create(project.id);
          const workflows = yield* Workflows;
          yield* workflows.move(session.id, "goal");
          yield* workflows.updateGoal(session.id, goalInput);
          const goalInstanceId = Option.getOrThrow(
            Option.fromNullishOr(yield* workflows.goalInstanceId(session.id)),
          );
          yield* (yield* CardAttempts).registerGoal({
            goalInstanceId,
            projectRoot: project.root,
            mode: "sequential",
            goalVersion: 1,
          });
          return { sessionId: session.id, goalInstanceId };
        }),
      );
      yield* send(sessionId, "login lost then a board call");
      yield* loginFailed(sessionId);
      yield* current(
        Effect.flatMap(CardAttempts, (attempts) =>
          attempts.recordPlanner(
            { goalInstanceId, sessionId },
            { rounds: 0, met: 0, situation: "s-1" },
            Option.some(["outcomes_open"]),
          ),
        ),
      );
      yield* wake(sessionId);
      yield* runsEnded(sessionId, 2);
      const [call] = yield* Effect.flatMap(
        sqlAll(
          `SELECT id FROM orchestrator_notifications WHERE session_id = ? AND sender = 'board'`,
          sessionId,
        ),
        Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String }))),
      );
      expect(call).toBeDefined();
      yield* deliveredByRun(sessionId, call?.id ?? "", 1);
    }),
  );

  it.effect("a message that came before the failure does not wake after it", () =>
    Effect.gen(function* () {
      yield* current(selectTestModel());
      const sessionId = yield* freshSession;
      yield* told(sessionId);
      yield* send(sessionId, "told before login lost");
      yield* loginFailed(sessionId);
      yield* wake(sessionId);
      yield* Effect.sleep("1 second");
      const runs = yield* runsOf(sessionId);
      expect(runs).toMatchObject([{ status: "failed", error_code: "provider_auth_failed" }]);
      expect(runs).toHaveLength(1);
    }),
  );
});
