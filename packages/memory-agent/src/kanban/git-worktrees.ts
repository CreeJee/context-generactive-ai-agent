import {
  Array as Arr,
  Cause,
  Duration,
  Effect,
  FileSystem,
  HashMap,
  HashSet,
  Layer,
  Match,
  Option,
  Path,
  RcMap,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { StorageRoot } from "../config/storage-root.ts";
import { keyedSerialLimit } from "../concurrency/keyed-limit.ts";
import { canonicalPathEffect, isCredentialPath, pathsOverlap } from "../files/paths.ts";
import { findExecutable } from "../runtime/host.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { path as hostPath } from "../runtime/synchronous-path.ts";
import {
  CardIntegration,
  CardIntegrationConflict,
  CardWorktreeFailed,
  CardWorktreeFailedReason,
  CardWorktrees,
  GoalMergeConflict,
  GoalMergeResolution,
  GoalRetarget,
  GoalSync,
  TargetAdvance,
  TargetSync,
  WorktreeCleanup,
  cardBranchFolder,
  cardBranchName,
  goalBranchName,
  type CardRef,
  type CardWorktree,
  type GoalFolder,
  type GoalRef,
  type WorktreeDisposition,
} from "./worktree.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/**
 * {@link CardWorktrees} on git. A Goal gets the branch `ctx/goal/<goalInstanceId>` from the user's
 * current HEAD; each card gets `ctx/card/<goal>/<card>` checked out at
 * `<worktreesBase>/<goal>/<card>`. The user's work tree, index and branches are never touched:
 * branches are created by ref and the squash is written with `commit-tree`/`update-ref`.
 *
 * Every git call runs once. A call whose result cannot be known (interrupted mid-write) is not
 * repeated here; ref updates run uninterruptibly so their outcome is always observed.
 */

/**
 * Where an app's card worktrees go: beside its storage root, outside it (the storage root is a
 * credential directory), so an app with its own storage never works in another app's worktrees.
 * `~/.context-generactive-agent` keeps them in `~/.context-generactive-agent-worktrees`.
 */
export const worktreesBesideStorage = (storageRoot: string) =>
  hostPath.join(
    hostPath.dirname(hostPath.resolve(storageRoot)),
    `${hostPath.basename(hostPath.resolve(storageRoot))}-worktrees`,
  );

/** Ids become path segments and branch names, so only plain names pass. */
const KanbanId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));

/** A card worktree as git knows it. */
interface GitWorktree {
  /** Top of the checkout the Goal started in, as git spells it. */
  readonly repository: string;
  readonly branch: string;
  /** The worktree folder (repository top of the checkout). */
  readonly path: string;
  /** Where the project sits inside the worktree. */
  readonly toolRoot: string;
  readonly worktreesBase: string;
}

/** The folder, below the Goal's card worktrees, where the whole Goal branch is checked. */
const goalCheckoutFolder = ".goal";

/**
 * The folder, below the worktrees base, where removed worktrees wait to be deleted. It is not a
 * kanban id, so no Goal folder listing sees it.
 */
const removedFolder = ".removed";

type Operation = CardWorktreeFailed["operation"];
type Reason = CardWorktreeFailed["reason"];
const reasons = CardWorktreeFailedReason.cases;

