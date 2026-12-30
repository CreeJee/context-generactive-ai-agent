import { isTruthy } from "../truthy.ts";
import { optionalProperty } from "../optional-property.ts";
import { Context, Effect, Function as EffectFunction, Layer, Match, Option, Schema } from "effect";
import { GoalMergeQueue } from "../goal-board/goal-merge-queue.ts";
import { ChangeEvents } from "../events/changes.ts";
import {
  StartNewGoal,
  WriteGoal,
  WritePlan,
  GoalStates,
  type GoalTask,
  type GoalPhase,
  GoalState,
} from "./goal-state.ts";
import { runTool, type RunTool, type ToolCall } from "../tools/run-tool.ts";
import { RuleSource, type ResolvedRules } from "./rules.ts";
import type { PlanDependenciesRejected } from "./goal-task-dependencies.ts";
import {
  type PlanExpectedResultsRejected,
  unknownGoalTaskExpectedResultText,
} from "./goal-task-expected-results.ts";
import {
  ExpectedResultStatus,
  expectedResultStatusWord,
  type ExpectedResultStanding,
} from "./expected-result-verdicts.ts";
import { GoalExecutionStates } from "./execution.ts";
import { BoardAuthor, summarizeGoalTaskStatus } from "./goal-task.ts";
import { goalTaskCapabilities } from "./goal-task-capabilities.ts";
import { PlanEdit, type ExpectedResult } from "./contracts.ts";
import { EditGoal } from "./goal-edit.ts";
import { koreanNames } from "./prompts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { SqlClient } from "effect/sql";
import { ChildProcessSpawner } from "effect/process";
import {
  editWikiOverlay,
  readWiki,
  readPlanCodeDependencyAnalysis,
  wikiToolHandlers,
  wikiToolSession,
} from "./wiki-tools.ts";
import {
  editDomainQuestions,
  questionToolHandlers,
  questionToolSession,
  readDomainQuestions,
  type EditDomainQuestionsInput,
} from "./question-tools.ts";
import { DomainQuestions } from "../questions/questions.ts";
import { BoardEdits } from "../goal-board/board-edits.ts";
import { SecureRandom } from "effect/crypto";
import {
  PlanDependencyIssue,
  planDependencyIssues,
  GoalTaskDependencyState,
  goalTaskDependencyState,
  unmetDependencyText,
} from "./goal-task-dependencies.ts";

const ClosePlanInput = Schema.Struct({
  reason: Schema.String.pipe(Schema.check(Schema.isTrimmed(), Schema.isMinLength(1))).annotate({
    description:
      "Why the remaining work is not needed, such as which conversation or agent already did it.",
  }),
});

const startNewGoal = {
  name: "start_new_goal",
  description:
    "Request a separate independent-success Goal from Goal, Plan or a verified completed Goal. Requires the exact current Goal instance ID from the workflow prompt (null only for legacy/unbound); the owner rechecks it. A live calling run cannot apply the transition immediately. Preserves prior Goal/Plan/run evidence without inheriting verification. Purpose revisions use write_goal; method changes use write_plan. A refusal for execution_outstanding lists in delegationIds the session's tasks that still run or can be resumed; they hold the new Goal back until they finish or the user cancels them. A refusal for run_active lists in runIds the session's other runs that still run or wait on an approval. Tell the user which tasks or runs hold the new Goal back and end your answer: retrying start_new_goal does not finish them.",
  parameters: StartNewGoal,
} as const;

const writeGoal = {
  name: "write_goal",
  description:
    "Write the whole canonical Goal artifact. Use to make a Goal or rewrite most of it; to change a few parts use edit_goal, which does not resend the Goal. Use after discovering or revising the problem, expected results, constraints, assumptions, non-goals, or blocking questions. This creates the next version. Reflect explicit user decisions, including an authorized change to implementation scope, without asking for the same approval again. Never remove constraints or non-goals merely to make execution possible. Revising a Goal while its Plan runs returns the Goal to planning, unless a Goal board runs it; synchronize the Plan with the new Goal before running it is confirmed.",
  parameters: WriteGoal,
} as const;

