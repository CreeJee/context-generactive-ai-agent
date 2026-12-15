import { Effect, Function as EffectFunction, HashSet, Match, Option, Schema } from "effect";
import type { JsonValue } from "../json.ts";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { CallResult } from "../loop/scheduler.ts";
import { changesWorkFolder } from "../tools/effects.ts";
import { ToolFailed } from "../tools/failure.ts";
import type { WorkflowPhase } from "./contracts.ts";

export const goalShapingCode = "goal_shaping";

export interface WorkflowToolCall {
  readonly name: string;
  readonly params?: JsonValue;
  /** Whether the call's plan requires approval before running (false for read-only commands that only look). */
  readonly requiresApproval?: boolean;
}

const projectFileEditTools = HashSet.make(
  "write_file",
  "edit_file",
  "delete_file",
  "write_outside_file",
  "delete_outside_file",
);
const externalProjectFileEditPattern =
  /\bexternal_(?:write_file|edit_file|delete_file|write_outside_file|delete_outside_file)(?![A-Za-z0-9_])/;
const decodeProgramCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

/** Whether `call` directly edits project files, or runs a `run_code` program that calls a file editor. */
export const changesProjectFile = (call: Pick<WorkflowToolCall, "name" | "params">) =>
  HashSet.has(projectFileEditTools, call.name) ||
  (call.name === "run_code" &&
    Option.exists(decodeProgramCode(call.params), ({ code }) =>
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

const refusalFor = (call: Pick<WorkflowToolCall, "name" | "params">) =>
  Match.type<WorkflowPhase>().pipe(
    Match.when("shaping", () => Option.some(goalShapingRefusal)),
    Match.when("running", () =>
      Option.liftPredicate(goalRunningFileRefusal, () => changesProjectFile(call)),
    ),
    Match.whenOr("chat", "completed", () => Option.none()),
    Match.exhaustive,
  );

/**
 * Decides whether a tool call in the conversation's current `phase` is refused before any gate
 * reviews it or asks the user: while shaping, refuses each call that can change the work folder
 * (`changesWorkFolder`); while the board is running, refuses direct project file edits
 * (`changesProjectFile`). Reads `phase` only for calls that can change the work folder.
 */
export const refuseWorkflowToolCall: {
  (
    call: WorkflowToolCall,
  ): <E>(phase: Effect.Effect<WorkflowPhase, E>) => Effect.Effect<Option.Option<ToolFailed>, E>;
  <E>(
    phase: Effect.Effect<WorkflowPhase, E>,
    call: WorkflowToolCall,
  ): Effect.Effect<Option.Option<ToolFailed>, E>;
} = EffectFunction.dual(
  2,
  <E>(
    phase: Effect.Effect<WorkflowPhase, E>,
    call: WorkflowToolCall,
  ): Effect.Effect<Option.Option<ToolFailed>, E> =>
    phase.pipe(
      Effect.map(refusalFor(call)),
      Effect.when(
        Effect.succeed(
          changesWorkFolder({
            name: call.name,
            gated: call.requiresApproval ?? true,
          }),
        ),
      ),
      Effect.map(Option.flatten),
    ),
);

/**
 * Attaches {@link refuseWorkflowToolCall} to a run as a `RunHook` before approval and gates.
 * The tools stay offered so a phase change does not invalidate the prompt cache, and the phase is
 * read at the call because a run that starts a Goal enters shaping partway through.
 */
export const goalShapingFence = <E extends { readonly message: string }>(
  phase: Effect.Effect<WorkflowPhase, E>,
): RunHook => ({
  runsBeforeApproval: true,
  admit: (_scope, call, _written, requiresApproval) =>
    refuseWorkflowToolCall(phase, {
      name: call.name,
      params: call.params,
      requiresApproval,
    }).pipe(
      Effect.map(Option.map((failure) => CallResult.Refused({ failure }))),
      Effect.mapError(asRunFailed),
    ),
});
