import {
  Array as EffectArray,
  Chunk,
  Data,
  Effect,
  Function as EffectFunction,
  HashMap,
  HashSet,
  Iterable,
  Option,
  Schema,
} from "effect";
import {
  cardWaitsForNobody,
  cardProgressStatus,
  type CardStatus,
  type CardProgressStatus,
} from "./card.ts";
import type { Card } from "./workflow.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** A dependency defect the model can fix by revising the Plan's card ids or dependsOn. */
export const PlanDependencyIssue = JsonTaggedUnion({
  DuplicateCardId: { cardId: Schema.String },
  UnknownDependency: { cardId: Schema.String, dependsOn: Schema.String },
  SelfDependency: { cardId: Schema.String },
  DependencyCycle: { cycle: Schema.Array(Schema.String) },
});
export type PlanDependencyIssue = typeof PlanDependencyIssue.Type;

export class PlanDependenciesRejected extends Schema.TaggedError<
  PlanDependenciesRejected,
  { readonly brand: unique symbol }
>()("PlanDependenciesRejected", { issues: Schema.NonEmptyArray(PlanDependencyIssue) }) {}

type DependencyCard = Pick<Card, "id" | "dependsOn"> & Partial<Pick<Card, "hold" | "approval">>;

/** Edges to other existing cards; unknown and self references carry no ordering. */
const knownDependencies = (cards: readonly DependencyCard[]) => {
  const ids = HashSet.fromIterable(Iterable.map(cards, (card) => card.id));
  return (card: DependencyCard) =>
    EffectArray.dedupe(card.dependsOn.filter((id) => id !== card.id && HashSet.has(ids, id)));
};

export function planDependencyIssues(
  cards: readonly DependencyCard[],
): ReadonlyArray<PlanDependencyIssue> {
  const ids = HashSet.fromIterable(Iterable.map(cards, (card) => card.id));
  // Every repeat of an id after its first card is one duplicate.
  const duplicates = cards.flatMap((card, index): PlanDependencyIssue[] =>
    cards.findIndex((other) => other.id === card.id) < index
      ? [PlanDependencyIssue.cases.DuplicateCardId.make({ cardId: card.id })]
      : [],
  );
  const references = cards.flatMap((card) =>
    EffectArray.dedupe(card.dependsOn).flatMap((dependsOn): PlanDependencyIssue[] =>
      dependsOn === card.id
        ? [PlanDependencyIssue.cases.SelfDependency.make({ cardId: card.id })]
        : HashSet.has(ids, dependsOn)
          ? []
          : [PlanDependencyIssue.cases.UnknownDependency.make({ cardId: card.id, dependsOn })],
    ),
  );

  const edges = knownDependencies(cards);
  const dependencies = HashMap.fromIterable(Iterable.map(cards, (card) => [card.id, edges(card)]));
  // Depth-first search; every back edge closes one reported cycle. A Plan is small, so the
  // search recurses as deep as its longest dependency chain.
  const visit = (search: CycleSearch, id: string, path: ReadonlyArray<string>): CycleSearch => {
    const along = EffectArray.append(path, id);
    const searched = EffectArray.reduce(
      Option.getOrElse(HashMap.get(dependencies, id), () => []),
      search,
      (search, next) =>
        Option.match(
          EffectArray.findFirstIndex(along, (onPath) => onPath === next),
          {
            onSome: (index) => ({
              ...search,
              cycles: Chunk.append(
                search.cycles,
                PlanDependencyIssue.cases.DependencyCycle.make({
                  cycle: [...along.slice(index), next],
                }),
              ),
            }),
            onNone: () =>
              HashSet.has(search.finished, next) ? search : visit(search, next, along),
          },
        ),
    );
    return { ...searched, finished: HashSet.add(searched.finished, id) };
  };
  const unsearched: CycleSearch = { cycles: Chunk.empty(), finished: HashSet.empty() };
  // Searches start from the cards in Plan order, so the cycles are reported in that order.
  const starts = EffectArray.dedupe(Iterable.map(cards, (card) => card.id));
  const { cycles } = EffectArray.reduce(starts, unsearched, (search, id) =>
    HashSet.has(search.finished, id) ? search : visit(search, id, []),
  );
  return [...duplicates, ...references, ...cycles];
}

