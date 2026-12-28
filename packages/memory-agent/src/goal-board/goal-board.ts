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
  AppApi,
  AppRequestFailed,
  BoardSummary,
  KanbanSummary,
  ProjectBoardSummary,
} from "../acp/app-api.ts";
import {
  DecisionAnswer,
  goalDecisionCardId,
  type DeveloperDecisionRequest,
  preReleaseChoices,
} from "../kanban/contracts.ts";
import type { GoalMergeState, KanbanCardView, KanbanMode } from "../kanban/contracts.ts";
import type { CardHoldReason, VerdictFailure } from "../kanban/failures.ts";
import { DecisionKind } from "../kanban/developer-decision-schema.ts";
import { optionalProperty } from "../optional-property.ts";
import { SessionChange } from "../api/app-api/sessions.ts";
import { loopStopped } from "../runtime/loop-health.ts";
import { CardRisk, type CardStatus } from "../workflow/card.ts";
import { BoardEdit, BoardIntent, type CardPatch, type PlanStatus } from "../workflow/contracts.ts";

/**
 * A Goal's board as tools outside the app's page read and change it: the ACP bridge's `/board`
 * commands and the engine's MCP endpoint. Both go through the app's HTTP API, so the app's own
 * rules (what a card's column allows, who is told the board changed) stay in one place.
 */

/** The app API calls the board takes. */
export type GoalBoardApi = Pick<
  AppApi,
  | "projects"
  | "projectBoards"
  | "board"
  | "kanban"
  | "decisions"
  | "editBoard"
  | "boardIntent"
  | "answerDecision"
  | "changeWorkflow"
  | "startKanban"
  | "restartKanbanLoop"
  | "rerunUnjudgedChecks"
  | "setGoalDependencies"
  | "retargetKanban"
  | "moveGoal"
  | "approvals"
>;

/** A card as the board shows it; `number` is its place in the Plan from 1. */
export interface ShownCard {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: CardStatus;
  readonly dependsOn: ReadonlyArray<string>;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  /** What the card must not touch, when it says. */
  readonly boundaries?: ReadonlyArray<string>;
  readonly risk?: CardRisk;
  /** The evidence its check asks for, when it says. */
  readonly requiredEvidence?: ReadonlyArray<string>;
  /** What a person decides before the card may finish, when it says. */
  readonly developerDecision?: string;
  /** Put on hold: it stays in backlog, and nothing runs it until it is released. */
  readonly held: boolean;
  /** Added by the Goal's planner while the board runs; it waits for approval before it may run. */
  readonly awaitingApproval: boolean;
  /** Failures in a row (the card's failure streak); 0 while the board does not run as kanban. */
  readonly failures: number;
  /** Clock milliseconds before which the loop does not assign the card again, or null. */
  readonly notBefore: number | null;
  /** Why the loop stopped or delayed the card, or null. */
  readonly stop: CardHoldReason | null;
  /** The Goal branch commit the card's work landed as; null before it integrates. */
  readonly commitSha: string | null;
}

