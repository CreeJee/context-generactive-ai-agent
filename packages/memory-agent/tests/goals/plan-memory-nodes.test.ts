import { Effect, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { MemoryNodes } from "../../src/memory/nodes.ts";
import { PlanMemoryNodes } from "../../src/goals/plan-memory-nodes.ts";
import { GoalTools } from "../../src/goals/tools.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { callTool } from "../support/run-tools.ts";
import { sqlRun } from "../support/sql.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";

const goal = {
  statement: "Keep where Goal task instructions come from",
  expectedResults: [{ id: "O1", text: "A Goal task cites its Plan" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const plan = {
  summary: "Record Plan versions",
  goalTasks: [
    {
      id: "record",
      title: "Record the Plan version",
      description: "Write the version a Goal task starts from",
      dependsOn: [],
      acceptanceCriteria: ["The version is in memory"],
      ruleRefs: [],
      expectedResults: [],
    },
  ],
  risks: [],
  openQuestions: [],
  status: "ready" as const,
};

testAgent()("PlanMemoryNodes", (it) => {
  it.effect("a Plan version's memory node holds the Plan and cites the call that saved it", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const id = yield* freshSession;
      const memoryNodes = yield* MemoryNodes;
      const planMemoryNodes = yield* PlanMemoryNodes;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const runId = `${id}:run`;
      yield* sqlRun(
        "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'running', 1)",
        runId,
        id,
      );
      // The model's write_plan call, as the recorder writes it before the tool runs.
      const call = yield* memoryNodes.append({
        projectId: env.project.id,
        sessionId: id,
        runId,
        kind: "tool_call",
        text: plan.summary,
        detail: { toolName: "write_plan", toolCallId: "call-write_plan" },
      });
      const tools = (yield* GoalTools).toolsFor(id, "planning", runId);
      yield* callTool(tools, "write_plan", plan);

      const first = yield* planMemoryNodes.forVersion(id, 1);
      const memoryNode = Option.getOrThrow(first);
      expect(memoryNode).toMatchObject({
        kind: "plan",
        runId,
        detail: { planVersion: 1 },
      });
      const saved = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ version: Schema.Int, summary: Schema.String })),
      )(memoryNode.text);
      expect(saved).toEqual({ version: 1, summary: plan.summary });
      const memoryEdges = yield* memoryNodes.linksOf(memoryNode.id);
      expect(memoryEdges.map(({ fromId, toId, kind }) => ({ fromId, toId, kind }))).toEqual([
        { fromId: memoryNode.id, toId: call.id, kind: "cites" },
      ]);

      // Written once: a Goal task that starts later, after Goal tasks moved, gets the same memory node.
      yield* goalStates.move(id, "run");
      expect(Option.map(yield* planMemoryNodes.forVersion(id, 1), ({ id }) => id)).toEqual(
        Option.some(memoryNode.id),
      );

      // A version saved from the board has no call to cite.
      yield* goalStates.writePlan(id, { ...plan, summary: "Record Plan versions again" });
      const second = Option.getOrThrow(yield* planMemoryNodes.forVersion(id, 2));
      expect(second.detail).toMatchObject({ planVersion: 2 });
      expect(second.id).not.toBe(memoryNode.id);
      expect(yield* memoryNodes.linksOf(second.id)).toEqual([]);

      expect(yield* planMemoryNodes.forVersion(id, 9)).toEqual(Option.none());
    }),
  );
});
