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
  createdPath: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const args = yield* encodeJson(input);
    const events = yield* runTurn(sessionId, turnId, `call ${tool} ${args}`);
    return {
      events,
      answer: toolResults(events).join("\n"),
      written: yield* fs.exists(createdPath),
    };
  });

/** The model writes `name` in the project; what the call answered, and whether the file is there. */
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

testAgent({ testProvider: {} })("the Goal shaping fence", (it) => {
  it.effect(
    "a run that shapes the Goal or runs its board is refused a direct file write, and plain chat is not",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const agent = yield* agentChat;

        const { project } = yield* TestEnv;
        const path = yield* Path.Path;

        const shaping = yield* freshSession;
        yield* agent.moveWorkflow(shaping, "goal");
        const refused = yield* writeFrom(shaping, "shaping-memo.md");
        expect(refused.answer).toContain(goalShapingCode);
        expect(refused.written).toBe(false);

        const refusedCommand = yield* callFrom(
          shaping,
          `${shaping}-cmd`,
          "run_command",
          { script: "touch shaping-cmd.txt" },
          path.join(project.root, "shaping-cmd.txt"),
        );
        expect(refusedCommand.answer).toContain(goalShapingCode);
        expect(refusedCommand.written).toBe(false);
        expect(refusedCommand.events.at(-1)).toSatisfy(
          (last) => AgUiEvent.guards.RUN_FINISHED(last) && last.outcome?.type !== "interrupt",
        );

        const running = yield* freshSession;
        yield* current(
          Effect.flatMap(Workflows, (workflows) =>
            Effect.gen(function* () {
              yield* workflows.updateGoal(running, {
                statement: "Ship the change through a card",
                outcomes: [{ id: "O1", text: "Card completed" }],
                constraints: [],
                nonGoals: [],
                assumptions: [],
                openQuestions: [],
                status: "active",
              });
              yield* workflows.updatePlan(running, {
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
              yield* workflows.move(running, "run");
            }),
          ),
        );
        const refusedRunning = yield* writeFrom(running, "running-memo.md");
        expect(refusedRunning.answer).toContain(goalShapingCode);
        expect(refusedRunning.written).toBe(false);

        const outsideTarget = path.join(project.root, "running-outside.md");
        const refusedOutside = yield* callFrom(
          running,
          `${running}-outside`,
          "write_outside_file",
          { path: outsideTarget, content: "memo\n" },
          outsideTarget,
        );
        expect(refusedOutside.answer).toContain(goalShapingCode);
        expect(refusedOutside.written).toBe(false);

        const programTarget = path.join(project.root, "running-program.md");
        const refusedProgram = yield* callFrom(
          running,
          `${running}-program`,
          "run_code",
          { code: 'await external_write_file({ path: "running-program.md", content: "memo\\n" })' },
          programTarget,
        );
        expect(refusedProgram.answer).toContain(goalShapingCode);
        expect(refusedProgram.written).toBe(false);

        const dynamicTarget = path.join(project.root, "running-dynamic.md");
        const refusedDynamicProgram = yield* callFrom(
          running,
          `${running}-dynamic`,
          "run_code",
          {
            code: 'await globalThis[["external", "write", "file"].join("_")]({ path: "running-dynamic.md", content: "memo\\n" })',
          },
          dynamicTarget,
        );
        expect(refusedDynamicProgram.answer).toContain(goalShapingCode);
        expect(refusedDynamicProgram.written).toBe(false);

        const chat = yield* freshSession;
        const written = yield* writeFrom(chat, "chat-memo.md");
        expect(written.answer).not.toContain(goalShapingCode);
        expect(written.written).toBe(true);
      }),
  );
});