/** A decision the board waits on a person for, and the answers it takes. */
export interface ShownDecision {
  /** The request's id; an answer may name it. */
  readonly request: string;
  /** The card it is about; null when it is about the whole Goal (its merge). */
  readonly card: string | null;
  /** What it asks, with the facts the orchestrator saw. */
  readonly kind: DecisionKind;
  /** The facts changed after it first asked. */
  readonly factsChanged: boolean;
  /** The answers it takes. */
  readonly choices: ReadonlyArray<DecisionChoice>;
  /** The Goal instance it belongs to and the facts an answer is for, as the app checks them. */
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

/** Another kanban Goal of the project, and whether this Goal waits for it to merge first. */
export interface OtherGoal extends NamedGoal {
  readonly goalInstanceId: string;
  readonly statement: string | null;
  readonly waitedFor: boolean;
}

/** How a board that runs as kanban stands beyond its cards. */
export interface RunningBoard {
  /** The Goal instance the board runs, and how its cards run. */
  readonly goalInstanceId: string;
  readonly mode: KanbanMode;
  /** The board stopped waking its planner until a user statement. */
  readonly plannerStalled: boolean;
  /** The Goals it waits for that have not merged yet. */
  readonly waitingOn: ReadonlyArray<string>;
  /** Every card left waits for a person's hold. */
  readonly allHeld: boolean;
  /** Where the Goal's merge stands, or null. */
  readonly merge: GoalMergeState | null;
  /** The Goal-level check that ended without a verdict, or null. */
  readonly goalCheck: { readonly failure: VerdictFailure; readonly needsUser: boolean } | null;
  /** The board's loop stopped on exhausted retries or a defect; `restart` runs it again. */
  readonly loopStopped: boolean;
  /** The Goal is paused: no new card starts. */
  readonly paused: boolean;
  /** Cards whose last verification ended without a verdict; `recheck` checks them again. */
  readonly unjudgedCards: ReadonlyArray<string>;
  /** Outcomes whose last check ended without a verdict; `recheck` checks them again. */
  readonly unjudgedOutcomes: ReadonlyArray<string>;
  /** The branch the Goal merges into; null on a detached HEAD or before it is scheduled. */
  readonly targetBranch: string | null;
  /** The project's other kanban Goals, each marked when this one waits for it. */
  readonly otherGoals: ReadonlyArray<OtherGoal>;
  /** The Goal instances this Goal waits for, as the app stores them. */
  readonly dependsOn: ReadonlyArray<string>;
}

/** A conversation's Plan as a board, and whether its kanban loop runs the cards. */
export interface GoalBoard {
  readonly plan: {
    readonly version: number;
    readonly status: PlanStatus;
    readonly summary: string;
  } | null;
  readonly kanbanActive: boolean;
  /** How the running board stands; null while it does not run as kanban. */
  readonly running: RunningBoard | null;
  readonly cards: ReadonlyArray<ShownCard>;
  /** The open decisions that wait for a person, oldest first. */
  readonly decisions: ReadonlyArray<ShownDecision>;
}

/** A conversation's open Plan among its project's, in the project's Goal order. */
export interface ProjectGoal extends NamedGoal {
  readonly plan: {
    readonly version: number;
    readonly status: PlanStatus;
    readonly summary: string;
  };
  readonly kanbanActive: boolean;
  /** Its place in the project's Goal order, from 1: boards take free slots in this order. */
  readonly order: number;
}

/** The project a conversation's Plan belongs to, and that project's open Plans in Goal order. */
export interface ProjectGoals {
  readonly projectId: string;
  readonly goals: ReadonlyArray<ProjectGoal>;
}

const CardName = Schema.String.annotate({
  identifier: "CardName",
  description: "A card: its number on the board (`#2` or `2`) or its id.",
});
const GoalName = Schema.String.annotate({
  identifier: "GoalName",
  description:
    "Another conversation's Goal: its conversation id, as list_goals names it. A unique start of the id (4 characters or more) is enough.",
});
const CardTitle = Schema.Trim.check(Schema.isMinLength(1));
const Criteria = Schema.Array(Schema.String).annotate({
  identifier: "CardCriteria",
  description: "What must hold for the card to be done, one item each.",
});
const DependsOn = Schema.Array(CardName).annotate({
  identifier: "CardDependsOn",
  description: "The cards of this Plan it waits for.",
});
const Boundaries = Schema.Array(Schema.String).annotate({
  identifier: "CardBoundaries",
  description: "What the card must not touch, one item each.",
});
const RequiredEvidence = Schema.Array(Schema.String).annotate({
  identifier: "CardRequiredEvidence",
  description: "The evidence its check asks for, one item each.",
});
const DeveloperDecisionNote = Schema.String.annotate({
  identifier: "CardDeveloperDecision",
  description: "What a person decides before the card may finish.",
});

/**
 * A board change. A person types it as a `/board` command; an agent sends it to the MCP tool. The
 * key is `action`, not `_tag`, as the model writes it.
 */
export const BoardChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["hold", "release", "requeue", "approve", "cancel"]),
    card: CardName,
  }).pipe(
    Schema.decodeTo(
      Schema.toType(
        Schema.Union([
          Schema.Struct({ action: Schema.Literal("hold"), card: CardName }),
          Schema.Struct({ action: Schema.Literal("release"), card: CardName }),
          Schema.Struct({ action: Schema.Literal("requeue"), card: CardName }),
          Schema.Struct({ action: Schema.Literal("approve"), card: CardName }),
          Schema.Struct({ action: Schema.Literal("cancel"), card: CardName }),
        ]),
      ),
    ),
  ),
  Schema.Struct({
    action: Schema.Literal("move"),
    card: CardName,
    to: CardName,
  }),
  Schema.Struct({
    action: Schema.Literal("add"),
    title: CardTitle,
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Criteria),
    dependsOn: Schema.optionalKey(DependsOn),
    boundaries: Schema.optionalKey(Boundaries),
    risk: Schema.optionalKey(CardRisk),
    requiredEvidence: Schema.optionalKey(RequiredEvidence),
    developerDecision: Schema.optionalKey(DeveloperDecisionNote),
  }),
  Schema.Struct({
    action: Schema.Literal("edit"),
    card: CardName,
    title: Schema.optionalKey(CardTitle),
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Criteria),
    dependsOn: Schema.optionalKey(DependsOn),
    boundaries: Schema.optionalKey(Schema.NullOr(Boundaries)),
    risk: Schema.optionalKey(Schema.NullOr(CardRisk)),
    requiredEvidence: Schema.optionalKey(Schema.NullOr(RequiredEvidence)),
    developerDecision: Schema.optionalKey(Schema.NullOr(DeveloperDecisionNote)),
  }),
  Schema.Struct({
    action: Schema.Literal("transfer"),
    card: CardName,
    to: GoalName,
  }),
  Schema.Struct({
    action: Schema.Literals([
      "close",
      "start",
      "restart",
      "recheck",
      "retarget",
      "pause",
      "resume",
    ]),
  }).pipe(
    Schema.decodeTo(
      Schema.toType(
        Schema.Union([
          Schema.Struct({ action: Schema.Literal("close") }),
          Schema.Struct({ action: Schema.Literal("start") }),
          Schema.Struct({ action: Schema.Literal("restart") }),
          Schema.Struct({ action: Schema.Literal("recheck") }),
          Schema.Struct({ action: Schema.Literal("retarget") }),
          Schema.Struct({ action: Schema.Literal("pause") }),
          Schema.Struct({ action: Schema.Literal("resume") }),
        ]),
      ),
    ),
  ),
  Schema.Struct({
    action: Schema.Literals(["wait", "unwait"]),
    goal: GoalName,
  }).pipe(
    Schema.decodeTo(
      Schema.toType(
        Schema.Union([
          Schema.Struct({ action: Schema.Literal("wait"), goal: GoalName }),
          Schema.Struct({ action: Schema.Literal("unwait"), goal: GoalName }),
        ]),
      ),
    ),
  ),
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
      "The decision: its `request` id, the card it is about (`#2` or the card id), or `goal` for a decision about the whole Goal.",
  }),
  choice: Schema.String.annotate({ description: "One of the decision's `choices`." }),
});
export type DecisionReply = typeof DecisionReply.Type;

