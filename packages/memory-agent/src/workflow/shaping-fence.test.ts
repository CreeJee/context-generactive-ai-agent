import { it } from "@effect/vitest";
import { Effect, Option, Ref } from "effect";
import { describe, expect } from "vite-plus/test";
import type { JsonValue } from "../json.ts";
import type { RunScope } from "../loop/run.ts";
import { CallResult } from "../loop/scheduler.ts";
import type { WorkflowPhase } from "./contracts.ts";
import { goalRunningFileRefusal, goalShapingFence, goalShapingRefusal } from "./shaping-fence.ts";

const scope: RunScope = {
  threadId: "s",
  runId: "r",
  emit: () => Effect.void,
  inBackground: () => Effect.void,
};

interface TestCall {
  readonly name: string;
  readonly params?: JsonValue;
  /** Whether the call's plan requires approval before running (false for read-only commands that only look). */
  readonly requiresApproval?: boolean;
}

const readOnlyCommand: TestCall = { name: "run_command", requiresApproval: false };
const mutatingCommand: TestCall = { name: "run_command", requiresApproval: true };

/** What the fence decides for one call while the conversation is in `phase`, and how often it read the phase. */
const decide = (phase: WorkflowPhase, call: TestCall) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const fence = goalShapingFence(
      Effect.as(
        Ref.update(reads, (count) => count + 1),
        phase,
      ),
    );
    const admit = yield* Effect.fromNullishOr(fence.admit).pipe(
      Effect.mapError(() => new Error("the fence has no admit")),
      Effect.orDie,
    );
    const requiresApproval = call.requiresApproval ?? true;
    const decision = yield* admit(
      scope,
      { id: "c", name: call.name, params: call.params ?? {} },
      "{}",
      requiresApproval,
    );
    return { decision, reads: yield* Ref.get(reads) };
  });

const refusedWhileShaping = Option.some(CallResult.Refused({ failure: goalShapingRefusal }));
const refusedWhileRunning = Option.some(CallResult.Refused({ failure: goalRunningFileRefusal }));

describe("goalShapingFence", () => {
  it.effect("refuses a call that would change files while the Goal is shaped", () =>
    Effect.gen(function* () {
      for (const name of ["write_file", "edit_file", "delete_file", "run_code", "run_subagent"]) {
        expect((yield* decide("shaping", { name })).decision).toEqual(refusedWhileShaping);
      }
      // A command its plan runs as one that only looks is let through; any other is refused.
      expect((yield* decide("shaping", readOnlyCommand)).decision).toEqual(Option.none());
      expect((yield* decide("shaping", mutatingCommand)).decision).toEqual(refusedWhileShaping);
    }),
  );

  it.effect(
    "refuses direct project file edits while the board is running, leaving commands to the gates",
    () =>
      Effect.gen(function* () {
        expect(goalShapingFence(Effect.succeed("running")).runsBeforeApproval).toBe(true);
        for (const name of [
          "write_file",
          "edit_file",
          "delete_file",
          "write_outside_file",
          "delete_outside_file",
        ]) {
          expect((yield* decide("running", { name })).decision).toEqual(refusedWhileRunning);
        }
        expect(
          (yield* decide("running", {
            name: "run_code",
            params: { code: 'await external_write_file({ path: "a", content: "b" })' },
          })).decision,
        ).toEqual(refusedWhileRunning);
        expect(
          (yield* decide("running", {
            name: "run_code",
            params: { code: 'await external_read_file({ path: "a" })' },
          })).decision,
        ).toEqual(Option.none());
        expect((yield* decide("running", { name: "run_command" })).decision).toEqual(Option.none());
      }),
  );

  it.effect("lets reads through without reading the phase", () =>
    Effect.gen(function* () {
      for (const name of ["read_file", "search_files", "find_memory", "edit_goal", "update_plan"]) {
        expect(yield* decide("shaping", { name })).toEqual({ decision: Option.none(), reads: 0 });
      }
    }),
  );

  it.effect("leaves every other phase to the gates", () =>
    Effect.gen(function* () {
      for (const phase of ["chat", "completed"] as const) {
        expect((yield* decide(phase, { name: "write_file" })).decision).toEqual(Option.none());
      }
    }),
  );
});
