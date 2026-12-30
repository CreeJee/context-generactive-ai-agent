import {
  Array as Arr,
  Effect,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Match,
  Option,
  Order,
  Schema,
  Struct,
} from "effect";
import type {
  EngineApi,
  EngineRequestFailed,
  BoardSummary,
  RunningBoardSummary,
  ProjectBoardSummary,
} from "../acp/engine-api.ts";
import {
  DecisionAnswer,
  goalWideDecisionId,
  type DeveloperDecisionRequest,
  goalMergeReviewChoices,
} from "../goal-board/contracts.ts";
import type {
  GoalMergeState,
  RunningBoardGoalTaskView,
  BoardMode,
} from "../goal-board/contracts.ts";
import type {
  GoalTaskPendingReason,
  VerdictFailure,
} from "../goal-board/goal-task-failure-reasons.ts";
import { DecisionKind } from "../goal-board/developer-decision-schema.ts";
import { actionUnion, eachAction } from "../each-action.ts";
import { optionalProperty } from "../optional-property.ts";
import { SessionChange } from "../api/engine-api/sessions.ts";
import { retryStopped } from "../runtime/supervised-retry.ts";
import { GoalTaskRisk, type GoalTaskStatus } from "../goals/goal-task.ts";
import {
  BoardEdit,
  BoardIntent,
  GoalApproval,
  type GoalTaskPatch,
  type PlanStatus,
} from "../goals/contracts.ts";

/**
 * A Goal's board as tools outside the engine's page read and change it: the ACP bridge's `/board`
 * commands and the engine's MCP endpoint. Both go through the engine's HTTP API, so the engine's own
 * rules (what a Goal task's column allows, who is told the board changed) stay in one place.
 */

/** The engine API calls the board takes. */
export type GoalBoardApi = Pick<
  EngineApi,
  | "projects"
  | "projectBoards"
  | "board"
  | "runningBoard"
  | "decisions"
  | "editBoard"
  | "boardIntent"
  | "answerDecision"
  | "changeGoalState"
  | "startBoard"
  | "restartGoalOrchestration"
  | "retryVerification"
  | "setGoalDependencies"
  | "retargetGoal"
  | "moveGoal"
  | "approvals"
>;

/** A Goal task as the board shows it; `number` is its place in the Plan from 1. */
export interface ShownGoalTask {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: GoalTaskStatus;
  readonly dependsOn: ReadonlyArray<string>;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  /** What the Goal task must not touch, when it says. */
  readonly boundaries?: ReadonlyArray<string>;
  readonly risk?: GoalTaskRisk;
  /** The evidence its check asks for, when it says. */
  readonly requiredEvidence?: ReadonlyArray<string>;
  /** What a person decides before the Goal task may finish, when it says. */
  readonly developerDecision?: string;
  /** Suspended: it stays in backlog, and nothing runs it until it is resumed. */
  readonly suspended: boolean;
  /** Added by the Goal's planner while the board runs; it waits for approval before it may run. */
  readonly awaitingApproval: boolean;
  /** Failures in a row (the Goal task's failure streak); 0 while the board does not run. */
  readonly failures: number;
  /** Clock milliseconds before which Goal orchestration does not assign the Goal task again, or null. */
  readonly notBefore: number | null;
  /** Why Goal orchestration stopped or delayed the Goal task, or null. */
  readonly pendingReason: GoalTaskPendingReason | null;
  /** The Goal branch commit the Goal task's work landed as; null before the Goal task merge. */
  readonly commitSha: string | null;
}

/** A decision the board waits on a person for, and the answers it takes. */
export interface ShownDecision {
  /** The request's id; an answer may name it. */
  readonly request: string;
  /** The Goal task it is about; null when it is about the whole Goal (its merge). */
  readonly goalTask: string | null;
  /** What it asks, with the facts Goal orchestration saw. */
  readonly kind: DecisionKind;
  /** The facts changed after it first asked. */
  readonly factsChanged: boolean;
  /** The answers it takes. */
  readonly choices: ReadonlyArray<DecisionChoice>;
  /** The Goal instance it belongs to and the facts an answer is for, as the engine checks them. */
  readonly goalInstanceId: string;
  readonly factsSeq: number;
}

/** An answer's choice, of any decision. */
export type DecisionChoice = DecisionAnswer["choice"];

