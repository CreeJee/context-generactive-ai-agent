import { Effect, Fiber, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { GoalExecutionStates } from "../../src/goals/execution.ts";
import { goalTask, executingSession } from "../../src/testing/goal-board.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, freshSession, heldDefaultResponse, send, until } from "./agent-env.ts";

const resumePrompt = "The server restarted while the previous answer was being written";
const disconnectedCallNotice = "was cut off before its step was saved";

const Count = Schema.Struct({ count: Schema.Finite });
const runs = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlGet("SELECT count(*) AS count FROM chat_runs WHERE thread_id = ?", sessionId),
      Schema.decodeUnknownEffect(Count),
    ),
    (row) => row.count,
  );

const RetryAt = Schema.Struct({ retry_at: Schema.Finite });
/** When the session's retrying execution retries from. */
const retryAtOf = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlGet("SELECT retry_at FROM goal_executions WHERE session_id = ?", sessionId),
      Schema.decodeUnknownEffect(RetryAt),
    ),
    (row) => row.retry_at,
  );

/** A Goal running on its board whose run an earlier start cut and left retrying. */
const retryingGoal = Effect.gen(function* () {
  const env = yield* TestEnv;
  const goal = yield* current(executingSession(env.project.id, [goalTask("c1")]));
  const runId = `${goal.sessionId}:goal-run`;
  yield* sqlRun(
    `INSERT INTO chat_runs (run_id, thread_id, status, error, error_code, started_at)
     VALUES (?, ?, 'failed', 'cut', 'server_restarted', 1)`,
    runId,
    goal.sessionId,
  );
  yield* current(
    Effect.gen(function* () {
      const execution = yield* GoalExecutionStates;
      yield* execution.start(
        goal.sessionId,
        runId,
        yield* (yield* GoalStates).get(goal.sessionId),
        true,
      );
      yield* execution.afterRestart(goal.sessionId, runId);
    }),
  );
  return { ...goal, retryAt: yield* retryAtOf(goal.sessionId) };
});

/** A run of `threadId` that started at `startedAt` and saved a step. */
const steppedRun = (runId: string, threadId: string, startedAt: number) =>
  sqlRun(
    `INSERT INTO chat_runs (run_id, thread_id, status, started_at, saved_steps)
     VALUES (?, ?, 'completed', ?, 1)`,
    runId,
    threadId,
    startedAt,
  );

/** A Goal task agent run of the Goal instance that started at `startedAt` and saved a step. */
const steppedGoalTaskRun = Effect.fnUntraced(function* (goalInstanceId: string, startedAt: number) {
  const runId = `${goalInstanceId}:goal-task-run`;
  yield* sqlRun(
    `INSERT INTO goal_task_runs (run_id, goal_instance_id, goal_task_id, attempt_no, created_at)
     VALUES (?, ?, 'c1', 1, ?)`,
    runId,
    goalInstanceId,
    startedAt,
  );
  yield* steppedRun(runId, `${runId}:thread`, startedAt);
});

const executionAfterRestart = (sessionId: string) =>
  current(Effect.flatMap(GoalExecutionStates, (execution) => execution.get(sessionId)));

const PlannerRequest = Schema.Struct({ delivered_run_id: Schema.NullOr(Schema.String) });
const StartedRun = Schema.Struct({ run_id: Schema.String, started_at: Schema.Finite });

/** A conversation that answered once, its last run left as `status` with a write it began. */
const disconnectedConversation = Effect.fnUntraced(function* (status: "running" | "interrupted") {
  yield* current(selectTestModel());
  const sessionId = yield* freshSession;
  yield* send(sessionId, "first question");
  yield* sqlRun(
    "UPDATE chat_runs SET status = ?, finished_at = NULL WHERE thread_id = ?",
    status,
    sessionId,
  );
  yield* sqlRun(
    `INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
     SELECT thread_id, 'cut-write', run_id, 'write_file', '{"path":"notes.md"}', 1
     FROM chat_runs WHERE thread_id = ?`,
    sessionId,
  );
  return sessionId;
});

/** The model requests of the session that the server's continuation started. */
const continuations = Effect.fnUntraced(function* (sessionId: string) {
  const { provider } = yield* TestEnv;
  return provider!.invocations.filter(
    (invocation) =>
      invocation.run.threadId === sessionId &&
      invocation.history.some(
        (message) => message.role === "user" && messageText(message).includes(resumePrompt),
      ),
  );
});

