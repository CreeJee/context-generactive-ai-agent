import { Schema, Struct } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * Kanban lifecycle of a Plan step (a board card). `developer_decision` is stored and sent as
 * `human_decision`, the name releases know.
 */
export const CardStatus = Schema.Union([
  Schema.Literals(["backlog", "ready", "in_progress", "verify", "done", "blocked"]),
  Schema.Literal("human_decision").transform("developer_decision"),
]).annotate({ identifier: "CardStatus" });
export type CardStatus = typeof CardStatus.Type;

/** How many cards stand in each column. */
export const CardCounts = Schema.Struct({
  backlog: Schema.Finite,
  ready: Schema.Finite,
  in_progress: Schema.Finite,
  verify: Schema.Finite,
  developer_decision: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
} satisfies Record<CardStatus, typeof Schema.Finite>).pipe(
  Schema.encodeKeys({ developer_decision: "human_decision" }),
);
export type CardCounts = typeof CardCounts.Type;

export const noCards: CardCounts = {
  backlog: 0,
  ready: 0,
  in_progress: 0,
  verify: 0,
  developer_decision: 0,
  done: 0,
  blocked: 0,
};

/** Step statuses of Plans saved before cards, as the model reads them. */
export const StepProgressStatus = Schema.Literals([
  "pending",
  "in_progress",
  "completed",
  "blocked",
]);
export type StepProgressStatus = typeof StepProgressStatus.Type;

const progressOfCard = {
  backlog: "pending",
  ready: "pending",
  in_progress: "in_progress",
  verify: "in_progress",
  developer_decision: "blocked",
  blocked: "blocked",
  done: "completed",
} as const satisfies Record<CardStatus, StepProgressStatus>;

/** How a card reads in the model-facing progress vocabulary, which Goal execution keeps. */
export function stepProgressStatus(status: CardStatus): StepProgressStatus {
  return progressOfCard[status];
}

export const CardRisk = Schema.Literals(["low", "medium", "high"]).annotate({
  identifier: "CardRisk",
});
export type CardRisk = typeof CardRisk.Type;

/**
 * Optional card contract. `requiredEvidence` is the evidence the orchestrator picks for the
 * card's risk; the step's `evidence` stays the evidence actually recorded.
 */
export const cardContractFields = {
  boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
  risk: Schema.optionalKey(CardRisk),
  requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
  developerDecision: Schema.optionalKey(Schema.String),
} as const;

/** Names of a card's fields that are stored and sent as releases know them. */
export const releasedCardKeys = {
  developerDecision: "humanDecision",
  expectedResults: "outcomes",
} as const;

export const cardContractKeys = [
  "boundaries",
  "risk",
  "requiredEvidence",
  "developerDecision",
] as const satisfies ReadonlyArray<keyof typeof cardContractFields>;

/** The contract fields a card carries, kept when the model replans the same step id. */
export const cardContract = <S extends Schema.Struct.Type<typeof cardContractFields>>(card: S) =>
  Struct.pick(card, cardContractKeys);

/** Who changed the board; recorded with every board revision. */
export const BoardAuthor = JsonTaggedUnion({
  User: {},
  /**
   * A run changed it. `toolCallId` is the call that saved the change when a workflow tool did, so
   * the Plan version's memory node can cite that call's node.
   */
  Orchestrator: { runId: Schema.String, toolCallId: Schema.optional(Schema.String) },
});
export type BoardAuthor = typeof BoardAuthor.Type;

/**
 * A card a person or the orchestrator put on hold: it stays in backlog while held, even once its
 * dependencies are done, so the loop never assigns it. Releasing it lets it follow them again.
 */
export const CardHold = Schema.Struct({ by: BoardAuthor, at: Schema.String });
export type CardHold = typeof CardHold.Type;

/** The auto permission mode's reviewer would not approve a card; the user decides it. */
export const CardApprovalReview = Schema.Struct({
  decision: Schema.Literals(["ask", "block"]),
  reason: Schema.String,
});
export type CardApprovalReview = typeof CardApprovalReview.Type;

/**
 * A card the planner added to a running board, waiting for approval: like a held card it stays in
 * backlog and is never assigned until approved. The board approves it at once, through the auto
 * permission mode's reviewer, or by the user, as the board's approval policy says.
 */
export const CardApproval = Schema.Struct({
  requestedBy: BoardAuthor,
  at: Schema.String,
  review: Schema.optionalKey(CardApprovalReview),
});
export type CardApproval = typeof CardApproval.Type;

/** The fields a card keeps when the model replans the same step id, besides its contract. */
export const cardHoldFields = {
  hold: Schema.optionalKey(CardHold),
  approval: Schema.optionalKey(CardApproval),
} as const;

/** Whether nothing keeps a card that is not started from following its dependencies. */
export const cardWaitsForNobody = (card: {
  readonly hold?: CardHold;
  readonly approval?: CardApproval;
}) => card.hold === undefined && card.approval === undefined;
