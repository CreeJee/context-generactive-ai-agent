import {
  Array as Arr,
  Context,
  Data,
  Effect,
  HashSet,
  Iterable,
  Layer,
  MutableHashMap,
  Option,
} from "effect";
import { Number as EffectNumber } from "effect";
import { Workflows } from "../workflow/workflow.ts";
import { CardAttempts, type KanbanGoal } from "./card-attempts.ts";
import {
  CardWorktrees,
  WorktreeDisposition,
  type CardRef,
  type CardWorktreeFailed,
} from "./worktree.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/**
 * Clean-up of card worktrees once their Goal ends (docs/kanban-orchestration.md "worktree 정리").
 * A Goal folder below the worktrees base is this owner's when its Goal instance is in this
 * database: instance ids are random UUIDs, so another install's folders and a deleted
 * conversation's are never touched. Card worktrees go through {@link CardWorktrees.cleanup}, so work
 * nobody committed stays on the card branch, and no branch is deleted here.
 */

/** What the startup sweep does with what it finds; `report` only logs, the way back if `delete` misjudges. */
export type SweepMode = "report" | "delete";
const sweepMode: SweepMode = "delete";

/** The startup sweep's counts, also on its span. */
export interface SweepSummary {
  /** Goal folders and card folders looked at. */
  readonly found: number;
  /** Folders and registered worktrees nothing uses again. */
  readonly orphaned: number;
  /** Of those, the ones `delete` removed. */
  readonly cleaned: number;
  /** Folders of other installs or deleted conversations, and folders still in use. */
  readonly skipped: number;
}

/** Something below the worktrees base nothing uses again. */
type Orphan = Data.TaggedEnum<{
  Card: { readonly card: CardRef; readonly disposition: WorktreeDisposition };
  /** An ended Goal's own folder with its Goal-level checkout, once its cards are cleaned up. */
  Goal: { readonly goal: KanbanGoal };
}>;
const Orphan = Data.taggedEnum<Orphan>();

/** The sweep's judgement of one Goal folder. */
interface Judgement {
  readonly found: number;
  readonly skipped: number;
  readonly orphans: readonly Orphan[];
  /** The Goal's project when it is in this database, whose repository is checked for gone folders. */
  readonly projectRoot: string | null;
}