const editGoal = {
  name: "edit_goal",
  description: `Change some parts of the current Goal without resending it. goalVersion is the Goal version you last read; a newer Goal refuses the call with goal_version_conflict. The edits apply in order and save as one next Goal version, with the same effects as write_goal; a refused edit saves none of them and names its 0-based position. edits[].action picks the change:
- set_statement, set_status (draft or active; otherwise a draft stays draft and any other Goal becomes active).
- add_expected_result, edit_expected_result (new text, same meaning), remove_expected_result: an expected result by id. Give a changed meaning a new id with remove_expected_result and add_expected_result.
- add_item, edit_item, remove_item: an item of list constraints, nonGoals or assumptions, named by its exact current text.
- add_question, edit_question (question and/or blocking), remove_question: an open question by id.
Never call this in parallel with write_goal or edit_goal.`,
  parameters: EditGoal,
} as const;

const writePlan = {
  name: "write_plan",
  description:
    "Write the whole canonical Plan artifact. Use to make a Plan or rewrite most of it; to change, add, move or remove a few Goal tasks use edit_plan, which does not resend the Plan. Each Goal task needs stable unique ids, dependencies, acceptance criteria, applicable Goal Task Rule ids (ruleRefs) and the ids of the current Goal's expected results it serves. Plan Verification checks that dependsOn names only other Goal tasks in the same Plan without cycles and that expectedResults names only expected results of the current Goal. If verification fails, nothing is saved and the refusal lists the issues to fix. A Goal task that keeps its id and its work (every field except expectedResults) keeps its progress and evidence; a changed or new Goal task starts over. This creates the next version. Revising a Plan while it runs returns the Goal to planning.",
  parameters: WritePlan,
} as const;

const editPlan = {
  name: "edit_plan",
  description: `Change parts of the current Plan without resending the whole Plan. planVersion is the Plan version you last read; a newer Plan refuses the call with plan_version_conflict. Optional top-level summary, status (draft or ready while planning), risks and openQuestions update those Plan fields; optional edits[] apply to Goal tasks in order, and all changes save as one next version (a refused edit saves none):
- add: a new Goal task with its own unique id, placed at index (0-based) or at the end. Later edits and dependsOn may name its id.
- edit: change the fields given in patch; absent fields keep their value. A done Goal task cannot change.
- patch_items: add and/or remove items on one list field (dependsOn, acceptanceCriteria, ruleRefs, expectedResults, boundaries, requiredEvidence) without resending the whole list.
- move: put a Goal task at index (0-based).
- remove: take a Goal task off the Plan. A done Goal task cannot be removed.
dependsOn and expectedResults follow the write_plan rules. Other Goal tasks keep their progress and the Goal phase stays as it is. A Goal task added while the Plan runs on a Goal board waits for approval before it runs. Never call this in parallel with write_plan or edit_plan.`,
  parameters: PlanEdit,
} as const;

const closePlan = {
  name: "close_plan",
  description:
    "End the current Plan without completing it when its remaining work is no longer needed: another conversation or agent already did it, it was superseded, or the user asked to drop it. A draft, ready, executing or blocked Plan can be closed; a completed or closed one cannot. Done Goal tasks keep their evidence; every other Goal task stays as blocked and nothing runs it again, and the Plan leaves the project board. A running Goal returns to planning. Give the concrete reason. To change the remaining work instead, revise the Plan with write_plan. Never call this in parallel with write_plan or edit_plan.",
  parameters: ClosePlanInput,
} as const;

type GoalToolName =
  | "startNewGoal"
  | "writeGoal"
  | "editGoal"
  | "writePlan"
  | "editPlan"
  | "closePlan"
  | "readWiki"
  | "editWikiOverlay"
  | "readPlanCodeDependencyAnalysis"
  | "readDomainQuestions"
  | "editDomainQuestions";

/**
 * What a Plan save answers: the saved version and each Goal task's id, title, status and dependencies.
 * The Goal tasks' text is what the call itself sent, and the Goal instructions carry it in full;
 * answering it again made each save tens of kilobytes that every later run read again.
 */
