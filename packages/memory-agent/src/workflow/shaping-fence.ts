import { Effect, Option } from "effect";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { CallResult } from "../loop/scheduler.ts";
import { changesWorkFolder } from "../tools/effects.ts";
import { ToolFailed } from "../tools/failure.ts";
import type { WorkflowPhase } from "./contracts.ts";

export const goalShapingCode = "goal_shaping";

/** What the model reads in place of a result for a call the fence refused. */
export const goalShapingRefusal = ToolFailed.make({
  code: goalShapingCode,
  tag: "GoalShaping",
  detail:
    "While the Goal is being shaped, calls that can change the project's files are refused: writing or deleting files, commands that do more than look, skills, programs, subagents and delegation. Read and search the project, run commands that only look, and put the change in the Plan as a card; card agents make it once the Plan is approved.",
  refused: true,
});

/**
 * While the conversation shapes its Goal, refuses each call that can change the work folder
 * (`changesWorkFolder`), before any gate reviews it or asks the user. The tools stay offered, so a
 * phase change does not change the request's tools and its prompt cache holds; the phase is read at
 * the call, because the run that starts a Goal enters shaping partway through.
 */
export const goalShapingFence = <E extends { readonly message: string }>(
  phase: Effect.Effect<WorkflowPhase, E>,
): RunHook => ({
  admit: (_scope, call, _written, gated) =>
    changesWorkFolder({ name: call.name, gated })
      ? phase.pipe(
          Effect.map((current) =>
            current === "shaping"
              ? Option.some(CallResult.Refused({ failure: goalShapingRefusal }))
              : Option.none(),
          ),
          Effect.mapError(asRunFailed),
        )
      : Effect.succeedNone,
});
