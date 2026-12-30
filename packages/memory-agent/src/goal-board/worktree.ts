import { Context, Data, Effect, Schema } from "effect";
import { Function as EffectFunction } from "effect";
import type { Option, Scope } from "effect";
import type { WithToolScope } from "../files/paths.ts";
import type { BoardMode } from "./goal-task-attempts.ts";

/**
 * The contract of Goal task worktrees. A Goal
 * gets its own line of history from the user's current HEAD; each Goal task works in a worktree of its
 * own, finished Goal tasks join the Goal one at a time, and the Goal then merges into the user's branch.
 * The Goal task queue, Goal orchestration and the Goal Merge queue depend on this contract only; the git
 * implementation is `git-worktrees.ts`.
 */

export interface GoalRef {
  /**
   * The folder the Goal runs for: its conversation's folder, which is the project's folder or its
   * place in a linked worktree of the repository. It may be below the worktree's top.
   */
  readonly projectRoot: string;
  readonly goalInstanceId: string;
}

export interface GoalTaskRef extends GoalRef {
  readonly goalTaskId: string;
}

/** The Goal's branch in the user's repository. */
export const goalBranchName = (goal: string) => `ctx/goal/${goal}`;
/** The folder of the Goal's Goal task branches; as a ref pattern it matches every one of them. */
export const goalTaskBranchFolder = (goal: string) => `ctx/goal-task/${goal}`;
/** A Goal task's branch; it keeps the Goal task's work when the worktree is gone. */
export const goalTaskBranchName: {
  (goalTask: string): (goal: string) => string;
  (goal: string, goalTask: string): string;
} = EffectFunction.dual(
  2,
  (goal: string, goalTask: string) => `${goalTaskBranchFolder(goal)}/${goalTask}`,
);

/** A worktree as the Goal task's file tools and commands see it. */
export interface GoalTaskWorktree {
  /** Where the project sits inside the worktree; the Goal task's file tools and commands start here. */
  readonly toolRoot: string;
  /** Folders the Goal task's tools must not reach, such as the user's worktree and other worktrees. */
  readonly deniedRoots: readonly string[];
}

/**
 * What happens to a Goal task worktree once the Goal task leaves execution. `Done` work is in the Goal
 * branch, so the worktree and Goal task branch go; changes the Goal task left uncommitted are committed to
 * the Goal task branch as a snapshot first, and the branch then stays. `Cancelled` work is committed to
 * the Goal task branch as a snapshot before the worktree goes, so it stays recoverable. `Blocked` and
 * `DeveloperDecision` keep the worktree for the next attempt or for the person deciding. `Restarted`
 * commits leftover changes as a snapshot, keeps that commit under
 * `refs/goal-board/snapshots/<goal>/<goalTask>/g<generation>`, and removes the worktree and the
 * Goal task branch so the next lease starts at the Goal HEAD. In the project itself nothing is touched.
 */
export type WorktreeDisposition = Data.TaggedEnum<{
  Done: {};
  Cancelled: {};
  Blocked: {};
  DeveloperDecision: {};
  Restarted: { readonly generation: number };
}>;
export const WorktreeDisposition = Data.taggedEnum<WorktreeDisposition>();

/** A Goal's folder below the worktrees base as the disk has it; a gone folder holds nothing. */
export interface GoalFolder {
  /** Goal tasks with a folder in it. */
  readonly goalTaskIds: readonly string[];
  /** Whether the Goal-level worktree's folder is there. */
  readonly goalWorktree: boolean;
}

export type WorktreeCleanup = Data.TaggedEnum<{
  Removed: { readonly branchKept: boolean };
  Retained: {};
}>;
export const WorktreeCleanup = Data.taggedEnum<WorktreeCleanup>();

export type GoalSync = Data.TaggedEnum<{
  UpToDate: {};
  Merged: { readonly head: string };
}>;
export const GoalSync = Data.taggedEnum<GoalSync>();

/** Whether a Goal task's worktree now holds the work of the predecessors it starts on. */
export type DependencySeed = Data.TaggedEnum<{
  Seeded: {};
  /** The predecessors' work conflicts with one another or with the Goal branch. */
  Conflicted: {};
  /** A predecessor has no Goal task branch: it joined the Goal branch meanwhile, or starts over. */
  Missing: {};
}>;
export const DependencySeed = Data.taggedEnum<DependencySeed>();

export type GoalTaskIntegration = Data.TaggedEnum<{
  Integrated: { readonly commit: string };
  AlreadyIntegrated: { readonly commit: string };
  NoChanges: {};
}>;
export const GoalTaskIntegration = Data.taggedEnum<GoalTaskIntegration>();

