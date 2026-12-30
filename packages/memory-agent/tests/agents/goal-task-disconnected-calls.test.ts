import { Effect, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { GoalTaskAgent, GoalTaskVerifier } from "../../src/goal-board/goal-task-agent.ts";
import { subagentThreadId } from "../../src/subagents/subagents.ts";
import { goalTask } from "../../src/testing/goal-board.ts";
import type { GoalTask } from "../../src/goals/contracts.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { current, freshProject, heldDefaultResponse } from "./agent-env.ts";
import { sqlAll, sqlGet, sqlRun } from "../support/sql.ts";

const AgentRow = Schema.Struct({ id: Schema.String });

const planGoalTask = (id: string): GoalTask => ({ ...goalTask(id), status: "ready", evidence: [] });

/** The id of the session's agent named `name`. */
const agentNamed = (sessionId: string, name: string) =>
  Effect.flatMap(
    sqlGet(
      "SELECT id FROM subagents WHERE session_id = ? AND name LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      sessionId,
      name,
    ),
    Schema.decodeUnknownEffect(AgentRow),
  ).pipe(Effect.map((row) => row.id));

/** A call the agent's run was cut in: its start is written, its end never. */
const disconnectedCall = (subagentId: string, toolCallId: string) =>
  sqlRun(
    `INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
     VALUES (?, ?, 'run-that-was-cut', 'write_file', '{}', 0)`,
    subagentThreadId(subagentId),
    toolCallId,
  );

/** Whether the first model step of the agent's thread was told of the disconnected call. */
const told = (threadId: string, toolCallId: string) =>
  Effect.map(TestEnv, ({ provider }) =>
    provider!.invocations
      .filter((invocation) => invocation.run.threadId === threadId)
      .slice(0, 1)
      .some((invocation) =>
        invocation.history.some(
          (message) =>
            Schema.is(Schema.String)(message.content) &&
            message.content.includes("was cut off before its step was saved") &&
            message.content.includes(`Call ${toolCallId}: write_file`),
        ),
      ),
  );

const callsOf = (subagentId: string) =>
  sqlAll(
    "SELECT tool_call_id FROM run_tool_calls WHERE thread_id = ? ORDER BY tool_call_id",
    subagentThreadId(subagentId),
  );

testAgent({ testProvider: { responder: heldDefaultResponse } })(
  "Goal task disconnected calls",
  (it) => {
    it.effect("a Goal task's next verifier is told the calls its earlier verifier was cut in", () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const { project, sessionId } = yield* freshProject();
        const verifier = yield* current(GoalTaskVerifier);
        const verification = (id: string) => ({
          sessionId,
          projectId: project.id,
          goalInstanceId: "goal-1",
          goalTask: planGoalTask(id),
          worktree: { toolRoot: project.root, deniedRoots: [] },
          report: "done",
        });
        yield* verifier.verify(verification("c1"));
        yield* verifier.verify(verification("c2"));
        const first = yield* agentNamed(sessionId, "goal-task-c1-verify-%");
        const other = yield* agentNamed(sessionId, "goal-task-c2-verify-%");
        yield* disconnectedCall(first, "cut-write");
        yield* disconnectedCall(other, "other-goal-task-write");

        yield* verifier.verify(verification("c1"));
        const next = yield* agentNamed(sessionId, "goal-task-c1-verify-%");
        expect(next).not.toBe(first);
        expect(yield* told(subagentThreadId(next), "cut-write")).toBe(true);
        expect(yield* told(subagentThreadId(next), "other-goal-task-write")).toBe(false);
        // The earlier thread holds nothing more; another Goal task's verifier keeps its own.
        expect(yield* callsOf(first)).toEqual([]);
        expect(yield* callsOf(other)).toEqual([{ tool_call_id: "other-goal-task-write" }]);
      }),
    );

    it.effect(
      "a Goal task's new generation is told the calls its earlier generation was cut in",
      () =>
        Effect.gen(function* () {
          yield* current(selectTestModel());
          const { project, sessionId } = yield* freshProject();
          const agent = yield* current(GoalTaskAgent);
          const delivery = (id: string, generation: number, attemptNo: number) => ({
            sessionId,
            projectId: project.id,
            goalInstanceId: "goal-1",
            goalTask: planGoalTask(id),
            attemptNo,
            worktree: { toolRoot: project.root, deniedRoots: [] },

            previousRun: Option.none(),
            notes: [],
            generation,
            register: () => Effect.void,
          });
          yield* agent.run(delivery("c1", 1, 1));
          // A Goal task whose id starts with c1's work name is another Goal task.
          yield* agent.run(delivery("c1-gate", 1, 1));
          const first = yield* agentNamed(sessionId, "goal-task-c1-g1");
          const other = yield* agentNamed(sessionId, "goal-task-c1-gate-g1");
          yield* disconnectedCall(first, "cut-write");
          yield* disconnectedCall(other, "other-goal-task-write");

          yield* agent.run(delivery("c1", 2, 2));
          const next = yield* agentNamed(sessionId, "goal-task-c1-g2");
          expect(yield* told(subagentThreadId(next), "cut-write")).toBe(true);
          expect(yield* told(subagentThreadId(next), "other-goal-task-write")).toBe(false);
          expect(yield* callsOf(other)).toEqual([{ tool_call_id: "other-goal-task-write" }]);
        }),
    );
  },
);
