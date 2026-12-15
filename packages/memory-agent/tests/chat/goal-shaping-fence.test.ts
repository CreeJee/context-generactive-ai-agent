import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import type { JsonValue } from "../../src/json.ts";
import { AgUiEvent } from "../../src/loop/chunks.ts";
import { goalShapingCode } from "../../src/workflow/shaping-fence.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { runTurn, toolResults } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { agentChat, current, freshSession } from "./tab.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const callFrom = (
  sessionId: string,
  turnId: string,
  tool: string,
  input: JsonValue,
  targetPath: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const args = yield* encodeJson(input);
    const events = yield* runTurn(sessionId, turnId, `call ${tool} ${args}`);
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
        yield* workflows.updateGoal(sessionId, {
          statement: "Ship the change through a card",
          outcomes: [{ id: "O1", text: "Card completed" }],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [],
          status: "active",
        });
        yield* workflows.updatePlan(sessionId, {
          summary: "One card",
          status: "ready",
          risks: [],
          openQuestions: [],
          steps: [
            {
              id: "p1",
              title: "Write memo",
              description: "Write the memo from the card",
              dependsOn: [],
              acceptanceCriteria: ["Memo exists"],
              ruleRefs: [],
              outcomes: ["O1"],
            },
          ],
        });
        yield* workflows.move(sessionId, "run");
      }),
    ),
  );

testAgent({ testProvider: {} })("the Goal shaping fence", (it) => {
  it.effect(
    "a run that shapes the Goal or runs its board is refused a direct file write, and plain chat is not",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const agent = yield* agentChat;

        const { project } = yield* TestEnv;
        const path = yield* Path.Path;

        const shapingSession = yield* freshSession;
        yield* agent.moveWorkflow(shapingSession, "goal");
        const shapingWrite = yield* writeFrom(shapingSession, "shaping-memo.md");
        expect(shapingWrite.answer).toContain(goalShapingCode);
        expect(shapingWrite.fileExists).toBe(false);

        const shapingCommand = yield* callFrom(
          shapingSession,
          `${shapingSession}-cmd`,
          "run_command",
          { script: "touch shaping-cmd.txt" },
          path.join(project.root, "shaping-cmd.txt"),
        );
        expect(shapingCommand.answer).toContain(goalShapingCode);
        expect(shapingCommand.fileExists).toBe(false);
        expect(shapingCommand.events.at(-1)).toSatisfy(
          (last) => AgUiEvent.guards.RUN_FINISHED(last) && last.outcome?.type !== "interrupt",
        );

        const runningSession = yield* freshSession;
        yield* startRunningBoard(runningSession);
        const runningWrite = yield* writeFrom(runningSession, "running-memo.md");
        expect(runningWrite.answer).toContain(goalShapingCode);
        expect(runningWrite.fileExists).toBe(false);

        const outsideTarget = path.join(project.root, "running-outside.md");
        const outsideWrite = yield* callFrom(
          runningSession,
          `${runningSession}-outside`,
          "write_outside_file",
          { path: outsideTarget, content: "memo\n" },
          outsideTarget,
        );
        expect(outsideWrite.answer).toContain(goalShapingCode);
        expect(outsideWrite.fileExists).toBe(false);

        const programWrite = yield* callFrom(
          runningSession,
          `${runningSession}-program`,
          "run_code",
          { code: 'await external_write_file({ path: "running-program.md", content: "memo\\n" })' },
          path.join(project.root, "running-program.md"),
        );
        expect(programWrite.answer).toContain(goalShapingCode);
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
        expect(dynamicProgramWrite.answer).toContain(goalShapingCode);
        expect(dynamicProgramWrite.fileExists).toBe(false);

        const chatSession = yield* freshSession;
        const chatWrite = yield* writeFrom(chatSession, "chat-memo.md");
        expect(chatWrite.answer).not.toContain(goalShapingCode);
        expect(chatWrite.fileExists).toBe(true);
      }),
  );
});