/**
 * The cycles found so far, and the cards whose dependencies are all searched. A Chunk adds a
 * cycle without copying the ones before it.
 */
interface CycleSearch {
  readonly cycles: Chunk.Chunk<PlanDependencyIssue>;
  readonly finished: HashSet.HashSet<string>;
}

/** Plan saves reject dependency defects; persisted Plans are only read through planSchedule. */
export const validatePlanDependencies = Effect.fnUntraced(function* (
  cards: readonly DependencyCard[],
): Effect.fn.Return<void, PlanDependenciesRejected> {
  const issues = planDependencyIssues(cards);
  if (EffectArray.isReadonlyArrayNonEmpty(issues))
    return yield* PlanDependenciesRejected.make({ issues });
});

/**
 * Status of a card not started yet: ready once every known dependency is done, unless held or
 * waiting for approval.
 */
export const notStartedStatus: {
  (
    isDone: (id: string) => boolean,
  ): (cards: readonly DependencyCard[]) => ReturnType<typeof notStartedStatusBody>;
} & typeof notStartedStatusBody = EffectFunction.dual(2, notStartedStatusBody);
function notStartedStatusBody(
  cards: readonly DependencyCard[],
  isDone: (id: string) => boolean,
): (card: DependencyCard) => "ready" | "backlog" {
  const edges = knownDependencies(cards);
  return (card) => (cardWaitsForNobody(card) && edges(card).every(isDone) ? "ready" : "backlog");
}

interface AncestorSearch {
  readonly seen: HashSet.HashSet<string>;
  readonly order: Chunk.Chunk<string>;
}

/** Reachable known dependencies of each card in topological order (prerequisites first). */
const ancestorIds = (cards: readonly DependencyCard[]) => {
  const byId = HashMap.fromIterable(Iterable.map(cards, (card) => [card.id, card] as const));
  const edges = knownDependencies(cards);
  const visit = (id: string, state: AncestorSearch): AncestorSearch => {
    if (HashSet.has(state.seen, id)) return state;
    const marked: AncestorSearch = { ...state, seen: HashSet.add(state.seen, id) };
    const node = HashMap.get(byId, id);
    if (Option.isNone(node)) return marked;
    const afterDeps = EffectArray.reduce(edges(node.value), marked, (current, dep) =>
      visit(dep, current),
    );
    return { ...afterDeps, order: Chunk.append(afterDeps.order, id) };
  };
  return (card: DependencyCard): ReadonlyArray<string> => {
    const start: AncestorSearch = { seen: HashSet.make(card.id), order: Chunk.empty() };
    return Chunk.toReadonlyArray(
      EffectArray.reduce(edges(card), start, (current, dep) => visit(dep, current)).order,
    );
  };
};

const statusMap = (cards: readonly Card[]) =>
  HashMap.fromIterable(Iterable.map(cards, (card) => [card.id, card.status] as const));

/** Whether every reachable known dependency of `card` is done. */
export const dependenciesDone = (cards: readonly Card[]) => {
  const status = statusMap(cards);
  const ancestors = ancestorIds(cards);
  return (card: DependencyCard) =>
    ancestors(card).every((id) => Option.contains(HashMap.get(status, id), "done"));
};

/** Whether every reachable known dependency of `card` is done or committed in verify. */
export const dependenciesCommitted = (cards: readonly Card[]) => {
  const status = statusMap(cards);
  const ancestors = ancestorIds(cards);
  return (card: DependencyCard) =>
    ancestors(card).every((id) =>
      Option.exists(HashMap.get(status, id), (s) => s === "done" || s === "verify"),
    );
};

/**
 * Whether a waiting card may start before its dependencies are done, on the work those in verify
 * committed. Only a worktree board can: there each card's work has a branch of its own.
 */
