import {
  Data,
  Effect,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Match,
  Schema,
  Struct,
} from "effect";
import { optionalProperty } from "../optional-property.ts";
import {
  BoardAuthor,
  cardContractKeys,
  type CardApproval,
  type CardApprovalReview,
  type CardStatus,
} from "./card.ts";
import {
  BoardEdit,
  BoardEditRefusalReason,
  CardList,
  CardPatch,
  UserChange,
  type BoardEditResultCases,
  type ExpectedResult,
  type PlanArtifact,
  type Card,
} from "./contracts.ts";
import {
  notStartedStatus,
  startsEarly,
  validatePlanDependencies,
  type PlanDependenciesRejected,
} from "./plan-schedule.ts";
import {
  type PlanExpectedResultsRejected,
  validateCardExpectedResults,
} from "./card-expected-results.ts";

export {
  BoardEdit,
  BoardIntent,
  CardDraft,
  CardList,
  CardPatch,
  UserChange,
  UserChangeRequest,
  UserChangeRequestStatus,
} from "./contracts.ts";

/** Answer to a board change: the saved state, or the request stored for an executing card. */
export type BoardEditResult = BoardEditResultCases;
export const BoardEditResult = Data.taggedEnum<BoardEditResult>();

export class BoardEditRefused extends Schema.TaggedError<
  BoardEditRefused,
  { readonly brand: unique symbol }
>()("BoardEditRefused", {
  reason: BoardEditRefusalReason,
}) {}

/**
 * A change the owner saves on the Plan, a request it stores for an executing card, or the Plan's
 * end without completion.
 */
export type BoardEditPlan = Data.TaggedEnum<{
  Apply: { readonly plan: PlanArtifact; readonly detail: string };
  Request: { readonly cardId: string; readonly change: UserChange };
  Close: { readonly plan: PlanArtifact; readonly detail: string };
}>;
export const BoardEditPlan = Data.taggedEnum<BoardEditPlan>();

/** A completed or closed Plan takes no more changes. */
export const planEnded = (plan: PlanArtifact) =>
  plan.status === "completed" || plan.status === "closed";

/**
 * Ends a Plan without completing it. Done cards keep their evidence; every other card stays on the
 * Plan as blocked and released, so nothing assigns it again. The version stays: closing is not a
 * change of the cards a user edits against.
 */
export const closedPlan = (plan: PlanArtifact): PlanArtifact => ({
  ...plan,
  status: "closed",
  cards: plan.cards.map((card) =>
    card.status === "done"
      ? card
      : { ...Struct.omit(card, ["hold", "approval"]), status: "blocked" },
  ),
});

/** Executing cards are the planner's; a user change to one waits as a request. */
const waitsForPlanner = (author: BoardAuthor, status: CardStatus) =>
  BoardAuthor.match(author, {
    User: () => status === "in_progress",
    Run: () => false,
  });

/** A patched contract field: absent keeps it, null clears it. */
const field = <A>(current: A | undefined, next: A | null | undefined) =>
  next === undefined ? current : (next ?? undefined);

const patched = (card: Card, patch: CardPatch): Card => {
  const { boundaries, risk, requiredEvidence, developerDecision, ...core } = patch;
  return {
    ...Struct.omit(card, cardContractKeys),
    ...core,
    ...optionalProperty("boundaries", field(card.boundaries, boundaries)),
    ...optionalProperty("risk", field(card.risk, risk)),
    ...optionalProperty("requiredEvidence", field(card.requiredEvidence, requiredEvidence)),
    ...optionalProperty("developerDecision", field(card.developerDecision, developerDecision)),
  };
};

/** A card patch that removes `remove` and appends `add` on one list field of `card`. */
export const patchCardList: {
  (
    list: CardList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): (card: Card) => CardPatch;
  (
    card: Card,
    list: CardList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): CardPatch;
} = EffectFunction.dual(
  3,
  (
    card: Card,
    list: CardList,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): CardPatch => {
    const removed = HashSet.fromIterable(change.remove ?? []);
    const kept = (card[list] ?? []).filter((item) => !HashSet.has(removed, item));
    const present = HashSet.fromIterable(kept);
    const added = (change.add ?? []).filter((item) => !HashSet.has(present, item));
    return { [list]: [...kept, ...added] };
  },
);

/** A card not started yet moves between backlog and ready with its dependencies. */
const restatus = (cards: readonly Card[], card: Card): Card =>
  Match.value(card.status).pipe(
    Match.whenOr("backlog", "ready", (): Card => {
      const done = HashSet.fromIterable(
        Iterable.map(
          Iterable.filter(cards, (card) => card.status === "done"),
          (card) => card.id,
        ),
      );
      return { ...card, status: notStartedStatus(cards, (id) => HashSet.has(done, id))(card) };
    }),
    Match.whenOr("in_progress", "verify", "developer_decision", "done", "blocked", () => card),
    Match.exhaustive,
  );

