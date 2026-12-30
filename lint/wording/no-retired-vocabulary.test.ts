import { describe, it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";
import rule from "./rules/no-retired-vocabulary.ts";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

tester.run("no-retired-vocabulary", rule, {
  valid: [
    'const runTests = (sessionId: string, runId: string) => [sessionId, runId, "Run tests step by step"];',
    "const result = event.outcome; const stepByStep = runGoalTask();",
    { filename: "src/runs/chunks.ts", code: "const event = { outcome: result };" },
  ],
  invalid: [
    "type GoalRun = string;",
    "type GoalTaskRuns = string[];",
    'const config = { "goal_run": 1 };',
    "interface Plan { firstPlanStepId: string }",
    'tool("read_goal_outcome", {});',
    'const toolSpec = {name: "start_run_loop"};',
    "function saveGoalTaskRun() {}",
    "const commandOutcome = 1;",
  ].map((code) => ({ code, errors: [{ messageId: "retired" }] })),
});