const make = Effect.gen(function* () {
  const worktrees = yield* CardWorktrees;
  const attempts = yield* CardAttempts;
  const workflows = yield* Workflows;

  const cardOf = (goal: KanbanGoal, cardId: string): CardRef => ({
    projectRoot: goal.projectRoot,
    goalInstanceId: goal.goalInstanceId,
    cardId,
  });
  const warned =
    (message: string, at: Readonly<Record<string, string>>) => (failure: CardWorktreeFailed) =>
      Effect.as(logFailure(message, at)(failure), false);

  /**
   * Whether a stopped Goal ended by its Plan closing or by a new Goal taking over the conversation.
   * Deleting the conversation stops its Goals too, and keeps what is on disk.
   */
  const ended = Effect.fnUntraced(function* (goal: KanbanGoal) {
    if (goal.active || goal.mode === "sequential") return false;
    if ((yield* workflows.goalInstanceId(goal.sessionId)) !== goal.goalInstanceId) return true;
    return (yield* workflows.get(goal.sessionId)).plan?.status === "closed";
  });

  /** Cleans up one card's worktree; false when it stays. */
  const cleanupCardWorktree = (card: CardRef, disposition: WorktreeDisposition) =>
    worktrees.cleanup(card, disposition).pipe(
      Effect.as(true),
      Effect.catchReason(
        "CardWorktreeFailed",
        "InUse",
        // The attempt holding it cleans it up when its delivery ends.
        () => Effect.succeed(false),
        (_, failure) =>
          warned("Card worktree was not cleaned up", {
            goalInstanceId: card.goalInstanceId,
            cardId: card.cardId,
          })(failure),
      ),
    );
  const removeGoalFolder = (goal: KanbanGoal) =>
    worktrees
      .removeGoalFolder(goal)
      .pipe(
        Effect.catchTag(
          "CardWorktreeFailed",
          warned("Goal folder was not removed", { goalInstanceId: goal.goalInstanceId }),
        ),
      );

  /**
   * Cleans up what a Goal that ended leaves: each card's worktree as cancelled, its work kept on the
   * card branch, then the Goal's folder once it is empty. A card an attempt still holds is cleaned
   * up when its delivery ends.
   */
  const cleanupEndedGoal = Effect.fn("CardWorkspaceJanitor.cleanupEndedGoal")(
    function* (goal: KanbanGoal) {
      if (goal.mode === "sequential") return;
      const folder = yield* worktrees.goalFolder(goal.goalInstanceId);
      const cleaned = yield* Effect.forEach(
        folder.cardIds,
        (cardId) => cleanupCardWorktree(cardOf(goal, cardId), WorktreeDisposition.Cancelled()),
        { concurrency: 1 },
      );
      const removed = yield* removeGoalFolder(goal);
      yield* Effect.annotateCurrentSpan({
        cards: folder.cardIds.length,
        cleaned: Arr.countBy(cleaned, Boolean),
        removed: removed ? 1 : 0,
      });
    },
    Effect.catchTag("CardWorktreeFailed", logFailure("Goal folder was not read")),
  );

  /** After a delivery's lease closed: a Goal that ended meanwhile left the card's worktree to it. */
  const cleanupDeliveredCard = Effect.fn("CardWorkspaceJanitor.cleanupDeliveredCard")(
    function* (goalInstanceId: string, cardId: string) {
      const goal = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(goal) || !(yield* ended(goal.value))) return;
      yield* Effect.when(
        removeGoalFolder(goal.value),
        cleanupCardWorktree(cardOf(goal.value, cardId), WorktreeDisposition.Cancelled()),
      );
    },
    Effect.catchTags({
      KanbanStorageFailed: logFailure("Delivered card's Goal was not read"),
      WorkflowStorageError: logFailure("Delivered card's Goal was not read"),
    }),
  );

  /**
   * One Goal folder judged against this database and the board. A stopped Goal that ended leaves
   * everything in it; a running board leaves the folders of cards that are done or no longer on its
   * Plan, while an attempt is pending or the Plan still has the card unfinished it is in use.
   */
  const judge = Effect.fnUntraced(function* (goalInstanceId: string) {
    const folder = yield* worktrees.goalFolder(goalInstanceId);
    const found = 1 + folder.cardIds.length;
    const stored = yield* attempts.goal(goalInstanceId);
    if (Option.isNone(stored) || stored.value.mode === "sequential")
      return { found, skipped: found, orphans: [], projectRoot: null } satisfies Judgement;
    const goal = stored.value;
    const kept: Judgement = { found, skipped: found, orphans: [], projectRoot: goal.projectRoot };
    if (!goal.active)
      return (yield* ended(goal))
        ? {
            ...kept,
            skipped: 0,
            orphans: [
              ...folder.cardIds.map((cardId) =>
                Orphan.Card({
                  card: cardOf(goal, cardId),
                  disposition: WorktreeDisposition.Cancelled(),
                }),
              ),
              Orphan.Goal({ goal }),
            ],
          }
        : kept;
    // A new Goal took over: the board's next look cleans up its folder.
    if ((yield* workflows.goalInstanceId(goal.sessionId)) !== goalInstanceId) return kept;
    const pending = HashSet.fromIterable(
      Iterable.map(yield* attempts.pending(goalInstanceId), (attempt) => attempt.cardId),
    );
    const workflow = yield* workflows.get(goal.sessionId);
    const steps = workflow.plan?.steps ?? [];
    const cardOrphans = folder.cardIds.flatMap((cardId) => {
      const step = steps.find((candidate) => candidate.id === cardId);
      if (HashSet.has(pending, cardId) || (step !== undefined && step.status !== "done")) return [];
      return [
        Orphan.Card({
          card: cardOf(goal, cardId),
          disposition:
            step === undefined ? WorktreeDisposition.Cancelled() : WorktreeDisposition.Done(),
        }),
      ];
    });
    const goalOrphan =
      workflow.plan?.status === "completed" &&
      HashSet.size(pending) === 0 &&
      (folder.goalCheckout ||
        folder.cardIds.length === 0 ||
        cardOrphans.length === folder.cardIds.length);
    const orphans = goalOrphan ? [...cardOrphans, Orphan.Goal({ goal })] : cardOrphans;
    return {
      ...kept,
      skipped:
        goalOrphan && cardOrphans.length === folder.cardIds.length ? 0 : found - orphans.length,
      orphans,
    };
  });

  const clean = Orphan.$match({
    Card: ({ card, disposition }) => cleanupCardWorktree(card, disposition),
    Goal: ({ goal }) => removeGoalFolder(goal),
  });

  /**
   * Looks at everything below the worktrees base: `report` logs what nothing uses again, `delete`
   * also cleans it up. Registered worktrees whose folders are gone are forgotten by `git worktree
   * prune`. Each finding is a warning with its Goal, card and judgement.
   */
  const sweep = Effect.fn("CardWorkspaceJanitor.sweep")(function* (mode: SweepMode) {
    const judgements = yield* Effect.forEach(yield* worktrees.goalFolders, judge, {
      concurrency: 1,
    });
    const roots = Arr.dedupe([
      ...judgements.flatMap((judgement) =>
        judgement.projectRoot === null ? [] : [judgement.projectRoot],
      ),
      ...(yield* attempts.activeWorktreeRoots).map((row) => row.projectRoot),
    ]);
    // Several projects can share a repository; each gone folder counts once. The mutable map
    // keeps the order the folders were found in, which the warnings follow.
    const staleByRoot = yield* Effect.forEach(
      roots,
      (root) =>
        worktrees.staleWorktrees(root).pipe(
          Effect.map((paths) => paths.map((path) => [path, root] as const)),
          Effect.catchTag("CardWorktreeFailed", (failure) =>
            Effect.as(
              logFailure("Registered worktrees were not listed", { root })(failure),
              Arr.empty<readonly [string, string]>(),
            ),
          ),
        ),
      { concurrency: 1 },
    );
    const stale = MutableHashMap.fromIterable<string, string>(Iterable.flatten(staleByRoot));
    const orphans = judgements.flatMap((judgement) => judgement.orphans);
    yield* Effect.forEach(
      orphans,
      Orphan.$match({
        Card: ({ card, disposition }) =>
          Effect.logWarning("Card worktree left behind", {
            goalInstanceId: card.goalInstanceId,
            cardId: card.cardId,
            disposition: disposition._tag,
            mode,
          }),
        Goal: ({ goal }) =>
          Effect.logWarning("Goal folder left behind", {
            goalInstanceId: goal.goalInstanceId,
            mode,
          }),
      }),
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(
      MutableHashMap.keys(stale),
      (path) => Effect.logWarning("Registered worktree without its folder", { path, mode }),
      { discard: true, concurrency: 1 },
    );
    const cleaned =
      mode === "report"
        ? 0
        : Arr.countBy(yield* Effect.forEach(orphans, clean, { concurrency: 1 }), Boolean) +
          EffectNumber.sumAll(
            yield* stale.pipe(
              MutableHashMap.values,
              Arr.dedupe,
              Effect.forEach(
                (root) =>
                  worktrees.prune(root).pipe(
                    Effect.as(Arr.countBy(MutableHashMap.values(stale), (other) => other === root)),
                    Effect.catchTag("CardWorktreeFailed", (failure) =>
                      Effect.as(
                        warned("Registered worktrees were not pruned", { root })(failure),
                        0,
                      ),
                    ),
                  ),
                { concurrency: 1 },
              ),
            ),
          );
    const summary: SweepSummary = {
      found: EffectNumber.sumAll(judgements.map((judgement) => judgement.found)),
      orphaned: orphans.length + MutableHashMap.size(stale),
      cleaned,
      skipped: EffectNumber.sumAll(judgements.map((judgement) => judgement.skipped)),
    };
    yield* Effect.annotateCurrentSpan({ ...summary });
    return summary;
  });

  return { cleanupEndedGoal, cleanupDeliveredCard, sweep };
});

/** Clean-up of card worktrees left by Goals that ended. Owner process only. */
export class CardWorkspaceJanitor extends Context.Service<
  CardWorkspaceJanitor,
  Effect.Success<typeof make>
>()("memory-agent/kanban/workspace-janitor/CardWorkspaceJanitor") {
  /** Sweeps once as it is built: before any card runs and before any board recovers. */
  static readonly layer = Layer.effect(
    CardWorkspaceJanitor,
    Effect.tap(make, (janitor) =>
      janitor.sweep(sweepMode).pipe(
        // A failed sweep leaves the folders as they are; the owner still starts.
        Effect.catchCause((cause) => Effect.logWarning("Card worktree sweep failed", cause)),
      ),
    ),
  );
}