// Every test restarts the agent, so services are read through `current`.
testAgent({ testProvider: { responder: heldDefaultResponse } })(
  "continuation after a restart",
  (it) => {
    it.effect(
      "a conversation this start cut off goes on in a new run told the calls that were cut",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const sessionId = yield* disconnectedConversation("running");
          const interrupted = yield* disconnectedConversation("interrupted");
          yield* env.reopen;
          yield* until(
            Effect.zipWith(runs(sessionId), runs(interrupted), (one, other) => one + other === 4),
            "both conversations to continue",
          );
          const agent = yield* current(AgentChat);
          yield* until(
            Effect.map(agent.status(sessionId), (state) => state.lastRun?.status === "completed"),
            "the continuation to finish",
          );
          const [first, ...later] = yield* continuations(sessionId);
          expect(later).toEqual([]);
          // Its first model step is told the cut write; nothing ran it again.
          expect(
            first.history.some(
              (message) =>
                message.role === "user" && messageText(message).includes(disconnectedCallNotice),
            ),
          ).toBe(true);
          expect(yield* continuations(interrupted)).toHaveLength(1);
        }),
    );

    it.effect(
      "an answer a graceful shutdown stopped goes on in a new run after the next start",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const { provider } = env;
          yield* current(selectTestModel());
          const sessionId = yield* freshSession;
          const sending = yield* Effect.forkChild(send(sessionId, "please be slow"));
          yield* until(
            () => provider!.invocations.some((invocation) => invocation.run.threadId === sessionId),
            "the run to be answering",
          );
          yield* Fiber.interrupt(sending);
          // Closing the agent's scope is the graceful shutdown: the run is left running, not ended.
          yield* env.reopen;
          yield* until(
            Effect.map(continuations(sessionId), (found) => found.length === 1),
            "the continuation",
          );
          expect(yield* runs(sessionId)).toBe(2);
          expect(
            yield* Effect.flatMap(
              sqlGet(
                `SELECT count(*) AS count FROM chat_runs
               WHERE thread_id = ? AND status = 'failed' AND error_code = 'server_restarted'`,
                sessionId,
              ),
              Schema.decodeUnknownEffect(Count),
            ),
          ).toEqual({ count: 1 });
        }),
    );

    it.effect("a conversation cut off before this start, or cancelled, is not continued", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        // An earlier start already marked this one failed; this start did not cut it.
        const earlier = yield* disconnectedConversation("running");
        yield* sqlRun(
          `UPDATE chat_runs SET status = 'failed', error = 'cut', error_code = 'server_restarted'
         WHERE thread_id = ?`,
          earlier,
        );
        yield* current(selectTestModel());
        const cancelled = yield* freshSession;
        yield* send(cancelled, "first question");
        yield* sqlRun("UPDATE chat_runs SET status = 'aborted' WHERE thread_id = ?", cancelled);
        yield* env.reopen;
        const agent = yield* current(AgentChat);
        expect(yield* agent.status(earlier)).toMatchObject({ lastRun: { status: "failed" } });
        expect(yield* agent.status(cancelled)).toMatchObject({ lastRun: { status: "aborted" } });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(earlier)).toBe(1);
        expect(yield* runs(cancelled)).toBe(1);
      }),
    );

    it.effect("a continuation the restart cut again is continued only when it saved a step", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const stuck = yield* disconnectedConversation("running");
        const moving = yield* disconnectedConversation("running");
        yield* sqlRun(
          "UPDATE chat_runs SET resumes_disconnected = 1, saved_steps = 0 WHERE thread_id = ?",
          stuck,
        );
        yield* sqlRun(
          "UPDATE chat_runs SET resumes_disconnected = 1, saved_steps = 1 WHERE thread_id = ?",
          moving,
        );
        yield* env.reopen;
        yield* until(
          Effect.map(continuations(moving), (found) => found.length === 1),
          "the continuation that got somewhere",
        );
        expect(yield* (yield* current(AgentChat)).status(stuck)).toMatchObject({
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(stuck)).toBe(1);
      }),
    );

    it.effect("a Goal whose continuation the next restart cut again is not continued again", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId } = yield* current(executingSession(env.project.id, [goalTask("c1")]));
        const runId = `${sessionId}:goal-run`;
        // An earlier start cut the Goal's run and left the Goal retrying on its board.
        yield* sqlRun(
          `INSERT INTO chat_runs (run_id, thread_id, status, error, error_code, started_at)
           VALUES (?, ?, 'failed', 'cut', 'server_restarted', 1)`,
          runId,
          sessionId,
        );
        yield* current(
          Effect.gen(function* () {
            const execution = yield* GoalExecutionStates;
            yield* execution.start(
              sessionId,
              runId,
              yield* (yield* GoalStates).get(sessionId),
              true,
            );
            yield* execution.afterRestart(sessionId, runId);
            expect(yield* execution.get(sessionId)).toMatchObject({ _tag: "retrying", runId });
          }),
        );
        // No run of the Goal saved a step before this restart cut the continuation again.
        yield* env.reopen;
        expect(
          yield* current(
            Effect.flatMap(GoalExecutionStates, (execution) => execution.get(sessionId)),
          ),
        ).toEqual({ _tag: "stopped", reason: "run_failed" });
        expect(yield* (yield* current(AgentChat)).status(sessionId)).toMatchObject({
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(sessionId)).toBe(1);
      }),
    );

    it.effect(
      "a Goal whose Goal task saved a step since it was left retrying goes on retrying",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const { sessionId, goalInstanceId, retryAt } = yield* retryingGoal;
          yield* steppedGoalTaskRun(goalInstanceId, retryAt);
          yield* env.reopen;
          expect(yield* executionAfterRestart(sessionId)).toMatchObject({
            _tag: "retrying",
            runId: `${sessionId}:goal-run`,
          });
          expect(yield* retryAtOf(sessionId)).not.toBe(retryAt);
        }),
    );

    it.effect("a Goal whose conversation saved a step since it was left retrying goes on", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId, retryAt } = yield* retryingGoal;
        yield* steppedRun(`${sessionId}:planner`, sessionId, retryAt);
        yield* env.reopen;
        expect(yield* executionAfterRestart(sessionId)).toMatchObject({ _tag: "retrying" });
        expect(yield* retryAtOf(sessionId)).not.toBe(retryAt);
      }),
    );

    it.effect("a retrying Goal answers its board's planner request in a planner run", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        yield* current(selectTestModel());
        const { sessionId, goalInstanceId, retryAt } = yield* retryingGoal;
        yield* current(
          Effect.gen(function* () {
            // The user's request the Goal's runs go on with.
            yield* (yield* MemoryEntries).append({
              projectId: env.project.id,
              sessionId,
              kind: "user",
              text: "Run the Goal tasks",
            });
            const attempts = yield* GoalTaskAttempts;
            yield* attempts.registerGoal({
              goalInstanceId,
              projectRoot: env.project.root,
              mode: "sequential",
              goalVersion: 1,
            });
            // The situation the board's first look after the restart finds on this fresh board:
            // no reason, hold, replan, request or notice. The look keeps the call that waits.
            yield* attempts.recordPlanner(
              { goalInstanceId, sessionId },
              { rounds: 0, met: 0, situation: "|||0||" },
              Option.some(["expected_results_open"]),
            );
          }),
        );
        const [waiting] = yield* Effect.flatMap(
          sqlAll(
            "SELECT id FROM model_notices WHERE session_id = ? AND sender = 'board'",
            sessionId,
          ),
          Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String }))),
        );
        // A Goal task saved a step since, so this restart keeps the Goal retrying.
        yield* steppedGoalTaskRun(goalInstanceId, retryAt);
        yield* env.reopen;
        yield* until(
          Effect.map(runs(sessionId), (count) => count >= 2),
          "the planner run of the retrying Goal",
        );
        const delivered = Effect.flatMap(
          sqlAll("SELECT delivered_run_id FROM model_notices WHERE id = ?", waiting?.id),
          Schema.decodeUnknownEffect(Schema.Array(PlannerRequest)),
        );
        yield* until(
          Effect.map(delivered, ([call]) => call?.delivered_run_id != null),
          "the board's planner request delivered",
        );
        const [call] = yield* delivered;
        const [run] = yield* Effect.flatMap(
          sqlAll(
            "SELECT run_id, started_at FROM chat_runs WHERE run_id = ?",
            String(call?.delivered_run_id),
          ),
          Schema.decodeUnknownEffect(Schema.Array(StartedRun)),
        );
        expect(run?.started_at).toBeGreaterThan(retryAt);
      }),
    );

    it.effect("a conversation whose disconnected run a Goal bound is left to the Goal", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* disconnectedConversation("running");
        const goalStates = yield* current(GoalStates);
        yield* goalStates.move(sessionId, "goal");
        yield* goalStates.writeGoal(sessionId, {
          statement: "Keep the notes",
          expectedResults: [{ id: "O1", text: "The notes are kept" }],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [],
          status: "active",
        });
        yield* sqlRun(
          `INSERT INTO goal_run_bindings
 (run_id, session_id, goal_instance_id, goal_version, plan_version, goal_state_revision_id,
  created_at)
         SELECT run_id, thread_id, ?, 1, NULL,
 (SELECT max(id) FROM goal_state_revisions WHERE session_id = thread_id), 'test'
         FROM chat_runs WHERE thread_id = ?`,
          String(yield* goalStates.goalInstanceId(sessionId)),
          sessionId,
        );
        yield* env.reopen;
        expect(yield* (yield* current(AgentChat)).status(sessionId)).toMatchObject({
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* continuations(sessionId)).toEqual([]);
      }),
    );
  },
);