/** Another conversation's Goal, as a change names it. */
export interface NamedGoal {
  readonly conversation: string;
  readonly title: string | null;
}

/** Another Goal of the project, and whether this Goal waits for it to merge first. */
export interface OtherGoal extends NamedGoal {
  readonly goalInstanceId: string;
  readonly statement: string | null;
  readonly waitedFor: boolean;
}

/** How a board that runs stands beyond its Goal tasks. */
export interface RunningBoard {
  /** The Goal instance the board runs, and how its Goal tasks run. */
  readonly goalInstanceId: string;
  readonly mode: BoardMode;
  /** The board stopped waking its planner until a user statement. */
  readonly plannerStalled: boolean;
  /** The Goals it waits for that have not merged yet. */
  readonly waitingOn: ReadonlyArray<string>;
  /** Every Goal task left is suspended or waits for a suspended one. */
  readonly allGoalTasksSuspended: boolean;
  /** Where the Goal's merge stands, or null. */
  readonly merge: GoalMergeState | null;
  /** The Goal-level verification that ended without a result, or null. */
  readonly unverifiedGoal: { readonly failure: VerdictFailure; readonly needsUser: boolean } | null;
  /** Goal orchestration stopped on exhausted retries or a defect; `restart` runs it again. */
  readonly orchestrationStopped: boolean;
  /** The Goal is paused: no new Goal task starts. */
  readonly paused: boolean;
  /** Goal tasks whose last verification ended without a result; `reverify` verifies them again. */
  readonly unverifiedGoalTasks: ReadonlyArray<string>;
  /**
   * Expected results whose last verification ended without a result; `reverify` verifies them
   * again.
   */
  readonly unverifiedExpectedResults: ReadonlyArray<string>;
  /** The branch the Goal merges into; null on a detached HEAD or before it is scheduled. */
  readonly targetBranch: string | null;
  /** The project's other Goals, each marked when this one waits for it. */
  readonly otherGoals: ReadonlyArray<OtherGoal>;
  /** The Goal instances this Goal waits for, as the engine stores them. */
  readonly dependsOn: ReadonlyArray<string>;
}

/** A conversation's Plan as a board, and whether Goal orchestration runs the Goal tasks. */
export interface GoalBoard {
  readonly approval?: BoardSummary["approval"];
  readonly plan: {
    readonly version: number;
    readonly status: PlanStatus;
    readonly summary: string;
  } | null;
  /** How the running board stands; null while it does not run. */
  readonly running: RunningBoard | null;
  readonly goalTasks: ReadonlyArray<ShownGoalTask>;
  /** The open decisions that wait for a person, oldest first. */
  readonly decisions: ReadonlyArray<ShownDecision>;
}

/** A conversation's open Plan among its project's, in the project's Goal Execution Order. */
export interface ProjectGoal extends NamedGoal {
  readonly plan: {
    readonly version: number;
    readonly status: PlanStatus;
    readonly summary: string;
  };
  readonly boardRunning: boolean;
  /** Its place in the project's Goal Execution Order, from 1: the Goal Scheduler considers ready Goals in this order. */
  readonly order: number;
}

/** The project a conversation's Plan belongs to, and that project's open Plans in Goal Execution Order. */
export interface ProjectGoals {
  readonly projectId: string;
  readonly goals: ReadonlyArray<ProjectGoal>;
}

const GoalTaskName = Schema.String.annotate({
  identifier: "GoalTaskName",
  description: "A Goal task: its number on the board (`#2` or `2`) or its id.",
});
const GoalName = Schema.String.annotate({
  identifier: "GoalName",
  description:
    "Another conversation's Goal: its conversation id, as list_goals names it. A unique start of the id (4 characters or more) is enough.",
});
const GoalTaskTitle = Schema.Trim.check(Schema.isMinLength(1));
const Criteria = Schema.Array(Schema.String).annotate({
  identifier: "GoalTaskCriteria",
  description: "What must hold for the Goal task to be done, one item each.",
});
const DependsOn = Schema.Array(GoalTaskName).annotate({
  identifier: "GoalTaskDependsOn",
  description: "The Goal tasks of this Plan it waits for.",
});
const Boundaries = Schema.Array(Schema.String).annotate({
  identifier: "GoalTaskBoundaries",
  description: "What the Goal task must not touch, one item each.",
});
const RequiredEvidence = Schema.Array(Schema.String).annotate({
  identifier: "GoalTaskRequiredEvidence",
  description: "The evidence its check asks for, one item each.",
});
const DeveloperDecisionNote = Schema.String.annotate({
  identifier: "GoalTaskDeveloperDecision",
  description: "What a person decides before the Goal task may finish.",
});

