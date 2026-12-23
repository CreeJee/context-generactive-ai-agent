import { isTruthy } from "../truthy.ts";
import { optionalProperty } from "../optional-property.ts";
import { Context, Effect, Function as EffectFunction, Layer, Match, Option, Schema } from "effect";
import { GoalMerges } from "../kanban/merge-queue.ts";
import { AppEvents } from "../events/app-events.ts";
import {
  StartNewGoal,
  UpdateGoal,
  UpdatePlan,
  Workflows,
  type PlanStep,
  type WorkflowPhase,
  WorkflowState,
} from "./workflow.ts";
import { runTool, type RunTool, type ToolCall } from "../tools/run-tool.ts";
import { RuleSource, type ResolvedRules } from "./rules.ts";
import { unknownStepOutcomeText } from "./step-outcomes.ts";
import { OutcomeStatus, outcomeStatusWord, type OutcomeStanding } from "./outcome-ledger.ts";
import { WorkflowExecution } from "./execution.ts";
import { BoardAuthor, stepProgressStatus } from "./card.ts";
import { cardCapabilities } from "./card-capabilities.ts";
import { EditPlan, type GoalOutcome } from "./contracts.ts";
import { EditGoal } from "./goal-edit.ts";
import { Wiki } from "../wiki/wiki.ts";
import { SqlClient } from "effect/sql";
import { ChildProcessSpawner } from "effect/process";
import {
  editWikiOverlay,
  readWiki,
  resolvePlanGraph,
  wikiToolHandlers,
  wikiToolSession,
} from "./wiki-tools.ts";
import {
  editGoalQuestions,
  questionToolHandlers,
  questionToolSession,
  readGoalQuestions,
  type EditGoalQuestionsInput,
  type MarkReconciled,
} from "./question-tools.ts";
import { GoalQuestions } from "../questions/questions.ts";
import { KanbanBoardActions } from "../kanban/board-actions.ts";
import type { QuestionAnswerRefused } from "../questions/contracts.ts";
import { SecureRandom } from "effect/crypto";
import {
  PlanDependencyIssue,
  planDependencyIssues,
  PlanSchedule,
  planSchedule,
  unmetDependencyText,
} from "./plan-schedule.ts";

const ClosePlanInput = Schema.Struct({
  reason: Schema.String.pipe(Schema.check(Schema.isTrimmed(), Schema.isMinLength(1))).annotate({
    description:
      "Why the remaining work is not needed, such as which conversation or agent already did it.",
  }),
});

const startNewGoal = {
  name: "start_new_goal",
  description:
    "Request a separate independent-success Goal from Goal, Plan or a verified completed workflow. Requires the exact current Goal instance ID from the workflow prompt (null only for legacy/unbound); the owner rechecks it. A live calling run cannot apply the transition immediately. Preserves prior Goal/Plan/run evidence without inheriting verification. Purpose revisions use update_goal; method changes use update_plan. A refusal for execution_outstanding lists in taskIds the session's tasks that still run or can be resumed; they hold the new Goal back until they finish or the user cancels them. A refusal for run_active lists in runIds the session's other runs that still run or wait on an approval. Tell the user which tasks or runs hold the new Goal back and end the turn: retrying start_new_goal does not settle them.",
  parameters: StartNewGoal,
} as const;

const updateGoal = {
  name: "update_goal",
  description:
    "Save the whole canonical Goal artifact. Use to write a Goal or rewrite most of it; to change a few parts use edit_goal, which does not resend the Goal. Use after discovering or revising the problem, outcomes, constraints, assumptions, non-goals, or blocking questions. This creates the next version. Reflect explicit user decisions, including an authorized change to implementation scope, without asking for the same approval again. Never remove constraints or non-goals merely to make execution possible. Revising a Goal while its Plan runs returns the workflow to planning, unless a kanban board runs it; synchronize the Plan with the new Goal before running it is confirmed.",
  parameters: UpdateGoal,
} as const;

