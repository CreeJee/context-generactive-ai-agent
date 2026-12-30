import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import type { JsonValue } from "../src/json.ts";
import { verificationRecorder } from "../src/goal-board/goal-task-agent-runner.ts";
import { BoardTools } from "../src/goal-board/tools.ts";
import { VerificationResult } from "../src/goal-board/goal-task-agent.ts";
import { VerdictFailure } from "../src/goal-board/goal-task-failure-reasons.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

testAgent()("board tools", (it) => {
  it.effect("a session whose Goal is not a board: the read says so, a change is refused", () =>
    Effect.gen(function* () {
      const { session } = yield* TestEnv;
      const tools = (yield* BoardTools).toolsFor(session.id, "run-1");
      const call = (index: number, params: JsonValue) =>
        Effect.flatMap(Effect.fromNullishOr(tools[index]), (tool) => tool.prepare(params)).pipe(
          Effect.flatMap((run) => run({ toolCallId: "call-1" })),
        );
      expect(yield* call(0, {})).toEqual({ error: "board_not_running" });
      expect(yield* call(1, { edit: { action: "cancel", goalTaskId: "missing" } })).toEqual({
        error: "board_intent_refused",
        reason: "board_not_running",
      });
    }),
  );

  it.effect("record_verification_result records pass or fail with evidence or a reason", () =>
    Effect.gen(function* () {
      const recorded = Effect.fnUntraced(function* (params: JsonValue) {
        const recorder = yield* verificationRecorder;
        const run = yield* Effect.orDie(recorder.runTool.prepare(params));
        expect(yield* Effect.orDie(run({ toolCallId: "call-1" }))).toEqual({ recorded: true });
        return yield* recorder.result;
      });
      expect(yield* recorded({ passed: true, evidence: ["tests pass"] })).toEqual(
        Option.some(VerificationResult.Passed({ evidence: ["tests pass"] })),
      );
      expect(yield* recorded({ passed: false, evidence: ["a", "b"] })).toEqual(
        Option.some(
          VerificationResult.Failed({
            failure: VerdictFailure.cases.Rejected.make({ note: "a; b" }),
          }),
        ),
      );
      expect(yield* recorded({ passed: false, evidence: ["a"], reason: "missing docs" })).toEqual(
        Option.some(
          VerificationResult.Failed({
            failure: VerdictFailure.cases.Rejected.make({ note: "missing docs" }),
          }),
        ),
      );
    }),
  );
});
