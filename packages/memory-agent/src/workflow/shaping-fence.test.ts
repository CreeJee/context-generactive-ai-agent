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

/** What the fence decides for one call while the conversation is in `phase`, and how often it read the phase. */
const decide = (phase: WorkflowPhase, name: string, gated: boolean, params: JsonValue = {}) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const fence = goalShapingFence(
      Effect.as(
        Ref.update(reads, (count) => count + 1),
        phase,
      ),
    );
    const admit = fence.admit;
    if (admit === undefined) return yield* Effect.die("the fence has no admit");
    const decision = yield* admit(scope, { id: "c", name, params }, "{}", gated);
    return { decision, reads: yield* Ref.get(reads) };
  });

const refused = Option.some(CallResult.Refused({ failure: goalShapingRefusal }));
const refusedRunning = Option.some(CallResult.Refused({ failure: goalRunningFileRefusal }));

describe("goalShapingFence", () => {
  it.effect("refuses a call that would change files while the Goal is shaped", () =>
    Effect.gen(function* () {
      for (const name of ["write_file", "edit_file", "delete_file", "run_code", "run_subagent"]) {
        expect((yield* decide("shaping", name, true)).decision).toEqual(refused);
      }
      // A command its plan runs as one that only looks is let through; any other is refused.
      expect((yield* decide("shaping", "run_command", false)).decision).toEqual(Option.none());
      expect((yield* decide("shaping", "run_command", true)).decision).toEqual(refused);
    }),
  );

  it.effect(
    "refuses direct project file edits while the board is running, leaving commands to the gates",
    () =>
      Effect.gen(function* () {
        expect(goalShapingFence(Effect.succeed("running")).beforeApproval).toBe(true);
        for (const name of [
          "write_file",
          "edit_file",
          "delete_file",
          "write_outside_file",
          "delete_outside_file",
        ]) {
          expect((yield* decide("running", name, true)).decision).toEqual(refusedRunning);
        }
        expect(
          (yield* decide("running", "run_code", true, {
            code: 'await external_write_file({ path: "a", content: "b" })',
          })).decision,
        ).toEqual(refusedRunning);
        expect(
          (yield* decide("running", "run_code", true, {
            code: 'await external_read_file({ path: "a" })',
          })).decision,
        ).toEqual(Option.none());
        expect((yield* decide("running", "run_command", true)).decision).toEqual(Option.none());
      }),
  );

  it.effect("lets reads through without reading the phase", () =>
    Effect.gen(function* () {
      for (const name of ["read_file", "search_files", "find_memory", "edit_goal", "update_plan"]) {
        expect(yield* decide("shaping", name, true)).toEqual({ decision: Option.none(), reads: 0 });
      }
    }),
  );

  it.effect("leaves every other phase to the gates", () =>
    Effect.gen(function* () {
      for (const phase of ["chat", "completed"] as const) {
        expect((yield* decide(phase, "write_file", true)).decision).toEqual(Option.none());
      }
    }),
  );
});