const editGoal = {
  name: "edit_goal",
  description: `Change some parts of the current Goal without resending it. goalVersion is the Goal version you last read; a newer Goal refuses the call with goal_version_conflict. The edits apply in order and save as one next Goal version, with the same effects as update_goal; a refused edit saves none of them and names its 0-based position. edits[].action picks the change:
- set_statement, set_status (draft or active; otherwise a draft stays draft and any other Goal becomes active).
- add_outcome, edit_outcome (new text, same meaning), remove_outcome: an outcome by id. Give a changed meaning a new id with remove_outcome and add_outcome.
- add_item, edit_item, remove_item: an item of list constraints, nonGoals or assumptions, named by its exact current text.
- add_question, edit_question (question and/or blocking), remove_question: an open question by id.
Never call this in parallel with update_goal or edit_goal.`,
  parameters: EditGoal,
} as const;

const updatePlan = {
  name: "update_plan",
  description:
    "Save the whole canonical Plan artifact. Use to make a Plan or rewrite most of it; to change, add, move or remove a few steps use edit_plan, which does not resend the Plan. Each step needs stable unique ids, dependencies, acceptance criteria, applicable workflow rule ids and the ids of the current Goal outcomes it serves. dependsOn may name only other step ids in the same Plan and must not form a cycle, and outcomes may name only ids of the current Goal; otherwise nothing is saved and the refusal lists each issue to fix. A step that keeps its id and its work (every field except outcomes) keeps its progress and evidence; a changed or new step starts over. This creates the next version. Revising a Plan while it runs returns the workflow to planning.",
  parameters: UpdatePlan,
} as const;

const editPlan = {
  name: "edit_plan",
  description: `Change parts of the current Plan without resending the whole Plan. planVersion is the Plan version you last read; a newer Plan refuses the call with plan_version_conflict. Optional top-level summary, status (draft or ready while planning), risks and openQuestions update those Plan fields; optional edits[] apply to steps in order, and all changes save as one next version (a refused edit saves none):
- add: a new step with its own unique id, placed at index (0-based) or at the end. Later edits and dependsOn may name its id.
- edit: change the fields given in patch; absent fields keep their value. A done step cannot change.
- patch_items: add and/or remove items on one list field (dependsOn, acceptanceCriteria, ruleRefs, outcomes, boundaries, requiredEvidence) without resending the whole list.
- move: put a step at index (0-based).
- remove: take a step off the Plan. A done step cannot be removed.
dependsOn and outcomes follow the update_plan rules. Other steps keep their progress and the workflow phase stays as it is. A step added while the Plan runs on a kanban board waits for approval before it runs. Never call this in parallel with update_plan or edit_plan.`,
  parameters: EditPlan,
} as const;

const closePlan = {
  name: "close_plan",
  description:
    "End the current Plan without completing it when its remaining work is no longer needed: another conversation or agent already did it, it was superseded, or the user asked to drop it. A draft, ready, executing or blocked Plan can be closed; a completed or closed one cannot. Done cards keep their evidence; every other card stays as blocked and nothing runs it again, and the Plan leaves the project board. A running workflow returns to planning. Give the concrete reason. To change the remaining work instead, revise the Plan with update_plan. Never call this in parallel with update_plan or edit_plan.",
  parameters: ClosePlanInput,
} as const;

type WorkflowTool =
  | "startNewGoal"
  | "updateGoal"
  | "editGoal"
  | "updatePlan"
  | "editPlan"
  | "closePlan"
  | "readWiki"
  | "editWikiOverlay"
  | "resolvePlanGraph"
  | "readGoalQuestions"
  | "editGoalQuestions";

/**
 * What a Plan save answers: the saved version and each step's id, title, status and dependencies.
 * The steps' text is what the call itself sent, and the workflow instructions carry it in full;
 * answering it again made each save tens of kilobytes that every later turn read again.
 */
const savedPlan = ({ phase, plan }: WorkflowState) => ({
  phase,
  plan:
    plan === null
      ? null
      : {
          version: plan.version,
          goalVersion: plan.goalVersion,
          status: plan.status,
          steps: plan.steps.map(({ id, title, status, dependsOn }) => ({
            id,
            title,
            status,
            dependsOn,
          })),
        },
});

/** What the board's mark_reconciled fails with besides a refusal, which answers an error code. */
type MarkReconciledError = Exclude<
  Effect.Error<ReturnType<KanbanBoardActions["Service"]["markReconciled"]>>,
  QuestionAnswerRefused
>;

