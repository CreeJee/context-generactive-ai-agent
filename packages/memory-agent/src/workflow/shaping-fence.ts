import { Effect, HashSet, Match, Option, Schema } from "effect";
import type { JsonValue } from "../json.ts";
import { asRunFailed, type RunFailed, type RunHook } from "../loop/run.ts";
import { CallResult } from "../loop/scheduler.ts";
import { changesWorkFolder } from "../tools/effects.ts";
import { ToolFailed } from "../tools/failure.ts";
import type { WorkflowPhase } from "./contracts.ts";

export const goalShapingCode = "goal_shaping";

const projectFileEditTools = HashSet.make(
  "write_file",
  "edit_file",
  "delete_file",
  "write_outside_file",
  "delete_outside_file",
);
const externalProjectFileEditPattern =
  /\bexternal_(?:write_file|edit_file|delete_file|write_outside_file|delete_outside_file)(?![A-Za-z0-9_])/;
const decodeCodeParam = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

/** Whether `name` (or a `run_code` program in `params`) directly edits files. */
export const changesProjectFile = ({
  name,
  params,
}: {
  readonly name: string;
  readonly params?: JsonValue;
}) =>
  HashSet.has(projectFileEditTools, name) ||
  (name === "run_code" &&
    Option.exists(decodeCodeParam(params), ({ code }) =>
      externalProjectFileEditPattern.test(code),
    ));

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
    "While the Goal's board is running, direct file edits (write_file, edit_file, delete_file) are refused. Put the file change in the Plan as a card with edit_plan so a card agent makes and verifies it in its worktree.",
  refused: true,
});

const refusalFor = (toolName: string, params?: JsonValue) =>
  Match.type<WorkflowPhase>().pipe(
    Match.when("shaping", () => Option.some(goalShapingRefusal)),
    Match.when("running", () =>
      Option.some(goalRunningFileRefusal).pipe(
        Option.filter(() =>
          changesProjectFile(
            params === undefined ? { name: toolName } : { name: toolName, params },
          ),
        ),
      ),
    ),
    Match.whenOr("chat", "completed", () => Option.none()),
    Match.exhaustive,
  );

/** Evaluates the shaping fence against one tool call, returning any refusal before prompts. */
export const goalShapingAdmit =
  <E extends { readonly message: string }>(phase: Effect.Effect<WorkflowPhase, E>) =>
  (
    toolName: string,
    gated = true,
    params?: JsonValue,
  ): Effect.Effect<Option.Option<ToolFailed>, RunFailed> =>
    changesWorkFolder({ name: toolName, gated })
      ? phase.pipe(Effect.map(refusalFor(toolName, params)), Effect.mapError(asRunFailed))
      : Effect.succeedNone;

/**
 * While the conversation shapes its Goal, refuses each call that can change the work folder
 * (`changesWorkFolder`), and while its board is running refuses direct project file edits
 * (`changesProjectFile`), before any gate reviews it or asks the user. The tools stay offered, so
 * a phase change does not change the request's tools and its prompt cache holds; the phase is read
 * at the call, because the run that starts a Goal enters shaping partway through.
 */
export const goalShapingFence = <E extends { readonly message: string }>(
  phase: Effect.Effect<WorkflowPhase, E>,
): RunHook => {
  const admitTool = goalShapingAdmit(phase);
  return {
    beforeApproval: true,
    admit: (_scope, call, _written, gated) =>
      Effect.map(
        admitTool(call.name, gated, call.params),
        Option.map((failure) => CallResult.Refused({ failure })),
      ),
  };
};
