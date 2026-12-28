import { Context, Data, Effect, Schema } from "effect";
import { Function as EffectFunction } from "effect";
import type { Option, Scope } from "effect";
import type { WithToolScope } from "../files/paths.ts";
import type { KanbanMode } from "./card-attempts.ts";

/**
 * The contract of kanban card worktrees (docs/kanban-orchestration.md "실행", "브랜치 흐름"). A Goal
 * gets its own line of history from the user's current HEAD; each card works in a worktree of its
 * own, finished cards join the Goal one at a time, and the Goal then merges into the user's branch.
 * The card queue, the orchestrator and the merge queue depend on this contract only; the git
 * implementation is `git-worktrees.ts`.
 */

export interface GoalRef {
  /**
   * The folder the Goal runs for: its conversation's folder, which is the project's folder or its
   * place in a linked worktree of the repository. It may be below the checkout's top.
   */
  readonly projectRoot: string;
  readonly goalInstanceId: string;
}

export interface CardRef extends GoalRef {
  readonly cardId: string;
}

/** The Goal's branch in the user's repository. */
export const goalBranchName = (goal: string) => `ctx/goal/${goal}`;
/** The folder of the Goal's card branches; as a ref pattern it matches every one of them. */
export const cardBranchFolder = (goal: string) => `ctx/card/${goal}`;
/** A card's branch; it keeps the card's work when the worktree is gone. */
export const cardBranchName: {
  (card: string): (goal: string) => string;
  (goal: string, card: string): string;
} = EffectFunction.dual(2, (goal: string, card: string) => `${cardBranchFolder(goal)}/${card}`);

/** A worktree as the card's file tools and code skills see it. */
export interface CardWorktree {
  /** Where the project sits inside the worktree; the card's file tools and code skills start here. */
  readonly toolRoot: string;
  /** Folders the card's tools must not reach, such as the user's checkout and other worktrees. */
  readonly deniedRoots: readonly string[];
}

/**
 * What happens to a card worktree once the card leaves execution. `Done` work is in the Goal
 * branch, so the worktree and card branch go; changes the card left uncommitted are committed to
 * the card branch as a snapshot first, and the branch then stays. `Cancelled` work is committed to
 * the card branch as a snapshot before the worktree goes, so it stays recoverable. `Blocked` and
 * `DeveloperDecision` keep the worktree for the next attempt or for the person deciding. `Restarted`
 * commits leftover changes as a snapshot, keeps that commit under
 * `refs/kanban/snapshots/<goal>/<card>/g<generation>`, and removes the worktree and card branch so
 * the next lease starts at the Goal HEAD. In the project itself nothing is touched.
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
  /** Cards with a folder in it. */
  readonly cardIds: readonly string[];
  /** Whether the Goal-level checkout's folder is there. */
  readonly goalCheckout: boolean;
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

/** Whether a card's worktree now holds the work of the predecessors it starts on. */
export type DependencySeed = Data.TaggedEnum<{
  Seeded: {};
  /** The predecessors' work conflicts with one another or with the Goal branch. */
  Conflicted: {};
  /** A predecessor has no card branch: it joined the Goal branch meanwhile, or starts over. */
  Missing: {};
}>;
export const DependencySeed = Data.taggedEnum<DependencySeed>();

export type CardIntegration = Data.TaggedEnum<{
  Integrated: { readonly commit: string };
  AlreadyIntegrated: { readonly commit: string };
  NoChanges: {};
}>;
export const CardIntegration = Data.taggedEnum<CardIntegration>();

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
  /** The branch is checked out with uncommitted changes, or the checkout refused to move. */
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

/** A checkout holding a conflicted take-in of the user's branch, and how to commit it. */
export interface GoalConflictCheckout {
  /** Where the resolving agent's tools are rooted. */
  readonly checkout: CardWorktree;
  /**
   * Commits the resolved merge and moves the Goal branch to it, only from the head the merge
   * started at. `Unresolved` while markers remain; the checkout stays for another try.
   */
  readonly commit: Effect.Effect<GoalMergeResolution, CardWorktreeFailed>;
}

/** Moving the Goal branch onto another branch of the user's before its cards add work to it. */
export type GoalRetarget = Data.TaggedEnum<{
  /** The Goal branch now points at `head`, the new branch's commit. */
  Moved: { readonly head: string };
  /** The Goal branch has commits that neither branch contains; moving it would drop them. */
  GoalHasWork: {};
  /** Card branches exist; they started from the old Goal head and would carry it into the target. */
  CardsStarted: { readonly branches: readonly string[] };
}>;
export const GoalRetarget = Data.taggedEnum<GoalRetarget>();

/**
 * The project as a card's tools see it: rooted at the card worktree, with what the worktree denies
 * excluded from the outside tools. Credential and storage-root refusals are unchanged; this only
 * narrows. The user's project folder stays known, so an absolute path into it is read at the same
 * place in the worktree. The scope marks the run as one the board started.
 */