/**
 * The app or the board refused a change; `reason` is the app's refusal code, or one of the board's
 * own: `card_not_found` for a card the board does not have (`card` is the name the change gave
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
  card: Schema.optionalKey(Schema.String),
  conversation: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/** What a change did: the card it named, the card now, and the board after it. */
export interface BoardChanged {
  /** The card the change named, as the board showed it before; none for a change of no card. */
  readonly card: Option.Option<ShownCard>;
  /** The card after the change (the new card, for `add`); none once it left the board. */
  readonly now: Option.Option<ShownCard>;
  /** A change to a card an agent is working on waits as a request the Goal's planner resolves. */
  readonly requested: boolean;
  /** The other conversation's Goal the change named: `transfer`, `wait`, `unwait`, `order`. */
  readonly other: Option.Option<NamedGoal>;
  readonly board: GoalBoard;
}

/** What an answer did: the decision as it was asked, its card before and after, the board. */
export interface DecisionAnswered {
  readonly decision: ShownDecision;
  readonly card: Option.Option<ShownCard>;
  readonly now: Option.Option<ShownCard>;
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
  SpecCheckRejected: () => DecisionAnswer.cases.SpecCheckRejected.to.fields.choice.literals,
  PreReleaseReview: preReleaseChoices,
});

const decodeAnswer = Schema.decodeUnknownOption(Schema.toType(DecisionAnswer));

const shownDecision = (request: DeveloperDecisionRequest): ShownDecision => ({
  request: request.requestId,
  card: request.cardId === goalDecisionCardId ? null : request.cardId,
  kind: request.kind,
  factsChanged: request.factsChanged,
  choices: choicesOf(request.kind),
  goalInstanceId: request.goalInstanceId,
  factsSeq: request.factsSeq,
});

