import {
  Effect,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Match,
  Option,
  Schema,
} from "effect";
import { externalToolsIn } from "../code-execution/written-strings.ts";
import type { JsonValue } from "../json.ts";
import { asRunFailed, type RunHook } from "../run-loop/run.ts";
import { changesWorkFolder } from "../tools/effects.ts";
import { ToolFailed } from "../tools/failure.ts";
import type { GoalPhase } from "./contracts.ts";

export const goalPhaseRefusalCode = "goal_phase_refused";

export interface GoalPhaseToolCall {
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
const decodeProgramCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

const mentionsProjectFileEditTool = (code: string) =>
  Iterable.some(projectFileEditTools, (tool) => code.includes(`external_${tool}`));

const programReferencesProjectFileEdit = (params: JsonValue | undefined): Effect.Effect<boolean> =>
  decodeProgramCode(params).pipe(
    Option.filter(({ code }) => mentionsProjectFileEditTool(code)),
    Option.match({
      onNone: () => Effect.succeed(false),
      onSome: ({ code }) =>
        externalToolsIn(code).pipe(
          Effect.map((referencedTools) =>
            Iterable.some(projectFileEditTools, (tool) => HashSet.has(referencedTools, tool)),
          ),
          Effect.catchTags({
            // Unparseable code cannot execute in QuickJS; let the sandbox report its SyntaxError.
            CodeNotParsed: () => Effect.succeed(false),
            // Fail closed when the runtime parser binary cannot load.
            CodeParserUnavailable: () => Effect.succeed(true),
          }),
        ),
    }),
  );

/** Whether `call` directly edits project files, or runs a `run_code` program whose AST references a file editor. */
const changesProjectFile = (
  call: Pick<GoalPhaseToolCall, "name" | "params">,
): Effect.Effect<boolean> =>
  Match.value(call.name).pipe(
    Match.when(
      (name) => HashSet.has(projectFileEditTools, name),
      () => Effect.succeed(true),
    ),
    Match.when("run_code", () => programReferencesProjectFileEdit(call.params)),
    Match.orElse(() => Effect.succeed(false)),
  );

/** What the model reads in place of a result for a call refused while planning the Goal. */
export const goalPlanningRefusal = ToolFailed.make({
  code: goalPhaseRefusalCode,
  tag: "GoalPhaseRefused",
  detail:
    "While planning the Goal, calls that can change the project's files are refused: writing or deleting files, commands that do more than look, skills, programs, subagents and delegation. Read and search the project, run commands that only look, and put the change in the Plan as a Goal task; Goal task agents make it once the Plan is approved.",
  refused: true,
});

/** What the model reads in place of a result for a direct file edit refused while the board runs. */
export const boardRunningFileRefusal = ToolFailed.make({
  code: goalPhaseRefusalCode,
  tag: "GoalPhaseRefused",
  detail:
    "While the Goal's board is running, direct file edits (write_file, edit_file, delete_file) are refused. Put the file change in the Plan as a Goal task with edit_plan so a Goal task agent makes and verifies it in its worktree.",
  refused: true,
});

const refusalFor = (call: Pick<GoalPhaseToolCall, "name" | "params">) =>
  Match.type<GoalPhase>().pipe(
    Match.when("planning", () => Effect.succeedSome(goalPlanningRefusal)),
    Match.when("running", () =>
      Effect.map(changesProjectFile(call), (editsProjectFile) =>
        Option.liftPredicate(boardRunningFileRefusal, () => editsProjectFile),
      ),
    ),
    Match.whenOr("chat", "completed", () => Effect.succeedNone),
    Match.exhaustive,
  );

/**
 * Decides whether a tool call in the conversation's current `phase` is refused before any approval
 * hook reviews it or asks the user: while planning, refuses each call that can change the work
 * folder (`changesWorkFolder`); while the board is running, refuses direct project file edits
 * (`changesProjectFile`). Reads `phase` only for calls that can change the work folder.
 */
export const refuseToolOutsideGoalPhase: {
  (
    call: GoalPhaseToolCall,
  ): <E>(phase: Effect.Effect<GoalPhase, E>) => Effect.Effect<Option.Option<ToolFailed>, E>;
  <E>(
    phase: Effect.Effect<GoalPhase, E>,
    call: GoalPhaseToolCall,
  ): Effect.Effect<Option.Option<ToolFailed>, E>;
} = EffectFunction.dual(
  2,
  <E>(
    phase: Effect.Effect<GoalPhase, E>,
    call: GoalPhaseToolCall,
  ): Effect.Effect<Option.Option<ToolFailed>, E> =>
    phase.pipe(
      Effect.flatMap(refusalFor(call)),
      Effect.when(
        Effect.succeed(
          changesWorkFolder({
            name: call.name,
            requiresApproval: call.requiresApproval ?? true,
          }),
        ),
      ),
      Effect.map(Option.flatten),
    ),
);

/**
 * Attaches {@link refuseToolOutsideGoalPhase} to a run as a `RunHook` before approval prompts and hooks.
 * The tools stay offered so a phase change does not invalidate the prompt cache, and the phase is
 * read at the call because a run that starts a Goal enters planning partway through.
 */
export const createGoalPhaseRefusalHook = <E extends { readonly message: string }>(
  phase: Effect.Effect<GoalPhase, E>,
): RunHook => ({
  refuse: (_scope, { call, requiresApproval }) =>
    refuseToolOutsideGoalPhase(phase, {
      name: call.name,
      params: call.params,
      requiresApproval,
    }).pipe(Effect.mapError(asRunFailed)),
});