export const cardToolProject: {
  (worktree: CardWorktree): <P extends { readonly root: string }>(project: P) => WithToolScope<P>;
  <P extends { readonly root: string }>(project: P, worktree: CardWorktree): WithToolScope<P>;
} = EffectFunction.dual(
  2,
  <P extends { readonly root: string }>(project: P, worktree: CardWorktree): WithToolScope<P> => ({
    ...project,
    root: worktree.toolRoot,
    toolScope: { deniedRoots: worktree.deniedRoots, userRoot: project.root, boardRun: true },
  }),
);

const SequentialCause = Schema.Literals(["git_unavailable", "not_git_repository", "no_commits"]);

export const CardWorktreeFailedReason = Schema.TaggedUnion({
  /** No worktree can exist here: run the Goal's cards one after another instead. */
  SequentialRequired: { cause: SequentialCause },
  InvalidId: {},
  /** The worktree base would sit inside the project or the storage root. */
  UnsafeWorktreeBase: {},
  GoalBranchMissing: {},
  /** Something other than this card's worktree occupies its folder. */
  WorktreeOccupied: {},
  WorktreeMissing: {},
  WorktreeDirty: {},
  /** An attempt still holds the worktree. */
  InUse: {},
  /** The Goal branch moved past the card branch; sync the card first and verify again. */
  GoalAdvanced: {},
  /** Files the Goal branch merge left conflicted still carry conflict markers; nothing was committed. */
  ConflictUnresolved: {},
  /** The branch the Goal merges into no longer exists. */
  TargetMissing: {},
  GitFailed: { exitCode: Schema.NullOr(Schema.Finite) },
});
export type CardWorktreeFailedReason = typeof CardWorktreeFailedReason.Type;

/** The reason's tag, as failure codes and the board name it. */
export const cardWorktreeFailedReasonName = CardWorktreeFailedReason.match({
  SequentialRequired: () => "SequentialRequired" as const,
  InvalidId: () => "InvalidId" as const,
  UnsafeWorktreeBase: () => "UnsafeWorktreeBase" as const,
  GoalBranchMissing: () => "GoalBranchMissing" as const,
  WorktreeOccupied: () => "WorktreeOccupied" as const,
  WorktreeMissing: () => "WorktreeMissing" as const,
  WorktreeDirty: () => "WorktreeDirty" as const,
  InUse: () => "InUse" as const,
  GoalAdvanced: () => "GoalAdvanced" as const,
  ConflictUnresolved: () => "ConflictUnresolved" as const,
  TargetMissing: () => "TargetMissing" as const,
  GitFailed: () => "GitFailed" as const,
});

export class CardWorktreeFailed extends Schema.TaggedError<
  CardWorktreeFailed,
  { readonly brand: unique symbol }