const runningBoard = ({
  goalInstanceId,
  mode,
  loop,
  plannerStalled,
  goalPaused,
  allHeld,
  unjudgedCards,
  unjudgedOutcomes,
  goalCheck,
  schedule,
}: Extract<KanbanSummary, { readonly active: true }>): RunningBoard => {
  const dependsOn = schedule?.dependsOn ?? [];
  return {
    goalInstanceId,
    mode,
    plannerStalled,
    waitingOn: schedule?.waitingOn ?? [],
    allHeld,
    merge: schedule?.merge ?? null,
    goalCheck,
    loopStopped: loopStopped(loop),
    paused: goalPaused,
    unjudgedCards: unjudgedCards.map(({ cardId }) => cardId),
    unjudgedOutcomes: unjudgedOutcomes.map(({ outcomeId }) => outcomeId),
    targetBranch: schedule?.targetBranch ?? null,
    otherGoals: (schedule?.otherGoals ?? []).map((other) => ({
      goalInstanceId: other.goalInstanceId,
      conversation: other.sessionId,
      title: other.sessionTitle,
      statement: other.statement,
      waitedFor: dependsOn.includes(other.goalInstanceId),
    })),
    dependsOn,
  };
};

/** What the loop knows about a card; none while the board does not run as kanban. */
const loopFacts = (known: KanbanCardView | undefined) => ({
  failures: known?.failures ?? 0,
  notBefore: known?.notBefore ?? null,
  stop: known?.reason ?? null,
  commitSha: known?.commitSha ?? null,
});

const shownBoard = (
  view: BoardSummary,
  kanban: KanbanSummary,
  decisions: ReadonlyArray<DeveloperDecisionRequest>,
): GoalBoard => ({
  plan: view.plan,
  kanbanActive: kanban.active,
  running: kanban.active ? runningBoard(kanban) : null,
  cards: view.cards.map(({ card }, index) => ({
    ...loopFacts(kanban.active ? kanban.cards.find(({ cardId }) => cardId === card.id) : undefined),
    number: index + 1,
    id: card.id,
    title: card.title,
    description: card.description,
    status: card.status,
    dependsOn: card.dependsOn,
    acceptanceCriteria: card.acceptanceCriteria,
    ...optionalProperty("boundaries", card.boundaries),
    ...optionalProperty("risk", card.risk),
    ...optionalProperty("requiredEvidence", card.requiredEvidence),
    ...optionalProperty("developerDecision", card.developerDecision),
    held: card.hold !== undefined,
    awaitingApproval: card.approval !== undefined,
  })),
  decisions: decisions.map(shownDecision),
});

const byGoalOrder = Order.mapInput(Order.Number, (goal: ProjectGoal) => goal.order);

const projectGoal = (listed: ProjectBoardSummary): ProjectGoal => ({
  conversation: listed.sessionId,
  title: listed.sessionTitle,
  plan: listed.plan,
  kanbanActive: listed.kanbanActive,
  order: listed.rank + 1,
});

/**
 * The card a name points at: `#2` is the second card, a card id is that card, and a bare number
 * that is no card's id is the card at that place.
 */