/** The workflow tools each phase offers, in the order the model sees them. */
const phaseTools = {
  planning: [
    "updateGoal",
    "editGoal",
    "updatePlan",
    "editPlan",
    "closePlan",
    "startNewGoal",
    "readWiki",
    "editWikiOverlay",
    "resolvePlanGraph",
    "readGoalQuestions",
    "editGoalQuestions",
  ],
  running: [
    "updateGoal",
    "editGoal",
    "updatePlan",
    "editPlan",
    "closePlan",
    "readWiki",
    "editWikiOverlay",
    "resolvePlanGraph",
    "readGoalQuestions",
    "editGoalQuestions",
  ],
  completed: ["startNewGoal"],
  chat: [],
} as const satisfies Record<WorkflowPhase, ReadonlyArray<WorkflowTool>>;

const make = Effect.gen(function* () {
  const events = yield* AppEvents;
  const runtime = yield* Effect.context<Workflows | WorkflowExecution>();
  const wikiRuntime = yield* Effect.context<
    Workflows | Wiki | SqlClient.SqlClient | ChildProcessSpawner.ChildProcessSpawner
  >();
  // The merge queue sits below these tools when this owner runs one; approving a spec rechecks it.
  const goalMerges = yield* Effect.serviceOption(GoalMerges);
  const questionRuntime = yield* Effect.context<
    Workflows | GoalQuestions | SqlClient.SqlClient | SecureRandom.SecureRandom
  >();
  // The board sits below these tools when this owner runs one; mark_reconciled goes through it.
  const boardActions = yield* Effect.serviceOption(KanbanBoardActions);
  const withGoalMerges = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Option.match(goalMerges, {
      onNone: () => effect,
      onSome: (found) => Effect.provideService(effect, GoalMerges, found),
    });

  /** The tools' calls in `sessionId` from the run `runId`. */
  const callsFor = (sessionId: string, runId: string) => {
    // A run's own Plan and progress saves are board changes made by that run, through this call.
    const author = (call: ToolCall) =>
      BoardAuthor.cases.Orchestrator.make({ runId, toolCallId: call.toolCallId });
    const published = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tap(effect, () => events.publishSession(sessionId, "run-state"));
    /**
     * What a Goal save answers: the saved version and status and the Goal instance. The Goal text is
     * what the call itself sent, and the workflow instructions carry it in full.
     */
    const savedGoal = ({ phase, goal }: WorkflowState) =>
      Effect.flatMap(Workflows, (workflows) =>
        Effect.map(workflows.goalInstanceId(sessionId), (goalInstanceId) => ({
          phase,
          goal: goal === null ? null : { version: goal.version, status: goal.status },
          goalInstanceId,
        })),
      );
    return {
      // A run only asks; the owner applies it once the run completes.
      startNewGoal: (input: StartNewGoal) =>
        Effect.flatMap(Workflows, (workflows) =>
          workflows.requestNewGoal(sessionId, runId, input),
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
              ...optionalProperty("taskIds", failure.taskIds),
              ...optionalProperty("runIds", failure.runIds),
            }),
          ),
          Effect.provideContext(runtime),
        ),

      updateGoal: (input: UpdateGoal) =>
        Effect.flatMap(Workflows, (workflows) => workflows.updateGoal(sessionId, input)).pipe(
          published,
          Effect.flatMap(savedGoal),
          Effect.provideContext(runtime),
        ),

      editGoal: (input: EditGoal) =>
        Effect.flatMap(Workflows, (workflows) => workflows.editGoal(sessionId, input)).pipe(
          published,
          Effect.flatMap(savedGoal),
          Effect.catchTag("GoalEditRefused", ({ reason, edit }) =>
            Effect.succeed({ error: "goal_edit_refused" as const, reason, edit }),
          ),
          Effect.provideContext(runtime),
        ),

      updatePlan: (input: UpdatePlan, call: ToolCall) =>
        Effect.flatMap(Workflows, (workflows) =>
          workflows.updatePlan(sessionId, input, author(call)),
        ).pipe(
          published,
          Effect.map(savedPlan),
          Effect.catchTags({
            PlanDependenciesRejected: (failure) =>
              Effect.succeed({
                error: "plan_dependencies_rejected" as const,
                issues: failure.issues.map(dependencyIssueText),
              }),
            PlanOutcomesRejected: ({ unknown: unclassified }) =>
              Effect.succeed({
                error: "plan_outcomes_rejected" as const,
                issues: unclassified.map(unknownStepOutcomeText),
              }),
          }),
          Effect.provideContext(runtime),
        ),

      editPlan: (input: EditPlan, call: ToolCall) =>
        Effect.flatMap(Workflows, (workflows) =>
          workflows.editPlan(sessionId, input, author(call)),
        ).pipe(
          published,
          Effect.map(savedPlan),
          Effect.catchTags({
            BoardEditRefused: (failure) =>
              Effect.succeed({ error: "plan_edit_refused" as const, reason: failure.reason }),
            PlanDependenciesRejected: (failure) =>
              Effect.succeed({
                error: "plan_dependencies_rejected" as const,
                issues: failure.issues.map(dependencyIssueText),
              }),
            PlanOutcomesRejected: ({ unknown: unclassified }) =>
              Effect.succeed({
                error: "plan_outcomes_rejected" as const,
                issues: unclassified.map(unknownStepOutcomeText),
              }),
          }),
          Effect.provideContext(runtime),
        ),

      closePlan: (input: typeof ClosePlanInput.Type, call: ToolCall) =>
        Effect.flatMap(Workflows, (workflows) =>
          workflows.closePlan(sessionId, input.reason, author(call)),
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
      readWiki: () => handlers.readWiki().pipe(Effect.provideContext(wikiRuntime)),
      editWikiOverlay: (input: Parameters<typeof handlers.editWikiOverlay>[0]) =>
        handlers.editWikiOverlay(input).pipe(withGoalMerges, Effect.provideContext(wikiRuntime)),
      resolvePlanGraph: (input: Parameters<typeof handlers.resolvePlanGraph>[0]) =>
        handlers.resolvePlanGraph(input).pipe(Effect.provideContext(wikiRuntime)),
    };
  };

  /** The stakeholder question tools' calls in `sessionId`; each reads the session's Goal anew. */
  const questionCalls = (sessionId: string, runId: string) => {
    const handlers = (call: ToolCall) => {
      const markReconciled: Option.Option<MarkReconciled<MarkReconciledError>> = Option.map(
        boardActions,
        (actions) => (input) =>
          actions
            .markReconciled(
              { sessionId, ...input },
              BoardAuthor.cases.Orchestrator.make({ runId, toolCallId: call.toolCallId }),
            )
            .pipe(
              Effect.catchTag("QuestionAnswerRefused", ({ reason }) =>
                Effect.succeed({ error: reason }),
              ),
            ),
      );
      return questionToolHandlers({ session: questionToolSession(sessionId), markReconciled });
    };
    return {
      readGoalQuestions: (_input: typeof readGoalQuestions.parameters.Type, call: ToolCall) =>
        handlers(call).readGoalQuestions().pipe(Effect.provideContext(questionRuntime)),
      editGoalQuestions: (input: EditGoalQuestionsInput, call: ToolCall) =>
        handlers(call).editGoalQuestions(input).pipe(Effect.provideContext(questionRuntime)),
    };
  };

  return {
    /** The tools run on the loop's fiber, so their spans join the run's trace. */
    toolsFor: (sessionId: string, phase: WorkflowPhase, runId: string): RunTool[] => {
      const calls = callsFor(sessionId, runId);
      const replaceLazy = phase === "running";
      const tools = {
        startNewGoal: runTool({ ...startNewGoal, handler: calls.startNewGoal }),
        updateGoal: runTool({ ...updateGoal, lazy: replaceLazy, handler: calls.updateGoal }),
        editGoal: runTool({ ...editGoal, handler: calls.editGoal }),
        updatePlan: runTool({ ...updatePlan, lazy: replaceLazy, handler: calls.updatePlan }),
        editPlan: runTool({ ...editPlan, handler: calls.editPlan }),
        closePlan: runTool({ ...closePlan, lazy: replaceLazy, handler: calls.closePlan }),
        readWiki: runTool({ ...readWiki, handler: calls.readWiki }),
        editWikiOverlay: runTool({ ...editWikiOverlay, handler: calls.editWikiOverlay }),
        resolvePlanGraph: runTool({ ...resolvePlanGraph, handler: calls.resolvePlanGraph }),
        readGoalQuestions: runTool({ ...readGoalQuestions, handler: calls.readGoalQuestions }),
        editGoalQuestions: runTool({ ...editGoalQuestions, handler: calls.editGoalQuestions }),
      } satisfies Record<WorkflowTool, RunTool>;
      return phaseTools[phase].map((tool) => tools[tool]);
    },
  };
});