/**
 * A board change. A person types it as a `/board` command; an agent sends it to the MCP tool. The
 * key is `action`, not `_tag`, as the model writes it.
 */
export const BoardChange = actionUnion([
  eachAction({
    actions: ["suspend", "requeue", "approve", "cancel"],
    fields: { goalTask: GoalTaskName },
  }),
  /** Resumes a suspended Goal task, or the paused Goal when it names none. */
  Schema.Struct({
    action: Schema.Literal("resume"),
    goalTask: Schema.optionalKey(GoalTaskName),
  }),
  Schema.Struct({
    action: Schema.Literal("move"),
    goalTask: GoalTaskName,
    to: GoalTaskName,
  }),
  Schema.Struct({
    action: Schema.Literal("add"),
    title: GoalTaskTitle,
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Criteria),
    dependsOn: Schema.optionalKey(DependsOn),
    boundaries: Schema.optionalKey(Boundaries),
    risk: Schema.optionalKey(GoalTaskRisk),
    requiredEvidence: Schema.optionalKey(RequiredEvidence),
    developerDecision: Schema.optionalKey(DeveloperDecisionNote),
  }),
  Schema.Struct({
    action: Schema.Literal("edit"),
    goalTask: GoalTaskName,
    title: Schema.optionalKey(GoalTaskTitle),
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Criteria),
    dependsOn: Schema.optionalKey(DependsOn),
    boundaries: Schema.optionalKey(Schema.NullOr(Boundaries)),
    risk: Schema.optionalKey(Schema.NullOr(GoalTaskRisk)),
    requiredEvidence: Schema.optionalKey(Schema.NullOr(RequiredEvidence)),
    developerDecision: Schema.optionalKey(Schema.NullOr(DeveloperDecisionNote)),
  }),
  Schema.Struct({
    action: Schema.Literal("transfer"),
    goalTask: GoalTaskName,
    to: GoalName,
  }),
  Schema.Struct({
    action: Schema.Literal("start"),
    approval: Schema.optionalKey(GoalApproval),
  }),
  eachAction({
    actions: ["close", "restart", "reverify", "retarget", "pause"],
    fields: {},
  }),
  eachAction({ actions: ["wait", "unwait"], fields: { goal: GoalName } }),
  Schema.Struct({
    action: Schema.Literal("order"),
    before: Schema.NullOr(GoalName),
  }),
]);
export type BoardChange = typeof BoardChange.Type;

/** A person's or an agent's answer to one open decision. */
export const DecisionReply = Schema.Struct({
  decision: Schema.String.annotate({
    description:
      "The decision: its `request` id, the Goal task it is about (`#2` or the Goal task id), or `goal` for a decision about the whole Goal.",
  }),
  choice: Schema.String.annotate({ description: "One of the decision's `choices`." }),
});
export type DecisionReply = typeof DecisionReply.Type;

/**
 * The engine or the board refused a change; `reason` is the engine's refusal code, or one of the board's
 * own: `goal_task_not_found` for a Goal task the board does not have (`goalTask` is the name the change gave
 * it), `conversation_not_found` for another Goal it cannot name (`conversation`),
 * `decision_not_found` for a decision that is not open (`decision`), `choice_invalid` for an
 * answer the decision does not take (`choices` are the ones it does), `nothing_to_change` for an
 * edit without a field, and `plan_not_listed` when the conversation's Plan is not among its
 * project's open Plans.
 */
export class BoardChangeRefused extends Schema.TaggedError<
  BoardChangeRefused,
  { readonly brand: unique symbol }