const replace = (cards: readonly Card[], card: Card) => {
  const next = cards.map((other) => (other.id === card.id ? card : other));
  return next.map((other) => (other.id === card.id ? restatus(next, other) : other));
};

const moved = (cards: readonly Card[], from: number, index: number) => {
  const next = [...cards];
  const [card] = next.splice(from, 1);
  next.splice(Math.min(index, next.length), 0, ...(card === undefined ? [] : [card]));
  return next;
};

/**
 * Plans a user's board change against the current Plan. Dependencies are checked with the same
 * rules as write_plan, and an added or edited card may name only `expectedResults` of the current
 * Goal; a refused change saves nothing.
 */
export const planBoardEdit = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  expectedResults: readonly ExpectedResult[],
  edit: BoardEdit,
  author: BoardAuthor,
  newCardId: string,
  /** Set when an added card waits for approval before the board may assign it. */
  approval?: CardApproval,
): Effect.fn.Return<
  BoardEditPlan,
  BoardEditRefused | PlanDependenciesRejected | PlanExpectedResultsRejected
> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  if (plan.version !== edit.planVersion)
    return yield* BoardEditRefused.make({ reason: "plan_version_conflict" });
  const applied = Effect.fnUntraced(function* (
    cards: readonly Card[],
    detail: string,
  ): Effect.fn.Return<BoardEditPlan, PlanDependenciesRejected> {
    yield* validatePlanDependencies(cards);
    return BoardEditPlan.Apply({ plan: { ...plan, cards, version: plan.version + 1 }, detail });
  });
  /**
   * Expected results a patch names; a card keeps the ones it named before the Goal dropped them.
   */
  const patchedExpectedResults = (card: Card, patch: CardPatch) =>
    validateCardExpectedResults(expectedResults, [
      { id: card.id, expectedResults: patch.expectedResults ?? [] },
    ]);
  const changeCard = Effect.fnUntraced(function* (cardId: string, change: UserChange) {
    const card = plan.cards.find((card) => card.id === cardId);
    if (card === undefined) return yield* BoardEditRefused.make({ reason: "card_missing" });
    if (card.status === "done") return yield* BoardEditRefused.make({ reason: "card_finished" });
    if (waitsForPlanner(author, card.status)) {
      // A request is checked now, so the planner never receives a change it cannot apply.
      yield* UserChange.match(change, {
        Edit: ({ patch }) =>
          patchedExpectedResults(card, patch).pipe(
            Effect.andThen(validatePlanDependencies(replace(plan.cards, patched(card, patch)))),
          ),
        Cancel: () => Effect.void,
      });
      return BoardEditPlan.Request({ cardId: card.id, change });
    }
    return yield* UserChange.match(change, {
      Edit: ({ patch }) =>
        patchedExpectedResults(card, patch).pipe(
          Effect.andThen(
            applied(replace(plan.cards, patched(card, patch)), `card ${card.id} edited`),
          ),
        ),
      Cancel: () =>
        applied(
          plan.cards.filter((other) => other.id !== card.id),
          `card ${card.id} cancelled`,
        ),
    });
  });
  return yield* BoardEdit.match(edit, {
    AddCard: Effect.fnUntraced(function* ({ card: draft, index }) {
      const card: Card = {
        ...draft,
        id: newCardId,
        ruleRefs: draft.ruleRefs ?? [],
        expectedResults: draft.expectedResults ?? [],
        ...optionalProperty("approval", approval),
        status: "backlog",
        evidence: [],
      };
      yield* validateCardExpectedResults(expectedResults, [card]);
      const cards = [...plan.cards];
      cards.splice(Math.min(index ?? cards.length, cards.length), 0, card);
      return yield* applied(replace(cards, card), `card ${newCardId} added`);
    }),
    MoveCard: Effect.fnUntraced(function* ({ cardId, index }) {
      const from = plan.cards.findIndex((card) => card.id === cardId);
      if (from < 0) return yield* BoardEditRefused.make({ reason: "card_missing" });
      return yield* applied(moved(plan.cards, from, index), `card ${cardId} moved to ${index + 1}`);
    }),
    EditCard: ({ cardId, patch }) => changeCard(cardId, UserChange.cases.Edit.make({ patch })),
    CancelCard: ({ cardId }) => changeCard(cardId, UserChange.cases.Cancel.make({})),
    ClosePlan: () =>
      Effect.succeed(
        BoardEditPlan.Close({ plan: closedPlan(plan), detail: `plan v${plan.version} closed` }),
      ),
  });
});

/**
 * Status moves an author may make on a card. `done` is final. A move to `backlog` or `ready` lands
 * on whichever of the two the card's dependencies allow.
 */
export const cardTransitions = {
  backlog: ["ready", "developer_decision", "blocked"],
  ready: ["backlog", "in_progress", "developer_decision", "blocked"],
  in_progress: ["ready", "verify", "developer_decision", "blocked"],
  verify: ["ready", "in_progress", "done", "developer_decision", "blocked"],
  developer_decision: ["backlog", "ready", "in_progress", "verify", "done", "blocked"],
  blocked: ["backlog", "ready", "developer_decision"],
  done: [],
} as const satisfies { readonly [From in CardStatus]: readonly CardStatus[] };