const savedPlan = ({ phase, plan }: GoalState) => ({
  phase,
  plan:
    plan === null
      ? null
      : {
          version: plan.version,
          goalVersion: plan.goalVersion,
          status: plan.status,
          goalTasks: plan.goalTasks.map(({ id, title, status, dependsOn }) => ({
            id,
            title,
            status,
            dependsOn,
          })),
        },
});

/** The Goal tools each phase offers, in the order the model sees them. */
const phaseTools = {
  planning: [
    "writeGoal",
    "editGoal",
    "writePlan",
    "editPlan",
    "closePlan",
    "startNewGoal",
    "readWiki",
    "editWikiOverlay",
    "readPlanCodeDependencyAnalysis",
    "readDomainQuestions",
    "editDomainQuestions",
  ],
  running: [
    "writeGoal",
    "editGoal",
    "writePlan",
    "editPlan",
    "closePlan",
    "readWiki",
    "editWikiOverlay",
    "readPlanCodeDependencyAnalysis",
    "readDomainQuestions",
    "editDomainQuestions",
  ],
  completed: ["startNewGoal"],
  chat: [],
} as const satisfies Record<GoalPhase, ReadonlyArray<GoalToolName>>;

/** A Plan the save rejected, answered to the model with what to correct. */
const rejectedPlan = {
  PlanDependenciesRejected: ({ issues }: PlanDependenciesRejected) =>
    Effect.succeed({
      error: "plan_dependencies_rejected" as const,
      issues: issues.map(dependencyIssueText),
    }),
  PlanExpectedResultsRejected: ({ unknown }: PlanExpectedResultsRejected) =>
    Effect.succeed({
      error: "plan_expected_results_rejected" as const,
      issues: unknown.map(unknownGoalTaskExpectedResultText),
    }),
};