>()("BoardChangeRefused", {
  reason: Schema.String,
  goalTask: Schema.optionalKey(Schema.String),
  conversation: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/** What a change did: the Goal task it named, the Goal task now, and the board after it. */
export interface BoardChanged {
  /** The Goal task the change named, as the board showed it before; none for a change of no Goal task. */
  readonly goalTask: Option.Option<ShownGoalTask>;
  /** The Goal task after the change (the new Goal task, for `add`); none once it left the board. */
  readonly now: Option.Option<ShownGoalTask>;
  /** A change to a Goal task an agent is working on waits as a request the Goal's planner resolves. */
  readonly requested: boolean;
  /** The other conversation's Goal the change named: `transfer`, `wait`, `unwait`, `order`. */
  readonly other: Option.Option<NamedGoal>;
  readonly board: GoalBoard;
}

/** What an answer did: the decision as it was asked, its Goal task before and after, the board. */
export interface DecisionAnswered {
  readonly decision: ShownDecision;
  readonly goalTask: Option.Option<ShownGoalTask>;
  readonly now: Option.Option<ShownGoalTask>;
  readonly board: GoalBoard;
}

/** The answers a decision takes; a pull request only when the GitHub CLI was found. */
const choicesOf: (kind: DecisionKind) => ReadonlyArray<DecisionChoice> = DecisionKind.match({
  IntegrationConflict: () => DecisionAnswer.cases.IntegrationConflict.to.fields.choice.literals,
  ImpactUnclear: () => DecisionAnswer.cases.ImpactUnclear.to.fields.choice.literals,
  RetryExhausted: () => DecisionAnswer.cases.RetryExhausted.to.fields.choice.literals,
  ProtectedBranchMerge: ({ prAvailable }) =>
    DecisionAnswer.cases.ProtectedBranchMerge.to.fields.choice.literals.filter(
      (choice) => prAvailable || choice !== "create_pr",
    ),
  MergeConflict: () => DecisionAnswer.cases.MergeConflict.to.fields.choice.literals,
  FileOverlap: () => DecisionAnswer.cases.FileOverlap.to.fields.choice.literals,
  SpecVerificationRejected: () =>
    DecisionAnswer.cases.SpecVerificationRejected.to.fields.choice.literals,
  GoalMergeReview: goalMergeReviewChoices,
});

const decodeAnswer = Schema.decodeUnknownOption(Schema.toType(DecisionAnswer));

const shownDecision = (request: DeveloperDecisionRequest): ShownDecision => ({
  request: request.requestId,
  goalTask: request.goalTaskId === goalWideDecisionId ? null : request.goalTaskId,
  kind: request.kind,
  factsChanged: request.factsChanged,
  choices: choicesOf(request.kind),
  goalInstanceId: request.goalInstanceId,
  factsSeq: request.factsSeq,
});

const runningBoardOf = ({
  goalInstanceId,
  mode,
  orchestration,
  plannerStalled,
  goalPaused,
  allGoalTasksSuspended,
  unverifiedGoalTasks,
  unverifiedExpectedResults,
  unverifiedGoal,
  mergeSettings,
}: Extract<RunningBoardSummary, { readonly active: true }>): RunningBoard => {
  const dependsOn = mergeSettings?.dependsOn ?? [];
  return {
    goalInstanceId,
    mode,
    plannerStalled,
    waitingOn: mergeSettings?.waitingOn ?? [],
    allGoalTasksSuspended,
    merge: mergeSettings?.merge ?? null,
    unverifiedGoal,
    orchestrationStopped: retryStopped(orchestration),
    paused: goalPaused,
    unverifiedGoalTasks: unverifiedGoalTasks.map(({ goalTaskId }) => goalTaskId),
    unverifiedExpectedResults: unverifiedExpectedResults.map(
      ({ expectedResultId }) => expectedResultId,
    ),
    targetBranch: mergeSettings?.targetBranch ?? null,
    otherGoals: (mergeSettings?.otherGoals ?? []).map((other) => ({
      goalInstanceId: other.goalInstanceId,
      conversation: other.sessionId,
      title: other.sessionTitle,
      statement: other.statement,
      waitedFor: dependsOn.includes(other.goalInstanceId),
    })),
    dependsOn,
  };
};

/** What Goal orchestration knows about a Goal task; none while the board does not run. */
const orchestrationFacts = (known: RunningBoardGoalTaskView | undefined) => ({
  failures: known?.failures ?? 0,
  notBefore: known?.notBefore ?? null,
  pendingReason: known?.reason ?? null,
  commitSha: known?.commitSha ?? null,
});

const shownBoard = (
  view: BoardSummary,
  runningBoard: RunningBoardSummary,
  decisions: ReadonlyArray<DeveloperDecisionRequest>,
): GoalBoard => ({
  ...(view.approval && { approval: view.approval }),
  plan: view.plan,
  running: runningBoard.active ? runningBoardOf(runningBoard) : null,
  goalTasks: view.goalTasks.map(({ goalTask }, index) => ({
    ...orchestrationFacts(
      runningBoard.active
        ? runningBoard.goalTasks.find(({ goalTaskId }) => goalTaskId === goalTask.id)
        : undefined,
    ),
    number: index + 1,
    id: goalTask.id,
    title: goalTask.title,
    description: goalTask.description,
    status: goalTask.status,
    dependsOn: goalTask.dependsOn,
    acceptanceCriteria: goalTask.acceptanceCriteria,
    ...optionalProperty("boundaries", goalTask.boundaries),
    ...optionalProperty("risk", goalTask.risk),
    ...optionalProperty("requiredEvidence", goalTask.requiredEvidence),
    ...optionalProperty("developerDecision", goalTask.developerDecision),
    suspended: goalTask.suspended !== undefined,
    awaitingApproval: goalTask.approval !== undefined,
  })),
  decisions: decisions.map(shownDecision),
});

const byGoalExecutionOrder = Order.mapInput(Order.Number, (goal: ProjectGoal) => goal.order);

const projectGoal = (listed: ProjectBoardSummary): ProjectGoal => ({
  conversation: listed.sessionId,
  title: listed.sessionTitle,
  plan: listed.plan,
  boardRunning: listed.boardRunning,
  order: listed.position + 1,
});

/**
 * The Goal task a name points at: `#2` is the second Goal task, a Goal task id is that Goal task, and a bare number
 * that is no Goal task's id is the Goal task at that place.
 */
export const goalTaskNamed: {
  (name: string): (board: GoalBoard) => Option.Option<ShownGoalTask>;
  (board: GoalBoard, name: string): Option.Option<ShownGoalTask>;
} = EffectFunction.dual(2, (board: GoalBoard, name: string): Option.Option<ShownGoalTask> => {
  const text = name.trim();
  const atPlace = (digits: string) =>
    Option.flatMap(
      Option.liftPredicate(digits, (value) => /^\d+$/.test(value)),
      (value) => Arr.findFirst(board.goalTasks, (goalTask) => goalTask.number === Number(value)),
    );
  return text.startsWith("#")
    ? atPlace(text.slice(1))
    : Option.orElse(
        Arr.findFirst(board.goalTasks, (goalTask) => goalTask.id === text),
        () => atPlace(text),
      );
});

/** The Goal a name points at: its conversation id, or the one id that starts with the name. */
const goalNamed = <A extends NamedGoal>(
  goals: ReadonlyArray<A>,
  name: string,
): Option.Option<A> => {
  const text = name.trim();
  return Option.orElse(
    Arr.findFirst(goals, (goal) => goal.conversation === text),
    () =>
      Option.flatMap(
        Option.liftPredicate(
          goals.filter((goal) => text.length >= 4 && goal.conversation.startsWith(text)),
          (found) => found.length === 1,
        ),
        Arr.head,
      ),
  );
};

/**
 * The open decision a name points at: its request id, the Goal task it is about, or `goal` for the
 * Goal's own.
 */
const decisionNamed = (board: GoalBoard, name: string): Option.Option<ShownDecision> => {
  const text = name.trim();
  const about = (goalTask: string | null) =>
    Arr.findFirst(board.decisions, (decision) => decision.goalTask === goalTask);
  return Option.orElse(
    Arr.findFirst(board.decisions, (decision) => decision.request === text),
    () =>
      Option.orElse(
        Option.flatMap(goalTaskNamed(board, text), (goalTask) => about(goalTask.id)),
        () => (text.toLowerCase() === "goal" ? about(null) : Option.none()),
      ),
  );
};

/** An engine refusal of a change is the board's refusal; an engine that cannot answer stays a failure. */
const refusedByEngine = (
  failed: EngineRequestFailed,
): Effect.Effect<never, EngineRequestFailed | BoardChangeRefused> =>
  failed.reason._tag === "RequestRejected"
    ? Effect.fail(BoardChangeRefused.make({ reason: failed.code }))
    : Effect.fail(failed);

/** What one change sent: the Goal task it named, whether it waits as a request, the other Goal. */
interface BoardChangeResult {
  readonly goalTask: Option.Option<ShownGoalTask>;
  readonly requested: boolean;
  readonly other: Option.Option<NamedGoal>;
}

/** The board of a conversation's Goal over the engine's API: read it, change it, answer it. */
export const goalBoard = (api: GoalBoardApi) => {
  const read = Effect.fn("GoalBoard.read")(function* (sessionId: string) {
    const [view, runningBoard, decisions] = yield* Effect.all(
      [api.board(sessionId), api.runningBoard(sessionId), api.decisions(sessionId)],
      { concurrency: 3 },
    );
    return shownBoard(view, runningBoard, decisions);
  });

  /**
   * The project the conversation's open Plan belongs to, and that project's open Plans in Goal
   * order. A conversation whose Plan ended or that is archived is in no project's list.
   */
  const goals = Effect.fn("GoalBoard.goals")(
    function* (sessionId: string) {
      const listed = yield* Effect.forEach(
        yield* api.projects,
        (project) =>
          Effect.map(api.projectBoards(project.id), (boards) => ({
            projectId: project.id,
            boards,
          })),
        { concurrency: 4 },
      );
      const { projectId, boards } = yield* Effect.fromOption(
        Arr.findFirst(listed, ({ boards }) =>
          boards.some((listedBoard) => listedBoard.sessionId === sessionId),
        ),
        () => BoardChangeRefused.make({ reason: "plan_not_listed" }),
      );
      return {
        projectId,
        goals: Arr.sort(boards.map(projectGoal), byGoalExecutionOrder),
      } satisfies ProjectGoals;
    },
    Effect.catchTag("EngineRequestFailed", refusedByEngine),
  );

  const change = Effect.fn("GoalBoard.change")(
    function* (sessionId: string, wanted: BoardChange) {
      const before = yield* read(sessionId);
      const plan = yield* Effect.fromOption(Option.fromNullishOr(before.plan), () =>
        BoardChangeRefused.make({ reason: "plan_missing" }),
      );
      const named = (name: string) =>
        Effect.fromOption(goalTaskNamed(before, name), () =>
          BoardChangeRefused.make({ reason: "goal_task_not_found", goalTask: name }),
        );
      const goalTaskIds = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) => Effect.map(named(name), ({ id }) => id), {
          concurrency: 1,
        });
      const otherNamed = <A extends NamedGoal>(candidates: ReadonlyArray<A>, name: string) =>
        Effect.fromOption(
          goalNamed(
            candidates.filter(({ conversation }) => conversation !== sessionId),
            name,
          ),
          () => BoardChangeRefused.make({ reason: "conversation_not_found", conversation: name }),
        );
      const running = Effect.fromOption(Option.fromNullishOr(before.running), () =>
        BoardChangeRefused.make({ reason: "board_not_running" }),
      );
      const sent = (
        goalTask: Option.Option<ShownGoalTask>,
        answer: { readonly _tag: "Applied" | "Requested" },
      ): BoardChangeResult => ({
        goalTask,
        requested: answer._tag === "Requested",
        other: Option.none(),
      });
      /** Sends what a person means by dragging the Goal task; the engine decides where it lands. */
      const intent = (name: string, make: (goalTaskId: string) => BoardIntent) =>
        Effect.flatMap(named(name), (goalTask) =>
          Effect.map(api.boardIntent(sessionId, make(goalTask.id)), (answer) =>
            sent(Option.some(goalTask), answer),
          ),
        );
      const edit = (made: BoardEdit, goalTask: Option.Option<ShownGoalTask>) =>
        Effect.map(api.editBoard(sessionId, made), (answer) => sent(goalTask, answer));
      /** A command of the board as a whole: it names no Goal task. */
      const command = <A, E>(
        effect: Effect.Effect<A, E>,
        other: Option.Option<NamedGoal> = Option.none(),
      ) =>
        Effect.as(effect, {
          goalTask: Option.none(),
          requested: false,
          other,
        } satisfies BoardChangeResult);
      /** The Goals this Goal waits for, changed one Goal at a time as the page's switches do. */
      const waiting = (
        name: string,
        change: (dependsOn: ReadonlyArray<string>, id: string) => ReadonlyArray<string>,
      ) =>
        Effect.gen(function* () {
          const board = yield* running;
          const other = yield* otherNamed(board.otherGoals, name);
          return yield* command(
            api.setGoalDependencies(sessionId, change(board.dependsOn, other.goalInstanceId)),
            Option.some(other),
          );
        });

      const done = yield* Match.value(wanted).pipe(
        Match.discriminatorsExhaustive("action")({
          suspend: ({ goalTask }) =>
            intent(goalTask, (goalTaskId) => BoardIntent.cases.Suspend.make({ goalTaskId })),
          resume: ({ goalTask }) =>
            goalTask === undefined
              ? command(
                  api.changeGoalState(
                    sessionId,
                    SessionChange.cases.Control.make({ goalAction: "resume" }),
                  ),
                )
              : intent(goalTask, (goalTaskId) => BoardIntent.cases.Resume.make({ goalTaskId })),
          requeue: ({ goalTask }) =>
            Effect.gen(function* () {
              const shown = yield* named(goalTask);
              const waiting = Arr.findFirst(before.decisions, (open) => open.goalTask === shown.id);
              if (Option.isNone(waiting))
                return yield* intent(shown.id, (goalTaskId) =>
                  BoardIntent.cases.Requeue.make({ goalTaskId }),
                );
              const decision = waiting.value;
              if (!DecisionKind.guards.RetryExhausted(decision.kind))
                return yield* BoardChangeRefused.make({
                  reason: "decision_pending",
                  goalTask: shown.id,
                  decision: decision.request,
                });
              yield* api.answerDecision(sessionId, decision.request, {
                goalInstanceId: decision.goalInstanceId,
                goalTaskId: shown.id,
                factsSeq: decision.factsSeq,
                answer: DecisionAnswer.cases.RetryExhausted.make({ choice: "requeue" }),
              });
              return {
                goalTask: Option.some(shown),
                requested: false,
                other: Option.none(),
              } satisfies BoardChangeResult;
            }),
          approve: ({ goalTask }) =>
            intent(goalTask, (goalTaskId) => BoardIntent.cases.Approve.make({ goalTaskId })),
          cancel: ({ goalTask }) =>
            intent(goalTask, (goalTaskId) => BoardIntent.cases.Cancel.make({ goalTaskId })),
          move: ({ goalTask, to }) =>
            Effect.flatMap(named(to), (place) =>
              intent(goalTask, (goalTaskId) =>
                BoardIntent.cases.Reorder.make({ goalTaskId, at: place.id }),
              ),
            ),
          add: (added) =>
            Effect.flatMap(goalTaskIds(added.dependsOn ?? []), (dependsOn) => {
              const draft = Struct.omit(added, ["action", "dependsOn"]);
              return edit(
                BoardEdit.cases.AddGoalTask.make({
                  planVersion: plan.version,
                  goalTask: {
                    ...draft,
                    description: draft.description ?? "",
                    acceptanceCriteria: draft.acceptanceCriteria ?? [],
                    dependsOn,
                  },
                }),
                Option.none(),
              );
            }),
          // A change to a Goal task an agent works on is stored as a request, as on the page.
          edit: (edited) =>
            Effect.gen(function* () {
              const shown = yield* named(edited.goalTask);
              const dependsOn = yield* Effect.transposeOption(
                Option.map(Option.fromUndefinedOr(edited.dependsOn), goalTaskIds),
              );
              const patch: GoalTaskPatch = {
                ...Struct.omit(edited, ["action", "goalTask", "dependsOn"]),
                ...optionalProperty("dependsOn", Option.getOrUndefined(dependsOn)),
              };
              yield* Effect.when(
                Effect.fail(BoardChangeRefused.make({ reason: "nothing_to_change" })),
                Effect.succeed(Object.keys(patch).length === 0),
              );
              return yield* edit(
                BoardEdit.cases.EditGoalTask.make({
                  planVersion: plan.version,
                  goalTaskId: shown.id,
                  patch,
                }),
                Option.some(shown),
              );
            }),
          transfer: ({ goalTask, to }) =>
            Effect.gen(function* () {
              const target = yield* otherNamed((yield* goals(sessionId)).goals, to);
              const moved = yield* intent(goalTask, (goalTaskId) =>
                BoardIntent.cases.Transfer.make({
                  goalTaskId,
                  toSessionId: target.conversation,
                  at: null,
                }),
              );
              return { ...moved, other: Option.some<NamedGoal>(target) };
            }),
          close: () =>
            edit(BoardEdit.cases.ClosePlan.make({ planVersion: plan.version }), Option.none()),
          // A ready Plan is approved as Move run does (it starts runningBoard and clears stageOnly).
          start: ({ approval = before.approval }) =>
            command(
              plan.status === "ready"
                ? api.changeGoalState(
                    sessionId,
                    SessionChange.cases.Move.make({
                      move: "run",
                      ...(approval && { approval }),
                    }),
                  )
                : api.startBoard(sessionId, approval),
            ),
          restart: () => command(api.restartGoalOrchestration(sessionId)),
          reverify: () => command(api.retryVerification(sessionId)),
          retarget: () => command(api.retargetGoal(sessionId)),
          pause: () =>
            command(
              api.changeGoalState(
                sessionId,
                SessionChange.cases.Control.make({ goalAction: "pause" }),
              ),
            ),
          wait: ({ goal }) => waiting(goal, (dependsOn, id) => Arr.dedupe([...dependsOn, id])),
          unwait: ({ goal }) =>
            waiting(goal, (dependsOn, id) => dependsOn.filter((other) => other !== id)),
          order: ({ before: name }) =>
            Effect.gen(function* () {
              const project = yield* goals(sessionId);
              const target = yield* Effect.transposeOption(
                Option.map(Option.fromNullOr(name), (given) => otherNamed(project.goals, given)),
              );
              return yield* command(
                api.moveGoal(
                  project.projectId,
                  sessionId,
                  Option.getOrNull(Option.map(target, ({ conversation }) => conversation)),
                ),
                target,
              );
            }),
        }),
      );
      // A requeue or start on a board whose orchestration stopped runs it again.
      yield* Effect.when(
        api.restartGoalOrchestration(sessionId),
        Effect.succeed(
          (wanted.action === "requeue" || wanted.action === "start") &&
            before.running?.orchestrationStopped === true,
        ),
      );
      const board = yield* read(sessionId);
      const known = HashSet.fromIterable(Iterable.map(before.goalTasks, (goalTask) => goalTask.id));
      const now = Option.match(done.goalTask, {
        onNone: () =>
          wanted.action === "add"
            ? Arr.findFirst(board.goalTasks, (goalTask) => !HashSet.has(known, goalTask.id))
            : Option.none(),
        onSome: ({ id }) => Arr.findFirst(board.goalTasks, (goalTask) => goalTask.id === id),
      });
      return {
        goalTask: done.goalTask,
        now,
        requested: done.requested,
        other: done.other,
        board,
      } satisfies BoardChanged;
    },
    Effect.catchTag("EngineRequestFailed", refusedByEngine),
  );

  /** Answers one open decision; the engine moves its Goal task as the answer says. */
  const answer = Effect.fn("GoalBoard.answer")(
    function* (sessionId: string, reply: DecisionReply) {
      const before = yield* read(sessionId);
      const decision = yield* Effect.fromOption(decisionNamed(before, reply.decision), () =>
        BoardChangeRefused.make({ reason: "decision_not_found", decision: reply.decision }),
      );
      const choice = reply.choice.trim();
      const chosen = yield* Effect.fromOption(
        Option.flatMap(
          Arr.findFirst(decision.choices, (taken) => taken === choice),
          (taken) => decodeAnswer({ _tag: decision.kind._tag, choice: taken }),
        ),
        () => BoardChangeRefused.make({ reason: "choice_invalid", choices: decision.choices }),
      );
      yield* api.answerDecision(sessionId, decision.request, {
        goalInstanceId: decision.goalInstanceId,
        goalTaskId: decision.goalTask ?? goalWideDecisionId,
        factsSeq: decision.factsSeq,
        answer: chosen,
      });
      const board = yield* read(sessionId);
      const goalTaskOf = (shown: GoalBoard) =>
        Option.flatMap(Option.fromNullOr(decision.goalTask), (id) =>
          Arr.findFirst(shown.goalTasks, (goalTask) => goalTask.id === id),
        );
      return {
        decision,
        goalTask: goalTaskOf(before),
        now: goalTaskOf(board),
        board,
      } satisfies DecisionAnswered;
    },
    Effect.catchTag("EngineRequestFailed", refusedByEngine),
  );

  return { read, goals, change, answer };
};
