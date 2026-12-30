import * as Num from "effect/Number";
import { it } from "@effect/vitest";
import { Effect, Option, Ref } from "effect";
import { describe, expect } from "vite-plus/test";
import type { GoalPhase } from "./contracts.ts";
import {
  boardRunningFileRefusal,
  goalPlanningRefusal,
  refuseToolOutsideGoalPhase,
  type GoalPhaseToolCall,
} from "./tool-refusal.ts";

const readOnlyCommand: GoalPhaseToolCall = { name: "run_command", requiresApproval: false };
const mutatingCommand: GoalPhaseToolCall = { name: "run_command", requiresApproval: true };

/** Runs `refuseToolOutsideGoalPhase` against `phase` and counts how often `phase` was read. */
const refuseInPhase = (phase: GoalPhase, call: GoalPhaseToolCall) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const currentPhase = Effect.as(Ref.update(reads, Num.increment), phase);
    const refusal = yield* refuseToolOutsideGoalPhase(currentPhase, call);
    return { refusal, reads: yield* Ref.get(reads) };
  });

describe("refuseToolOutsideGoalPhase", () => {
  it.effect("refuses a call that would change files while planning the Goal", () =>
    Effect.gen(function* () {
      for (const name of ["write_file", "edit_file", "delete_file", "run_code", "run_subagent"]) {
        expect((yield* refuseInPhase("planning", { name })).refusal).toEqual(
          Option.some(goalPlanningRefusal),
        );
      }
      // A command its plan runs as one that only looks is let through; any other is refused.
      expect((yield* refuseInPhase("planning", readOnlyCommand)).refusal).toEqual(Option.none());
      expect((yield* refuseInPhase("planning", mutatingCommand)).refusal).toEqual(
        Option.some(goalPlanningRefusal),
      );
    }),
  );

  it.effect(
    "refuses direct project file edits while the board is running, leaving commands to approval hooks",
    () =>
      Effect.gen(function* () {
        for (const name of [
          "write_file",
          "edit_file",
          "delete_file",
          "write_outside_file",
          "delete_outside_file",
        ]) {
          expect((yield* refuseInPhase("running", { name })).refusal).toEqual(
            Option.some(boardRunningFileRefusal),
          );
        }
        expect(
          (yield* refuseInPhase("running", {
            name: "run_code",
            params: { code: 'await external_write_file({ path: "a", content: "b" })' },
          })).refusal,
        ).toEqual(Option.some(boardRunningFileRefusal));
        expect(
          (yield* refuseInPhase("running", {
            name: "run_code",
            params: { code: "const write = external_edit_file; await write({});" },
          })).refusal,
        ).toEqual(Option.some(boardRunningFileRefusal));
        expect(
          (yield* refuseInPhase("running", {
            name: "run_code",
            params: { code: 'await globalThis["external_delete_file"]?.({});' },
          })).refusal,
        ).toEqual(Option.some(boardRunningFileRefusal));
        expect(
          (yield* refuseInPhase("running", {
            name: "run_code",
            params: {
              code: [
                "// external_write_file in comment",
                'await external_search_files({ pattern: "external_write_file" });',
                'await external_read_file({ path: "a" });',
              ].join("\n"),
            },
          })).refusal,
        ).toEqual(Option.none());
        expect((yield* refuseInPhase("running", mutatingCommand)).refusal).toEqual(Option.none());
      }),
  );

  it.effect("lets reads through without reading the phase", () =>
    Effect.gen(function* () {
      for (const name of ["read_file", "search_files", "find_memory", "edit_goal", "write_plan"]) {
        expect(yield* refuseInPhase("planning", { name })).toEqual({
          refusal: Option.none(),
          reads: 0,
        });
      }
    }),
  );

  it.effect("leaves every other phase to approval hooks", () =>
    Effect.gen(function* () {
      for (const phase of ["chat", "completed"] as const) {
        expect((yield* refuseInPhase(phase, { name: "write_file" })).refusal).toEqual(
          Option.none(),
        );
      }
    }),
  );
});
