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
import { GoalStates } from "../goals/goal-state.ts";
import { GoalTaskAttempts, type BoardGoal } from "./goal-task-attempts.ts";
import {
  GoalTaskWorktrees,
  WorktreeDisposition,
  type GoalTaskRef,
  type GoalTaskWorktreeFailed,
} from "./worktree.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/**
 * Clean-up of Goal task worktrees once their Goal ends.
 * A Goal folder below the worktrees base is this owner's when its Goal instance is in this
 * database: instance ids are random UUIDs, so another install's folders and a deleted
 * conversation's are never touched. Goal task worktrees go through {@link GoalTaskWorktrees.cleanup}, so work
 * nobody committed stays on the Goal task branch, and no branch is deleted here.
 */

/** What the startup cleanup does with what it finds; `report` only logs, the way back if `delete` misjudges. */
export type CleanupMode = "report" | "delete";
const cleanupMode: CleanupMode = "delete";

/** The startup cleanup's counts, also on its span. */
export interface CleanupSummary {
  /** Goal folders and Goal task folders looked at. */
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
  GoalTask: { readonly goalTask: GoalTaskRef; readonly disposition: WorktreeDisposition };
  /** An ended Goal's own folder with its Goal-level worktree, once its Goal tasks are cleaned up. */
  Goal: { readonly goal: BoardGoal };
}>;
const Orphan = Data.taggedEnum<Orphan>();

/** The cleanup's judgement of one Goal folder. */
interface Judgement {
  readonly found: number;
  readonly skipped: number;
  readonly orphans: readonly Orphan[];
  /** The Goal's project when it is in this database, whose repository is checked for gone folders. */
  readonly projectRoot: string | null;
}

