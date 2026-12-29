import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { JsonValue } from "../../src/json.ts";
import { AgUiEvent } from "../../src/loop/chunks.ts";
import { workflowPhaseRefusalCode } from "../../src/workflow/tool-refusal.ts";
import { BoardAuthor } from "../../src/workflow/goal-task.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { sendStatement, toolResults } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { agentChat, current, freshSession } from "./tab.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const callFrom = (
  sessionId: string,
  runId: string,
  tool: string,
  input: JsonValue,
  targetPath: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const args = yield* encodeJson(input);
    const events = yield* sendStatement(sessionId, runId, `call ${tool} ${args}`);
    return {
      events,
      answer: toolResults(events).join("\n"),
      fileExists: yield* fs.exists(targetPath),
    };
  });

/** The model writes `name` in the project; what the call answered, and whether the file exists. */
const writeFrom = (sessionId: string, name: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { project } = yield* TestEnv;
    return yield* callFrom(
      sessionId,
      `${sessionId}-${name}`,
      "write_file",
      { path: name, content: "memo\n" },
      path.join(project.root, name),
    );
  });

const startRunningBoard = (sessionId: string) =>
  current(
    Effect.flatMap(Workflows, (workflows) =>
      Effect.gen(function* () {
        yield* workflows.writeGoal(sessionId, {
          statement: "Ship the change through a Goal task",
          expectedResults: [{ id: "O1", text: "Goal task completed" }],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [],
          status: "active",
        });
        yield* workflows.writePlan(sessionId, {
          summary: "One Goal task",
          status: "ready",
          risks: [],
          openQuestions: [],
          goalTasks: [
            {
              id: "p1",
              title: "Write memo",
              description: "Write the memo from the Goal task",
              dependsOn: [],
              acceptanceCriteria: ["Memo exists"],
              ruleRefs: [],
              expectedResults: ["O1"],
            },
          ],
        });
        yield* workflows.setGoalTaskSuspended(
          sessionId,
          { goalTaskId: "p1", suspended: true },
          BoardAuthor.cases.User.make({}),
        );
        yield* workflows.move(sessionId, "run");
      }),
    ),
  );

testAgent({ testProvider: {} })("workflow tool refusal", (it) => {
  it.effect(
    "a run that plans the Goal or runs its board is refused a direct file write, and plain chat is not",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const agent = yield* agentChat;

        const { project } = yield* TestEnv;
        const path = yield* Path.Path;

        const planningSession = yield* freshSession;
        yield* agent.moveWorkflow(planningSession, "goal");
        const planningWrite = yield* writeFrom(planningSession, "planning-memo.md");
        expect(planningWrite.answer).toContain(workflowPhaseRefusalCode);
        expect(planningWrite.fileExists).toBe(false);

        const planningCommand = yield* callFrom(
          planningSession,
          `${planningSession}-cmd`,
          "run_command",
          { script: "touch planning-cmd.txt" },
          path.join(project.root, "planning-cmd.txt"),
        );
        expect(planningCommand.answer).toContain(workflowPhaseRefusalCode);
        expect(planningCommand.fileExists).toBe(false);
        expect(planningCommand.events.at(-1)).toSatisfy(
          (last) => AgUiEvent.guards.RUN_FINISHED(last) && last.outcome?.type !== "interrupt",
        );

        const runningSession = yield* freshSession;
        yield* startRunningBoard(runningSession);
        const runningWrite = yield* writeFrom(runningSession, "running-memo.md");
        expect(runningWrite.answer).toContain(workflowPhaseRefusalCode);
        expect(runningWrite.fileExists).toBe(false);

        const outsideTarget = path.join(project.root, "running-outside.md");
        const outsideWrite = yield* callFrom(
          runningSession,
          `${runningSession}-outside`,
          "write_outside_file",
          { path: outsideTarget, content: "memo\n" },
          outsideTarget,
        );
        expect(outsideWrite.answer).toContain(workflowPhaseRefusalCode);
        expect(outsideWrite.fileExists).toBe(false);

        const programWrite = yield* callFrom(
          runningSession,
          `${runningSession}-program`,
          "run_code",
          { code: 'await external_write_file({ path: "running-program.md", content: "memo\\n" })' },
          path.join(project.root, "running-program.md"),
        );
        expect(programWrite.answer).toContain(workflowPhaseRefusalCode);
        expect(programWrite.fileExists).toBe(false);

        const dynamicProgramWrite = yield* callFrom(
          runningSession,
          `${runningSession}-dynamic`,
          "run_code",
          {
            code: 'await globalThis[["external", "write", "file"].join("_")]({ path: "running-dynamic.md", content: "memo\\n" })',
          },
          path.join(project.root, "running-dynamic.md"),
        );
        expect(dynamicProgramWrite.answer).toContain(workflowPhaseRefusalCode);
        expect(dynamicProgramWrite.fileExists).toBe(false);

        const chatSession = yield* freshSession;
        const chatWrite = yield* writeFrom(chatSession, "chat-memo.md");
        expect(chatWrite.answer).not.toContain(workflowPhaseRefusalCode);
        expect(chatWrite.fileExists).toBe(true);
      }),
  );
});