/** The user's branch taken into the Goal branch. */
export type TargetSync = Data.TaggedEnum<{
  UpToDate: { readonly head: string };
  /** `files` changed between the Goal branch at `from` and the merge commit `head`. */
  Merged: {
    readonly from: string;
    readonly head: string;
    readonly files: readonly string[];
  };
}>;
export const TargetSync = Data.taggedEnum<TargetSync>();

/** Moving the user's branch to the Goal branch head. */
export type TargetAdvance = Data.TaggedEnum<{
  Advanced: { readonly commit: string };
  /** The branch moved past what the Goal branch contains; take it in and check again. */
  TargetMoved: {};
  /** The branch is checked out with uncommitted changes, or the worktree refused to move. */
  WorktreeBusy: { readonly worktree: string };
}>;
export const TargetAdvance = Data.taggedEnum<TargetAdvance>();

/** Committing a conflicted take-in of the user's branch once an agent resolved it. */
export type GoalMergeResolution = Data.TaggedEnum<{
  /** The merge commit `head` is now the Goal branch. */
  Committed: { readonly head: string };
  /** These files still carry conflict markers; nothing was written. */
  Unresolved: { readonly files: readonly string[] };
  /** The Goal branch moved since the merge started; nothing was written. */
  GoalMoved: {};
}>;
export const GoalMergeResolution = Data.taggedEnum<GoalMergeResolution>();

/** A worktree holding a conflicted take-in of the user's branch, and how to commit it. */
export interface GoalConflictWorktree {
  /** Where the resolving agent's tools are rooted. */
  readonly worktree: GoalTaskWorktree;
  /**
   * Commits the resolved merge and moves the Goal branch to it, only from the head the merge
   * started at. `Unresolved` while markers remain; the worktree stays for another try.
   */
  readonly commit: Effect.Effect<GoalMergeResolution, GoalTaskWorktreeFailed>;
}

/** Moving the Goal branch onto another branch of the user's before its Goal tasks add work to it. */
export type GoalRetarget = Data.TaggedEnum<{
  /** The Goal branch now points at `head`, the new branch's commit. */
  Moved: { readonly head: string };
  /** The Goal branch has commits that neither branch contains; moving it would drop them. */
  GoalHasWork: {};
  /** Goal task branches exist; they started from the old Goal head and would carry it into the target. */
  GoalTasksStarted: { readonly branches: readonly string[] };
}>;
export const GoalRetarget = Data.taggedEnum<GoalRetarget>();

/**
 * The project as a Goal task's tools see it: rooted at the Goal task worktree, with what the worktree denies
 * excluded from the outside tools. Credential and storage-folder refusals are unchanged; this only
 * narrows. The user's project folder stays known, so an absolute path into it is read at the same
 * place in the worktree. The scope marks the run as one the board started.
 */
export const goalTaskToolProject: {
  (
    worktree: GoalTaskWorktree,
  ): <P extends { readonly root: string }>(project: P) => WithToolScope<P>;
  <P extends { readonly root: string }>(project: P, worktree: GoalTaskWorktree): WithToolScope<P>;
} = EffectFunction.dual(
  2,
  <P extends { readonly root: string }>(
    project: P,
    worktree: GoalTaskWorktree,
  ): WithToolScope<P> => ({
    ...project,
    root: worktree.toolRoot,
    toolScope: { deniedRoots: worktree.deniedRoots, userRoot: project.root, boardRun: true },
  }),
);

const SequentialCause = Schema.Literals(["git_unavailable", "not_git_repository", "no_commits"]);

export const GoalTaskWorktreeFailedReason = Schema.TaggedUnion({
  /** No worktree can exist here: run the Goal's Goal tasks one after another instead. */
  SequentialRequired: { cause: SequentialCause },
  InvalidId: {},
  /** The worktree base would sit inside the project or the storage folder. */
  UnsafeWorktreeBase: {},
  GoalBranchMissing: {},
  /** Something other than this Goal task's worktree occupies its folder. */
  WorktreeOccupied: {},
  WorktreeMissing: {},
  WorktreeDirty: {},
  /** An attempt still holds the worktree. */
  InUse: {},
  /** The Goal branch moved past the Goal task branch; sync the Goal task first and verify again. */
  GoalAdvanced: {},
  /** Files the Goal branch merge left conflicted still carry conflict markers; nothing was committed. */
  ConflictUnresolved: {},
  /** The branch the Goal merges into no longer exists. */
  TargetMissing: {},
  GitFailed: { exitCode: Schema.NullOr(Schema.Finite) },
});
export type GoalTaskWorktreeFailedReason = typeof GoalTaskWorktreeFailedReason.Type;