const make = Effect.gen(function* () {
  const events = yield* ChangeEvents;
  const runtime = yield* Effect.context<GoalStates | GoalExecutionStates>();
  const wikiRuntime = yield* Effect.context<
    GoalStates | Wiki | SqlClient.SqlClient | ChildProcessSpawner.ChildProcessSpawner
  >();
  // The Goal Merge queue sits below these tools when this owner runs one; approving a spec verifies
  // the Goal again.
  const goalMergeQueue = yield* Effect.serviceOption(GoalMergeQueue);
  const questionRuntime = yield* Effect.context<
    GoalStates | DomainQuestions | SqlClient.SqlClient | SecureRandom.SecureRandom
  >();
  // The board sits below these tools when this owner runs one; mark_reconciled goes through it.
  const boardEdits = yield* Effect.serviceOption(BoardEdits);
  const withGoalMerges = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Option.match(goalMergeQueue, {
      onNone: () => effect,
      onSome: (found) => Effect.provideService(effect, GoalMergeQueue, found),
    });

  /** The tools' calls in `sessionId` from the run `runId`. */
  const callsFor = (sessionId: string, runId: string) => {
    // A run's own Plan and progress saves are board changes made by that run, through this call.
    const author = (call: ToolCall) =>
      BoardAuthor.cases.Run.make({ runId, toolCallId: call.toolCallId });
    const published = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tap(effect, () => events.publishSession(sessionId, "run-state"));
    /**
     * What a Goal save answers: the saved version and status and the Goal instance. The Goal text is
     * what the call itself sent, and the Goal instructions carry it in full.
     */
    const savedGoal = ({ phase, goal }: GoalState) =>
      Effect.flatMap(GoalStates, (goalStates) =>
        Effect.map(goalStates.goalInstanceId(sessionId), (goalInstanceId) => ({
          phase,
          goal: goal === null ? null : { version: goal.version, status: goal.status },
          goalInstanceId,
        })),
      );
    return {
      // A run only asks; the owner applies it once the run completes.
      startNewGoal: (input: StartNewGoal) =>
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.requestNewGoal(sessionId, runId, input),
        ).pipe(
          Effect.map((request) => ({
            ...request,
            applied: false as const,
            message:
              "Request accepted; the new Goal is not saved. It will be applied only after this run completes and owner safety checks pass.",
          })),
          published,
          Effect.catchTag("NewGoalTransitionRefused", (failure) =>
            Effect.succeed({
              error: "new_goal_transition_refused" as const,
              reason: failure.reason,
              ...optionalProperty("delegationIds", failure.delegationIds),
              ...optionalProperty("runIds", failure.runIds),
            }),
          ),
          Effect.provideContext(runtime),
        ),

      writeGoal: (input: WriteGoal) =>
        Effect.flatMap(GoalStates, (goalStates) => goalStates.writeGoal(sessionId, input)).pipe(
          published,
          Effect.flatMap(savedGoal),
          Effect.provideContext(runtime),
        ),

      editGoal: (input: EditGoal) =>
        Effect.flatMap(GoalStates, (goalStates) => goalStates.editGoal(sessionId, input)).pipe(
          published,
          Effect.flatMap(savedGoal),
          Effect.catchTag("GoalEditRefused", ({ reason, edit }) =>
            Effect.succeed({ error: "goal_edit_refused" as const, reason, edit }),
          ),
          Effect.provideContext(runtime),
        ),

      writePlan: (input: WritePlan, call: ToolCall) =>
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.writePlan(sessionId, input, author(call)),
        ).pipe(
          published,
          Effect.map(savedPlan),
          Effect.catchTags(rejectedPlan),
          Effect.provideContext(runtime),
        ),

      editPlan: (input: PlanEdit, call: ToolCall) =>
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.editPlan(sessionId, input, author(call)),
        ).pipe(
          published,
          Effect.map(savedPlan),
          Effect.catchTags({
            BoardEditRefused: (failure) =>
              Effect.succeed({ error: "plan_edit_refused" as const, reason: failure.reason }),
            ...rejectedPlan,
          }),
          Effect.provideContext(runtime),
        ),

      closePlan: (input: typeof ClosePlanInput.Type, call: ToolCall) =>
        Effect.flatMap(GoalStates, (goalStates) =>
          goalStates.closePlan(sessionId, input.reason, author(call)),
        ).pipe(
          published,
          Effect.map(savedPlan),
          Effect.catchTag("BoardEditRefused", (failure) =>
            Effect.succeed({ error: "plan_close_refused" as const, reason: failure.reason }),
          ),
          Effect.provideContext(runtime),
        ),

      ...wikiCalls(sessionId),
      ...questionCalls(sessionId, runId),
    };
  };

  /** The wiki tools' calls in `sessionId`; each reads the session's project, Goal and Plan anew. */
  const wikiCalls = (sessionId: string) => {
    const handlers = wikiToolHandlers(wikiToolSession(sessionId));
    return {
      readWiki: (input: typeof readWiki.parameters.Type) =>
        handlers.readWiki(input).pipe(Effect.provideContext(wikiRuntime)),
      editWikiOverlay: (input: Parameters<typeof handlers.editWikiOverlay>[0]) =>
        handlers.editWikiOverlay(input).pipe(withGoalMerges, Effect.provideContext(wikiRuntime)),
      readPlanCodeDependencyAnalysis: (
        input: Parameters<typeof handlers.readPlanCodeDependencyAnalysis>[0],
      ) => handlers.readPlanCodeDependencyAnalysis(input).pipe(Effect.provideContext(wikiRuntime)),
    };
  };

  /** The domain question tools' calls in `sessionId`; each reads the session's Goal anew. */
  const questionCalls = (sessionId: string, runId: string) => {
    const handlers = (call: ToolCall) =>
      questionToolHandlers({
        session: questionToolSession(sessionId),
        markReconciled: Option.map(
          boardEdits,
          (actions) => (input) =>
            actions.markReconciled(
              { sessionId, ...input },
              BoardAuthor.cases.Run.make({ runId, toolCallId: call.toolCallId }),
            ),
        ),
      });
    return {
      readDomainQuestions: (_input: typeof readDomainQuestions.parameters.Type, call: ToolCall) =>
        handlers(call).readDomainQuestions().pipe(Effect.provideContext(questionRuntime)),
      editDomainQuestions: (input: EditDomainQuestionsInput, call: ToolCall) =>
        handlers(call).editDomainQuestions(input).pipe(Effect.provideContext(questionRuntime)),
    };
  };

  return {
    /** The tools run on the loop's fiber, so their spans join the run's trace. */
    toolsFor: (sessionId: string, phase: GoalPhase, runId: string): RunTool[] => {
      const calls = callsFor(sessionId, runId);
      const deferReplacing = phase === "running";
      const tools = {
        startNewGoal: runTool({ ...startNewGoal, handler: calls.startNewGoal }),
        writeGoal: runTool({ ...writeGoal, deferred: deferReplacing, handler: calls.writeGoal }),
        editGoal: runTool({ ...editGoal, handler: calls.editGoal }),
        writePlan: runTool({ ...writePlan, deferred: deferReplacing, handler: calls.writePlan }),
        editPlan: runTool({ ...editPlan, handler: calls.editPlan }),
        closePlan: runTool({ ...closePlan, deferred: deferReplacing, handler: calls.closePlan }),
        readWiki: runTool({ ...readWiki, handler: calls.readWiki }),
        editWikiOverlay: runTool({ ...editWikiOverlay, handler: calls.editWikiOverlay }),
        readPlanCodeDependencyAnalysis: runTool({
          ...readPlanCodeDependencyAnalysis,
          handler: calls.readPlanCodeDependencyAnalysis,
        }),
        readDomainQuestions: runTool({
          ...readDomainQuestions,
          handler: calls.readDomainQuestions,
        }),
        editDomainQuestions: runTool({
          ...editDomainQuestions,
          handler: calls.editDomainQuestions,
        }),
      } satisfies Record<GoalToolName, RunTool>;
      return phaseTools[phase].map((tool) => tools[tool]);
    },
  };
});

