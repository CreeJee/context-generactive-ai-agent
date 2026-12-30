import { Effect, Option, Schema } from "effect";
import { expect } from "vite-plus/test";
import { MemoryEntries } from "../../src/memory/entries.ts";
import { PlanMemoryEntries } from "../../src/goals/plan-memory-entries.ts";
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

testAgent()("PlanMemoryEntries", (it) => {
  it.effect("a Plan version's memory entry holds the Plan and cites the call that saved it", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const id = yield* freshSession;
      const memoryEntries = yield* MemoryEntries;
      const planMemoryEntries = yield* PlanMemoryEntries;
      const goalStates = yield* GoalStates;
      yield* goalStates.writeGoal(id, goal);
      const runId = `${id}:run`;
      yield* sqlRun(
        "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'running', 1)",
        runId,
        id,
      );
      // The model's write_plan call, as the recorder writes it before the tool runs.
      const call = yield* memoryEntries.append({
        projectId: env.project.id,
        sessionId: id,
        runId,
        kind: "tool_call",
        text: plan.summary,
        detail: { toolName: "write_plan", toolCallId: "call-write_plan" },
      });
      const tools = (yield* GoalTools).toolsFor(id, "planning", runId);
      yield* callTool(tools, "write_plan", plan);

      const first = yield* planMemoryEntries.forVersion(id, 1);
      const memoryEntry = Option.getOrThrow(first);
      expect(memoryEntry).toMatchObject({
        kind: "plan",
        runId,
        detail: { planVersion: 1 },
      });
      const saved = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ version: Schema.Int, summary: Schema.String })),
      )(memoryEntry.text);
      expect(saved).toEqual({ version: 1, summary: plan.summary });
      const memoryLinks = yield* memoryEntries.linksOf(memoryEntry.id);
      expect(memoryLinks.map(({ fromId, toId, kind }) => ({ fromId, toId, kind }))).toEqual([
        { fromId: memoryEntry.id, toId: call.id, kind: "cites" },
      ]);

      // Written once: a Goal task that starts later, after Goal tasks moved, gets the same memory entry.
      yield* goalStates.move(id, "run");
      expect(Option.map(yield* planMemoryEntries.forVersion(id, 1), ({ id }) => id)).toEqual(
        Option.some(memoryEntry.id),
      );

      // A version saved from the board has no call to cite.
      yield* goalStates.writePlan(id, { ...plan, summary: "Record Plan versions again" });
      const second = Option.getOrThrow(yield* planMemoryEntries.forVersion(id, 2));
      expect(second.detail).toMatchObject({ planVersion: 2 });
      expect(second.id).not.toBe(memoryEntry.id);
      expect(yield* memoryEntries.linksOf(second.id)).toEqual([]);

      expect(yield* planMemoryEntries.forVersion(id, 9)).toEqual(Option.none());
    }),
  );
});