/** Tools that write only workflow artifacts, never project files. */
export class WorkflowTools extends Context.Service<WorkflowTools, Effect.Success<typeof make>>()(
  "memory-agent/workflow/tools/WorkflowTools",
) {
  static readonly layer = Layer.effect(WorkflowTools, make);
}

const progressStatusOf = (step: PlanStep | undefined) =>
  step === undefined ? "unknown" : stepProgressStatus(step.status);

const compactList = (items: readonly string[], limit = 6) =>
  items.length === 0
    ? "(none)"
    : items
        .slice(0, limit)
        .map((item) => `- ${item}`)
        .join("\n");

const dependencyIssueText = PlanDependencyIssue.match({
  DuplicateStepId: ({ stepId }) => `step id ${stepId} is used more than once`,
  UnknownDependency: ({ stepId, dependsOn }) =>
    `step ${stepId} depends on ${dependsOn}, which is not a step in this Plan`,
  SelfDependency: ({ stepId }) => `step ${stepId} depends on itself`,
  DependencyCycle: ({ cycle }) => `dependency cycle ${cycle.join(" -> ")}`,
});

const scheduleText = (steps: readonly PlanStep[]) => {
  const issues = planDependencyIssues(steps).map(dependencyIssueText);
  const saved =
    issues.length === 0
      ? ""
      : `\nThis saved Plan has dependency issues; unknown and self dependencies are ignored, cycles never become ready. Fix them with update_plan:\n${compactList(issues, issues.length)}`;
  return PlanSchedule.$match(planSchedule(steps), {
    finished: () => saved,
    runnable: ({ ready }) =>
      `\nReady steps (pending with every dependency completed): ${ready.join(", ") || "(none)"}. Continue in_progress steps first, then start a ready step; do not start a step whose dependencies are not completed.${saved}`,
    stalled: ({ blocked, waiting }) =>
      `\nNo remaining step can start: every one is blocked or waits on an unfinished dependency.
${compactList([...blocked.map((id) => `${id} [blocked]`), ...waiting.map(unmetDependencyText)], steps.length)}
Automatic continuation stops in this state. Resolve the blocked step, or revise wrong dependsOn with update_plan.${saved}`,
  });
};