/** Tools that write only Goal artifacts, never project files. */
export class GoalTools extends Context.Service<GoalTools, Effect.Success<typeof make>>()(
  "memory-agent/goals/tools/GoalTools",
) {
  static readonly layer = Layer.effect(GoalTools, make);
}

const statusSummaryOf = (goalTask: GoalTask | undefined) =>
  goalTask === undefined ? "unknown" : summarizeGoalTaskStatus(goalTask.status);

const compactList = (items: readonly string[], limit = 6) =>
  items.length === 0
    ? "(none)"
    : items
        .slice(0, limit)
        .map((item) => `- ${item}`)
        .join("\n");

const dependencyIssueText = PlanDependencyIssue.match({
  DuplicateGoalTaskId: ({ goalTaskId }) => `Goal task id ${goalTaskId} is used more than once`,
  UnknownDependency: ({ goalTaskId, dependsOn }) =>
    `Goal task ${goalTaskId} depends on ${dependsOn}, which is not a Goal task in this Plan`,
  SelfDependency: ({ goalTaskId }) => `Goal task ${goalTaskId} depends on itself`,
  DependencyCycle: ({ cycle }) => `dependency cycle ${cycle.join(" -> ")}`,
});

const dependencyStateText = (goalTasks: readonly GoalTask[]) => {
  const issues = planDependencyIssues(goalTasks).map(dependencyIssueText);
  const saved =
    issues.length === 0
      ? ""
      : `\nThis saved Plan has dependency issues; unknown and self dependencies are ignored, cycles never become ready. Fix them with write_plan:\n${compactList(issues, issues.length)}`;
  return GoalTaskDependencyState.$match(goalTaskDependencyState(goalTasks), {
    finished: () => saved,
    runnable: ({ ready }) =>
      `\nReady Goal tasks (pending with every dependency completed): ${ready.join(", ") || "(none)"}. Continue in_progress Goal tasks first, then start a ready Goal task; do not start a Goal task whose dependencies are not completed.${saved}`,
    stalled: ({ blocked, waiting }) =>
      `\nNo remaining Goal task can start: every one is blocked or waits on an unfinished dependency.
${compactList([...blocked.map((id) => `${id} [blocked]`), ...waiting.map(unmetDependencyText)], goalTasks.length)}
Automatic continuation stops in this state. Resolve the blocked Goal task, or revise wrong dependsOn with write_plan.${saved}`,
  });
};