/** A card status move. `from` is the status the author saw; a card that moved since is refused. */
export interface CardTransition {
  readonly cardId: string;
  readonly from: CardStatus;
  readonly to: CardStatus;
  /** Ledger text; the move itself is described when absent. */
  readonly detail?: string;
}

/** Cards not started yet follow their dependencies after a move. */
const restatusAll = (cards: readonly Card[]) => cards.map((card) => restatus(cards, card));

/**
 * Plans a card status move against the current Plan. It keeps the Plan version: a status move is
 * progress, not a change of the Plan the user edits against.
 */
export const planCardTransition = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  transition: CardTransition,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const card = plan.cards.find((card) => card.id === transition.cardId);
  if (card === undefined) return yield* BoardEditRefused.make({ reason: "card_missing" });
  if (card.status !== transition.from)
    return yield* BoardEditRefused.make({ reason: "card_status_changed" });
  const allowed: readonly CardStatus[] = cardTransitions[transition.from];
  const earlyStart = transition.to === "in_progress" && startsEarly(plan.cards)(card);
  if (!allowed.includes(transition.to) && !earlyStart)
    return yield* BoardEditRefused.make({ reason: "card_transition_invalid" });
  const cards = restatusAll(
    plan.cards.map((other) => (other.id === card.id ? { ...other, status: transition.to } : other)),
  );
  return {
    plan: { ...plan, cards },
    detail: transition.detail ?? `card ${card.id} ${transition.from} -> ${transition.to}`,
  };
});

/**
 * Puts a card on hold or releases it. Only a card not started yet is held: it stays in backlog,
 * and Goal orchestration never assigns it, until released. Like a status move it keeps the Plan version.
 */
export const planCardHold = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  change: { readonly cardId: string; readonly hold: boolean },
  author: BoardAuthor,
  at: string,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const card = plan.cards.find((card) => card.id === change.cardId);
  if (card === undefined) return yield* BoardEditRefused.make({ reason: "card_missing" });
  if (change.hold) {
    if (card.hold !== undefined) return yield* BoardEditRefused.make({ reason: "card_held" });
    if (card.status !== "backlog" && card.status !== "ready")
      return yield* BoardEditRefused.make({ reason: "card_not_waiting" });
  } else if (card.hold === undefined)
    return yield* BoardEditRefused.make({ reason: "card_not_held" });
  const released: Card = Struct.omit(card, ["hold"]);
  const next: Card = change.hold ? { ...released, hold: { by: author, at } } : released;
  return {
    plan: {
      ...plan,
      cards: restatusAll(plan.cards.map((other) => (other.id === card.id ? next : other))),
    },
    detail: `card ${card.id} ${change.hold ? "held" : "released"}`,
  };
});

/** Decides cards waiting for approval: approved, or the reviewer's verdict that leaves them to the user. */
export type CardApprovalChange = Data.TaggedEnum<{
  Approve: {};
  Review: { readonly review: CardApprovalReview };
}>;
export const CardApprovalChange = Data.taggedEnum<CardApprovalChange>();

/**
 * Approves cards waiting for approval, or records the auto mode reviewer's verdict on them. An
 * approved card follows its dependencies again. Like a hold it keeps the Plan version.
 */
export const planCardApproval = Effect.fnUntraced(function* (
  plan: PlanArtifact | null,
  cardIds: readonly string[],
  change: CardApprovalChange,
): Effect.fn.Return<{ readonly plan: PlanArtifact; readonly detail: string }, BoardEditRefused> {
  if (plan === null) return yield* BoardEditRefused.make({ reason: "plan_missing" });
  if (planEnded(plan)) return yield* BoardEditRefused.make({ reason: "plan_closed" });
  const ids = HashSet.fromIterable(cardIds);
  const cards = plan.cards.filter((card) => HashSet.has(ids, card.id));
  if (cards.length !== HashSet.size(ids))
    return yield* BoardEditRefused.make({ reason: "card_missing" });
  if (cards.some((card) => card.approval === undefined))
    return yield* BoardEditRefused.make({ reason: "card_not_pending" });
  const withDecision = (card: Card): Card =>
    CardApprovalChange.$match(change, {
      Approve: () => Struct.omit(card, ["approval"]),
      Review: ({ review }) =>
        card.approval === undefined ? card : { ...card, approval: { ...card.approval, review } },
    });
  const listed = cards.map((card) => card.id).join(", ");
  return {
    plan: {
      ...plan,
      cards: restatusAll(
        plan.cards.map((card) => (HashSet.has(ids, card.id) ? withDecision(card) : card)),
      ),
    },
    detail: CardApprovalChange.$match(change, {
      Approve: () => `cards ${listed} approved`,
      Review: ({ review }) => `cards ${listed} left to the user: ${review.reason}`,
    }),
  };
});
