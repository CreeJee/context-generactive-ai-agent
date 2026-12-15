import { Effect, Function as EffectFunction, HashSet, Match, Option } from "effect";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { CallResult } from "../loop/scheduler.ts";
import { changesWorkFolder } from "../tools/effects.ts";
import { ToolFailed } from "../tools/failure.ts";
import type { WorkflowPhase } from "./contracts.ts";

export const goalShapingCode = "goal_shaping";

const projectFileEditTools = HashSet.make("write_file", "edit_file", "delete_file");

/** Whether `name` directly edits files in the project's work folder. */
export const changesProjectFile = (name: string) => HashSet.has(projectFileEditTools, name);

/** What the model reads in place of a result for a call the fence refused while shaping. */
export const goalShapingRefusal = ToolFailed.make({
  code: goalShapingCode,
  tag: "GoalShaping",
  detail:
    "While the Goal is being shaped, calls that can change the project's files are refused: writing or deleting files, commands that do more than look, skills, programs, subagents and delegation. Read and search the project, run commands that only look, and put the change in the Plan as a card; card agents make it once the Plan is approved.",
  refused: true,
});

/** What the model reads in place of a result for a direct file edit refused while the board runs. */
export const goalRunningFileRefusal = ToolFailed.make({
  code: goalShapingCode,
  tag: "GoalShaping",
  detail:
    "While the Goal's board is running, direct file edits (write_file, edit_file, delete_file) are refused. Put the file change on the board as a card with edit_plan or edit_kanban_board so a card agent makes and verifies it in its worktree; use run_command only for environment work (git state, package installs, running checks).",
  refused: true,
});

const refusalFor = (toolName: string) =>
  Match.type<WorkflowPhase>().pipe(
    Match.when("shaping", () => Option.some(goalShapingRefusal)),
    Match.when("running", () =>
      Option.some(goalRunningFileRefusal).pipe(Option.filter(() => changesProjectFile(toolName))),
    ),
    Match.whenOr("chat", "completed", () => Option.none()),
    Match.exhaustive,
  );

/**
 * While the conversation shapes its Goal, refuses each call that can change the work folder
 * (`changesWorkFolder`), and while its board is running refuses direct project file edits
 * (`changesProjectFile`), before any gate reviews it or asks the user. The tools stay offered, so
 * a phase change does not change the request's tools and its prompt cache holds; the phase is read
 * at the call, because the run that starts a Goal enters shaping partway through.
 */
export const goalShapingFence = <E extends { readonly message: string }>(
  phase: Effect.Effect<WorkflowPhase, E>,
): RunHook => ({
  admit: (_scope, call, _written, gated) => {
    if (!changesWorkFolder({ name: call.name, gated })) return Effect.succeedNone;
    return phase.pipe(
      Effect.map(
        EffectFunction.flow(
          refusalFor(call.name),
          Option.map((failure) => CallResult.Refused({ failure })),
        ),
      ),
      Effect.mapError(asRunFailed),
    );
  },
});
