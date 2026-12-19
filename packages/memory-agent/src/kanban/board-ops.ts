import { Array as Arr, Effect, HashMap, HashSet, Iterable, Match, Option } from "effect";
import { BoardEdit, type CardDraft, type CardPatch } from "../workflow/board-edit.ts";
import type { BoardAuthor } from "../workflow/card.ts";
import type { PlanStep, Workflows } from "../workflow/workflow.ts";

/**
 * Board edits the orchestrator composes from single card changes. Each change is checked and
 * saved against the Plan as it is at that moment, so a change made meanwhile is never overwritten.
 */
export const boardOps = (workflows: Workflows["Service"]) => {
  /**
   * Adds a card and returns it as saved, with the id the owner gave it. `splitDepth` is the owner's
   * own field for a split's parts; the model's CardDraft never has it, and the saved step keeps it.
   */
  const addCard = Effect.fnUntraced(function* (
    sessionId: string,
    card: CardDraft & { readonly splitDepth?: PlanStep["splitDepth"] },
    author: BoardAuthor,
  ) {
    const before = yield* workflows.get(sessionId);
    const known = HashSet.fromIterable(Iterable.map(before.plan?.steps ?? [], (step) => step.id));
    const result = yield* workflows.editBoard(
      sessionId,
      // A plain case, not `make`, which could drop the owner's `splitDepth`; the AddCard edit
      // spreads the draft into the step it saves.
      { _tag: "AddCard", planVersion: before.plan?.version ?? 0, card },
      author,
    );
    return Match.valueTags(result, {
      Applied: ({ state }) =>
        Option.fromUndefinedOr(state.plan?.steps.find((step) => !HashSet.has(known, step.id))),
      Requested: () => Option.none<PlanStep>(),
    });
  });

  const editCard = Effect.fnUntraced(function* (
    sessionId: string,
    cardId: string,
    patch: CardPatch,
    author: BoardAuthor,
  ) {
    const current = yield* workflows.get(sessionId);
    return yield* workflows.editBoard(
      sessionId,
      BoardEdit.cases.EditCard.make({ planVersion: current.plan?.version ?? 0, cardId, patch }),
      author,
    );
  });

  const cancelCard = Effect.fnUntraced(function* (
    sessionId: string,
    cardId: string,
    author: BoardAuthor,
  ) {
    const current = yield* workflows.get(sessionId);
    return yield* workflows.editBoard(
      sessionId,
      BoardEdit.cases.CancelCard.make({ planVersion: current.plan?.version ?? 0, cardId }),
      author,
    );
  });

  /**
   * Points every card that depends on one of `replaced` at `replacements` instead, then takes the
   * replaced cards off the board.
   */
  const replaceCards = Effect.fnUntraced(function* (
    sessionId: string,
    replaced: readonly string[],
    replacements: readonly string[],
    author: BoardAuthor,
  ) {
    const gone = HashSet.fromIterable(replaced);
    const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
    const dependents = steps.filter(
      (step) => !HashSet.has(gone, step.id) && step.dependsOn.some((id) => HashSet.has(gone, id)),
    );
    const dependsOn = HashMap.fromIterable(
      Iterable.map(steps, (step) => [step.id, step.dependsOn]),
    );
    // A replaced card another replaced card depends on is cancelled after it.
    const cancelOrder = (remaining: readonly string[]): readonly string[] => {
      const leaf = remaining.find(
        (id) =>
          !remaining.some(
            (other) =>
              other !== id &&
              Option.exists(HashMap.get(dependsOn, other), (deps) => deps.includes(id)),
          ),
      );
      // A cycle among them cannot be cancelled in any order; the refusal names it.
      const next = leaf === undefined ? remaining : [leaf];
      return remaining.length === 0
        ? []
        : [...next, ...cancelOrder(remaining.filter((id) => !next.includes(id)))];
    };
    const order = cancelOrder(replaced);
    yield* Effect.forEach(
      dependents,
      (step) =>
        editCard(
          sessionId,
          step.id,
          {
            dependsOn: Arr.dedupe(
              step.dependsOn.flatMap((id) => (HashSet.has(gone, id) ? replacements : [id])),
            ),
          },
          author,
        ),
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(order, (cardId) => cancelCard(sessionId, cardId, author), {
      discard: true,
      concurrency: 1,
    });
  });

  return { addCard, editCard, cancelCard, replaceCards };
};
