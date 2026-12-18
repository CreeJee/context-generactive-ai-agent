import { Array as Arr, HashMap, HashSet, Iterable, Option } from "effect";
import type { LoopHealth } from "../runtime/loop-health.ts";
import { loopStopped } from "../runtime/loop-health.ts";
import type { PlanStep } from "../workflow/contracts.ts";
import type { AssignmentHold } from "./contracts.ts";

/** What `boardAllHeld` reads of a card: the Plan step and its ladder's `notBefore`. */
export interface AllHeldCard {
  readonly id: string;
  readonly status: PlanStep["status"];
  readonly dependsOn: readonly string[];
  readonly hold?: PlanStep["hold"];
  readonly approval?: PlanStep["approval"];
  readonly notBefore: number | null;
}

export interface AllHeldInput {
  /** The board runs: its Plan is executing. */
  readonly active: boolean;
  readonly goalPaused: boolean;
  readonly loop: LoopHealth;
  readonly goalChange: AssignmentHold | null;
  readonly openDecisions: number;
  readonly cards: readonly AllHeldCard[];
}

/**
 * Whether every card left on the board waits for a person's hold: nothing runs, nothing waits for
 * time, approval, a decision or a block, and every backlog/ready card is held or depends
 * (transitively, through unfinished cards) on a held unfinished card. Moves no card.
 */
export const boardAllHeld = (input: AllHeldInput): boolean => {
  const unfinished = input.cards.filter((card) => card.status !== "done");
  const byId = HashMap.fromIterable(Iterable.map(unfinished, (card) => [card.id, card] as const));
  const heldBehind = (card: AllHeldCard, seen: HashSet.HashSet<string>): boolean =>
    card.hold !== undefined ||
    card.dependsOn.some((id) =>
      HashSet.has(seen, id)
        ? false
        : Option.match(HashMap.get(byId, id), {
            onNone: () => false,
            onSome: (dependency) => heldBehind(dependency, HashSet.add(seen, id)),
          }),
    );
  return (
    input.active &&
    !input.goalPaused &&
    !loopStopped(input.loop) &&
    input.goalChange === null &&
    input.openDecisions === 0 &&
    Arr.isArrayNonEmpty(unfinished) &&
    input.cards.every(
      (card) =>
        card.status !== "in_progress" &&
        card.status !== "verify" &&
        card.status !== "blocked" &&
        card.notBefore === null &&
        card.approval === undefined,
    ) &&
    unfinished.every(
      (card) =>
        (card.status !== "backlog" && card.status !== "ready") ||
        heldBehind(card, HashSet.make(card.id)),
    )
  );
};