const ruleSource = (rule: ResolvedRules["rules"][number]) =>
  RuleSource.match(rule.source, {
    builtin: ({ name }) => `builtin:${name}`,
    project: ({ path, contentHash }) => `project:${path}#${contentHash.slice(0, 12)}`,
  });

/**
 * An expected result line; on a board it carries the expected result verdicts' status and note.
 */
const expectedResultLine =
  (standings: readonly ExpectedResultStanding[]) => (expectedResult: ExpectedResult) => {
    const standing = standings.find(
      (candidate) => candidate.expectedResultId === expectedResult.id,
    );
    if (standing === undefined) return `${expectedResult.id}: ${expectedResult.text}`;
    const verdict = ExpectedResultStatus.match(standing.status, {
      Unplanned: () => "",
      InProgress: () => "",
      AwaitingVerification: () => "",
      Met: ({ summary }) => ` (verdict: ${summary})`,
      NotMet: ({ summary }) => ` (verdict: ${summary})`,
    });
    return `${expectedResult.id} [${expectedResultStatusWord(standing.status)}]: ${expectedResult.text}${verdict}`;
  };

/**
 * What the planner does with its own tools. It keeps plain chat's tools, so the line between its
 * work and the Goal tasks' is drawn here rather than by removing tools.
 */
const plannerOwnWork =
  "You keep the same tools as in plain chat, and the permission mode still controls their approvals. While the board runs, direct file edits (write_file, edit_file, delete_file) are refused: any file change, including a small one the user asks you for, belongs in the Plan as a Goal task via edit_plan so a Goal task agent makes and verifies it. Use your remaining tools freely to investigate, delegate research, run checks, or prepare the environment and git state so the board can succeed without doing a Goal task's work in its place.";

/**
 * What the planner does itself while planning the Goal: it reads, and `tool-refusal.ts` refuses
 * each call that would change files, so the prompt says so instead of offering own work.
 */
const plannerPlanningWork =
  "You keep the same tools as in plain chat, but while planning the Goal every call that can change the project's files is refused: writing or deleting files, commands that do more than look, skills, programs, subagents and delegation. Read and search the project, run commands that only look, and look things up. A change the user asks for now, however small, goes into the Plan as a Goal task; Goal task agents make it once the Plan is approved.";

/**
 * How a Goal is agreed with the user before any Goal task is planned: one meaning per word, one result
 * per Goal, and what the planner decided on its own said out loud.
 */
const goalAlignment = `Before the Goal is saved, make sure you and the user mean the same thing:
- Read first, then ask. Look in the project's files, its vocabulary ([Project vocabulary]) and memory for what the request refers to, and look up what you do not know.
- One word, one meaning. For each word of the request that could be read two ways, that this project uses in its own sense, or that you did not know, find what it means and propose that meaning and the word's name in English to the user, with where you found them. Save it with edit_vocabulary once the user confirmed it; what the user said themselves is confirmed. Use the vocabulary's words in the Goal and in every Goal task. A meaning you could not find is a blocking question, never a guess.
- One Goal, one result. A Goal is a result that can be finished and checked on its own. When the request holds several such results, tell the user, shape only the first as this Goal, and name the others as non-goals that later Goals take up. Many expected results that do not depend on each other are a sign of several Goals.
- Word each expected result as something a verifier can check by reading files or running a check, not as an intention ("works well", "is improved").
- Record as an assumption everything you decided that the user did not say, and as a non-goal everything near the request that you leave out.`;

/** What the planner tells the user about a Goal, so the user can correct it before work starts. */
const goalAlignmentMessage =
  "the Goal in a sentence, each expected result, what you leave out, each assumption you made, each new word with its name in English and the meaning you propose, and the questions whose answers would change an expected result";