export const startsEarly = (cards: readonly Card[]) => {
  const committed = dependenciesCommitted(cards);
  return (card: Card) => card.status === "backlog" && cardWaitsForNobody(card) && committed(card);
};

/**
 * Whether a card waits in verify for its dependencies: it started on their committed work and joins
 * the Goal branch after them. Such a card holds no other card back over files they share, because
 * that card may be a dependency sent back for rework, or one the dependency waits for.
 */
export const waitsInVerify = (cards: readonly Card[]) => {
  const done = dependenciesDone(cards);
  return (card: Card) => card.status === "verify" && !done(card);
};

/** Reachable known dependencies currently in verify, prerequisites before dependents. */
export const verifyDependencies = (cards: readonly Card[]) => {
  const status = statusMap(cards);
  const ancestors = ancestorIds(cards);
  return (card: DependencyCard): ReadonlyArray<string> =>
    ancestors(card).filter((id) => Option.contains(HashMap.get(status, id), "verify"));
};

export interface UnmetDependency {
  readonly id: string;
  /** In the model-facing progress vocabulary, which plan texts keep. */
  readonly status: CardProgressStatus;
}

export interface WaitingCard {
  readonly cardId: string;
  readonly unmet: EffectArray.NonEmptyReadonlyArray<UnmetDependency>;
}

/** Where a card sits in Goal execution's schedule. */
const scheduleStage = {
  done: "done",
  in_progress: "inProgress",
  verify: "inProgress",
  blocked: "blocked",
  developer_decision: "blocked",
  backlog: "notStarted",
  ready: "notStarted",
} as const satisfies Record<CardStatus, string>;

export type PlanSchedule = Data.TaggedEnum<{
  finished: {};
  runnable: {
    readonly ready: ReadonlyArray<string>;
    readonly inProgress: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingCard>;
  };
  stalled: {
    readonly blocked: ReadonlyArray<string>;
    readonly waiting: ReadonlyArray<WaitingCard>;
  };
}>;
export const PlanSchedule = Data.taggedEnum<PlanSchedule>();

/**
 * Ready cards have not started and every dependency is done; backlog and ready cards are both
 * not started, so Goal execution schedules them alike. A Plan saved before validation may
 * still name unknown or self dependencies; those are ignored, while a saved cycle never becomes
 * ready and therefore surfaces as a stall the model can repair with write_plan.
 */
export function planSchedule(cards: readonly Card[]): PlanSchedule {
  const status = HashMap.fromIterable(Iterable.map(cards, (card) => [card.id, card.status]));
  const edges = knownDependencies(cards);
  const inStage = (stage: (typeof scheduleStage)[CardStatus]) =>
    cards.filter((card) => scheduleStage[card.status] === stage);
  const inProgress = inStage("inProgress").map((card) => card.id);
  const blocked = inStage("blocked").map((card) => card.id);
  const notStarted = inStage("notStarted").map((card) => ({
    cardId: card.id,
    unmet: edges(card).flatMap((id): UnmetDependency[] => {
      const dependency = Option.getOrElse(HashMap.get(status, id), (): CardStatus => "done");
      return dependency === "done" ? [] : [{ id, status: cardProgressStatus(dependency) }];
    }),
  }));
  const ready = notStarted.filter(({ unmet }) => unmet.length === 0).map(({ cardId }) => cardId);
  const waiting = notStarted.flatMap(({ cardId, unmet }): WaitingCard[] =>
    EffectArray.isReadonlyArrayNonEmpty(unmet) ? [{ cardId, unmet }] : [],
  );
  return ready.length > 0 || inProgress.length > 0
    ? PlanSchedule.runnable({ ready, inProgress, waiting })
    : blocked.length === 0 && waiting.length === 0
      ? PlanSchedule.finished()
      : PlanSchedule.stalled({ blocked, waiting });
}

export const unmetDependencyText = (card: WaitingCard) =>
  `${card.cardId} waits on ${card.unmet.map((dependency) => `${dependency.id} [${dependency.status}]`).join(", ")}`;