const ruleSource = (rule: ResolvedRules["rules"][number]) =>
  RuleSource.match(rule.source, {
    builtin: ({ name }) => `builtin:${name}`,
    project: ({ path, contentHash }) => `project:${path}#${contentHash.slice(0, 12)}`,
  });

/** An outcome line; on a board it carries the outcome ledger's status and verdict. */
const outcomeLine = (standings: readonly OutcomeStanding[]) => (outcome: GoalOutcome) => {
  const standing = standings.find((candidate) => candidate.outcomeId === outcome.id);
  if (standing === undefined) return `${outcome.id}: ${outcome.text}`;
  const verdict = OutcomeStatus.match(standing.status, {
    Unplanned: () => "",
    InProgress: () => "",
    AwaitingCheck: () => "",
    Met: ({ summary }) => ` (verdict: ${summary})`,
    NotMet: ({ summary }) => ` (verdict: ${summary})`,
  });
  return `${outcome.id} [${outcomeStatusWord(standing.status)}]: ${outcome.text}${verdict}`;
};

/**
 * What the planner does with its own tools. It keeps plain chat's tools, so the line between its
 * work and the cards' is drawn here rather than by removing tools.
 */
const plannerOwnWork =
  "You keep the same tools as in plain chat, and the permission mode still controls their approvals. While the board runs, direct file edits (write_file, edit_file, delete_file) are refused: any file change, including a small one the user asks you for, belongs in the Plan as a card via edit_plan so a card agent makes and verifies it. Use your remaining tools freely to investigate, delegate research, run checks, or prepare the environment and git state so the board can succeed without doing a card's work in its place.";

/**
 * What the planner does itself while planning the Goal: it reads, and `tool-refusal.ts` refuses
 * each call that would change files, so the prompt says so instead of offering own work.
 */
const plannerPlanningWork =
  "You keep the same tools as in plain chat, but while planning the Goal every call that can change the project's files is refused: writing or deleting files, commands that do more than look, skills, programs, subagents and delegation. Read and search the project, run commands that only look, and look things up. A change the user asks for now, however small, goes into the Plan as a card; card agents make it once the Plan is approved.";

