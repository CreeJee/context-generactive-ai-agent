import * as Num from "effect/Number";
import {
  Array as EffectArray,
  Context,
  Duration,
  Effect,
  HashSet,
  Layer,
  MutableRef,
  Option,
  Predicate,
  Schema,
} from "effect";
import {
  CodeSandbox,
  ProgramCallFailed,
  ProgramOutcome,
  type CodeSandboxFailed,
  type ProgramFunction,
} from "../code/sandbox.ts";
import { nothingWritten, writtenIn, type Written } from "../code/written-strings.ts";
import { JsonValue } from "../json.ts";
import type { WithToolScope } from "../files/paths.ts";
import type { Project } from "../projects/projects.ts";
import { defaultTimeoutSeconds, maxTimeoutSeconds } from "../shell/run.ts";
import { CodeSkills, SavedProgram, type InputSchema } from "../skills/code-skills.ts";
import { isTruthy } from "../truthy.ts";
import { RunSkillInput, saveCodeSkillSpec } from "./definitions.ts";
import type { builtinToolEffects } from "./effects.ts";
import { guardedEffect, ToolFailed } from "./failure.ts";
import { jsonSchemaIssues } from "./input-repair.ts";
import { CallPlan, preparedCall, runTool, type RunTool } from "./run-tool.ts";

/** run_code's time: a program for the step at hand, unlike a skill's build or test run. */
const runCodeSeconds = { initial: 60, most: 600 };
/** A ts skill's time, as a sh skill's. */
const skillSeconds = { initial: defaultTimeoutSeconds, most: maxTimeoutSeconds };
const secondsOf = (asked: number | undefined, limits: { initial: number; most: number }) =>
  Duration.seconds(Num.clamp(asked ?? limits.initial, { minimum: 1, maximum: limits.most }));