/** How the planner weighs sources, extracts specs into the Goal Overlay and checks the Plan graph. */
export const wikiGuidance = `Authority order when sources disagree: the user's confirmation in this Goal, then past decisions in memory, then the Base wiki (domain pages, developer ADRs, vocabulary), then the code.
Extract specs on demand: a domain change gets domain pages and vocabulary entries in the Goal Overlay (edit_wiki_overlay); a non-domain change gets one developer ADR page; code behavior you have not confirmed becomes a blocking question that asks the user's intent.
Before you mark a Plan ready, check its Goal task dependencies and sizes with read_plan_code_dependency_analysis and fix what it reports.`;

/**
 * The Goal's standing instructions. `standings` are the expected result verdicts' statuses of a
 * Goal that runs as a Goal board; without them expected results show no status.
 */
export const goalInstructions: {
  (
    resolved: ResolvedRules,
    goalInstanceId?: string | null,
    standings?: readonly ExpectedResultStanding[],
  ): (state: GoalState) => string | null;
  (
    state: GoalState,
    resolved: ResolvedRules,
    goalInstanceId?: string | null,
    standings?: readonly ExpectedResultStanding[],
  ): string | null;
} = EffectFunction.dual(
  (args) => Schema.is(GoalState)(args[0]),
  (
    state: GoalState,
    resolved: ResolvedRules,
    goalInstanceId: string | null = null,
    standings: readonly ExpectedResultStanding[] = [],
  ) => {
    const applicableRules = resolved.rules
      .map(
        (rule) =>
          `- ${rule.id}@${rule.version} (${rule.priority}; ${rule.phases.join(", ")}; ${ruleSource(rule)}): ${rule.instruction}\n  Evidence: ${rule.requiredEvidence.join("; ") || "(none)"}`,
      )
      .join("\n");
    const common = `Goal phase: ${state.phase}.
Current Goal instance ID: ${goalInstanceId ?? "(none; legacy/unbound)"}. For start_new_goal, use this exact ID as previousGoalInstanceId (null only if none). This is a snapshot; the owner checks the current ID again at request time.
Goal and Plan are durable artifacts, not substitutes for a conversational answer.
${koreanNames}
Use only the Goal tools available in this phase, and update an artifact when the user's decisions materially change it.
Never claim an artifact was stored unless its update tool completed.
When an explicit user decision changes saved Goal constraints or non-goals, persist that decision with edit_goal (or write_goal) before proceeding; do not treat an artifact you can update as an external dependency or ask the user to use an unverified Goal editor. Do not ask again for an approval already explicitly given, and never infer permission from a generic resume request. While the Plan runs, a Goal revision returns the Goal to planning unless a Goal board runs it. Synchronize the Plan with the revised Goal and wait until running it is confirmed.
Rules for this phase. In ruleRefs, list only applicable Goal Task Rule ids marked execute or verify. Omit rules limited to goal or plan.
${applicableRules || "(none)"}${resolved.degraded.includes("source") ? "\nOne or more optional structured rule sources were invalid or unreadable and were skipped." : ""}`;

    const goal = isTruthy(state.goal)
      ? `Goal v${state.goal.version} (${state.goal.status}): ${state.goal.statement}
Expected results (keep each id while the expected result means the same; give a changed meaning a new id${standings.length > 0 ? "; the status is the expected result history's: only the verifier's verdict makes one met" : ""}):
${compactList(state.goal.expectedResults.map(expectedResultLine(standings)), state.goal.expectedResults.length)}
Constraints (apply across every continuation; a new run does not reset limits):
${compactList(state.goal.constraints, state.goal.constraints.length)}
Non-goals:
${compactList(state.goal.nonGoals, state.goal.nonGoals.length)}
Blocking questions:
${compactList(state.goal.openQuestions.filter((question) => question.blocking).map((question) => question.question))}`
      : "Goal: not recorded yet.";

    return Match.value(state.phase).pipe(
      Match.when("chat", () => null),
      Match.when(
        "completed",
        () =>
          `${common}\nThe Goal and Plan are complete. Do not resume verification or change their completed evidence. Answer follow-up questions conversationally. Start a new Goal only when the user explicitly requests new work.\n\n${goal}`,
      ),
      Match.when("planning", () => {
        const plan = isTruthy(state.plan)
          ? `Plan v${state.plan.version} (${state.plan.status}, based on Goal v${state.plan.goalVersion}): ${state.plan.summary}`
          : "Plan: not recorded yet.";
        return `${common}
The user delegated a result, not merely a request to describe a goal. You are its planner, not the agent that carries it out. First agree with the user on what is wanted; the Plan comes only after that.
${goalAlignment}
In the run that first saves the Goal, save it as a draft whose expected results each have a stable id, save no Plan, and end that run by telling the user ${goalAlignmentMessage}. The board never starts in that run: it starts only after the user could answer the Goal.
When the user has answered, record the answer in the Goal with edit_goal: a confirmed assumption becomes a constraint or is removed, an answered question is removed, a confirmed word is saved with edit_vocabulary, a correction changes the expected result it is about. If the answer changed what is wanted in a way the user has not seen written, show the changed parts and ask once more. When the user agrees and no blocking question is left, make the Goal active and save a ready Plan whose Goal tasks together serve every expected result.
Give the Plan ordered Goal tasks with stable unique ids, dependencies (dependsOn names only other Goal task ids in this Plan, without cycles), acceptance criteria, risks, applicable Goal Task Rule ids (ruleRefs) and the ids of the Goal's expected results each Goal task serves. A non-blocking open question does not by itself require a draft Plan: save a ready Plan when its Goal tasks can proceed, and leave the unresolved decision for the Goal task it actually affects. Never assume an answer to a blocking question or mark a Plan ready if the unresolved decision prevents safe execution of its next Goal task. Never present investigation as implementation.
When that run ends, the project's permission mode decides who approves the Plan: in ask the user reads the Plan and approves it, in auto and full the owner approves it. The approved Plan runs on its Goal board, where Goal task agents execute the Goal tasks and a verifier judges each expected result. Do not ask for the approval in your message and do not say the board started; say that the Plan is ready. Each Goal task agent reads the Goal's statement, constraints, non-goals and assumptions with its Goal task, so keep them true for every Goal task. Do not implement the Goal tasks, verify expected results or record progress yourself.
${plannerPlanningWork}
${wikiGuidance}
${goalTaskCapabilities}

${goal}

${plan}`;
      }),
      Match.when(
        "running",
        () => `${common}
The current Plan runs on its Goal board: Goal task agents execute the Goal tasks in separate worktrees and a verifier judges each expected result of the Goal; only those verdicts complete the Goal. You do not execute Goal tasks, verify them or record their progress yourself. Answer questions about the run from the board and the expected result statuses, without claiming work you did not see done. When the user changes the scope, design or acceptance criteria, revise the Plan with edit_plan, or with write_plan, which returns the Goal to planning so the revised version can be confirmed before it runs again. Close the Plan with close_plan when its remaining work is no longer needed.
${plannerOwnWork}
${wikiGuidance}
${goalTaskCapabilities}

${goal}

${
  isTruthy(state.plan)
    ? `Approved Plan v${state.plan.version}: ${state.plan.summary}
Current Goal tasks:
${state.plan.goalTasks.map((goalTask) => `- ${goalTask.id} [${summarizeGoalTaskStatus(goalTask.status)}]: ${goalTask.title}${goalTask.status === "done" ? "" : `\n  Description: ${goalTask.description}\n  Depends on: ${goalTask.dependsOn.map((id) => `${id} [${statusSummaryOf(state.plan?.goalTasks.find((candidate) => candidate.id === id))}]`).join(", ") || "(none)"}\n  Acceptance criteria:\n${compactList(goalTask.acceptanceCriteria, goalTask.acceptanceCriteria.length)}\n  Goal Task Rule ids: ${goalTask.ruleRefs.join(", ") || "(none)"}\n  Serves expected results: ${goalTask.expectedResults.join(", ") || "(none)"}\n  Recent evidence (historical evidence is not fresh verification):\n${compactList(goalTask.evidence.slice(-6))}`}`).join("\n")}${dependencyStateText(state.plan.goalTasks)}`
    : "Approved Plan: missing."
}`,
      ),
      Match.exhaustive,
    );
  },
);