/**
 * How a Goal is agreed with the user before any card is planned: one meaning per word, one result
 * per Goal, and what the planner decided on its own said out loud (decisions.md "Goal은 맞춘 뒤에
 * 맡긴다").
 */
const goalAlignment = `Before the Goal is saved, make sure you and the user mean the same thing:
- Read first, then ask. Look in the project's files, its glossary ([Project glossary]) and memory for what the request refers to, and look up what you do not know.
- One word, one meaning. For each word of the request that could be read two ways, that this project uses in its own sense, or that you did not know, find what it means and propose that meaning to the user, with where you found it. Save it with save_project_terms once the user confirmed it; what the user said themselves is confirmed. Use the listed terms in the Goal and in every card. A meaning you could not find is a blocking question, never a guess.
- One Goal, one result. A Goal is a result that can be finished and checked on its own. When the request holds several such results, tell the user, shape only the first as this Goal, and name the others as non-goals that later Goals take up. Many outcomes that do not depend on each other are a sign of several Goals.
- Word each outcome as something a verifier can check by reading files or running a check, not as an intention ("works well", "is improved").
- Record as an assumption everything you decided that the user did not say, and as a non-goal everything near the request that you leave out.`;

/** What the planner tells the user about a Goal, so the user can correct it before work starts. */
const goalAlignmentMessage =
  "the Goal in a sentence, each outcome, what you leave out, each assumption you made, each new term with the meaning you propose, and the questions whose answers would change an outcome";

/** How the planner weighs sources, extracts specs into the Goal Overlay and checks the Plan graph. */
export const wikiGuidance = `Authority order when sources disagree: the user's confirmation in this Goal, then past decisions in the memory graph, then the Base wiki (domain pages, developer ADRs, glossary), then the code.
Extract specs on demand: a domain change gets domain pages and glossary terms in the Goal Overlay (edit_wiki_overlay); a non-domain change gets one developer ADR page; code behavior you have not confirmed becomes a blocking question that asks the user's intent.
Before you mark a Plan ready, check its card dependencies and sizes with resolve_plan_graph and fix what it reports.`;

/**
 * The workflow's standing instructions. `standings` are the outcome ledger's statuses of a Goal
 * that runs as a kanban board; without them outcomes show no status.
 */