const RunCodeInput = Schema.Struct({
  code: Schema.NonEmptyString.annotate({
    description: "The program: TypeScript, as the body of an async function.",
  }),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Stop the program after this long, waiting on its calls included. ${runCodeSeconds.initial} by default, at most ${runCodeSeconds.most}.`,
    }),
  ),
});

/**
 * Whether a program may call each built-in tool, beside what the run's permission mode asks about.
 * The tools that steer the run itself (its Goal and Plan, subagents, background tasks, delegation,
 * board edits, a card's verdict) stay with the model, which decides each call.
 */
const programCallable = {
  find_memory: true,
  read_evidence: true,
  trace_evidence: true,
  read_tool_result: true,
  list_files: true,
  search_files: true,
  read_file: true,
  write_file: true,
  edit_file: true,
  delete_file: true,
  list_outside_files: true,
  read_outside_file: true,
  search_outside_file: true,
  write_outside_file: true,
  delete_outside_file: true,
  save_code_skill: true,
  run_command: true,
  find_skill: true,
  read_skill: true,
  kagi_search: true,
  kagi_extract: true,
  delegate_to_agent: false,
  get_background_result: false,
  cancel_background_task: false,
  run_subagent: false,
  resume_subagent: false,
  get_subagent_reports: false,
  update_memo: false,
  list_report_evidence: true,
  read_report_item: true,
  start_new_goal: false,
  update_goal: false,
  edit_goal: false,
  update_plan: false,
  edit_plan: false,
  close_plan: false,
  read_kanban_board: true,
  edit_kanban_board: false,
  read_wiki: false,
  resolve_plan_graph: false,
  edit_wiki_overlay: false,
  record_card_verdict: false,
  run_code: false,
  // Leaves a message in the other conversation's `orchestrator_notifications`; it does not steer
  // the run. A wake starts a run there, so in a program it runs only with the strings and keys the
  // reviewed code writes.
  notify_session: true,
  // A note for later runs: what is worth keeping is the model's own call, not a program's.
  save_project_commands: false,
  // What a word means is settled with the user, never by a program.
  save_project_terms: false,
  // Fetching a public page changes no domain state and costs nothing, so a program may loop over pages.
  web_fetch: true,
  yield_card: false,
  // Stakeholder questions and assumptions are the planner's and card agent's own judgement.
  read_goal_questions: false,
  edit_goal_questions: false,
  record_assumption: false,
} as const satisfies Record<keyof typeof builtinToolEffects, boolean>;

const notCallable = HashSet.fromIterable(
  Object.entries(programCallable).flatMap(([name, callable]) => (callable ? [] : [name])),
);

/** A tool is `external_<name>` in the program, so only a name that makes an identifier is offered. */
const identifierName = /^[A-Za-z0-9_]+$/;

const describe = (names: readonly string[], reviewed: readonly string[]) =>
  [
    "Run a TypeScript program that calls your tools, for work that takes many calls of the tools you would pick anyway: loop over items, run calls at once with Promise.all, keep only what matters and return that.",
    "The code is the body of an async function: use await, and return a JSON value.",
    "Call a tool as `await external_<tool name>(input)` with the input that tool takes; it returns the tool's result, and a failed call throws an Error with the tool's message.",
    "console.log lines come back with the result. The program reaches nothing else: no files, network, processes, imports or timers.",
    reviewed.length === 0
      ? ""
      : `A program that names any of ${reviewed.map((name) => `external_${name}`).join(", ")} is reviewed before it runs, as a call of those tools is. In the program such a call runs only when the code writes every string of its input as a string literal without escapes, and every key as a property name (a value built or read while the program runs is refused; write a multi-line value as a template literal with real line breaks); the call then throws, and you call that tool yourself. A call that needs no review on its own (run_command with a script that only looks, notify_session without delivery "wake") runs with any input.`,
    names.length + reviewed.length === 0
      ? "No tool can be called from a program in this run."
      : `Available: ${[...names, ...reviewed].map((name) => `external_${name}`).join(", ")}.`,
  ]
    .filter((sentence) => sentence !== "")
    .join(" ");

/**
 * What the model reads: how the program ended, and the lines it logged. A program that returned
 * nothing returned `null`.
 */
type RunCodeResult = { readonly logs: readonly string[] } & (
  | { readonly status: "returned"; readonly value: JsonValue }
  | { readonly status: "threw"; readonly error: string }
  | { readonly status: "timed_out" }
);

const decodeValue = Schema.decodeEffect(Schema.fromJsonString(JsonValue));

const resultOf = (outcome: ProgramOutcome) => {
  const logs =
    outcome.dropped === 0
      ? outcome.logs
      : [...outcome.logs, `(${outcome.dropped} more lines were not kept)`];
  return ProgramOutcome.match(outcome, {
    Returned: ({ value }): Effect.Effect<RunCodeResult> =>
      decodeValue(value ?? "null").pipe(
        // QuickJS's own JSON.stringify wrote it.
        Effect.orDie,
        Effect.map((decoded) => ({ status: "returned", value: decoded, logs })),
      ),
    Threw: ({ name, message, line }): Effect.Effect<RunCodeResult> =>
      Effect.succeed({
        status: "threw",
        error: line === undefined ? `${name}: ${message}` : `${name}: ${message} (line ${line})`,
        logs,
      }),
    TimedOut: (): Effect.Effect<RunCodeResult> => Effect.succeed({ status: "timed_out", logs }),
  });
};

const sandboxProblems = {
  start: "The code sandbox did not start.",
  engine: "The code sandbox's engine did not load.",
  lost: "The code sandbox stopped before the program finished.",
} as const satisfies Record<CodeSandboxFailed["reason"], string>;

const sandboxFailure = ({ reason }: CodeSandboxFailed) =>
  ToolFailed.make({
    code: "sandbox_failed",
    tag: "CodeSandboxFailed",
    detail: sandboxProblems[reason],
  });

const isJsonArray = Schema.is(Schema.Array(JsonValue));

/**
 * Without the parser nothing tells which strings the code wrote, so a program that names a reviewed
 * tool does not run: refusing each of its calls as not written would have the model rewrite values
 * that were written.
 */
const parserUnavailable = ToolFailed.make({
  code: "code_reader_unavailable",
  tag: "CodeParserUnavailable",
  detail:
    "The parser that reads a program's code did not load, so a program that names a tool that asks before it runs cannot run here. Call that tool yourself.",
});

/** The strings in a call's arguments, at any depth. */
interface ArgumentStrings {
  readonly values: ReadonlyArray<string>;
  /** The keys of its objects. */
  readonly keys: ReadonlyArray<string>;
}

const stringsIn = (value: JsonValue): ArgumentStrings => {
  if (Predicate.isString(value)) return { values: [value], keys: [] };
  const inner = isJsonArray(value)
    ? value.map(stringsIn)
    : Predicate.isObject(value)
      ? Object.values(value).map(stringsIn)
      : [];
  return {
    values: inner.flatMap(({ values }) => values),
    keys: [
      ...(Predicate.isObject(value) && !isJsonArray(value) ? Object.keys(value) : []),
      ...inner.flatMap(({ keys }) => keys),
    ],
  };
};

const shown = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);

/**
 * The arguments a reviewed tool's call runs with in a program. A call its plan marks without
 * approval runs as it would for the model. Any other runs only when the code wrote every string of
 * its arguments,
 * so the review of the code covered it; the program cannot wait for another review. A string value
 * is written as a string literal; a key is written as a property's name or as a string literal.
 */
const reviewedArguments =
  (written: Written) =>
  ({ tool, plan }: RunTool, args: JsonValue): Effect.Effect<JsonValue, ProgramCallFailed> => {
    const given = stringsIn(args);
    const unwritten = [
      ...given.values.filter((text) => !HashSet.has(written.strings, text)),
      ...given.keys.filter(
        (key) => !HashSet.has(written.keys, key) && !HashSet.has(written.strings, key),
      ),
    ];
    /** `run`, when the code wrote every string of the arguments the program gave. */
    const whenWritten = (run: JsonValue) =>
      unwritten.length === 0
        ? Effect.succeed(run)
        : Effect.fail(
            ProgramCallFailed.make({
              message: `not_reviewed: external_${tool.name} runs in a program only when the code writes every string of its input as a string literal, and every key as a property name. Not written: ${unwritten.slice(0, 3).map(shown).join(", ")}. Write the value in the code, or call ${tool.name} yourself.`,
            }),
          );
    return Option.match(Option.fromNullishOr(plan), {
      onNone: () => whenWritten(args),
      onSome: (planOf) =>
        Effect.flatMap(
          planOf(args),
          CallPlan.$match({
            WithoutApproval: ({ params }) => Effect.succeed(params),
            AsGiven: () => whenWritten(args),
            Rewritten: ({ params }) => whenWritten(params),
          }),
        ),
    });
  };

/** Optional host-side check run before each `external_<tool>` call dispatches from QuickJS. */
export type ProgramCallRefusal = (call: {
  readonly name: string;
  readonly params: JsonValue;
  readonly requiresApproval: boolean;
}) => Effect.Effect<Option.Option<ToolFailed>, { readonly message: string }>;

const asProgramCallFailed = (failure: { readonly message: string }) =>
  ProgramCallFailed.make({ message: failure.message });

const callRequiresApproval = (tool: RunTool, args: JsonValue) =>
  Option.fromNullishOr(tool.plan).pipe(
    Option.match({
      onNone: () => Effect.succeed(true),
      onSome: (plan) =>
        Effect.map(
          plan(args),
          CallPlan.$match({
            WithoutApproval: () => false,
            AsGiven: () => true,
            Rewritten: () => true,
          }),
        ),
    }),
  );

const refuseProgramCall = (refuse: ProgramCallRefusal, target: RunTool, args: JsonValue) =>
  callRequiresApproval(target, args).pipe(
    Effect.flatMap((requiresApproval) =>
      refuse({ name: target.tool.name, params: args, requiresApproval }),
    ),
    Effect.mapError(asProgramCallFailed),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (failure) => Effect.fail(asProgramCallFailed(failure)),
      }),
    ),
  );

const ensureProgramCallAllowed = (
  target: RunTool,
  args: JsonValue,
  refuseCall: ProgramCallRefusal | undefined,
) =>
  Option.match(Option.fromNullishOr(refuseCall), {
    onNone: () => Effect.void,
    onSome: (refuse) => refuseProgramCall(refuse, target, args),
  });

/**
 * The program's functions for one `run_code` call, one per tool. Each call is decoded as the loop
 * decodes the model's, without the repair, and stops with the program. A call that runs gets an id
 * below the program's own (`parent`), so the ids count only the calls whose input was accepted.
 * A call of one of `reviewed` runs with the arguments `reviewedArguments` lets through.
 */
const programFunctions = (
  parent: string,
  free: ReadonlyArray<RunTool>,
  reviewed: ReadonlyArray<RunTool>,
  written: Written,
  refuseCall?: ProgramCallRefusal,
) => {
  const calls = MutableRef.make(0);
  const nextId = () => `${parent}#${MutableRef.incrementAndGet(calls)}`;
  const call = (target: RunTool, args: JsonValue) =>
    ensureProgramCallAllowed(target, args, refuseCall).pipe(
      Effect.andThen(
        Effect.mapError(target.prepare(args), (error) =>
          ProgramCallFailed.make({ message: `invalid_input: ${error.message}` }),
        ),
      ),
      Effect.flatMap((run) => Effect.mapError(run({ toolCallId: nextId() }), asProgramCallFailed)),
    );
  const allowed = reviewedArguments(written);
  return Object.fromEntries([
    ...free.map((tool): [string, ProgramFunction] => [tool.tool.name, (args) => call(tool, args)]),
    ...reviewed.map((tool): [string, ProgramFunction] => [
      tool.tool.name,
      (args) => Effect.flatMap(allowed(tool, args), (params) => call(tool, params)),
    ]),
  ]);
};

const decodeRunSkillEffect = Schema.decodeUnknownEffect(RunSkillInput);
const decodeInput = Schema.decodeUnknownEffect(JsonValue);

const inputRejected = (detail: string) =>
  ToolFailed.make({ code: "invalid_input", tag: "SkillInputRejected", detail });

/** The input a ts skill gets: what run_skill was given, checked against the schema it declares. */
const skillInput = (
  schema: Option.Option<InputSchema>,
  input: NonNullable<(typeof RunSkillInput.Type)["input"]>,
): Effect.Effect<JsonValue, ToolFailed> =>
  decodeInput(input).pipe(
    Effect.mapError(() => inputRejected("The input is not plain JSON.")),
    Effect.flatMap((value) =>
      Option.match(
        Option.flatMap(schema, (declared) => jsonSchemaIssues({ schema: declared, value })),
        {
          onNone: () => Effect.succeed(value),
          onSome: (issues) => Effect.fail(inputRejected(issues.join("; "))),
        },
      ),
    ),
  );

const runCode = (names: readonly string[], reviewed: readonly string[]) =>
  ({ name: "run_code", description: describe(names, reviewed), parameters: RunCodeInput }) as const;

/** Whether a program may call the tool at all: it does not steer the run, and its name makes an identifier. */
const programMayCall = (name: string) =>
  !HashSet.has(notCallable, name) && identifierName.test(name);

const make = Effect.gen(function* () {
  const sandbox = yield* CodeSandbox;
  const codeSkills = yield* CodeSkills;
  const runProgram = (
    code: string,
    input: JsonValue,
    timeout: Duration.Duration,
    functions: ReturnType<typeof programFunctions>,
  ) =>
    sandbox
      .run({ code, input }, functions, timeout)
      .pipe(Effect.flatMap(resultOf), Effect.mapError(sandboxFailure));
  return {
    /**
     * Programs over a run's tools: `run_code`, and `codeSkills` to give a run_skill the ts skills.
     * A program may call each tool that does not steer the run. A tool that asks before it runs
     * here is given only to a run_code program whose code names it, and that program passes the
     * approval and review hooks before it runs; a ts skill gets none of those tools.
     */
    forRunTools: (
      tools: ReadonlyArray<RunTool>,
      {
        asking,
        needsApproval,
        refuseCall,
      }: {
        /** The tools this run's approval policy decides by name (approvals, reviews). */
        readonly asking: HashSet.HashSet<string>;
        /** `run_code` itself asks the user about a program that names a reviewed tool (`ask` mode). */
        readonly needsApproval: boolean;
        /** Host-side guard checked right before any `external_<tool>` call executes. */
        readonly refuseCall?: ProgramCallRefusal;
      },
    ) => {
      const callable = tools.filter(({ tool }) => programMayCall(tool.name));
      /** The tool asks before it runs here: by its own approval, or by the permission review. */
      const reviewed = ({ tool }: RunTool) =>
        isTruthy(tool.needsApproval) || HashSet.has(asking, tool.name);
      const free = callable.filter(Predicate.not(reviewed));
      /**
       * The reviewed tools a program may name. Saving a skill is an approval of its later runs, so
       * it is asked on its own card and never from a program.
       */
      const offered = callable.filter(
        (candidate) => reviewed(candidate) && candidate.tool.name !== saveCodeSkillSpec.name,
      );
      /** Quick pre-filter so programs mentioning no offered reviewed tool skip parsing `oxc-parser`. */
      const mentionsOfferedTool = (code: string) =>
        offered.some(({ tool }) => code.includes(`external_${tool.name}`));
      const referencedOfferedTools = (referenced: HashSet.HashSet<string>) =>
        offered.filter(({ tool }) => HashSet.has(referenced, tool.name));
      /**
       * Reads `code` only when it mentions an offered reviewed tool. Unparseable code writes
       * nothing here and ends in the sandbox with its syntax error.
       */
      const readReviewedProgram = (code: string) =>
        writtenIn(code).pipe(
          Effect.when(Effect.succeed(mentionsOfferedTool(code))),
          Effect.map(Option.getOrElse(() => nothingWritten)),
          Effect.catchTag("CodeNotParsed", () => Effect.succeed(nothingWritten)),
        );
      return {
        runCode: runTool({
          ...runCode(
            free.map(({ tool }) => tool.name),
            offered.map(({ tool }) => tool.name),
          ),
          needsApproval,
          // A program whose AST references no reviewed tool does only what calls without approval do.
          plan: (input) =>
            readReviewedProgram(input.code).pipe(
              Effect.map(({ externalTools }) =>
                Option.match(
                  EffectArray.findFirst(offered, ({ tool }) =>
                    HashSet.has(externalTools, tool.name),
                  ),
                  {
                    onNone: () => CallPlan.WithoutApproval({ params: input }),
                    onSome: () => CallPlan.AsGiven<typeof input>(),
                  },
                ),
              ),
              Effect.catchTag("CodeParserUnavailable", () =>
                Effect.succeed(CallPlan.AsGiven<typeof input>()),
              ),
            ),
          handler: ({ code, timeoutSeconds }, call) =>
            readReviewedProgram(code).pipe(
              Effect.mapError(() => parserUnavailable),
              Effect.flatMap((written) =>
                runProgram(
                  code,
                  null,
                  secondsOf(timeoutSeconds, runCodeSeconds),
                  programFunctions(
                    call.toolCallId,
                    free,
                    referencedOfferedTools(written.externalTools),
                    written,
                    refuseCall,
                  ),
                ),
              ),
            ),
        }),

        /** `runSkill` that also runs `project`'s ts skills; any other tool comes back as it is. */
        codeSkills: (
          project: WithToolScope<Project>,
          sessionId: string,
          runSkill: RunTool,
        ): RunTool =>
          runSkill.tool.name === "run_skill"
            ? {
                ...runSkill,
                prepare: (params) =>
                  Effect.map(
                    Effect.zip(runSkill.prepare(params), decodeRunSkillEffect(params)),
                    ([sh, { name, input = {}, timeoutSeconds }]) =>
                      preparedCall((call) =>
                        guardedEffect(
                          name,
                          Effect.flatMap(codeSkills.runnable(project, sessionId, name), (saved) =>
                            SavedProgram.$match(saved, {
                              sh: () => sh(call),
                              ts: ({ code, input: schema }) =>
                                Effect.flatMap(skillInput(schema, input), (value) =>
                                  runProgram(
                                    code,
                                    value,
                                    secondsOf(timeoutSeconds, skillSeconds),
                                    programFunctions(
                                      call.toolCallId,
                                      free,
                                      [],
                                      nothingWritten,
                                      refuseCall,
                                    ),
                                  ),
                                ),
                            }),
                          ),
                        ),
                      ),
                  ),
              }
            : runSkill,
      };
    },
  };
});

/** Programs the model writes, which call the run's own tools from the code sandbox. */
export class CodeTools extends Context.Service<CodeTools, Effect.Success<typeof make>>()(
  "memory-agent/tools/code/CodeTools",
) {
  static readonly layer = Layer.effect(CodeTools, make).pipe(
    Layer.provide(CodeSandbox.layer),
    Layer.provide(CodeSkills.layer),
  );
}