interface GitOutput {
  readonly exitCode: number;
  readonly stdout: string;
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

const cardTrailer = (goal: string, card: string) => `Ctx-Card: ${goal}/${card}`;

/**
 * How a new worktree gets its JavaScript dependencies, by the lockfile at its root: from the local
 * package store, as the lockfile pins them, and without lifecycle scripts: the owner runs the
 * install, and a script such as husky's `prepare` would write the shared git config.
 * pnpm checks every lockfile entry against its supply-chain policies, which needs package metadata
 * its cache may lack even when the store has every package, so pnpm may fetch that metadata.
 */
const dependencyInstalls = [
  {
    lockfile: "pnpm-lock.yaml",
    executable: "pnpm",
    args: ["install", "--prefer-offline", "--frozen-lockfile", "--ignore-scripts"],
  },
  {
    lockfile: "package-lock.json",
    executable: "npm",
    args: ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
  },
] as const;

const touchesDependencyManifest = (file: string) =>
  file === "pnpm-lock.yaml" ||
  file === "pnpm-workspace.yaml" ||
  file === "package-lock.json" ||
  file === "package.json" ||
  file.endsWith("/package.json");

/**
 * The file at the repository top whose gitignore patterns name ignored files a new worktree gets
 * copied from the user's checkout, such as a native module built outside the package manager. It
 * is the file Claude Code reads for its worktrees: a file is copied only when a pattern matches it
 * and the repository ignores it.
 */
const worktreeIncludeFile = ".worktreeinclude";

/** How many included files are copied at once; each copy runs on a libuv worker thread. */
const includeCopyConcurrency = 4;

const nulSeparated = (text: string) => text.split("\0").filter((entry) => entry.length > 0);

/** Longest a worktree's install may take before the card starts without it. */
const installTimeout = Duration.minutes(5);

/** How much of the end of a failed install's output the warning keeps, per stream. */
const installOutputTail = 2_000;

const make = Effect.fnUntraced(function* (worktreesBase: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const storage = yield* StorageRoot;
  const crypto = yield* SecureRandom.SecureRandom;
  const layerScope = yield* Effect.scope;
  const git = yield* findExecutable("git");
  // Without the addon, included files are copied whole.
  const nativeIo = yield* requireRuntime("native-io").pipe(
    Effect.flatMap((nativeIo) =>
      Effect.try({
        try: () => nativeIo.loadNativeIo(),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    ),
    Effect.asSome,
    Effect.catch((cause) =>
      Effect.as(logFailure("File cloning unavailable")(cause), Option.none()),
    ),
  );
  const installers = yield* Effect.forEach(
    dependencyInstalls,
    (install) =>
      Effect.map(findExecutable(install.executable), (executable) => ({ ...install, executable })),
    { concurrency: 1 },
  );
  const serially = yield* keyedSerialLimit();
  const leases = yield* Ref.make(HashSet.empty<string>());
  // Goal-level checks running now; their checkout stays until their scope closes.
  const checkouts = yield* Ref.make(HashSet.empty<string>());
  // A Goal's checks share one checkout folder, so one check holds it at a time.
  const checkoutHolders = yield* RcMap.make({ lookup: (_goal: string) => Semaphore.make(1) });

  const fail = <C = never>(operation: Operation, reason: Reason, cause?: C) =>
    Effect.fail(CardWorktreeFailed.make({ operation, reason, cause }));
  /** A file system failure under the worktrees base, reported as git's. */
  const onDisk =
    (operation: Operation) =>
    <C>(cause: C) =>
      CardWorktreeFailed.make({
        operation,
        reason: reasons.GitFailed.make({ exitCode: null }),
        cause,
      });

  /** One git process, scoped so interruption ends it. Exit codes are the caller's to read. */
  const run = (operation: Operation, cwd: string, args: ReadonlyArray<string>) =>
    git === null
      ? fail(operation, reasons.SequentialRequired.make({ cause: "git_unavailable" }))
      : Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(git, args, {
                cwd,
                // The user's own git identity and config apply; repository overrides never leak in.
                env: {
                  GIT_DIR: undefined,
                  GIT_WORK_TREE: undefined,
                  GIT_INDEX_FILE: undefined,
                  GIT_TERMINAL_PROMPT: "0",
                  LC_ALL: "C",
                },
                extendEnv: true,
                windowsHide: true,
                stdin: "ignore",
                stderr: "ignore",
              }),
            );
            const [stdout, exitCode] = yield* Effect.all(
              [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: 2 },
            );
            return { exitCode: Number(exitCode), stdout } satisfies GitOutput;
          }),
        ).pipe(
          Effect.catchTag("PlatformError", (cause) =>
            fail(operation, reasons.GitFailed.make({ exitCode: null }), cause),
          ),
        );
  /**
   * Installs a new worktree's dependencies (`dependencyInstalls`). Ignored folders such as
   * `node_modules` are not in a worktree, so without them a card cannot run the project's tests or
   * builds. A missing tool, a failed install or one past `installTimeout` is logged, and the card
   * starts without them and reports what it could not run.
   */
  const installDependencies = Effect.fnUntraced(
    function* (folder: string) {
      const present = yield* Effect.filter(installers, (install) =>
        fs.exists(path.join(folder, install.lockfile)).pipe(Effect.orElseSucceed(() => false)),
      );
      const install = present[0];
      if (install === undefined) return;
      const executable = install.executable;
      if (executable === null)
        return yield* Effect.logWarning("Worktree dependencies not installed", {
          folder,
          missing: install.lockfile,
        });
      // Package managers print their errors on either stream; the end of each says why it failed.
      const tail = <E>(output: Stream.Stream<Uint8Array, E>) =>
        output.pipe(
          Stream.decodeText(),
          Stream.mkString,
          Effect.map((text) => text.slice(-installOutputTail).trim()),
        );
      const [exitCode, stdout, stderr] = yield* Effect.scoped(
        Effect.flatMap(
          spawner.spawn(
            ChildProcess.make(executable, install.args, {
              cwd: folder,
              env: { CI: "1" },
              extendEnv: true,
              windowsHide: true,
              stdin: "ignore",
            }),
          ),
          (child) =>
            Effect.all([child.exitCode, tail(child.stdout), tail(child.stderr)], {
              concurrency: 3,
            }),
        ),
      ).pipe(Effect.timeout(installTimeout));
      yield* Effect.when(
        Effect.logWarning("Worktree dependencies not installed", {
          folder,
          lockfile: install.lockfile,
          exitCode: Number(exitCode),
          stdout,
          stderr,
        }),
        Effect.succeed(Number(exitCode) !== 0),
      );
    },
    Effect.catch(logFailure("Worktree dependencies not installed")),
  );
  /**
   * Copies one file over `to`, keeping its mode and times. It is cloned where the file system can
   * (`native-io`): a clone shares the source's disk blocks, so a large ignored file such as a native
   * module costs almost nothing per worktree. Without the addon, or when it fails, it is copied whole.
   */
  const copyOver = (from: string, to: string) => {
    const whole = fs.copy(from, to, { overwrite: true, preserveTimestamps: true });
    return Option.match(nativeIo, {
      onNone: () => whole,
      onSome: (addon) =>
        Effect.tryPromise({
          try: () => addon.copyFile(from, to),
          catch: (cause) => new Cause.UnknownError(cause),
        }).pipe(Effect.catch(() => whole)),
    });
  };
  /**
   * Copies into a new worktree the ignored files `.worktreeinclude` names (`worktreeIncludeFile`),
   * as they are in the user's checkout. Without them a card rebuilds them, or fails the checks that
   * need them, in every worktree. Credential files are never copied. A copy that fails is logged,
   * and the card starts without it.
   */
  const copyIncluded = Effect.fnUntraced(
    function* (operation: Operation, repository: string, folder: string) {
      const include = path.join(repository, worktreeIncludeFile);
      if (!(yield* fs.exists(include))) return;
      // Ignored folders come as one entry ending in `/`; nothing below them is listed.
      const untracked = (exclude: string) =>
        Effect.map(
          expect(operation, repository, [
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--directory",
            exclude,
          ]),
          nulSeparated,
        );
      const [named, ignored] = yield* Effect.all(
        [untracked(`--exclude-from=${include}`), untracked("--exclude-standard")],
        { concurrency: 2 },
      );
      const isIgnored = (entry: string) =>
        ignored.some(
          (ignoredEntry) =>
            entry === ignoredEntry ||
            (ignoredEntry.endsWith("/") && entry.startsWith(ignoredEntry)),
        );
      // A folder is copied file by file, so a credential file inside it stays behind too.
      const filesOf = (entry: string) =>
        entry.endsWith("/")
          ? fs.readDirectory(path.join(repository, entry), { recursive: true }).pipe(
              Effect.map((names) => names.map((name) => path.join(entry, name))),
              Effect.flatMap((paths) =>
                Effect.filter(paths, (file) =>
                  Effect.map(fs.stat(path.join(repository, file)), (info) => info.type === "File"),
                ),
              ),
            )
          : Effect.succeed([entry]);
      const files = (yield* Effect.forEach(named.filter(isIgnored), filesOf, {
        concurrency: 1,
      })).flat();
      const byFolder = Arr.groupBy(
        files.filter((file) => !isCredentialPath(file)),
        (file) => path.dirname(file),
      );
      yield* Effect.forEach(
        Object.entries(byFolder),
        ([within, names]) =>
          fs
            .makeDirectory(path.join(folder, within), { recursive: true })
            .pipe(
              Effect.andThen(
                Effect.forEach(
                  names,
                  (name) => copyOver(path.join(repository, name), path.join(folder, name)),
                  { concurrency: includeCopyConcurrency, discard: true },
                ),
              ),
            ),
        { discard: true, concurrency: 1 },
      );
    },
    Effect.catch(logFailure("Worktree include files not copied")),
  );
  /** A git call that must succeed; its trimmed output. */
  const expect = (operation: Operation, cwd: string, args: ReadonlyArray<string>) =>
    Effect.flatMap(run(operation, cwd, args), (output) =>
      output.exitCode === 0
        ? Effect.succeed(output.stdout.trim())
        : fail(operation, reasons.GitFailed.make({ exitCode: output.exitCode })),
    );
  /** A git question answered by exit code 0 or 1. */
  const answers = (operation: Operation, cwd: string, args: ReadonlyArray<string>) =>
    Effect.flatMap(run(operation, cwd, args), (output) =>
      Match.value(output.exitCode).pipe(
        Match.when(0, () => Effect.succeed(true)),
        Match.when(1, () => Effect.succeed(false)),
        Match.orElse((exitCode) => fail(operation, reasons.GitFailed.make({ exitCode }))),
      ),
    );
  const revision = (operation: Operation, cwd: string, name: string) =>
    Effect.map(run(operation, cwd, ["rev-parse", "--verify", "--quiet", name]), (output) =>
      output.exitCode === 0 ? Option.some(output.stdout.trim()) : Option.none<string>(),
    );
  /** A revision that must exist; its absence fails with `reason`. */
  const existing = (
    operation: Operation,
    cwd: string,
    name: string,
    reason: CardWorktreeFailed["reason"],
  ) =>
    Effect.flatMap(
      revision(operation, cwd, name),
      Option.match({ onNone: () => fail(operation, reason), onSome: Effect.succeed }),
    );
  const isClean = (operation: Operation, worktree: string) =>
    Effect.map(
      expect(operation, worktree, ["status", "--porcelain", "--untracked-files=all"]),
      (text) => text.length === 0,
    );
  /** Refuses a worktree with uncommitted changes, untracked files included. */
  const requireClean = (operation: Operation, worktree: string) =>
    Effect.when(
      fail(operation, reasons.WorktreeDirty.make({})),
      Effect.map(isClean(operation, worktree), (clean) => !clean),
    );

  const removed = path.join(worktreesBase, removedFolder);
  /** Deletes a folder below {@link removed} in the background; one left behind goes at the next start. */
  const deleteLater = (folder: string) =>
    fs
      .remove(folder, { recursive: true, force: true })
      .pipe(
        Effect.catch(logFailure("Removed worktree folder was not deleted")),
        Effect.withSpan("CardWorktrees.deleteRemoved"),
        Effect.forkIn(layerScope),
      );
  /**
   * Removes a worktree without waiting for its files to be deleted. A worktree with its installed
   * dependencies (`installDependencies`) holds about a hundred thousand files, and deleting them
   * took tens of seconds that a board edit waited for. The folder moves below {@link removed} on the
   * same disk, git forgets the worktree whose folder is gone, and the files are deleted later.
   * Changes it holds are lost as with `git worktree remove --force`, so callers commit first.
   */
  const discard = Effect.fnUntraced(function* (
    operation: Operation,
    repository: string,
    folder: string,
  ) {
    const parked = path.join(removed, yield* crypto.uuidV7());
    yield* fs
      .makeDirectory(removed, { recursive: true, mode: 0o700 })
      .pipe(Effect.andThen(fs.rename(folder, parked)), Effect.mapError(onDisk(operation)));
    yield* expect(operation, repository, ["worktree", "prune"]);
    yield* deleteLater(parked);
  });
  // Folders a stopped app left waiting.
  yield* fs.exists(removed).pipe(
    Effect.flatMap((exists) => (exists ? fs.readDirectory(removed) : Effect.succeed([]))),
    Effect.flatMap(
      Effect.forEach((name) => deleteLater(path.join(removed, name)), { discard: true }),
    ),
    Effect.catch(logFailure("Removed worktree folders were not listed")),
  );