export class GoalTaskWorktreeFailed extends Schema.TaggedError<
  GoalTaskWorktreeFailed,
  { readonly brand: unique symbol }
>()("GoalTaskWorktreeFailed", {
  operation: Schema.Literals([
    "goal_branch",
    "lease",
    "cleanup",
    "commit",
    "sync",
    "squash",
    "goal_merge",
    "goal_worktree",
    "push",
    "list",
    "remove_goal_folder",
    "prune",
    "changes",
  ]),
  reason: GoalTaskWorktreeFailedReason,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Merging the Goal branch into the Goal task stopped on conflicts. The merge stays in the Goal task's
 * worktree, with conflict markers in `files`, for the Goal task to resolve.
 */
export class GoalTaskIntegrationConflict extends Schema.TaggedError<
  GoalTaskIntegrationConflict,
  { readonly brand: unique symbol }
>()("GoalTaskIntegrationConflict", {
  goalInstanceId: Schema.String,
  goalTaskId: Schema.String,
  files: Schema.Array(Schema.String),
}) {}

/** Taking the user's branch into the Goal branch stopped on conflicts; nothing was written. */
export class GoalMergeConflict extends Schema.TaggedError<
  GoalMergeConflict,
  { readonly brand: unique symbol }
>()("GoalMergeConflict", {
  goalInstanceId: Schema.String,
  targetBranch: Schema.String,
  goalHead: Schema.String,
  targetHead: Schema.String,
  files: Schema.Array(Schema.String),
}) {}

/** What a Goal task's run, verification and integration do with its worktree. */
export interface GoalTaskWorktreeOperations {
  /**
   * The Goal task's worktree for one attempt: made from the Goal branch HEAD, or the existing one when
   * the Goal task continues. While the scope is open nothing removes or cleans the worktree.
   */
  readonly lease: (
    goalTask: GoalTaskRef,
  ) => Effect.Effect<GoalTaskWorktree, GoalTaskWorktreeFailed, Scope.Scope>;
  /** The Goal task's worktree as it is now; `WorktreeMissing` when it is gone. */
  readonly present: (
    goalTask: GoalTaskRef,
  ) => Effect.Effect<GoalTaskWorktree, GoalTaskWorktreeFailed>;
  /** Applies the retention rule for a Goal task that left execution; see {@link WorktreeDisposition}. */
  readonly cleanup: (
    goalTask: GoalTaskRef,
    disposition: WorktreeDisposition,
  ) => Effect.Effect<WorktreeCleanup, GoalTaskWorktreeFailed>;
  /**
   * Commits the Goal task's uncommitted work, for verify and integration to see; none when there was
   * nothing. A merge left by {@link GoalTaskWorktreeOperations.syncWithGoal} is committed as the merge once its
   * conflicts are resolved; `ConflictUnresolved` while markers remain.
   */
  readonly commitWork: (
    goalTask: GoalTaskRef,
    message: string,
  ) => Effect.Effect<Option.Option<string>, GoalTaskWorktreeFailed>;
  /**
   * Brings Goal branch changes made since the Goal task started into the Goal task. Conflicts are reported
   * by file and left in the worktree as an unfinished merge; nothing is resolved automatically and
   * the caller decides who resolves them. A `Merged` Goal task must be verified again before
   * {@link GoalTaskWorktreeOperations.squashIntoGoal}.
   */
  readonly syncWithGoal: (
    goalTask: GoalTaskRef,
  ) => Effect.Effect<GoalSync, GoalTaskWorktreeFailed | GoalTaskIntegrationConflict>;
  /**
   * Merges the Goal branch into a clean worktree that is not already in a merge; aborts the merge
   * and leaves the worktree as it was when the merge conflicts, so {@link GoalTaskWorktreeOperations.syncWithGoal}
   * reports the conflict after the Goal task finishes.
   */
  readonly catchUpWithGoal: (
    goalTask: GoalTaskRef,
  ) => Effect.Effect<GoalSync, GoalTaskWorktreeFailed>;
  /**
   * Whether the worktree holds anything the Goal task did itself, committed or not: more than the Goal
   * branch or the predecessors' work it was seeded with.
   */
  readonly hasOwnWork: (goalTask: GoalTaskRef) => Effect.Effect<boolean, GoalTaskWorktreeFailed>;
  /**
   * Starts a Goal task that has no work of its own ({@link GoalTaskWorktreeOperations.hasOwnWork}) on the Goal branch
   * together with the committed work of its predecessors in verify, given prerequisites first. The
   * combined commit is recorded, so a later merge of the Goal branch brings only the Goal task's own
   * edits over. Anything but `Seeded` leaves the worktree as it was.
   */
  readonly seedVerifyDependencies: (
    goalTask: GoalTaskRef,
    verifyDependencies: readonly string[],
  ) => Effect.Effect<DependencySeed, GoalTaskWorktreeFailed>;
  /**
   * Restores tracked edits and deletes untracked non-ignored files left by a verifier run in an
   * isolated Goal task worktree, keeping ignored caches such as `node_modules`. A worktree leased to an
   * attempt meanwhile is left as it is.
   */
  readonly cleanAfterVerify: (goalTask: GoalTaskRef) => Effect.Effect<void, GoalTaskWorktreeFailed>;
  /**
   * Puts the Goal task on the Goal branch as one commit. The Goal task must already contain the Goal HEAD
   * ({@link GoalTaskWorktreeOperations.syncWithGoal}); otherwise `GoalAdvanced`. Integrations of one Goal run one
   * at a time.
   */
  readonly squashIntoGoal: (
    goalTask: GoalTaskRef,
    title: string,
  ) => Effect.Effect<GoalTaskIntegration, GoalTaskWorktreeFailed>;
}

/** Goal task worktrees together with the Goal branch they join and its way into the user's branch. */
export interface GoalTaskWorktreesApi extends GoalTaskWorktreeOperations {
  /**
   * Starts the Goal branch at the user's current HEAD unless it exists; the user's worktree, index
   * and current branch stay as they are. `SequentialRequired` where no worktree can exist.
   */
  readonly prepareGoal: (goal: GoalRef) => Effect.Effect<void, GoalTaskWorktreeFailed>;
  /**
   * One string for the repository `projectRoot` is a worktree of: the same for its main worktree
   * and every linked worktree, so Goals started in different worktrees of one repository are told
   * to be in the same one. The folder itself where git cannot say.
   */
  readonly repositoryKey: (projectRoot: string) => Effect.Effect<string>;
  /** The branch checked out in the project now; none on a detached HEAD. */
  readonly currentBranch: (
    projectRoot: string,
  ) => Effect.Effect<Option.Option<string>, GoalTaskWorktreeFailed>;
  /** The Goal branch's current commit. */
  readonly goalHead: (goal: GoalRef) => Effect.Effect<string, GoalTaskWorktreeFailed>;
  /**
   * Points the Goal branch at the user's branch `to` when that loses nothing: no Goal task branch exists
   * and every Goal branch commit is already in `from` (the branch it targeted, if any) or `to`.
   * `TargetMissing` when `to` has no commit.
   */
  readonly retargetGoal: (
    goal: GoalRef,
    from: string | null,
    to: string,
  ) => Effect.Effect<GoalRetarget, GoalTaskWorktreeFailed>;
  /**
   * Takes the user's branch into the Goal branch without touching any worktree. Conflicts write
   * nothing and are reported by file.
   */
  readonly mergeTargetIntoGoal: (
    goal: GoalRef,
    target: string,
  ) => Effect.Effect<TargetSync, GoalTaskWorktreeFailed | GoalMergeConflict>;
  /**
   * Moves the user's branch forward to `head` of the Goal branch. A worktree with uncommitted
   * changes is waited for, never overwritten.
   */
  readonly advanceTarget: (
    goal: GoalRef,
    target: string,
    head: string,
  ) => Effect.Effect<TargetAdvance, GoalTaskWorktreeFailed>;
  /**
   * A worktree of the Goal branch at `head`, reused across the Goal's checks and cleaned when the
   * scope closes. Removed by {@link GoalTaskWorktreesApi.removeGoalFolder} when the Goal finishes.
   */
  readonly goalWorktree: (
    goal: GoalRef,
    head: string,
  ) => Effect.Effect<GoalTaskWorktree, GoalTaskWorktreeFailed, Scope.Scope>;
  /**
   * A worktree of the Goal branch at the conflict's Goal head with the conflict's target commit
   * merged in and the conflicts left as markers, for an agent to resolve. It shares the Goal-level
   * worktree, so it waits for a running check, and is cleaned when the scope closes.
   */
  readonly conflictWorktree: (
    goal: GoalRef,
    conflict: GoalMergeConflict,
  ) => Effect.Effect<GoalConflictWorktree, GoalTaskWorktreeFailed, Scope.Scope>;
  /**
   * Pushes the Goal branch to `origin`, for a pull request a person asked for: the pushed branch,
   * or none when the push failed. A push is never repeated.
   */
  readonly pushGoalBranch: (
    goal: GoalRef,
  ) => Effect.Effect<Option.Option<string>, GoalTaskWorktreeFailed>;
  /** Goal instances with a folder below the worktrees base; folders not named by a worktree id are left out. */
  readonly goalFolders: Effect.Effect<readonly string[], GoalTaskWorktreeFailed>;
  /** What a Goal's folder holds. */
  readonly goalFolder: (
    goalInstanceId: string,
  ) => Effect.Effect<GoalFolder, GoalTaskWorktreeFailed>;
  /**
   * Removes the Goal-level worktree unless a check still holds it, then the Goal's folder when
   * nothing is left in it: true once the folder is gone. Goal task worktrees in it are cleaned up one by
   * one.
   */
  readonly removeGoalFolder: (goal: GoalRef) => Effect.Effect<boolean, GoalTaskWorktreeFailed>;
  /** Worktrees below the worktrees base that the project's repository registers but whose folders are gone. */
  readonly staleWorktrees: (
    projectRoot: string,
  ) => Effect.Effect<readonly string[], GoalTaskWorktreeFailed>;
  /** Makes the project's repository forget worktrees whose folders are gone (`git worktree prune`). */
  readonly prune: (projectRoot: string) => Effect.Effect<void, GoalTaskWorktreeFailed>;
  /**
   * The tracked files of the worktree at `root` that differ from its HEAD, each with its change as
   * a binary-safe diff. Files git does not track are not in it. Two readings differ where a file's
   * content changed in between.
   */
  readonly trackedChanges: (
    root: string,
  ) => Effect.Effect<readonly TrackedChange[], GoalTaskWorktreeFailed>;
}

/** A tracked file that differs from HEAD: its path from the repository top and its diff. */
export interface TrackedChange {
  readonly file: string;
  readonly diff: string;
}

/** Goal task worktrees and Goal branches of board execution. Owner process only. */
export class GoalTaskWorktrees extends Context.Service<GoalTaskWorktrees, GoalTaskWorktreesApi>()(
  "memory-agent/goal-board/worktree/GoalTaskWorktrees",
) {}

/**
 * The Goals among `others` that run in the repository `goal` runs in, whichever of its projectWorktrees
 * each started in: the main one or a linked worktree.
 */
export const goalsInRepositoryOf = Effect.fnUntraced(function* <
  G extends Pick<GoalRef, "projectRoot">,
>(
  worktrees: Pick<GoalTaskWorktreesApi, "repositoryKey">,
  goal: Pick<GoalRef, "projectRoot">,
  others: ReadonlyArray<G>,
) {
  const repository = yield* worktrees.repositoryKey(goal.projectRoot);
  return yield* Effect.filter(others, (other) =>
    other.projectRoot === goal.projectRoot
      ? Effect.succeed(true)
      : Effect.map(worktrees.repositoryKey(other.projectRoot), (key) => key === repository),
  );
});

const projectItself = (goalTask: GoalTaskRef): GoalTaskWorktree => ({
  toolRoot: goalTask.projectRoot,
  deniedRoots: [],
});

/**
 * The Goal tasks of a project that cannot have worktrees: each runs in the project itself, one at a
 * time, so its work is already where it belongs and there is nothing to keep, commit or merge.
 */
const sequentialWorktreeOperations: GoalTaskWorktreeOperations = {
  lease: (goalTask) => Effect.succeed(projectItself(goalTask)),
  present: (goalTask) => Effect.succeed(projectItself(goalTask)),
  cleanup: () => Effect.succeed(WorktreeCleanup.Retained()),
  commitWork: () => Effect.succeedNone,
  syncWithGoal: () => Effect.succeed(GoalSync.UpToDate()),
  catchUpWithGoal: () => Effect.succeed(GoalSync.UpToDate()),
  // It works on what is already in the project, its predecessors' work included.
  hasOwnWork: () => Effect.succeed(true),
  seedVerifyDependencies: () => Effect.succeed(DependencySeed.Seeded()),
  cleanAfterVerify: () => Effect.void,
  squashIntoGoal: () => Effect.succeed(GoalTaskIntegration.NoChanges()),
};

/** Where a Goal's Goal tasks run, by the mode its board started in. */
export const goalTaskWorktreeOperations: {
  (mode: BoardMode): (worktrees: GoalTaskWorktreeOperations) => GoalTaskWorktreeOperations;
  (worktrees: GoalTaskWorktreeOperations, mode: BoardMode): GoalTaskWorktreeOperations;
} = EffectFunction.dual(
  2,
  (worktrees: GoalTaskWorktreeOperations, mode: BoardMode): GoalTaskWorktreeOperations =>
    ({ worktree: worktrees, sequential: sequentialWorktreeOperations })[mode],
);