const make = Effect.gen(function* () {
  const worktrees = yield* GoalTaskWorktrees;
  const attempts = yield* GoalTaskAttempts;
  const goalStates = yield* GoalStates;

  const goalTaskOf = (goal: BoardGoal, goalTaskId: string): GoalTaskRef => ({
    projectRoot: goal.projectRoot,
    goalInstanceId: goal.goalInstanceId,
    goalTaskId,
  });
  const warned =
    (message: string, at: Readonly<Record<string, string>>) => (failure: GoalTaskWorktreeFailed) =>
      Effect.as(logFailure(message, at)(failure), false);

  /**
   * Whether a stopped Goal ended by its Plan closing or by a new Goal taking over the conversation.
   * Deleting the conversation stops its Goals too, and keeps what is on disk.
   */
  const ended = Effect.fnUntraced(function* (goal: BoardGoal) {
    if (goal.active || goal.mode === "sequential") return false;
    if ((yield* goalStates.goalInstanceId(goal.sessionId)) !== goal.goalInstanceId) return true;
    return (yield* goalStates.get(goal.sessionId)).plan?.status === "closed";
  });

  /** Cleans up one Goal task's worktree; false when it stays. */
  const cleanupGoalTaskWorktree = (goalTask: GoalTaskRef, disposition: WorktreeDisposition) =>
    worktrees.cleanup(goalTask, disposition).pipe(
      Effect.as(true),
      Effect.catchReason(
        "GoalTaskWorktreeFailed",
        "InUse",
        // The attempt holding it cleans it up when its delivery ends.
        () => Effect.succeed(false),
        (_, failure) =>
          warned("Goal task worktree was not cleaned up", {
            goalInstanceId: goalTask.goalInstanceId,
            goalTaskId: goalTask.goalTaskId,
          })(failure),
      ),
    );
  const removeGoalFolder = (goal: BoardGoal) =>
    worktrees
      .removeGoalFolder(goal)
      .pipe(
        Effect.catchTag(
          "GoalTaskWorktreeFailed",
          warned("Goal folder was not removed", { goalInstanceId: goal.goalInstanceId }),
        ),
      );

  /**
   * Cleans up what a Goal that ended leaves: each Goal task's worktree as cancelled, its work kept on the
   * Goal task branch, then the Goal's folder once it is empty. A Goal task an attempt still holds is cleaned
   * up when its delivery ends.
   */
  const cleanupEndedGoal = Effect.fn("GoalTaskWorktreeCleanup.cleanupEndedGoal")(
    function* (goal: BoardGoal) {
      if (goal.mode === "sequential") return;
      const folder = yield* worktrees.goalFolder(goal.goalInstanceId);
      const cleaned = yield* Effect.forEach(
        folder.goalTaskIds,
        (goalTaskId) =>
          cleanupGoalTaskWorktree(goalTaskOf(goal, goalTaskId), WorktreeDisposition.Cancelled()),
        { concurrency: 1 },
      );
      const removed = yield* removeGoalFolder(goal);
      yield* Effect.annotateCurrentSpan({
        goalTasks: folder.goalTaskIds.length,
        cleaned: Arr.countBy(cleaned, Boolean),
        removed: removed ? 1 : 0,
      });
    },
    Effect.catchTag("GoalTaskWorktreeFailed", logFailure("Goal folder was not read")),
  );

  /** After a delivery's lease closed: a Goal that ended meanwhile left the Goal task's worktree to it. */
  const cleanupDeliveredGoalTask = Effect.fn("GoalTaskWorktreeCleanup.cleanupDeliveredGoalTask")(
    function* (goalInstanceId: string, goalTaskId: string) {
      const goal = yield* attempts.goal(goalInstanceId);
      if (Option.isNone(goal) || !(yield* ended(goal.value))) return;
      yield* Effect.when(
        removeGoalFolder(goal.value),
        cleanupGoalTaskWorktree(
          goalTaskOf(goal.value, goalTaskId),
          WorktreeDisposition.Cancelled(),
        ),
      );
    },
    Effect.catchTags({
      BoardStorageFailed: logFailure("Delivered Goal task's Goal was not read"),
      GoalStateStorageError: logFailure("Delivered Goal task's Goal was not read"),
    }),
  );

  /**
   * One Goal folder judged against this database and the board. A stopped Goal that ended leaves
   * everything in it; a running board leaves the folders of Goal tasks that are done or no longer on its
   * Plan, while an attempt is pending or the Plan still has the Goal task unfinished it is in use.
   */
  const judge = Effect.fnUntraced(function* (goalInstanceId: string) {
    const folder = yield* worktrees.goalFolder(goalInstanceId);
    const found = 1 + folder.goalTaskIds.length;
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
              ...folder.goalTaskIds.map((goalTaskId) =>
                Orphan.GoalTask({
                  goalTask: goalTaskOf(goal, goalTaskId),
                  disposition: WorktreeDisposition.Cancelled(),
                }),
              ),
              Orphan.Goal({ goal }),
            ],
          }
        : kept;
    // A new Goal took over: the board's next look cleans up its folder.
    if ((yield* goalStates.goalInstanceId(goal.sessionId)) !== goalInstanceId) return kept;
    const pending = HashSet.fromIterable(
      Iterable.map(yield* attempts.pending(goalInstanceId), (attempt) => attempt.goalTaskId),
    );
    const goalState = yield* goalStates.get(goal.sessionId);
    const goalTasks = goalState.plan?.goalTasks ?? [];
    const goalTaskOrphans = folder.goalTaskIds.flatMap((goalTaskId) => {
      const goalTask = goalTasks.find((candidate) => candidate.id === goalTaskId);
      if (
        HashSet.has(pending, goalTaskId) ||
        (goalTask !== undefined && goalTask.status !== "done")
      )
        return [];
      return [
        Orphan.GoalTask({
          goalTask: goalTaskOf(goal, goalTaskId),
          disposition:
            goalTask === undefined ? WorktreeDisposition.Cancelled() : WorktreeDisposition.Done(),
        }),
      ];
    });
    const goalOrphan =
      goalState.plan?.status === "completed" &&
      HashSet.size(pending) === 0 &&
      (folder.goalWorktree ||
        folder.goalTaskIds.length === 0 ||
        goalTaskOrphans.length === folder.goalTaskIds.length);
    const orphans = goalOrphan ? [...goalTaskOrphans, Orphan.Goal({ goal })] : goalTaskOrphans;
    return {
      ...kept,
      skipped:
        goalOrphan && goalTaskOrphans.length === folder.goalTaskIds.length
          ? 0
          : found - orphans.length,
      orphans,
    };
  });

  const clean = Orphan.$match({
    GoalTask: ({ goalTask, disposition }) => cleanupGoalTaskWorktree(goalTask, disposition),
    Goal: ({ goal }) => removeGoalFolder(goal),
  });

  /**
   * Looks at everything below the worktrees base: `report` logs what nothing uses again, `delete`
   * also cleans it up. Registered worktrees whose folders are gone are forgotten by `git worktree
   * prune`. Each finding is a warning with its Goal, Goal task and judgement.
   */
  const cleanupLeftovers = Effect.fn("GoalTaskWorktreeCleanup.cleanupLeftovers")(function* (
    mode: CleanupMode,
  ) {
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
          Effect.catchTag("GoalTaskWorktreeFailed", (failure) =>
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
        GoalTask: ({ goalTask, disposition }) =>
          Effect.logWarning("Goal task worktree left behind", {
            goalInstanceId: goalTask.goalInstanceId,
            goalTaskId: goalTask.goalTaskId,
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
                    Effect.catchTag("GoalTaskWorktreeFailed", (failure) =>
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
    const summary: CleanupSummary = {
      found: EffectNumber.sumAll(judgements.map((judgement) => judgement.found)),
      orphaned: orphans.length + MutableHashMap.size(stale),
      cleaned,
      skipped: EffectNumber.sumAll(judgements.map((judgement) => judgement.skipped)),
    };
    yield* Effect.annotateCurrentSpan({ ...summary });
    return summary;
  });

  return { cleanupEndedGoal, cleanupDeliveredGoalTask, cleanupLeftovers };
});

/** Clean-up of Goal task worktrees left by Goals that ended. Owner process only. */
export class GoalTaskWorktreeCleanup extends Context.Service<
  GoalTaskWorktreeCleanup,
  Effect.Success<typeof make>
>()("memory-agent/goal-board/worktree-cleanup/GoalTaskWorktreeCleanup") {
  /** Cleans up once as it is built: before any Goal task runs and before any board recovers. */
  static readonly layer = Layer.effect(
    GoalTaskWorktreeCleanup,
    Effect.tap(make, (worktreeCleanup) =>
      worktreeCleanup.cleanupLeftovers(cleanupMode).pipe(
        // A failed cleanup leaves the folders as they are; the owner still starts.
        Effect.catchCause((cause) => Effect.logWarning("Goal task worktree cleanup failed", cause)),
      ),
    ),
  );
}
