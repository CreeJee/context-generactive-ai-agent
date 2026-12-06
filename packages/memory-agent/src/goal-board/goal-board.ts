import { Array as Arr, Effect, HashSet, Iterable, Match, Option, Schema } from "effect";
import type { AppApi, AppRequestFailed, BoardSummary } from "../acp/app-api.ts";
import type { CardStatus } from "../workflow/card.ts";
import { BoardEdit, BoardIntent, type PlanStatus } from "../workflow/contracts.ts";

/**
 * A Goal's board as tools outside the app's page read and change it: the ACP bridge's `/board`
 * commands and the engine's MCP endpoint. Both go through the app's HTTP API, so the app's own
 * rules (what a card's column allows, who is told the board changed) stay in one place.
 */

/** The app API calls the board takes. */
export type GoalBoardApi = Pick<AppApi, "board" | "kanban" | "editBoard" | "boardIntent">;

/** A card as the board shows it; `number` is its place in the Plan from 1. */
export interface ShownCard {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: CardStatus;
  readonly dependsOn: ReadonlyArray<string>;
  /** Put on hold: it stays in backlog, and nothing runs it until it is released. */
  readonly held: boolean;
  /** Added by the Goal's planner while the board runs; it waits for approval before it may run. */
  readonly awaitingApproval: boolean;
}

/** A conversation's Plan as a board, and whether its kanban loop runs the cards. */
export interface GoalBoard {
  readonly plan: {
    readonly version: number;
    readonly status: PlanStatus;
    readonly summary: string;
  } | null;
  readonly kanbanActive: boolean;
  readonly cards: ReadonlyArray<ShownCard>;
}

const CardName = Schema.String.annotate({
  description: "The card: its number on the board (`#2` or `2`) or its id.",
});

/** A board change. A person types it as a `/board` command; an agent sends it to the MCP tool. */
export const BoardChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("hold"), card: CardName }),
  Schema.Struct({ action: Schema.Literal("release"), card: CardName }),
  Schema.Struct({ action: Schema.Literal("requeue"), card: CardName }),
  Schema.Struct({ action: Schema.Literal("approve"), card: CardName }),
  Schema.Struct({ action: Schema.Literal("cancel"), card: CardName }),
  Schema.Struct({
    action: Schema.Literal("move"),
    card: CardName,
    to: CardName.annotate({
      description: "The card of the same column whose place the moved card takes.",
    }),
  }),
  Schema.Struct({
    action: Schema.Literal("add"),
    title: Schema.Trim.check(Schema.isMinLength(1)),
    description: Schema.optionalKey(Schema.String),
  }),
]);
export type BoardChange = typeof BoardChange.Type;

/**
 * The app or the board refused a change; `reason` is the app's refusal code, or `card_not_found`
 * for a card the board does not have (`card` is the name the change gave it).
 */
export class BoardChangeRefused extends Schema.TaggedError<
  BoardChangeRefused,
  { readonly brand: unique symbol }
>()("BoardChangeRefused", {
  reason: Schema.String,
  card: Schema.optionalKey(Schema.String),
}) {}

/** What a change did: the card it named, the card now, and the board after it. */
export interface BoardChanged {
  /** The card the change named, as the board showed it before; none for `add`. */
  readonly card: Option.Option<ShownCard>;
  /** The card after the change (the new card, for `add`); none once it left the board. */
  readonly now: Option.Option<ShownCard>;
  /** A change to a card an agent is working on waits as a request the Goal's planner settles. */
  readonly requested: boolean;
  readonly board: GoalBoard;
}

const shownBoard = (view: BoardSummary, kanbanActive: boolean): GoalBoard => ({
  plan: view.plan,
  kanbanActive,
  cards: view.cards.map(({ card }, index) => ({
    number: index + 1,
    id: card.id,
    title: card.title,
    description: card.description,
    status: card.status,
    dependsOn: card.dependsOn,
    held: card.hold !== undefined,
    awaitingApproval: card.approval !== undefined,
  })),
});

/**
 * The card a name points at: `#2` is the second card, a card id is that card, and a bare number
 * that is no card's id is the card at that place.
 */
const cardNamed = (board: GoalBoard, name: string): Option.Option<ShownCard> => {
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
};

/** An app refusal of a change is the board's refusal; an app that cannot answer stays a failure. */
const refusedByApp = (
  failed: AppRequestFailed,
): Effect.Effect<never, AppRequestFailed | BoardChangeRefused> =>
  failed.reason._tag === "RequestRejected"
    ? Effect.fail(BoardChangeRefused.make({ reason: failed.code }))
    : Effect.fail(failed);

/** The board of a conversation's Goal over the app's API: read it, or change one card of it. */
export const goalBoard = (api: GoalBoardApi) => {
  const read = Effect.fn("GoalBoard.read")(function* (sessionId: string) {
    const [view, kanban] = yield* Effect.all([api.board(sessionId), api.kanban(sessionId)], {
      concurrency: 2,
    });
    return shownBoard(view, kanban.active);
  });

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
      /** Sends what a person means by dragging the card; the app decides where it lands. */
      const intent = (name: string, make: (cardId: string) => BoardIntent) =>
        Effect.flatMap(named(name), (card) =>
          Effect.map(api.boardIntent(sessionId, make(card.id)), (answer) => ({
            card: Option.some(card),
            answer,
          })),
        );
      const sent = yield* Match.value(wanted).pipe(
        Match.discriminatorsExhaustive("action")({
          hold: ({ card }) => intent(card, (cardId) => BoardIntent.cases.Hold.make({ cardId })),
          release: ({ card }) =>
            intent(card, (cardId) => BoardIntent.cases.Release.make({ cardId })),
          requeue: ({ card }) =>
            intent(card, (cardId) => BoardIntent.cases.Requeue.make({ cardId })),
          approve: ({ card }) =>
            intent(card, (cardId) => BoardIntent.cases.Approve.make({ cardId })),
          cancel: ({ card }) => intent(card, (cardId) => BoardIntent.cases.Cancel.make({ cardId })),
          move: ({ card, to }) =>
            Effect.flatMap(named(to), (place) =>
              intent(card, (cardId) => BoardIntent.cases.Reorder.make({ cardId, at: place.id })),
            ),
          add: ({ title, description }) =>
            Effect.map(
              api.editBoard(
                sessionId,
                BoardEdit.cases.AddCard.make({
                  planVersion: plan.version,
                  card: {
                    title,
                    description: description ?? "",
                    dependsOn: [],
                    acceptanceCriteria: [],
                  },
                }),
              ),
              (answer) => ({ card: Option.none<ShownCard>(), answer }),
            ),
        }),
      );
      const board = yield* read(sessionId);
      const known = HashSet.fromIterable(Iterable.map(before.cards, (card) => card.id));
      const now = Option.match(sent.card, {
        onNone: () => Arr.findFirst(board.cards, (card) => !HashSet.has(known, card.id)),
        onSome: ({ id }) => Arr.findFirst(board.cards, (card) => card.id === id),
      });
      return {
        card: sent.card,
        now,
        requested: sent.answer._tag === "Requested",
        board,
      } satisfies BoardChanged;
    },
    Effect.catchTag("AppRequestFailed", refusedByApp),
  );

  return { read, change };
};
