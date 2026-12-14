import { Effect, FileSystem, Path, Schema } from "effect";
import { expect } from "vite-plus/test";
import { goalShapingCode } from "../../src/workflow/shaping-fence.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import { runTurn, toolResults } from "../support/chat-client.ts";
import { selectTestModel } from "../support/provider.ts";
import { TestEnv, testAgent } from "../support/test-env.ts";
import { agentChat, current, freshSession } from "./tab.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The model writes `name` in the project; what the call answered, and whether the file is there. */
const writeFrom = (sessionId: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { project } = yield* TestEnv;
    const args = yield* encodeJson({ path: name, content: "memo\n" });
    const events = yield* runTurn(sessionId, `${sessionId}-${name}`, `call write_file ${args}`);
    return {
      answer: toolResults(events).join("\n"),
      written: yield* fs.exists(path.join(project.root, name)),
    };
  });

testAgent({ testProvider: {} })("the Goal shaping fence", (it) => {
  it.effect(
    "a run that shapes the Goal or runs its board is refused a direct file write, and plain chat is not",
    () =>
      Effect.gen(function* () {
        yield* current(selectTestModel());
        const agent = yield* agentChat;

        const shaping = yield* freshSession;
        yield* agent.moveWorkflow(shaping, "goal");
        const refused = yield* writeFrom(shaping, "shaping-memo.md");
        expect(refused.answer).toContain(goalShapingCode);
        expect(refused.written).toBe(false);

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

        const chat = yield* freshSession;
        const written = yield* writeFrom(chat, "chat-memo.md");
        expect(written.answer).not.toContain(goalShapingCode);
        expect(written.written).toBe(true);
      }),
  );
});
