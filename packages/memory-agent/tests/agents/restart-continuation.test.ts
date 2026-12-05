import { Effect, Fiber, Schema } from "effect";
import { expect } from "vite-plus/test";
import { AgentChat } from "../../src/agent/chat.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { WorkflowExecution } from "../../src/workflow/execution.ts";
import { card, executingSession } from "../../src/testing/kanban.ts";
import { selectTestModel } from "../support/provider.ts";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, freshSession, heldDefaultTurn, send, until } from "./agent-env.ts";

const continuationPrompt = "The server restarted while the previous answer was being written";
const cutCallNotice = "was cut off before its step was saved";

const Count = Schema.Struct({ count: Schema.Finite });
const runs = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      sqlGet("SELECT count(*) AS count FROM chat_runs WHERE thread_id = ?", sessionId),
      Schema.decodeUnknownEffect(Count),
    ),
    (row) => row.count,
  );

/** A conversation that answered once, its last run left as `status` with a write it began. */
const cutConversation = Effect.fnUntraced(function* (status: "running" | "interrupted") {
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
        (message) => message.role === "user" && messageText(message).includes(continuationPrompt),
      ),
  );
});

// Every test restarts the agent, so services are read through `current`.
testAgent({ testProvider: { responder: heldDefaultTurn } })(
  "continuation after a restart",
  (it) => {
    it.effect(
      "a conversation this start cut off goes on in a new run told the calls that were cut",
      () =>
        Effect.gen(function* () {
          const env = yield* TestEnv;
          const sessionId = yield* cutConversation("running");
          const interrupted = yield* cutConversation("interrupted");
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
            first!.history.some(
              (message) => message.role === "user" && messageText(message).includes(cutCallNotice),
            ),
          ).toBe(true);
          expect(yield* agent.status(sessionId)).toMatchObject({ continuing: false });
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
        const earlier = yield* cutConversation("running");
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
        expect(yield* agent.status(earlier)).toMatchObject({ continuing: false });
        expect(yield* agent.status(cancelled)).toMatchObject({ continuing: false });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(earlier)).toBe(1);
        expect(yield* runs(cancelled)).toBe(1);
      }),
    );

    it.effect("a continuation the restart cut again is continued only when it saved a step", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const stuck = yield* cutConversation("running");
        const moving = yield* cutConversation("running");
        yield* sqlRun(
          "UPDATE chat_runs SET continues_cut = 1, saved_steps = 0 WHERE thread_id = ?",
          stuck,
        );
        yield* sqlRun(
          "UPDATE chat_runs SET continues_cut = 1, saved_steps = 1 WHERE thread_id = ?",
          moving,
        );
        yield* env.reopen;
        yield* until(
          Effect.map(continuations(moving), (found) => found.length === 1),
          "the continuation that got somewhere",
        );
        expect(yield* (yield* current(AgentChat)).status(stuck)).toMatchObject({
          continuing: false,
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(stuck)).toBe(1);
      }),
    );

    it.effect("a Goal whose continuation the next restart cut again is not continued again", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const { sessionId } = yield* current(executingSession(env.project.id, [card("c1")]));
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
            const execution = yield* WorkflowExecution;
            yield* execution.start(
              sessionId,
              runId,
              yield* (yield* Workflows).get(sessionId),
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
            Effect.flatMap(WorkflowExecution, (execution) => execution.get(sessionId)),
          ),
        ).toEqual({ _tag: "stopped", reason: "run_failed" });
        expect(yield* (yield* current(AgentChat)).status(sessionId)).toMatchObject({
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* runs(sessionId)).toBe(1);
      }),
    );

    it.effect("a conversation whose cut run a Goal bound is left to the Goal", () =>
      Effect.gen(function* () {
        const env = yield* TestEnv;
        const sessionId = yield* cutConversation("running");
        const workflows = yield* current(Workflows);
        yield* workflows.move(sessionId, "goal");
        yield* workflows.updateGoal(sessionId, {
          statement: "Keep the notes",
          outcomes: [{ id: "O1", text: "The notes are kept" }],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [],
          status: "active",
        });
        yield* sqlRun(
          `INSERT INTO workflow_run_bindings
           (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id,
            created_at)
         SELECT run_id, thread_id, ?, 1, NULL,
           (SELECT max(id) FROM workflow_state_revisions WHERE session_id = thread_id), 'test'
         FROM chat_runs WHERE thread_id = ?`,
          String(yield* workflows.goalInstanceId(sessionId)),
          sessionId,
        );
        yield* env.reopen;
        expect(yield* (yield* current(AgentChat)).status(sessionId)).toMatchObject({
          continuing: false,
          lastRun: { status: "failed", error: { code: "server_restarted" } },
        });
        yield* Effect.sleep("300 millis");
        expect(yield* continuations(sessionId)).toEqual([]);
      }),
    );
  },
);