>()("CardWorktreeFailed", {
  operation: Schema.Literals([
    "goal_branch",
    "lease",
    "cleanup",
    "commit",
    "sync",
    "squash",
    "goal_merge",
    "checkout",
    "push",
    "list",
    "remove_goal_folder",
    "prune",
    "changes",
  ]),
  reason: CardWorktreeFailedReason,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Merging the Goal branch into the card stopped on conflicts. The merge stays in the card's
 * worktree, with conflict markers in `files`, for the card to resolve.
 */
export class CardIntegrationConflict extends Schema.TaggedError<
  CardIntegrationConflict,
  { readonly brand: unique symbol }
>()("CardIntegrationConflict", {
  goalInstanceId: Schema.String,
  cardId: Schema.String,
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

/** What a card's run, verification and integration do with its worktree. */
export interface CardWorkspace {
  /**
   * The card's worktree for one attempt: made from the Goal branch HEAD, or the existing one when
   * the card continues. While the scope is open nothing removes or cleans the worktree.
   */
  readonly lease: (card: CardRef) => Effect.Effect<CardWorktree, CardWorktreeFailed, Scope.Scope>;
  /** The card's worktree as it is now; `WorktreeMissing` when it is gone. */
  readonly present: (card: CardRef) => Effect.Effect<CardWorktree, CardWorktreeFailed>;
  /** Applies the retention rule for a card that left execution; see {@link WorktreeDisposition}. */
  readonly cleanup: (
    card: CardRef,
    disposition: WorktreeDisposition,
  ) => Effect.Effect<WorktreeCleanup, CardWorktreeFailed>;
  /**
   * Commits the card's uncommitted work, for verify and integration to see; none when there was
   * nothing. A merge left by {@link CardWorkspace.syncWithGoal} is committed as the merge once its
   * conflicts are resolved; `ConflictUnresolved` while markers remain.
   */
  readonly commitWork: (
    card: CardRef,
    message: string,
  ) => Effect.Effect<Option.Option<string>, CardWorktreeFailed>;
  /**
   * Brings Goal branch changes made since the card started into the card. Conflicts are reported
   * by file and left in the worktree as an unfinished merge; nothing is resolved automatically and
   * the caller decides who resolves them. A `Merged` card must be verified again before
   * {@link CardWorkspace.squashIntoGoal}.
   */
  readonly syncWithGoal: (
    card: CardRef,
  ) => Effect.Effect<GoalSync, CardWorktreeFailed | CardIntegrationConflict>;
  /**
   * Merges the Goal branch into a clean worktree that is not already in a merge; aborts the merge
   * and leaves the worktree as it was when the merge conflicts, so {@link CardWorkspace.syncWithGoal}
   * reports the conflict after the card finishes.
   */
  readonly catchUpWithGoal: (card: CardRef) => Effect.Effect<GoalSync, CardWorktreeFailed>;
  /**
   * Whether the worktree holds anything the card did itself, committed or not: more than the Goal
   * branch or the predecessors' work it was seeded with.
   */
  readonly hasOwnWork: (card: CardRef) => Effect.Effect<boolean, CardWorktreeFailed>;
  /**
   * Starts a card that has no work of its own ({@link CardWorkspace.hasOwnWork}) on the Goal branch
   * together with the committed work of its predecessors in verify, given prerequisites first. The
   * combined commit is recorded, so a later merge of the Goal branch brings only the card's own
   * edits over. Anything but `Seeded` leaves the worktree as it was.
   */
  readonly seedVerifyDependencies: (
    card: CardRef,
    verifyDependencies: readonly string[],
  ) => Effect.Effect<DependencySeed, CardWorktreeFailed>;
  /**
   * Restores tracked edits and deletes untracked non-ignored files left by a verifier run in an
   * isolated card worktree, keeping ignored caches such as `node_modules`. A worktree leased to an
   * attempt meanwhile is left as it is.
   */
  readonly cleanAfterVerify: (card: CardRef) => Effect.Effect<void, CardWorktreeFailed>;
  /**
   * Puts the card on the Goal branch as one commit. The card must already contain the Goal HEAD
   * ({@link CardWorkspace.syncWithGoal}); otherwise `GoalAdvanced`. Integrations of one Goal run one
   * at a time.
   */
  readonly squashIntoGoal: (
    card: CardRef,
    title: string,
  ) => Effect.Effect<CardIntegration, CardWorktreeFailed>;
}

/** Card worktrees together with the Goal branch they join and its way into the user's branch. */
export interface CardWorktreesApi extends CardWorkspace {
  /**
   * Starts the Goal branch at the user's current HEAD unless it exists; the user's checkout, index
   * and current branch stay as they are. `SequentialRequired` where no worktree can exist.
   */
  readonly prepareGoal: (goal: GoalRef) => Effect.Effect<void, CardWorktreeFailed>;
  /**
   * One string for the repository `projectRoot` is a checkout of: the same for its main checkout
   * and every linked worktree, so Goals started in different checkouts of one repository are told
   * to be in the same one. The folder itself where git cannot say.
   */
  readonly repositoryKey: (projectRoot: string) => Effect.Effect<string>;
  /** The branch checked out in the project now; none on a detached HEAD. */
  readonly currentBranch: (
    projectRoot: string,
  ) => Effect.Effect<Option.Option<string>, CardWorktreeFailed>;
  /** The Goal branch's current commit. */
  readonly goalHead: (goal: GoalRef) => Effect.Effect<string, CardWorktreeFailed>;
  /**
   * Points the Goal branch at the user's branch `to` when that loses nothing: no card branch exists
   * and every Goal branch commit is already in `from` (the branch it targeted, if any) or `to`.
   * `TargetMissing` when `to` has no commit.
   */
  readonly retargetGoal: (
    goal: GoalRef,
    from: string | null,
    to: string,
  ) => Effect.Effect<GoalRetarget, CardWorktreeFailed>;
  /**
   * Takes the user's branch into the Goal branch without touching any checkout. Conflicts write
   * nothing and are reported by file.
   */
  readonly mergeTargetIntoGoal: (
    goal: GoalRef,
    target: string,
  ) => Effect.Effect<TargetSync, CardWorktreeFailed | GoalMergeConflict>;
  /**
   * Moves the user's branch forward to `head` of the Goal branch. A checkout with uncommitted
   * changes is waited for, never overwritten.
   */
  readonly advanceTarget: (
    goal: GoalRef,
    target: string,
    head: string,
  ) => Effect.Effect<TargetAdvance, CardWorktreeFailed>;
  /**
   * A checkout of the Goal branch at `head`, reused across the Goal's checks and cleaned when the
   * scope closes. Removed by {@link CardWorktreesApi.removeGoalFolder} when the Goal finishes.
   */
  readonly goalCheckout: (
    goal: GoalRef,
    head: string,
  ) => Effect.Effect<CardWorktree, CardWorktreeFailed, Scope.Scope>;
  /**
   * A checkout of the Goal branch at the conflict's Goal head with the conflict's target commit
   * merged in and the conflicts left as markers, for an agent to resolve. It shares the Goal-level
   * checkout, so it waits for a running check, and is cleaned when the scope closes.
   */
  readonly conflictCheckout: (
    goal: GoalRef,
    conflict: GoalMergeConflict,
  ) => Effect.Effect<GoalConflictCheckout, CardWorktreeFailed, Scope.Scope>;
  /**
   * Pushes the Goal branch to `origin`, for a pull request a person asked for: the pushed branch,
   * or none when the push failed. A push is never repeated.
   */
  readonly pushGoalBranch: (
    goal: GoalRef,
  ) => Effect.Effect<Option.Option<string>, CardWorktreeFailed>;
  /** Goal instances with a folder below the worktrees base; folders not named by a kanban id are left out. */
  readonly goalFolders: Effect.Effect<readonly string[], CardWorktreeFailed>;
  /** What a Goal's folder holds. */
  readonly goalFolder: (goalInstanceId: string) => Effect.Effect<GoalFolder, CardWorktreeFailed>;
  /**
   * Removes the Goal-level checkout unless a check still holds it, then the Goal's folder when
   * nothing is left in it: true once the folder is gone. Card worktrees in it are cleaned up one by
   * one.
   */
  readonly removeGoalFolder: (goal: GoalRef) => Effect.Effect<boolean, CardWorktreeFailed>;
  /** Worktrees below the worktrees base that the project's repository registers but whose folders are gone. */
  readonly staleWorktrees: (
    projectRoot: string,
  ) => Effect.Effect<readonly string[], CardWorktreeFailed>;
  /** Makes the project's repository forget worktrees whose folders are gone (`git worktree prune`). */
  readonly prune: (projectRoot: string) => Effect.Effect<void, CardWorktreeFailed>;
  /**
   * The tracked files of the checkout at `root` that differ from its HEAD, each with its change as
   * a binary-safe diff. Files git does not track are not in it. Two readings differ where a file's
   * content changed in between.
   */
  readonly trackedChanges: (
    root: string,
  ) => Effect.Effect<readonly TrackedChange[], CardWorktreeFailed>;
}

/** A tracked file that differs from HEAD: its path from the repository top and its diff. */
export interface TrackedChange {
  readonly file: string;
  readonly diff: string;
}

/** Card worktrees and Goal branches of kanban execution. Owner process only. */
export class CardWorktrees extends Context.Service<CardWorktrees, CardWorktreesApi>()(
  "memory-agent/kanban/worktree/CardWorktrees",
) {}

/**
 * The Goals among `others` that run in the repository `goal` runs in, whichever of its checkouts
 * each started in: the main one or a linked worktree.
 */
export const goalsInRepositoryOf = Effect.fnUntraced(function* <
  G extends Pick<GoalRef, "projectRoot">,
>(
  worktrees: Pick<CardWorktreesApi, "repositoryKey">,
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

const projectItself = (card: CardRef): CardWorktree => ({
  toolRoot: card.projectRoot,
  deniedRoots: [],
});

/**
 * The cards of a project that cannot have worktrees: each runs in the project itself, one at a
 * time, so its work is already where it belongs and there is nothing to keep, commit or merge.
 */
const sequentialWorkspace: CardWorkspace = {
  lease: (card) => Effect.succeed(projectItself(card)),
  present: (card) => Effect.succeed(projectItself(card)),
  cleanup: () => Effect.succeed(WorktreeCleanup.Retained()),
  commitWork: () => Effect.succeedNone,
  syncWithGoal: () => Effect.succeed(GoalSync.UpToDate()),
  catchUpWithGoal: () => Effect.succeed(GoalSync.UpToDate()),
  // It works on what is already in the project, its predecessors' work included.
  hasOwnWork: () => Effect.succeed(true),
  seedVerifyDependencies: () => Effect.succeed(DependencySeed.Seeded()),
  cleanAfterVerify: () => Effect.void,
  squashIntoGoal: () => Effect.succeed(CardIntegration.NoChanges()),
};

/** Where a Goal's cards run, by the mode its board started in. */
export const cardWorkspace: {
  (mode: KanbanMode): (worktrees: CardWorkspace) => CardWorkspace;
  (worktrees: CardWorkspace, mode: KanbanMode): CardWorkspace;
} = EffectFunction.dual(
  2,
  (worktrees: CardWorkspace, mode: KanbanMode): CardWorkspace =>
    ({ worktree: worktrees, sequential: sequentialWorkspace })[mode],
);