export const cardNamed: {
  (name: string): (board: GoalBoard) => Option.Option<ShownCard>;
  (board: GoalBoard, name: string): Option.Option<ShownCard>;
} = EffectFunction.dual(2, (board: GoalBoard, name: string): Option.Option<ShownCard> => {
  const text = name.trim();
  const atPlace = (digits: string) =>
    Option.flatMap(
      Option.liftPredicate(digits, (value) => /^\d+$/.test(value)),
      (value) => Arr.findFirst(board.cards, (card) => card.number === Number(value)),
    );
  return text.startsWith("#")
    ? atPlace(text.slice(1))
    : Option.orElse(
        Arr.findFirst(board.cards, (card) => card.id === text),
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
 * The open decision a name points at: its request id, the card it is about, or `goal` for the
 * Goal's own.
 */
const decisionNamed = (board: GoalBoard, name: string): Option.Option<ShownDecision> => {
  const text = name.trim();
  const about = (card: string | null) =>
    Arr.findFirst(board.decisions, (decision) => decision.card === card);
  return Option.orElse(
    Arr.findFirst(board.decisions, (decision) => decision.request === text),
    () =>
      Option.orElse(
        Option.flatMap(cardNamed(board, text), (card) => about(card.id)),
        () => (text.toLowerCase() === "goal" ? about(null) : Option.none()),
      ),
  );
};

/** An app refusal of a change is the board's refusal; an app that cannot answer stays a failure. */
const refusedByApp = (
  failed: AppRequestFailed,
): Effect.Effect<never, AppRequestFailed | BoardChangeRefused> =>
  failed.reason._tag === "RequestRejected"
    ? Effect.fail(BoardChangeRefused.make({ reason: failed.code }))
    : Effect.fail(failed);

/** What one change sent: the card it named, whether it waits as a request, the other Goal. */
interface Sent {
  readonly card: Option.Option<ShownCard>;
  readonly requested: boolean;
  readonly other: Option.Option<NamedGoal>;
}

/** The board of a conversation's Goal over the app's API: read it, change it, answer it. */
export const goalBoard = (api: GoalBoardApi) => {
  const read = Effect.fn("GoalBoard.read")(function* (sessionId: string) {
    const [view, kanban, decisions] = yield* Effect.all(
      [api.board(sessionId), api.kanban(sessionId), api.decisions(sessionId)],
      { concurrency: 3 },
    );
    return shownBoard(view, kanban, decisions);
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
        goals: Arr.sort(boards.map(projectGoal), byGoalOrder),
      } satisfies ProjectGoals;
    },
    Effect.catchTag("AppRequestFailed", refusedByApp),
  );

  const change = Effect.fn("GoalBoard.change")(
    function* (sessionId: string, wanted: BoardChange) {
      const before = yield* read(sessionId);
      const plan = yield* Effect.fromOption(Option.fromNullishOr(before.plan), () =>
        BoardChangeRefused.make({ reason: "plan_missing" }),
      );
      const named = (name: string) =>
        Effect.fromOption(cardNamed(before, name), () =>
          BoardChangeRefused.make({ reason: "card_not_found", card: name }),
        );
      const cardIds = (names: ReadonlyArray<string>) =>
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
        BoardChangeRefused.make({ reason: "not_kanban" }),
      );
      const sent = (
        card: Option.Option<ShownCard>,
        answer: { readonly _tag: "Applied" | "Requested" },
      ): Sent => ({ card, requested: answer._tag === "Requested", other: Option.none() });
      /** Sends what a person means by dragging the card; the app decides where it lands. */
      const intent = (name: string, make: (cardId: string) => BoardIntent) =>
        Effect.flatMap(named(name), (card) =>
          Effect.map(api.boardIntent(sessionId, make(card.id)), (answer) =>
            sent(Option.some(card), answer),
          ),
        );
      const edit = (made: BoardEdit, card: Option.Option<ShownCard>) =>
        Effect.map(api.editBoard(sessionId, made), (answer) => sent(card, answer));
      /** A command of the board as a whole: it names no card. */
      const command = <A, E>(
        effect: Effect.Effect<A, E>,
        other: Option.Option<NamedGoal> = Option.none(),
      ) => Effect.as(effect, { card: Option.none(), requested: false, other } satisfies Sent);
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
          hold: ({ card }) => intent(card, (cardId) => BoardIntent.cases.Hold.make({ cardId })),
          release: ({ card }) =>
            intent(card, (cardId) => BoardIntent.cases.Release.make({ cardId })),
          requeue: ({ card }) =>
            Effect.gen(function* () {
              const shown = yield* named(card);
              const waiting = Arr.findFirst(before.decisions, (open) => open.card === shown.id);
              if (Option.isNone(waiting))
                return yield* intent(shown.id, (cardId) =>
                  BoardIntent.cases.Requeue.make({ cardId }),
                );
              const decision = waiting.value;
              if (!DecisionKind.guards.RetryExhausted(decision.kind))
                return yield* BoardChangeRefused.make({
                  reason: "decision_pending",
                  card: shown.id,
                  decision: decision.request,
                });
              yield* api.answerDecision(sessionId, decision.request, {
                goalInstanceId: decision.goalInstanceId,
                cardId: shown.id,
                factsSeq: decision.factsSeq,
                answer: DecisionAnswer.cases.RetryExhausted.make({ choice: "requeue" }),
              });
              return {
                card: Option.some(shown),
                requested: false,
                other: Option.none(),
              } satisfies Sent;
            }),
          approve: ({ card }) =>
            intent(card, (cardId) => BoardIntent.cases.Approve.make({ cardId })),
          cancel: ({ card }) => intent(card, (cardId) => BoardIntent.cases.Cancel.make({ cardId })),
          move: ({ card, to }) =>
            Effect.flatMap(named(to), (place) =>
              intent(card, (cardId) => BoardIntent.cases.Reorder.make({ cardId, at: place.id })),
            ),
          add: (added) =>
            Effect.flatMap(cardIds(added.dependsOn ?? []), (dependsOn) => {
              const draft = Struct.omit(added, ["action", "dependsOn"]);
              return edit(
                BoardEdit.cases.AddCard.make({
                  planVersion: plan.version,
                  card: {
                    ...draft,
                    description: draft.description ?? "",
                    acceptanceCriteria: draft.acceptanceCriteria ?? [],
                    dependsOn,
                  },
                }),
                Option.none(),
              );
            }),
          // A change to a card an agent works on is stored as a request, as on the page.
          edit: (edited) =>
            Effect.gen(function* () {
              const shown = yield* named(edited.card);
              const dependsOn = yield* Effect.transposeOption(
                Option.map(Option.fromUndefinedOr(edited.dependsOn), cardIds),
              );
              const patch: CardPatch = {
                ...Struct.omit(edited, ["action", "card", "dependsOn"]),
                ...optionalProperty("dependsOn", Option.getOrUndefined(dependsOn)),
              };
              yield* Effect.when(
                Effect.fail(BoardChangeRefused.make({ reason: "nothing_to_change" })),
                Effect.succeed(Object.keys(patch).length === 0),
              );
              return yield* edit(
                BoardEdit.cases.EditCard.make({
                  planVersion: plan.version,
                  cardId: shown.id,
                  patch,
                }),
                Option.some(shown),
              );
            }),
          transfer: ({ card, to }) =>
            Effect.gen(function* () {
              const target = yield* otherNamed((yield* goals(sessionId)).goals, to);
              const moved = yield* intent(card, (cardId) =>
                BoardIntent.cases.Transfer.make({
                  cardId,
                  toSessionId: target.conversation,
                  at: null,
                }),
              );
              return { ...moved, other: Option.some<NamedGoal>(target) };
            }),
          close: () =>
            edit(BoardEdit.cases.ClosePlan.make({ planVersion: plan.version }), Option.none()),
          // A ready Plan is approved as Move run does (it starts kanban and clears stageOnly).
          start: () =>
            command(
              plan.status === "ready"
                ? api.changeWorkflow(sessionId, SessionChange.cases.Move.make({ move: "run" }))
                : api.startKanban(sessionId),
            ),
          restart: () => command(api.restartKanbanLoop(sessionId)),
          recheck: () => command(api.rerunUnjudgedChecks(sessionId)),
          retarget: () => command(api.retargetKanban(sessionId)),
          pause: () =>
            command(
              api.changeWorkflow(
                sessionId,
                SessionChange.cases.Control.make({ workflowAction: "pause" }),
              ),
            ),
          resume: () =>
            command(
              api.changeWorkflow(
                sessionId,
                SessionChange.cases.Control.make({ workflowAction: "resume" }),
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
      // A requeue or start on a board whose loop stopped runs the loop again.
      yield* Effect.when(
        api.restartKanbanLoop(sessionId),
        Effect.succeed(
          (wanted.action === "requeue" || wanted.action === "start") &&
            before.running?.loopStopped === true,
        ),
      );
      const board = yield* read(sessionId);
      const known = HashSet.fromIterable(Iterable.map(before.cards, (card) => card.id));
      const now = Option.match(done.card, {
        onNone: () =>
          wanted.action === "add"
            ? Arr.findFirst(board.cards, (card) => !HashSet.has(known, card.id))
            : Option.none(),
        onSome: ({ id }) => Arr.findFirst(board.cards, (card) => card.id === id),
      });
      return {
        card: done.card,
        now,
        requested: done.requested,
        other: done.other,
        board,
      } satisfies BoardChanged;
    },
    Effect.catchTag("AppRequestFailed", refusedByApp),
  );

  /** Answers one open decision; the app moves its card as the answer says. */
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
        cardId: decision.card ?? goalDecisionCardId,
        factsSeq: decision.factsSeq,
        answer: chosen,
      });
      const board = yield* read(sessionId);
      const cardOf = (shown: GoalBoard) =>
        Option.flatMap(Option.fromNullOr(decision.card), (id) =>
          Arr.findFirst(shown.cards, (card) => card.id === id),
        );
      return {
        decision,
        card: cardOf(before),
        now: cardOf(board),
        board,
      } satisfies DecisionAnswered;
    },
    Effect.catchTag("AppRequestFailed", refusedByApp),
  );

  return { read, goals, change, answer };
};