  const checkIds = (operation: Operation, ids: ReadonlyArray<string>) =>
    Effect.forEach(
      ids,
      (id) =>
        Schema.decodeEffect(KanbanId)(id).pipe(
          Effect.mapError((cause) =>
            CardWorktreeFailed.make({ operation, reason: reasons.InvalidId.make({}), cause }),
          ),
        ),
      { concurrency: 1 },
    );

  /**
   * The checkout holding `projectRoot`, where the project sits inside it, and the repository's
   * shared git folder. `repository` is the top of that one checkout: for a linked worktree its own
   * folder. `shared` is the same for the main checkout and every linked worktree, so it names the
   * repository in locks that must hold across all of them.
   */
  const repositoryOf = Effect.fnUntraced(function* (operation: Operation, projectRoot: string) {
    const top = yield* run(operation, projectRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    yield* Effect.when(
      fail(operation, reasons.SequentialRequired.make({ cause: "not_git_repository" })),
      Effect.succeed(top.exitCode !== 0),
    );
    const [repository = "", common = ""] = lines(top.stdout);
    // The real path: two spellings of one folder (a linked parent) must give one lock.
    const shared = yield* canonicalPathEffect(common).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(onDisk(operation)),
    );
    const prefix = yield* expect(operation, projectRoot, ["rev-parse", "--show-prefix"]);
    const base = yield* canonicalPathEffect(worktreesBase).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError((cause) =>
        CardWorktreeFailed.make({ operation, reason: reasons.UnsafeWorktreeBase.make({}), cause }),
      ),
    );
    if (pathsOverlap(base, repository) || pathsOverlap(base, storage.path))
      return yield* fail(operation, reasons.UnsafeWorktreeBase.make({}));
    return { repository, shared, prefix, base };
  });

  // What `repositoryKey` answered for a folder. A folder stays a checkout of the same repository,
  // and the board asks on every look, so git is asked once.
  const repositoryKeys = yield* Ref.make(HashMap.empty<string, string>());

  const goalHead = (operation: Operation, repository: string, goal: string) =>
    existing(
      operation,
      repository,
      `refs/heads/${goalBranchName(goal)}`,
      reasons.GoalBranchMissing.make({}),
    );

  /** Registered worktree paths with the branch each has checked out. */
  const registered = (operation: Operation, repository: string) =>
    Effect.map(expect(operation, repository, ["worktree", "list", "--porcelain"]), (text) =>
      text.split("\n\n").flatMap((block) => {
        const fields = lines(block);
        const branch = fields.find((line) => line.startsWith("branch "));
        return Option.toArray(
          Option.map(
            Option.fromUndefinedOr(fields.find((line) => line.startsWith("worktree "))),
            (worktree) => ({
              path: worktree.slice("worktree ".length),
              branch: branch?.slice("branch refs/heads/".length),
            }),
          ),
        );
      }),
    );

  /**
   * The worktree as the card's tools see it, with the user's checkouts and every card worktree
   * excluded from outside tools: the folder the Goal started in, the repository's main checkout
   * and its other worktrees (a card must not write into another thread's folder either), and the
   * worktrees base. The worktrees below the base, the card's own among them, are covered by the
   * base; the exclusion never applies to the run's own root.
   */
  const toolView = Effect.fnUntraced(function* (
    operation: Operation,
    projectRoot: string,
    worktree: GitWorktree,
  ) {
    const checkouts = (yield* registered(operation, worktree.repository))
      .filter((entry) => !pathsOverlap(worktree.worktreesBase, entry.path))
      .map((entry) => entry.path);
    return {
      toolRoot: worktree.toolRoot,
      deniedRoots: Arr.dedupe([
        projectRoot,
        worktree.repository,
        worktree.worktreesBase,
        ...checkouts,
      ]),
    } satisfies CardWorktree;
  });

  /** The kanban ids among a folder's entries; a gone folder has none. */
  const idsIn = (operation: Operation, folder: string) =>
    fs.exists(folder).pipe(
      Effect.flatMap((exists) => (exists ? fs.readDirectory(folder) : Effect.succeed([]))),
      Effect.mapBoth({
        onSuccess: (names) => names.filter(Schema.is(KanbanId)),
        onFailure: onDisk(operation),
      }),
    );

  const describe = Effect.fnUntraced(function* (operation: Operation, card: CardRef) {
    yield* checkIds(operation, [card.goalInstanceId, card.cardId]);
    const { repository, prefix, base } = yield* repositoryOf(operation, card.projectRoot);
    const folder = path.join(base, card.goalInstanceId, card.cardId);
    return {
      repository,
      branch: cardBranchName(card.goalInstanceId, card.cardId),
      path: folder,
      toolRoot: prefix.length === 0 ? folder : path.join(folder, prefix),
      worktreesBase: base,
    } satisfies GitWorktree;
  });

  /** The card's worktree as git knows it; none when it was never made or was removed. */
  const lookup = Effect.fnUntraced(function* (operation: Operation, card: CardRef) {
    const worktree = yield* describe(operation, card);
    const entry = (yield* registered(operation, worktree.repository)).find(
      (candidate) => candidate.path === worktree.path,
    );
    if (entry === undefined) return { worktree, state: "absent" as const };
    yield* Effect.when(
      fail(operation, reasons.WorktreeOccupied.make({})),
      Effect.succeed(entry.branch !== worktree.branch),
    );
    const present = yield* fs.exists(worktree.path).pipe(
      Effect.mapError((cause) =>
        CardWorktreeFailed.make({
          operation,
          reason: reasons.GitFailed.make({ exitCode: null }),
          cause,
        }),
      ),
    );
    return { worktree, state: present ? ("present" as const) : ("stale" as const) };
  });

  const ensure = Effect.fnUntraced(function* (card: CardRef) {
    const { worktree, state } = yield* lookup("lease", card);
    const add = Effect.gen(function* () {
      yield* Effect.when(
        fail("lease", reasons.WorktreeOccupied.make({})),
        fs.exists(worktree.path).pipe(
          Effect.mapError((cause) =>
            CardWorktreeFailed.make({
              operation: "lease",
              reason: reasons.GitFailed.make({ exitCode: null }),
              cause,
            }),
          ),
        ),
      );
      yield* fs.makeDirectory(path.dirname(worktree.path), { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError((cause) =>
          CardWorktreeFailed.make({
            operation: "lease",
            reason: reasons.GitFailed.make({ exitCode: null }),
            cause,
          }),
        ),
      );
      // The lease started the card branch before it got here (`startBranch`).
      yield* expect("lease", worktree.repository, [
        "worktree",
        "add",
        worktree.path,
        worktree.branch,
      ]).pipe(Effect.uninterruptible);
      yield* installDependencies(worktree.path);
      yield* copyIncluded("lease", worktree.repository, worktree.path);
      return worktree;
    });
    return yield* Match.value(state).pipe(
      Match.when("present", () => Effect.succeed(worktree)),
      // The folder was deleted by hand; forget it so git can check the branch out again.
      Match.when("stale", () =>
        Effect.andThen(expect("lease", worktree.repository, ["worktree", "prune"]), add),
      ),
      Match.when("absent", () => add),
      Match.exhaustive,
    );
  });

  /** Whether a merge waits in the worktree for its commit. */
  const merging = (operation: Operation, worktree: string) =>
    Effect.map(revision(operation, worktree, "MERGE_HEAD"), Option.isSome);

  const baseRefName = (goal: string, card: string) => `refs/kanban/base/${goal}/${card}`;
  const deleteRefIfPresent = Effect.fnUntraced(function* (
    operation: Operation,
    repository: string,
    ref: string,
  ) {
    if (Option.isSome(yield* revision(operation, repository, ref)))
      yield* expect(operation, repository, ["update-ref", "-d", ref]).pipe(Effect.uninterruptible);
  });

  const reinstallIfManifestChanged = Effect.fnUntraced(function* (
    operation: Operation,
    folder: string,
    before: string,
    after: string,
  ) {
    if (before === after) return;
    const changed = lines(yield* expect(operation, folder, ["diff", "--name-only", before, after]));
    if (changed.some(touchesDependencyManifest)) yield* installDependencies(folder);
  });

  /**
   * Commits everything in the worktree to the card branch; none when there was nothing to commit. A
   * merge in progress is committed as the merge, even when its result equals HEAD.
   */
  const commitIn = Effect.fnUntraced(function* (
    operation: Operation,
    worktree: GitWorktree,
    message: string,
  ) {
    const clean = yield* isClean(operation, worktree.path);
    if (clean && !(yield* merging(operation, worktree.path))) return Option.none<string>();
    yield* expect(operation, worktree.path, ["add", "--all"]);
    const [inMerge, noStagedDiff] = yield* Effect.all(
      [
        merging(operation, worktree.path),
        answers(operation, worktree.path, ["diff", "--cached", "--quiet"]),
      ],
      { concurrency: 2 },
    );
    if (!inMerge && noStagedDiff) return Option.none<string>();
    // The card branch is internal; repository hooks run when the Goal reaches the user's branch.
    yield* expect(operation, worktree.path, [
      "commit",
      "--no-verify",
      "--quiet",
      "-m",
      message,
    ]).pipe(Effect.uninterruptible);
    return Option.some(yield* expect(operation, worktree.path, ["rev-parse", "HEAD"]));
  });

  const transplantOntoGoal = Effect.fnUntraced(function* (
    worktree: GitWorktree,
    card: CardRef,
    baseCommit: string,
    head: string,
    onConflict: "leave" | "abort",
  ): Effect.fn.Return<GoalSync, CardWorktreeFailed | CardIntegrationConflict> {
    const baseRef = baseRefName(card.goalInstanceId, card.cardId);
    const before = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
    const [currentTree, baseTree] = yield* Effect.all(
      [
        expect("sync", worktree.path, ["rev-parse", "HEAD^{tree}"]),
        expect("sync", worktree.repository, ["rev-parse", `${baseCommit}^{tree}`]),
      ],
      { concurrency: 2 },
    );
    if (currentTree === baseTree) {
      yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", head]).pipe(
        Effect.uninterruptible,
      );
      yield* deleteRefIfPresent("sync", worktree.repository, baseRef);
      yield* reinstallIfManifestChanged("sync", worktree.path, before, head);
      return before === head ? GoalSync.UpToDate() : GoalSync.Merged({ head });
    }
    const delta = yield* expect("sync", worktree.repository, [
      "commit-tree",
      currentTree,
      "-p",
      baseCommit,
      "-m",
      `Card ${card.cardId} delta`,
    ]);
    yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", head]).pipe(
      Effect.uninterruptible,
    );
    const applied = yield* run("sync", worktree.path, ["cherry-pick", "--no-commit", delta]).pipe(
      Effect.uninterruptible,
    );
    if (applied.exitCode === 0) {
      yield* deleteRefIfPresent("sync", worktree.repository, baseRef);
      const committed = yield* commitIn(
        "sync",
        worktree,
        `Rebase card ${card.cardId} onto ${goalBranchName(card.goalInstanceId)}`,
      );
      const after = Option.getOrElse(committed, () => head);
      yield* reinstallIfManifestChanged("sync", worktree.path, before, after);
      return GoalSync.Merged({ head: after });
    }
    if (onConflict === "abort") {
      yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", before]).pipe(
        Effect.uninterruptible,
      );
      yield* expect("sync", worktree.path, ["clean", "-fd", "--quiet"]);
      return GoalSync.UpToDate();
    }
    const files = lines(
      yield* expect("sync", worktree.path, ["diff", "--name-only", "--diff-filter=U"]),
    );
    if (files.length === 0) {
      yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", before]).pipe(
        Effect.uninterruptible,
      );
      yield* expect("sync", worktree.path, ["clean", "-fd", "--quiet"]);
      return yield* fail("sync", reasons.GitFailed.make({ exitCode: applied.exitCode }));
    }
    yield* deleteRefIfPresent("sync", worktree.repository, baseRef);
    return yield* CardIntegrationConflict.make({
      goalInstanceId: card.goalInstanceId,
      cardId: card.cardId,
      files,
    });
  });

  /** Files a merge left conflicted that still carry conflict markers. */
  const unresolved = Effect.fnUntraced(function* (operation: Operation, worktree: string) {
    const conflicted = lines(
      yield* expect(operation, worktree, ["diff", "--name-only", "--diff-filter=U"]),
    );
    if (conflicted.length === 0) return [];
    // git grep exits 1 when no file matches.
    const found = yield* run(operation, worktree, [
      "grep",
      "-l",
      "-E",
      "-e",
      "^(<<<<<<<|>>>>>>>)( |$)",
      "--",
      ...conflicted,
    ]);
    return yield* Match.value(found.exitCode).pipe(
      Match.when(0, () => Effect.succeed(lines(found.stdout))),
      Match.when(1, () => Effect.succeed([])),
      Match.orElse((exitCode) => fail(operation, reasons.GitFailed.make({ exitCode }))),
    );
  });

  const cardKey = (card: CardRef) => `card:${card.goalInstanceId}/${card.cardId}`;
  const goalKey = (goal: GoalRef) => `goal:${goal.goalInstanceId}`;

  /**
   * Starts the card branch at the Goal's HEAD unless it exists; a redelivered card continues on its
   * branch. The Goal's lock is held, so the Goal branch cannot be retargeted in between.
   */
  const startBranch = (card: CardRef) =>
    serially(
      goalKey(card),
      serially(
        cardKey(card),
        Effect.gen(function* () {
          const { repository, branch } = yield* describe("lease", card);
          yield* Effect.when(
            Effect.flatMap(goalHead("lease", repository, card.goalInstanceId), (head) =>
              expect("lease", repository, ["branch", "--no-track", branch, head]).pipe(
                Effect.uninterruptible,
              ),
            ),
            Effect.map(revision("lease", repository, `refs/heads/${branch}`), Option.isNone),
          );
        }),
      ),
    );

  const presentWorktree = (operation: Operation, card: CardRef) =>
    Effect.flatMap(lookup(operation, card), (found) =>
      found.state === "present"
        ? Effect.succeed(found.worktree)
        : fail(operation, reasons.WorktreeMissing.make({})),
    );

  const cleanGoalCheckout = Effect.fnUntraced(function* (folder: string) {
    if (yield* merging("checkout", folder))
      yield* run("checkout", folder, ["merge", "--abort"]).pipe(Effect.uninterruptible);
    yield* expect("checkout", folder, ["checkout", "--", "."]);
    yield* expect("checkout", folder, ["clean", "-fd", "--quiet"]);
  });

  const checkoutNeedsInstall = Effect.fnUntraced(function* (
    folder: string,
    previous: Option.Option<string>,
    head: string,
  ) {
    const presentInstallers = yield* Effect.filter(installers, (install) =>
      fs.exists(path.join(folder, install.lockfile)).pipe(Effect.orElseSucceed(() => false)),
    );
    if (presentInstallers.length === 0) return false;
    const hasNodeModules = yield* fs
      .exists(path.join(folder, "node_modules"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasNodeModules) return true;
    return yield* Option.match(previous, {
      onNone: () => Effect.succeed(true),
      onSome: (prev) =>
        prev === head
          ? Effect.succeed(false)
          : Effect.map(expect("checkout", folder, ["diff", "--name-only", prev, head]), (out) =>
              lines(out).some(touchesDependencyManifest),
            ),
    });
  });

  const openGoalCheckout = Effect.fnUntraced(function* (goal: GoalRef, head: string) {
    yield* checkIds("checkout", [goal.goalInstanceId]);
    const { repository, prefix, base } = yield* repositoryOf("checkout", goal.projectRoot);
    const folder = path.join(base, goal.goalInstanceId, goalCheckoutFolder);
    const isRegistered = (yield* registered("checkout", repository)).some(
      (entry) => entry.path === folder,
    );
    const exists = yield* fs.exists(folder).pipe(Effect.mapError(onDisk("checkout")));
    if (isRegistered && exists) {
      const previous = yield* revision("checkout", folder, "HEAD");
      if (yield* merging("checkout", folder))
        yield* run("checkout", folder, ["merge", "--abort"]).pipe(Effect.uninterruptible);
      yield* expect("checkout", folder, ["checkout", "--detach", "--force", "--quiet", head]).pipe(
        Effect.uninterruptible,
      );
      yield* expect("checkout", folder, ["reset", "--hard", "--quiet", head]).pipe(
        Effect.uninterruptible,
      );
      yield* expect("checkout", folder, ["clean", "-fd", "--quiet"]);
      if (yield* checkoutNeedsInstall(folder, previous, head)) yield* installDependencies(folder);
      yield* copyIncluded("checkout", repository, folder);
    } else {
      yield* exists
        ? discard("checkout", repository, folder)
        : expect("checkout", repository, ["worktree", "prune"]);
      yield* fs
        .makeDirectory(path.dirname(folder), { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(onDisk("checkout")));
      yield* expect("checkout", repository, ["worktree", "add", "--detach", folder, head]).pipe(
        Effect.uninterruptible,
      );
      yield* installDependencies(folder);
      yield* copyIncluded("checkout", repository, folder);
    }
    yield* Ref.update(checkouts, HashSet.add(goalKey(goal)));
    return {
      repository,
      branch: goalBranchName(goal.goalInstanceId),
      path: folder,
      toolRoot: prefix.length === 0 ? folder : path.join(folder, prefix),
      worktreesBase: base,
    } satisfies GitWorktree;
  });

  /**
   * A detached worktree of the Goal branch at `head`, reused across the Goal's checks and removed
   * by `removeGoalFolder` once the Goal finishes. A second checkout scope of the same Goal waits
   * until the first scope closes.
   */
  const goalCheckoutAt = (goal: GoalRef, head: string) =>
    Effect.flatMap(RcMap.get(checkoutHolders, goal.goalInstanceId), (holder) =>
      Effect.acquireRelease(holder.take(1), () => holder.release(1)),
    ).pipe(
      Effect.andThen(
        Effect.acquireRelease(
          serially(`checkout:${goal.goalInstanceId}`, openGoalCheckout(goal, head)),
          (checkout) =>
            cleanGoalCheckout(checkout.path).pipe(
              Effect.catchTag("CardWorktreeFailed", logFailure("Goal checkout was not cleaned")),
              Effect.ensuring(Ref.update(checkouts, HashSet.remove(goalKey(goal)))),
            ),
        ),
      ),
    );

  return CardWorktrees.of({
    /** Only a ref is written; the user's checkout, index and current branch stay as they are. */
    prepareGoal: Effect.fn("CardWorktrees.prepareGoal")(function* (goal: GoalRef) {
      yield* checkIds("goal_branch", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_branch", goal.projectRoot);
      const branch = goalBranchName(goal.goalInstanceId);
      yield* serially(
        goalKey(goal),
        Effect.when(
          existing(
            "goal_branch",
            goal.projectRoot,
            "HEAD^{commit}",
            reasons.SequentialRequired.make({ cause: "no_commits" }),
          ).pipe(
            Effect.flatMap((head) =>
              expect("goal_branch", repository, ["branch", "--no-track", branch, head]).pipe(
                Effect.uninterruptible,
              ),
            ),
          ),
          Effect.map(revision("goal_branch", repository, `refs/heads/${branch}`), Option.isNone),
        ),
      );
    }),

    lease: (card: CardRef) =>
      Effect.acquireRelease(
        Effect.andThen(
          startBranch(card),
          serially(
            cardKey(card),
            Effect.gen(function* () {
              const key = cardKey(card);
              yield* Effect.when(
                fail("lease", reasons.InUse.make({})),
                Effect.map(Ref.get(leases), HashSet.has(key)),
              );
              const worktree = yield* ensure(card);
              yield* Ref.update(leases, HashSet.add(key));
              return worktree;
            }),
          ),
        ),
        () => Ref.update(leases, HashSet.remove(cardKey(card))),
      ).pipe(
        Effect.flatMap((worktree) => toolView("lease", card.projectRoot, worktree)),
        Effect.withSpan("CardWorktrees.lease"),
      ),

    present: (card: CardRef) =>
      Effect.flatMap(presentWorktree("lease", card), (worktree) =>
        toolView("lease", card.projectRoot, worktree),
      ),

    cleanup: Effect.fn("CardWorktrees.cleanup")(function* (
      card: CardRef,
      disposition: WorktreeDisposition,
    ) {
      const retained = Effect.as(
        checkIds("cleanup", [card.goalInstanceId, card.cardId]),
        WorktreeCleanup.Retained(),
      );
      /**
       * `snapshotRef` names a ref outside refs/heads that keeps the card branch's last commit
       * before the branch goes, for a restart whose next lease starts again at the Goal HEAD.
       */
      const remove = (keepBranch: boolean, snapshotRef: Option.Option<string> = Option.none()) =>
        serially(
          cardKey(card),
          Effect.gen(function* (): Effect.fn.Return<WorktreeCleanup, CardWorktreeFailed> {
            yield* Effect.when(
              fail("cleanup", reasons.InUse.make({})),
              Effect.map(Ref.get(leases), HashSet.has(cardKey(card))),
            );
            const { worktree, state } = yield* lookup("cleanup", card);
            const branchKept = yield* Match.value(state).pipe(
              Match.when("present", () =>
                Effect.gen(function* () {
                  // A cancelled card's work is kept on its branch, and so are changes a finished
                  // card left uncommitted.
                  const snapshot = yield* commitIn(
                    "cleanup",
                    worktree,
                    keepBranch || Option.isSome(snapshotRef)
                      ? `Stopped card ${card.cardId} (snapshot)`
                      : `Changes card ${card.cardId} left uncommitted (snapshot)`,
                  );
                  yield* discard("cleanup", worktree.repository, worktree.path).pipe(
                    Effect.uninterruptible,
                  );
                  return keepBranch || (Option.isSome(snapshot) && Option.isNone(snapshotRef));
                }),
              ),
              Match.when("stale", () =>
                Effect.as(
                  expect("cleanup", worktree.repository, ["worktree", "prune"]),
                  keepBranch,
                ),
              ),
              Match.when("absent", () => Effect.succeed(keepBranch)),
              Match.exhaustive,
            );
            const head = yield* revision(
              "cleanup",
              worktree.repository,
              `refs/heads/${worktree.branch}`,
            );
            yield* Option.match(
              Option.zipWith(snapshotRef, head, (ref, commit) => ({ ref, commit })),
              {
                onNone: () => Effect.void,
                onSome: ({ ref, commit }) =>
                  expect("cleanup", worktree.repository, ["update-ref", ref, commit]),
              },
            );
            yield* Effect.when(
              expect("cleanup", worktree.repository, ["branch", "-D", worktree.branch]).pipe(
                Effect.andThen(
                  deleteRefIfPresent(
                    "cleanup",
                    worktree.repository,
                    baseRefName(card.goalInstanceId, card.cardId),
                  ),
                ),
                Effect.uninterruptible,
              ),
              Effect.succeed(!branchKept && Option.isSome(head)),
            );
            return WorktreeCleanup.Removed({ branchKept });
          }),
        );
      return yield* Match.valueTags(disposition, {
        Blocked: () => retained,
        DeveloperDecision: () => retained,
        Done: () => remove(false),
        Cancelled: () => remove(true),
        Restarted: ({ generation }) =>
          remove(
            false,
            Option.some(
              `refs/kanban/snapshots/${card.goalInstanceId}/${card.cardId}/g${generation}`,
            ),
          ),
      });
    }),

    commitWork: Effect.fn("CardWorktrees.commitWork")(function* (card: CardRef, message: string) {
      return yield* serially(
        cardKey(card),
        Effect.flatMap(presentWorktree("commit", card), (worktree) =>
          Effect.andThen(
            Effect.when(
              fail("commit", reasons.ConflictUnresolved.make({})),
              Effect.map(unresolved("commit", worktree.path), Arr.isReadonlyArrayNonEmpty),
            ),
            commitIn("commit", worktree, message),
          ),
        ),
      );
    }),

    /**
     * The Goal branch comes in with a merge commit. A conflicted merge stays in the worktree for
     * the card to resolve; one that failed otherwise is aborted.
     */
    syncWithGoal: Effect.fn("CardWorktrees.syncWithGoal")(function* (card: CardRef) {
      return yield* serially(
        goalKey(card),
        serially(
          cardKey(card),
          Effect.gen(function* (): Effect.fn.Return<
            GoalSync,
            CardWorktreeFailed | CardIntegrationConflict
          > {
            const worktree = yield* presentWorktree("sync", card);
            yield* requireClean("sync", worktree.path);
            const head = yield* goalHead("sync", worktree.repository, card.goalInstanceId);
            const existingBase = yield* revision(
              "sync",
              worktree.repository,
              baseRefName(card.goalInstanceId, card.cardId),
            );
            if (Option.isSome(existingBase))
              return yield* transplantOntoGoal(worktree, card, existingBase.value, head, "leave");
            if (
              yield* answers("sync", worktree.path, ["merge-base", "--is-ancestor", head, "HEAD"])
            )
              return GoalSync.UpToDate();
            const before = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
            const merged = yield* run("sync", worktree.path, [
              "merge",
              "--no-ff",
              "--no-edit",
              "--no-verify",
              "-m",
              `Merge ${goalBranchName(card.goalInstanceId)} into card ${card.cardId}`,
              head,
            ]).pipe(Effect.uninterruptible);
            if (merged.exitCode === 0) {
              const after = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
              yield* reinstallIfManifestChanged("sync", worktree.path, before, after);
              return GoalSync.Merged({ head: after });
            }
            const files = lines(
              yield* expect("sync", worktree.path, ["diff", "--name-only", "--diff-filter=U"]),
            );
            return yield* files.length === 0
              ? Effect.andThen(
                  expect("sync", worktree.path, ["merge", "--abort"]).pipe(Effect.uninterruptible),
                  fail("sync", reasons.GitFailed.make({ exitCode: merged.exitCode })),
                )
              : Effect.fail(
                  CardIntegrationConflict.make({
                    goalInstanceId: card.goalInstanceId,
                    cardId: card.cardId,
                    files,
                  }),
                );
          }),
        ),
      );
    }),

    /**
     * Merges the Goal branch into a clean worktree not already in a merge. A conflict is aborted
     * so the card starts cleanly and syncWithGoal reports the conflict after it finishes.
     */
    catchUpWithGoal: Effect.fn("CardWorktrees.catchUpWithGoal")(function* (card: CardRef) {
      return yield* serially(
        goalKey(card),
        serially(
          cardKey(card),
          Effect.gen(function* (): Effect.fn.Return<GoalSync, CardWorktreeFailed> {
            const worktree = yield* presentWorktree("sync", card);
            const [clean, inMerge] = yield* Effect.all(
              [isClean("sync", worktree.path), merging("sync", worktree.path)],
              { concurrency: 2 },
            );
            if (!clean || inMerge) return GoalSync.UpToDate();
            const head = yield* goalHead("sync", worktree.repository, card.goalInstanceId);
            const existingBase = yield* revision(
              "sync",
              worktree.repository,
              baseRefName(card.goalInstanceId, card.cardId),
            );
            if (Option.isSome(existingBase))
              return yield* transplantOntoGoal(
                worktree,
                card,
                existingBase.value,
                head,
                "abort",
              ).pipe(
                Effect.catchTag("CardIntegrationConflict", () =>
                  Effect.succeed(GoalSync.UpToDate()),
                ),
              );
            if (
              yield* answers("sync", worktree.path, ["merge-base", "--is-ancestor", head, "HEAD"])
            )
              return GoalSync.UpToDate();
            const before = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
            const merged = yield* run("sync", worktree.path, [
              "merge",
              "--no-ff",
              "--no-edit",
              "--no-verify",
              "-m",
              `Merge ${goalBranchName(card.goalInstanceId)} into card ${card.cardId}`,
              head,
            ]).pipe(Effect.uninterruptible);
            if (merged.exitCode === 0) {
              const after = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
              yield* reinstallIfManifestChanged("sync", worktree.path, before, after);
              return GoalSync.Merged({ head: after });
            }
            yield* expect("sync", worktree.path, ["merge", "--abort"]).pipe(Effect.uninterruptible);
            return GoalSync.UpToDate();
          }),
        ),
      );
    }),

    /**
     * Merges committed predecessor branches in verify into a clean fresh card worktree, recording
     * the seeded commit under `refs/kanban/base/...` so later Goal syncs transplant only the card's
     * own edits. Returns false without leaving a base ref if any predecessor branch is missing or
     * conflicts.
     */
    seedVerifyDependencies: Effect.fn("CardWorktrees.seedVerifyDependencies")(function* (
      card: CardRef,
      verifyDeps: readonly string[],
    ) {
      if (verifyDeps.length === 0) return true;
      return yield* serially(
        goalKey(card),
        serially(
          cardKey(card),
          Effect.gen(function* (): Effect.fn.Return<boolean, CardWorktreeFailed> {
            const worktree = yield* presentWorktree("sync", card);
            const [clean, inMerge] = yield* Effect.all(
              [isClean("sync", worktree.path), merging("sync", worktree.path)],
              { concurrency: 2 },
            );
            if (!clean || inMerge) return true;
            const head = yield* goalHead("sync", worktree.repository, card.goalInstanceId);
            const baseRef = baseRefName(card.goalInstanceId, card.cardId);
            const [existingBase, currentHead, currentTree] = yield* Effect.all(
              [
                revision("sync", worktree.repository, baseRef),
                expect("sync", worktree.path, ["rev-parse", "HEAD"]),
                expect("sync", worktree.path, ["rev-parse", "HEAD^{tree}"]),
              ],
              { concurrency: 3 },
            );
            const hasOwnWork = yield* Option.match(existingBase, {
              onNone: () => Effect.succeed(currentHead !== head),
              onSome: (base) =>
                Effect.map(
                  expect("sync", worktree.repository, ["rev-parse", `${base}^{tree}`]),
                  (baseTree) => currentTree !== baseTree,
                ),
            });
            if (hasOwnWork) return true;
            const depCommits = yield* Effect.forEach(
              verifyDeps,
              (depId) =>
                Effect.map(
                  revision(
                    "sync",
                    worktree.repository,
                    `refs/heads/${cardBranchName(card.goalInstanceId, depId)}`,
                  ),
                  (commit) => ({ depId, commit }),
                ),
              { concurrency: 1 },
            );
            if (depCommits.some(({ commit }) => Option.isNone(commit))) return false;
            yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", head]).pipe(
              Effect.uninterruptible,
            );
            const allMerged = yield* Effect.reduce(
              depCommits,
              () => true,
              (ok, { depId, commit }) =>
                !ok || Option.isNone(commit)
                  ? Effect.succeed(false)
                  : run("sync", worktree.path, [
                      "merge",
                      "--no-ff",
                      "--no-edit",
                      "--no-verify",
                      "-m",
                      `Seed verify dependency ${depId} into card ${card.cardId}`,
                      commit.value,
                    ]).pipe(
                      Effect.uninterruptible,
                      Effect.flatMap((merged) =>
                        merged.exitCode === 0
                          ? Effect.succeed(true)
                          : run("sync", worktree.path, ["merge", "--abort"]).pipe(
                              Effect.uninterruptible,
                              Effect.as(false),
                            ),
                      ),
                    ),
            );
            if (!allMerged) {
              yield* expect("sync", worktree.path, ["reset", "--hard", "--quiet", head]).pipe(
                Effect.uninterruptible,
              );
              yield* deleteRefIfPresent("sync", worktree.repository, baseRef);
              yield* reinstallIfManifestChanged("sync", worktree.path, currentHead, head);
              return false;
            }
            const seededHead = yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]);
            yield* seededHead === head
              ? deleteRefIfPresent("sync", worktree.repository, baseRef)
              : expect("sync", worktree.repository, ["update-ref", baseRef, seededHead]).pipe(
                  Effect.uninterruptible,
                );
            yield* reinstallIfManifestChanged("sync", worktree.path, currentHead, seededHead);
            return true;
          }),
        ),
      );
    }),

    /**
     * Removes tracked edits and untracked non-ignored files left behind by a verifier run, while
     * keeping ignored folders such as `node_modules`.
     */
    cleanAfterVerify: Effect.fn("CardWorktrees.cleanAfterVerify")(function* (card: CardRef) {
      yield* serially(
        cardKey(card),
        Effect.gen(function* () {
          const worktree = yield* presentWorktree("sync", card);
          if (yield* merging("sync", worktree.path)) return;
          yield* expect("sync", worktree.path, ["checkout", "--", "."]);
          yield* expect("sync", worktree.path, ["clean", "-fd"]);
        }),
      );
    }),

    /**
     * One squash commit whose tree is the card branch's, carrying the card's trailer. The ref moves
     * only from the HEAD that was read.
     */
    squashIntoGoal: Effect.fn("CardWorktrees.squashIntoGoal")(function* (
      card: CardRef,
      title: string,
    ) {
      return yield* serially(
        goalKey(card),
        serially(
          cardKey(card),
          Effect.gen(function* (): Effect.fn.Return<CardIntegration, CardWorktreeFailed> {
            const worktree = yield* presentWorktree("squash", card);
            const trailer = cardTrailer(card.goalInstanceId, card.cardId);
            const goalBranch = `refs/heads/${goalBranchName(card.goalInstanceId)}`;
            const head = yield* goalHead("squash", worktree.repository, card.goalInstanceId);
            const earlier = lines(
              yield* expect("squash", worktree.repository, [
                "log",
                "--format=%H",
                // Ids are plain names, so the anchored trailer is a literal line.
                `--grep=^${trailer}$`,
                head,
              ]),
            )[0];
            if (earlier !== undefined)
              return CardIntegration.AlreadyIntegrated({ commit: earlier });
            yield* requireClean("squash", worktree.path);
            yield* Effect.when(
              fail("squash", reasons.GoalAdvanced.make({})),
              Effect.map(
                answers("squash", worktree.path, ["merge-base", "--is-ancestor", head, "HEAD"]),
                (contained) => !contained,
              ),
            );
            const tree = yield* expect("squash", worktree.path, ["rev-parse", "HEAD^{tree}"]);
            if (
              tree ===
              (yield* expect("squash", worktree.repository, ["rev-parse", `${head}^{tree}`]))
            )
              return CardIntegration.NoChanges();
            const commit = yield* expect("squash", worktree.repository, [
              "commit-tree",
              tree,
              "-p",
              head,
              "-m",
              title,
              "-m",
              trailer,
            ]);
            yield* expect("squash", worktree.repository, [
              "update-ref",
              "-m",
              `ctx: integrate card ${card.cardId}`,
              goalBranch,
              commit,
              head,
            ]).pipe(Effect.uninterruptible);
            return CardIntegration.Integrated({ commit });
          }),
        ),
      );
    }),

    /** Folders git cannot answer for are not remembered: one may become a repository later. */
    repositoryKey: Effect.fn("CardWorktrees.repositoryKey")(function* (projectRoot: string) {
      const known = HashMap.get(yield* Ref.get(repositoryKeys), projectRoot);
      if (Option.isSome(known)) return known.value;
      return yield* repositoryOf("goal_branch", projectRoot).pipe(
        Effect.map((found) => found.shared),
        Effect.tap((shared) => Ref.update(repositoryKeys, HashMap.set(projectRoot, shared))),
        Effect.catchTag("CardWorktreeFailed", () => Effect.succeed(projectRoot)),
      );
    }),

    currentBranch: Effect.fn("CardWorktrees.currentBranch")(function* (projectRoot: string) {
      const output = yield* run("goal_branch", projectRoot, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      return output.exitCode === 0 ? Option.some(output.stdout.trim()) : Option.none<string>();
    }),

    goalHead: Effect.fn("CardWorktrees.goalHead")(function* (goal: GoalRef) {
      yield* checkIds("goal_merge", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* goalHead("goal_merge", repository, goal.goalInstanceId);
    }),

    /**
     * Only the Goal branch ref moves, and only from the head that was read. Card branches start
     * under the same lock (`startBranch`), so none can start from the old head in between.
     */
    retargetGoal: Effect.fn("CardWorktrees.retargetGoal")(function* (
      goal: GoalRef,
      from: string | null,
      to: string,
    ) {
      yield* checkIds("goal_branch", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_branch", goal.projectRoot);
      return yield* serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<GoalRetarget, CardWorktreeFailed> {
          const branches = lines(
            yield* expect("goal_branch", repository, [
              "for-each-ref",
              "--format=%(refname:short)",
              `refs/heads/${cardBranchFolder(goal.goalInstanceId)}`,
            ]),
          );
          if (branches.length > 0) return GoalRetarget.CardsStarted({ branches });
          const targetHead = yield* existing(
            "goal_branch",
            repository,
            `refs/heads/${to}`,
            reasons.TargetMissing.make({}),
          );
          const head = yield* goalHead("goal_branch", repository, goal.goalInstanceId);
          // A branch that was deleted since holds nothing the Goal branch could lose.
          const earlier =
            from === null
              ? Option.none<string>()
              : yield* revision("goal_branch", repository, `refs/heads/${from}`);
          const holder = yield* Effect.findFirst(
            [targetHead, ...Option.toArray(earlier)],
            (commit) =>
              answers("goal_branch", repository, ["merge-base", "--is-ancestor", head, commit]),
          );
          if (Option.isNone(holder)) return GoalRetarget.GoalHasWork();
          yield* expect("goal_branch", repository, [
            "update-ref",
            "-m",
            `ctx: retarget to ${to}`,
            `refs/heads/${goalBranchName(goal.goalInstanceId)}`,
            targetHead,
            head,
          ]).pipe(Effect.uninterruptible);
          return GoalRetarget.Moved({ head: targetHead });
        }),
      );
    }),

    /**
     * The merge commit is written by `merge-tree` and `commit-tree`, so no checkout is touched.
     * Integrations of the same Goal wait for it, and the ref moves only from the HEAD that was read.
     */
    mergeTargetIntoGoal: Effect.fn("CardWorktrees.mergeTargetIntoGoal")(function* (
      goal: GoalRef,
      target: string,
    ) {
      yield* checkIds("goal_merge", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<
          TargetSync,
          CardWorktreeFailed | GoalMergeConflict
        > {
          const targetHead = yield* existing(
            "goal_merge",
            repository,
            `refs/heads/${target}`,
            reasons.TargetMissing.make({}),
          );
          const head = yield* goalHead("goal_merge", repository, goal.goalInstanceId);
          if (
            yield* answers("goal_merge", repository, [
              "merge-base",
              "--is-ancestor",
              targetHead,
              head,
            ])
          )
            return TargetSync.UpToDate({ head });
          const merged = yield* run("goal_merge", repository, [
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            head,
            targetHead,
          ]);
          const [tree = "", ...conflicted] = lines(merged.stdout);
          yield* Match.value(merged.exitCode).pipe(
            Match.when(0, () => Effect.void),
            Match.when(1, () =>
              Effect.fail(
                GoalMergeConflict.make({
                  goalInstanceId: goal.goalInstanceId,
                  targetBranch: target,
                  goalHead: head,
                  targetHead,
                  files: conflicted,
                }),
              ),
            ),
            Match.orElse((exitCode) => fail("goal_merge", reasons.GitFailed.make({ exitCode }))),
          );
          const commit = yield* expect("goal_merge", repository, [
            "commit-tree",
            tree,
            "-p",
            head,
            "-p",
            targetHead,
            "-m",
            `Merge ${target} into ${goalBranchName(goal.goalInstanceId)}`,
          ]);
          yield* expect("goal_merge", repository, [
            "update-ref",
            "-m",
            `ctx: take in ${target}`,
            `refs/heads/${goalBranchName(goal.goalInstanceId)}`,
            commit,
            head,
          ]).pipe(Effect.uninterruptible);
          const files = lines(
            yield* expect("goal_merge", repository, ["diff", "--name-only", head, commit]),
          );
          return TargetSync.Merged({ from: head, head: commit, files });
        }),
      );
    }),

    /**
     * A branch checked out somewhere moves only through that checkout's own fast-forward, and never
     * while it has uncommitted changes to tracked files; git also refuses to overwrite untracked
     * ones. Elsewhere the ref moves only from the commit that was read.
     */
    advanceTarget: Effect.fn("CardWorktrees.advanceTarget")(function* (
      goal: GoalRef,
      target: string,
      head: string,
    ) {
      const { repository, shared } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* serially(
        // By the shared git folder: Goals started in different checkouts of one repository move
        // the same branch, so they take the same lock.
        `target:${shared}:${target}`,
        Effect.gen(function* (): Effect.fn.Return<TargetAdvance, CardWorktreeFailed> {
          const read = revision("goal_merge", repository, `refs/heads/${target}`);
          const before = yield* existing(
            "goal_merge",
            repository,
            `refs/heads/${target}`,
            reasons.TargetMissing.make({}),
          );
          if (before === head) return TargetAdvance.Advanced({ commit: head });
          if (
            !(yield* answers("goal_merge", repository, [
              "merge-base",
              "--is-ancestor",
              before,
              head,
            ]))
          )
            return TargetAdvance.TargetMoved();
          const checkout = (yield* registered("goal_merge", repository)).find(
            (entry) => entry.branch === target,
          );
          if (checkout === undefined) {
            const moved = yield* run("goal_merge", repository, [
              "update-ref",
              "-m",
              `ctx: merge ${goalBranchName(goal.goalInstanceId)}`,
              `refs/heads/${target}`,
              head,
              before,
            ]).pipe(Effect.uninterruptible);
            return moved.exitCode === 0
              ? TargetAdvance.Advanced({ commit: head })
              : TargetAdvance.TargetMoved();
          }
          const changes = yield* expect("goal_merge", checkout.path, [
            "status",
            "--porcelain",
            "--untracked-files=no",
          ]);
          if (changes.length > 0) return TargetAdvance.WorktreeBusy({ worktree: checkout.path });
          const moved = yield* run("goal_merge", checkout.path, [
            "merge",
            "--ff-only",
            "--quiet",
            head,
          ]).pipe(Effect.uninterruptible);
          if (moved.exitCode === 0) return TargetAdvance.Advanced({ commit: head });
          const after = yield* read;
          return Option.contains(after, before)
            ? TargetAdvance.WorktreeBusy({ worktree: checkout.path })
            : TargetAdvance.TargetMoved();
        }),
      );
    }),

    goalCheckout: (goal: GoalRef, head: string) =>
      Effect.flatMap(goalCheckoutAt(goal, head), (checkout) =>
        toolView("checkout", goal.projectRoot, checkout),
      ),

    /**
     * The merge runs in the Goal-level checkout as a person's `git merge` would; its commit moves
     * the Goal branch under the Goal's lock, only from the head the merge started at.
     */
    conflictCheckout: Effect.fn("CardWorktrees.conflictCheckout")(function* (
      goal: GoalRef,
      conflict: GoalMergeConflict,
    ) {
      const checkout = yield* goalCheckoutAt(goal, conflict.goalHead);
      // Exit 1 is the conflict this checkout is for; the markers are checked at commit.
      const merged = yield* run("checkout", checkout.path, [
        "merge",
        "--no-ff",
        "--no-edit",
        "--no-verify",
        "-m",
        `Merge ${conflict.targetBranch} into ${goalBranchName(goal.goalInstanceId)}`,
        conflict.targetHead,
      ]).pipe(Effect.uninterruptible);
      yield* Effect.when(
        fail("checkout", reasons.GitFailed.make({ exitCode: merged.exitCode })),
        Effect.succeed(merged.exitCode > 1),
      );
      const commit = serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<GoalMergeResolution, CardWorktreeFailed> {
          const files = yield* unresolved("goal_merge", checkout.path);
          if (Arr.isReadonlyArrayNonEmpty(files)) return GoalMergeResolution.Unresolved({ files });
          if (
            (yield* goalHead("goal_merge", checkout.repository, goal.goalInstanceId)) !==
            conflict.goalHead
          )
            return GoalMergeResolution.GoalMoved();
          yield* commitIn(
            "goal_merge",
            checkout,
            `Merge ${conflict.targetBranch} into ${goalBranchName(goal.goalInstanceId)}`,
          );
          const head = yield* expect("goal_merge", checkout.path, ["rev-parse", "HEAD"]);
          // The merge must hold the target; anything else is not this conflict's resolution.
          yield* Effect.when(
            fail("goal_merge", reasons.ConflictUnresolved.make({})),
            Effect.map(
              answers("goal_merge", checkout.path, [
                "merge-base",
                "--is-ancestor",
                conflict.targetHead,
                head,
              ]),
              (contained) => !contained,
            ),
          );
          yield* expect("goal_merge", checkout.repository, [
            "update-ref",
            "-m",
            `ctx: take in ${conflict.targetBranch}`,
            `refs/heads/${goalBranchName(goal.goalInstanceId)}`,
            head,
            conflict.goalHead,
          ]).pipe(Effect.uninterruptible);
          return GoalMergeResolution.Committed({ head });
        }),
      );
      return { checkout: yield* toolView("checkout", goal.projectRoot, checkout), commit };
    }),

    /** The Goal branch goes to `origin` under its own name. */
    pushGoalBranch: Effect.fn("CardWorktrees.pushGoalBranch")(function* (goal: GoalRef) {
      yield* checkIds("push", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("push", goal.projectRoot);
      const branch = goalBranchName(goal.goalInstanceId);
      const ref = `refs/heads/${branch}`;
      const pushed = yield* run("push", repository, ["push", "origin", `${ref}:${ref}`]).pipe(
        Effect.uninterruptible,
      );
      return pushed.exitCode === 0 ? Option.some(branch) : Option.none<string>();
    }),

    goalFolders: idsIn("list", worktreesBase).pipe(Effect.withSpan("CardWorktrees.goalFolders")),

    goalFolder: Effect.fn("CardWorktrees.goalFolder")(function* (goalInstanceId: string) {
      yield* checkIds("list", [goalInstanceId]);
      const folder = path.join(worktreesBase, goalInstanceId);
      return {
        cardIds: yield* idsIn("list", folder),
        goalCheckout: yield* fs
          .exists(path.join(folder, goalCheckoutFolder))
          .pipe(Effect.mapError(onDisk("list"))),
      } satisfies GoalFolder;
    }),

    /** The checkout is a detached copy of the Goal branch, so nothing is lost with it. */
    removeGoalFolder: Effect.fn("CardWorktrees.removeGoalFolder")(function* (goal: GoalRef) {
      yield* checkIds("remove_goal_folder", [goal.goalInstanceId]);
      const { repository, base } = yield* repositoryOf("remove_goal_folder", goal.projectRoot);
      const folder = path.join(base, goal.goalInstanceId);
      const checkout = path.join(folder, goalCheckoutFolder);
      return yield* serially(
        `checkout:${goal.goalInstanceId}`,
        Effect.gen(function* () {
          if (HashSet.has(yield* Ref.get(checkouts), goalKey(goal))) return false;
          const listed = (yield* registered("remove_goal_folder", repository)).some(
            (entry) => entry.path === checkout,
          );
          const present = yield* fs
            .exists(checkout)
            .pipe(Effect.mapError(onDisk("remove_goal_folder")));
          // A checkout a crash left unregistered goes too.
          yield* present
            ? discard("remove_goal_folder", repository, checkout)
            : Effect.when(
                expect("remove_goal_folder", repository, ["worktree", "prune"]),
                Effect.succeed(listed),
              );
          const entries = yield* fs.exists(folder).pipe(
            Effect.flatMap((exists) => (exists ? fs.readDirectory(folder) : Effect.succeed(null))),
            Effect.mapError(onDisk("remove_goal_folder")),
          );
          if (entries === null) return true;
          // Card worktrees still in it are settled one by one; the folder waits for them.
          if (entries.length > 0) return false;
          yield* fs
            .remove(folder, { recursive: true })
            .pipe(Effect.mapError(onDisk("remove_goal_folder")));
          return true;
        }),
      );
    }),

    staleWorktrees: Effect.fn("CardWorktrees.staleWorktrees")(function* (projectRoot: string) {
      const { repository, base } = yield* repositoryOf("list", projectRoot);
      return yield* Effect.filter(
        (yield* registered("list", repository))
          .filter((entry) => entry.path !== base && pathsOverlap(base, entry.path))
          .map((entry) => entry.path),
        (worktree) =>
          fs.exists(worktree).pipe(
            Effect.mapBoth({
              onSuccess: (present) => !present,
              onFailure: onDisk("list"),
            }),
          ),
      );
    }),

    prune: Effect.fn("CardWorktrees.prune")(function* (projectRoot: string) {
      const { repository } = yield* repositoryOf("prune", projectRoot);
      yield* expect("prune", repository, ["worktree", "prune"]);
    }),

    trackedChanges: Effect.fn("CardWorktrees.trackedChanges")(function* (root: string) {
      const diff = ["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
      const raw = (args: ReadonlyArray<string>) =>
        Effect.flatMap(run("changes", root, [...diff, ...args]), (output) =>
          output.exitCode === 0
            ? Effect.succeed(output.stdout)
            : fail("changes", reasons.GitFailed.make({ exitCode: output.exitCode })),
        );
      const files = nulSeparated(yield* raw(["--name-only", "-z"]));
      return yield* Effect.forEach(
        files,
        (file) =>
          Effect.map(raw(["--binary", "--", `:(top,literal)${file}`]), (text) => ({
            file,
            diff: text,
          })),
        { concurrency: 1 },
      );
    }),
  });
});

/** {@link CardWorktrees} on git, with card worktrees below `worktreesBase`. */
export const gitCardWorktreesLayer = (worktreesBase: string) =>
  Layer.effect(CardWorktrees, make(worktreesBase));