export const workflowInstructions: {
  (
    resolved: ResolvedRules,
    goalInstanceId?: string | null,
    standings?: readonly OutcomeStanding[],
  ): (state: WorkflowState) => string | null;
  (
    state: WorkflowState,
    resolved: ResolvedRules,
    goalInstanceId?: string | null,
    standings?: readonly OutcomeStanding[],
  ): string | null;
} = EffectFunction.dual(
  (args) => Schema.is(WorkflowState)(args[0]),
  (
    state: WorkflowState,
    resolved: ResolvedRules,
    goalInstanceId: string | null = null,
    standings: readonly OutcomeStanding[] = [],
  ) => {
    const applicableRules = resolved.rules
      .map(
        (rule) =>
          `- ${rule.id}@${rule.version} (${rule.priority}; ${ruleSource(rule)}): ${rule.instruction}\n  Evidence: ${rule.requiredEvidence.join("; ") || "(none)"}`,
      )
      .join("\n");
    const common = `Workflow phase: ${state.phase}.
Current Goal instance ID: ${goalInstanceId ?? "(none; legacy/unbound)"}. For start_new_goal, use this exact ID as previousGoalInstanceId (null only if none). This is a snapshot; the owner checks the current ID again at request time.
Goal and Plan are durable artifacts, not substitutes for a conversational answer.
Use only the workflow artifact tools available in this phase, and update an artifact when the user's decisions materially change it.
Never claim an artifact was stored unless its update tool completed.
When an explicit user decision changes saved Goal constraints or non-goals, persist that decision with edit_goal (or update_goal) before proceeding; do not treat an artifact you can update as an external dependency or ask the user to use an unverified Goal editor. Do not ask again for an approval already explicitly given, and never infer permission from a generic resume request. While the Plan runs, a Goal revision returns the workflow to planning unless a kanban board runs it. Synchronize the Plan with the revised Goal and wait until running it is confirmed.
Applicable workflow rules (reference these ids from Plan steps; do not copy their text into the artifact):
${applicableRules || "(none)"}${resolved.degraded.includes("source") ? "\nOne or more optional structured rule sources were invalid or unreadable and were skipped." : ""}`;

    const goal = isTruthy(state.goal)
      ? `Goal v${state.goal.version} (${state.goal.status}): ${state.goal.statement}
Outcomes (keep each id while the outcome means the same; give a changed meaning a new id${standings.length > 0 ? "; the status is the outcome ledger's: only the verifier's verdict makes one met" : ""}):
${compactList(state.goal.outcomes.map(outcomeLine(standings)), state.goal.outcomes.length)}
Constraints (apply across every continuation; a new turn does not reset limits):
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
The user delegated an outcome, not merely a request to describe a goal. You are its planner, not its executor. First agree with the user on what is wanted; the Plan comes only after that.
${goalAlignment}
In the run that first saves the Goal, save it as a draft whose outcomes each have a stable id, save no Plan, and end your turn by telling the user ${goalAlignmentMessage}. The board never starts in that run: it starts only after the user had a turn to answer the Goal.
When the user has answered, record the answer in the Goal with edit_goal: a confirmed assumption becomes a constraint or is removed, an answered question is removed, a confirmed term is saved with save_project_terms, a correction changes the outcome it is about. If the answer changed what is wanted in a way the user has not seen written, show the changed parts and ask once more. When the user agrees and no blocking question is left, make the Goal active and save a ready Plan whose cards together serve every outcome.
Give the Plan ordered steps with stable unique ids, dependencies (dependsOn names only other step ids in this Plan, without cycles), acceptance criteria, risks, applicable rule ids and the Goal outcome ids each step serves. A non-blocking open question does not by itself require a draft Plan: save a ready Plan when its steps can proceed, and leave the unresolved decision for the step it actually affects. Never assume an answer to a blocking question or mark a Plan ready if the unresolved decision prevents safe execution of its next step. Never present investigation as implementation.
When that run ends, the project's permission mode decides who approves the Plan: in ask the user reads the Plan and approves it, in auto and full the owner approves it. The approved Plan runs on its kanban board, where card agents execute the cards and a verifier judges each outcome. Do not ask for the approval in your message and do not say the board started; say that the Plan is ready. Each card agent reads the Goal's statement, constraints, non-goals and assumptions with its card, so keep them true for every card. Do not implement the cards, verify outcomes or record progress yourself.
${plannerPlanningWork}
${wikiGuidance}
${cardCapabilities}

${goal}

${plan}`;
      }),
      Match.when(
        "running",
        () => `${common}
The current Plan runs on its kanban board: card agents execute the cards in separate worktrees and a verifier judges each Goal outcome; only those verdicts complete the Goal. You do not execute cards, verify them or record their progress yourself. Answer questions about the run from the board and the outcome statuses, without claiming work you did not see done. When the user changes the scope, design or acceptance criteria, revise the Plan with edit_plan, or with update_plan, which returns the workflow to planning so the revised version can be confirmed before it runs again. Close the Plan with close_plan when its remaining work is no longer needed.
${plannerOwnWork}
${wikiGuidance}
${cardCapabilities}

${goal}

${
  isTruthy(state.plan)
    ? `Approved Plan v${state.plan.version}: ${state.plan.summary}
Current steps:
${state.plan.steps.map((step) => `- ${step.id} [${stepProgressStatus(step.status)}]: ${step.title}${step.status === "done" ? "" : `\n  Description: ${step.description}\n  Depends on: ${step.dependsOn.map((id) => `${id} [${progressStatusOf(state.plan?.steps.find((candidate) => candidate.id === id))}]`).join(", ") || "(none)"}\n  Acceptance criteria:\n${compactList(step.acceptanceCriteria, step.acceptanceCriteria.length)}\n  Rule refs: ${step.ruleRefs.join(", ") || "(none)"}\n  Serves outcomes: ${step.outcomes.join(", ") || "(none)"}\n  Recent evidence (historical evidence is not fresh verification):\n${compactList(step.evidence.slice(-6))}`}`).join("\n")}${scheduleText(state.plan.steps)}`
    : "Approved Plan: missing."
}`,
      ),
      Match.exhaustive,
    );
  },
);
