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
import { StorageFolder } from "../settings/storage-folder.ts";
import { keyedSerialLimit } from "../concurrency/keyed-limit.ts";
import { canonicalPathEffect, isCredentialPath, pathsOverlap } from "../files/paths.ts";
import { findExecutable } from "../runtime/host.ts";
import { nulSeparated } from "../runtime/run-process.ts";
import { requireRuntime } from "../runtime/resources.ts";
import { path as hostPath } from "../runtime/synchronous-path.ts";
import {
  GoalTaskIntegration,
  GoalTaskIntegrationConflict,
  GoalTaskWorktreeFailed,
  GoalTaskWorktreeFailedReason,
  GoalTaskWorktrees,
  DependencySeed,
  GoalMergeConflict,
  GoalMergeResolution,
  GoalRetarget,
  GoalSync,
  TargetAdvance,
  TargetSync,
  WorktreeCleanup,
  goalTaskBranchFolder,
  goalTaskBranchName,
  goalBranchName,
  type GoalTaskRef,
  type GoalTaskWorktree,
  type GoalFolder,
  type GoalRef,
  type WorktreeDisposition,
} from "./worktree.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/**
 * {@link GoalTaskWorktrees} on git. A Goal gets the branch `ctx/goal/<goalInstanceId>` from the user's
 * current HEAD; each Goal task gets `ctx/goal-task/<goal>/<goalTask>` checked out at
 * `<worktreesBase>/<goal>/<goalTask>`. The user's work tree, index and branches are never touched:
 * branches are created by ref and the squash is written with `commit-tree`/`update-ref`.
 *
 * Every git call runs once. A call whose result cannot be known (interrupted mid-write) is not
 * repeated here; ref updates run uninterruptibly so their result is always observed.
 */

/**
 * Where an engine's Goal task worktrees go: beside its storage folder, outside it (the storage folder is a
 * credential directory), so an engine with its own storage never works in another engine's worktrees.
 * `~/.context-generactive-agent` keeps them in `~/.context-generactive-agent-worktrees`.
 */
export const worktreesBesideStorage = (storageFolder: string) =>
  hostPath.join(
    hostPath.dirname(hostPath.resolve(storageFolder)),
    `${hostPath.basename(hostPath.resolve(storageFolder))}-worktrees`,
  );

/** Ids become path segments and branch names, so only plain names pass. */
const WorktreeId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));

/** A Goal task worktree as git knows it. */
interface GitWorktree {
  /** Top of the worktree the Goal started in, as git spells it. */
  readonly repository: string;
  readonly branch: string;
  /** The worktree folder (repository top of the worktree). */
  readonly path: string;
  /** Where the project sits inside the worktree. */
  readonly toolRoot: string;
  readonly worktreesBase: string;
}

/** The folder, below the Goal's Goal task worktrees, where the whole Goal branch is checked. */
const goalWorktreeFolder = ".goal";

/**
 * The folder, below the worktrees base, where removed worktrees wait to be deleted. It is not a
 * worktree id, so no Goal folder listing sees it.
 */
const removedFolder = ".removed";

type Operation = GoalTaskWorktreeFailed["operation"];
type Reason = GoalTaskWorktreeFailed["reason"];
const reasons = GoalTaskWorktreeFailedReason.cases;

interface GitOutput {
  readonly exitCode: number;
  readonly stdout: string;
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

const goalTaskTrailer = (goal: string, goalTask: string) => `Ctx-Goal-Task: ${goal}/${goalTask}`;

/**
 * What releases up to 0.11.4 named a Goal task's branch and trailer, when it was called a card. A
 * Goal they started keeps its work under these names in the user's repository.
 */
const releasedNames = {
  branchFolder: (goal: string) => `ctx/card/${goal}`,
  trailer: (goal: string, goalTask: string) => `Ctx-Card: ${goal}/${goalTask}`,
};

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
 * copied from the user's worktree, such as a native module built outside the package manager. It
 * is the file Claude Code reads for its worktrees: a file is copied only when a pattern matches it
 * and the repository ignores it.
 */
const worktreeIncludeFile = ".worktreeinclude";

/** How many included files are copied at once; each copy runs on a libuv worker thread. */
const includeCopyConcurrency = 4;

/** Longest a worktree's install may take before the Goal task starts without it. */
const installTimeout = Duration.minutes(5);

/** How much of the end of a failed install's output the warning keeps, per stream. */
const installOutputTail = 2_000;

const make = Effect.fnUntraced(function* (worktreesBase: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const storage = yield* StorageFolder;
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
  // Goal-level verifications running now; their worktree stays until their scope closes.
  const projectWorktrees = yield* Ref.make(HashSet.empty<string>());
  // Goals whose branches a release made have their names of now.
  const renamedGoals = yield* Ref.make(HashSet.empty<string>());
  // A Goal's checks share one worktree folder, so one check holds it at a time.
  const worktreeHolders = yield* RcMap.make({ lookup: (_goal: string) => Semaphore.make(1) });

  const fail = <C = never>(operation: Operation, reason: Reason, cause?: C) =>
    Effect.fail(GoalTaskWorktreeFailed.make({ operation, reason, cause }));
  /** A file system failure under the worktrees base, reported as git's. */
  const onDisk =
    (operation: Operation) =>
    <C>(cause: C) =>
      GoalTaskWorktreeFailed.make({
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
   * `node_modules` are not in a worktree, so without them a Goal task cannot run the project's tests or
   * builds. A missing tool, a failed install or one past `installTimeout` is logged and answered
   * with false, and the Goal task starts without them and reports what it could not run.
   */
  const installDependencies: (folder: string) => Effect.Effect<boolean> = Effect.fnUntraced(
    function* (folder: string) {
      const present = yield* Effect.filter(installers, (install) =>
        fs.exists(path.join(folder, install.lockfile)).pipe(Effect.orElseSucceed(() => false)),
      );
      const install = present[0];
      if (install === undefined) return true;
      const executable = install.executable;
      if (executable === null)
        return yield* Effect.as(
          Effect.logWarning("Worktree dependencies not installed", {
            folder,
            missing: install.lockfile,
          }),
          false,
        );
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
      const installed = Number(exitCode) === 0;
      yield* Effect.when(
        Effect.logWarning("Worktree dependencies not installed", {
          folder,
          lockfile: install.lockfile,
          exitCode: Number(exitCode),
          stdout,
          stderr,
        }),
        Effect.succeed(!installed),
      );
      return installed;
    },
    Effect.catch((cause) =>
      Effect.as(logFailure("Worktree dependencies not installed")(cause), false),
    ),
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
   * as they are in the user's worktree. Without them a Goal task rebuilds them, or fails the checks that
   * need them, in every worktree. Credential files are never copied. A copy that fails is logged,
   * and the Goal task starts without it.
   */
  const copyIncluded = Effect.fnUntraced(
    function* (operation: Operation, repository: string, folder: string) {
      const include = path.join(repository, worktreeIncludeFile);
      if (!(yield* fs.exists(include))) return;
      // Ignored folders come as one entry ending in `/`; nothing below them is listed.
      const untracked = (exclude: string) =>
        names(operation, repository, [
          "ls-files",
          "-z",
          "--others",
          "--ignored",
          "--directory",
          exclude,
        ]);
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
  /**
   * The file names a git call lists. It must be called with `-z`: otherwise git quotes a name with
   * Korean or another non-ASCII letter, and the quoted name is no file's path.
   */
  const names = (operation: Operation, cwd: string, args: ReadonlyArray<string>) =>
    Effect.flatMap(run(operation, cwd, args), (output) =>
      output.exitCode === 0
        ? Effect.succeed(nulSeparated(output.stdout))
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
    reason: GoalTaskWorktreeFailed["reason"],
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
        Effect.withSpan("GoalTaskWorktrees.deleteRemoved"),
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
        Schema.decodeEffect(WorktreeId)(id).pipe(
          Effect.mapError((cause) =>
            GoalTaskWorktreeFailed.make({ operation, reason: reasons.InvalidId.make({}), cause }),
          ),
        ),
      { concurrency: 1 },
    );

  /**
   * The worktree holding `projectRoot`, where the project sits inside it, and the repository's
   * shared git folder. `repository` is the top of that one worktree: for a linked worktree its own
   * folder. `shared` is the same for the main worktree and every linked worktree, so it names the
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
        GoalTaskWorktreeFailed.make({
          operation,
          reason: reasons.UnsafeWorktreeBase.make({}),
          cause,
        }),
      ),
    );
    if (pathsOverlap(base, repository) || pathsOverlap(base, storage.path))
      return yield* fail(operation, reasons.UnsafeWorktreeBase.make({}));
    return { repository, shared, prefix, base };
  });

  // What `repositoryKey` answered for a folder. A folder stays a worktree of the same repository,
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
   * The worktree as the Goal task's tools see it, with the user's worktrees and every Goal task worktree
   * excluded from outside tools: the folder the Goal started in, the repository's main worktree
   * and its other worktrees (a Goal task must not write into another thread's folder either), and the
   * worktrees base. The worktrees below the base, the Goal task's own among them, are covered by the
   * base; the exclusion never applies to the run's own root.
   */
  const toolView = Effect.fnUntraced(function* (
    operation: Operation,
    projectRoot: string,
    worktree: GitWorktree,
  ) {
    const projectWorktrees = (yield* registered(operation, worktree.repository))
      .filter((entry) => !pathsOverlap(worktree.worktreesBase, entry.path))
      .map((entry) => entry.path);
    return {
      toolRoot: worktree.toolRoot,
      deniedRoots: Arr.dedupe([
        projectRoot,
        worktree.repository,
        worktree.worktreesBase,
        ...projectWorktrees,
      ]),
    } satisfies GoalTaskWorktree;
  });

  /** The worktree ids among a folder's entries; a gone folder has none. */
  const idsIn = (operation: Operation, folder: string) =>
    fs.exists(folder).pipe(
      Effect.flatMap((exists) => (exists ? fs.readDirectory(folder) : Effect.succeed([]))),
      Effect.mapBoth({
        onSuccess: (names) => names.filter(Schema.is(WorktreeId)),
        onFailure: onDisk(operation),
      }),
    );

  /**
   * Gives the Goal task branches a release made their names of now, once per Goal; git moves the
   * worktrees that have them checked out along. It has a lock of its own, as callers hold others.
   */
  const renameReleasedBranches = (operation: Operation, repository: string, goal: string) =>
    serially(
      `released-branches:${goal}`,
      Effect.gen(function* () {
        if (HashSet.has(yield* Ref.get(renamedGoals), goal)) return;
        const released = releasedNames.branchFolder(goal);
        const branches = lines(
          yield* expect(operation, repository, [
            "for-each-ref",
            "--format=%(refname:lstrip=2)",
            `refs/heads/${released}`,
          ]),
        );
        yield* Effect.forEach(
          branches,
          (branch) =>
            expect(operation, repository, [
              "branch",
              "-m",
              branch,
              `${goalTaskBranchFolder(goal)}${branch.slice(released.length)}`,
            ]).pipe(Effect.uninterruptible),
          { concurrency: 1, discard: true },
        );
        yield* Ref.update(renamedGoals, HashSet.add(goal));
      }),
    );

  const describe = Effect.fnUntraced(function* (operation: Operation, goalTask: GoalTaskRef) {
    yield* checkIds(operation, [goalTask.goalInstanceId, goalTask.goalTaskId]);
    const { repository, prefix, base } = yield* repositoryOf(operation, goalTask.projectRoot);
    yield* renameReleasedBranches(operation, repository, goalTask.goalInstanceId);
    const folder = path.join(base, goalTask.goalInstanceId, goalTask.goalTaskId);
    return {
      repository,
      branch: goalTaskBranchName(goalTask.goalInstanceId, goalTask.goalTaskId),
      path: folder,
      toolRoot: prefix.length === 0 ? folder : path.join(folder, prefix),
      worktreesBase: base,
    } satisfies GitWorktree;
  });

  /** The Goal task's worktree as git knows it; none when it was never made or was removed. */
  const lookup = Effect.fnUntraced(function* (operation: Operation, goalTask: GoalTaskRef) {
    const worktree = yield* describe(operation, goalTask);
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
        GoalTaskWorktreeFailed.make({
          operation,
          reason: reasons.GitFailed.make({ exitCode: null }),
          cause,
        }),
      ),
    );
    return { worktree, state: present ? ("present" as const) : ("stale" as const) };
  });

  const ensure = Effect.fnUntraced(function* (goalTask: GoalTaskRef) {
    const { worktree, state } = yield* lookup("lease", goalTask);
    const add = Effect.gen(function* () {
      yield* Effect.when(
        fail("lease", reasons.WorktreeOccupied.make({})),
        fs.exists(worktree.path).pipe(
          Effect.mapError((cause) =>
            GoalTaskWorktreeFailed.make({
              operation: "lease",
              reason: reasons.GitFailed.make({ exitCode: null }),
              cause,
            }),
          ),
        ),
      );
      yield* fs.makeDirectory(path.dirname(worktree.path), { recursive: true, mode: 0o700 }).pipe(
        Effect.mapError((cause) =>
          GoalTaskWorktreeFailed.make({
            operation: "lease",
            reason: reasons.GitFailed.make({ exitCode: null }),
            cause,
          }),
        ),
      );
      // The lease started the Goal task branch before it got here (`startBranch`).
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

  const baseRefName = (goal: string, goalTask: string) =>
    `refs/goal-board/base/${goal}/${goalTask}`;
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
    const changed = yield* names(operation, folder, ["diff", "--name-only", "-z", before, after]);
    if (changed.some(touchesDependencyManifest)) yield* installDependencies(folder);
  });

  /**
   * Commits everything in the worktree to the Goal task branch; none when there was nothing to commit. A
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
    // The Goal task branch is internal; repository hooks run when the Goal reaches the user's branch.
    yield* expect(operation, worktree.path, [
      "commit",
      "--no-verify",
      "--quiet",
      "-m",
      message,
    ]).pipe(Effect.uninterruptible);
    return Option.some(yield* expect(operation, worktree.path, ["rev-parse", "HEAD"]));
  });

  /**
   * Merges the Goal branch into the Goal task. A Goal task started on predecessors still in verify has their
   * unfinished work below its own (`seedVerifyDependencies`), and the Goal branch now holds it in
   * its final form. For that Goal task the Goal branch is first put on top of the work it started on, so
   * git takes that work as the common base and brings only the Goal task's own edits over. HEAD keeps
   * the Goal task's work throughout; a conflicted merge stays in the worktree.
   */
  const mergeGoal = Effect.fnUntraced(function* (
    worktree: GitWorktree,
    goalTask: GoalTaskRef,
  ): Effect.fn.Return<GoalSync, GoalTaskWorktreeFailed | GoalTaskIntegrationConflict> {
    const goalBranch = goalBranchName(goalTask.goalInstanceId);
    const baseRef = baseRefName(goalTask.goalInstanceId, goalTask.goalTaskId);
    const head = yield* goalHead("sync", worktree.repository, goalTask.goalInstanceId);
    const startedOn = yield* revision("sync", worktree.repository, baseRef);
    if (
      Option.isNone(startedOn) &&
      (yield* answers("sync", worktree.path, ["merge-base", "--is-ancestor", head, "HEAD"]))
    )
      return GoalSync.UpToDate();
    const incoming = yield* Option.match(startedOn, {
      onNone: () => Effect.succeed(head),
      onSome: (base) =>
        expect("sync", worktree.repository, [
          "commit-tree",
          `${head}^{tree}`,
          "-p",
          base,
          "-p",
          head,
          "-m",
          `${goalBranch} on what Goal task ${goalTask.goalTaskId} started on`,
        ]),
    });
    const merged = yield* run("sync", worktree.path, [
      "merge",
      "--no-ff",
      "--no-edit",
      "--no-verify",
      "-m",
      `Merge ${goalBranch} into Goal task ${goalTask.goalTaskId}`,
      incoming,
    ]).pipe(Effect.uninterruptible);
    if (merged.exitCode === 0) {
      yield* deleteRefIfPresent("sync", worktree.repository, baseRef);
      return GoalSync.Merged({
        head: yield* expect("sync", worktree.path, ["rev-parse", "HEAD"]),
      });
    }
    const files = yield* names("sync", worktree.path, [
      "diff",
      "--name-only",
      "-z",
      "--diff-filter=U",
    ]);
    return yield* files.length === 0
      ? Effect.andThen(
          expect("sync", worktree.path, ["merge", "--abort"]).pipe(Effect.uninterruptible),
          fail("sync", reasons.GitFailed.make({ exitCode: merged.exitCode })),
        )
      : Effect.fail(
          GoalTaskIntegrationConflict.make({
            goalInstanceId: goalTask.goalInstanceId,
            goalTaskId: goalTask.goalTaskId,
            files,
          }),
        );
  });

  /**
   * The commit two commits merge into, made without any worktree; `Conflicted` when they conflict.
   */
  const mergedCommit = Effect.fnUntraced(function* (
    repository: string,
    onto: string,
    commit: string,
    message: string,
  ) {
    const merged = yield* run("sync", repository, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      onto,
      commit,
    ]);
    const [tree = ""] = lines(merged.stdout);
    return yield* Match.value(merged.exitCode).pipe(
      Match.when(0, () =>
        expect("sync", repository, ["commit-tree", tree, "-p", onto, "-p", commit, "-m", message]),
      ),
      Match.when(1, () => Effect.fail(DependencySeed.Conflicted())),
      Match.orElse((exitCode) => fail("sync", reasons.GitFailed.make({ exitCode }))),
    );
  });

  /** Files a merge left conflicted that still carry conflict markers. */
  const unresolved = Effect.fnUntraced(function* (operation: Operation, worktree: string) {
    const conflicted = yield* names(operation, worktree, [
      "diff",
      "--name-only",
      "-z",
      "--diff-filter=U",
    ]);
    if (conflicted.length === 0) return [];
    // git grep exits 1 when no file matches.
    const found = yield* run(operation, worktree, [
      "grep",
      "-l",
      "-z",
      "-E",
      "-e",
      "^(<<<<<<<|>>>>>>>)( |$)",
      "--",
      ...conflicted,
    ]);
    return yield* Match.value(found.exitCode).pipe(
      Match.when(0, () => Effect.succeed(nulSeparated(found.stdout))),
      Match.when(1, () => Effect.succeed([])),
      Match.orElse((exitCode) => fail(operation, reasons.GitFailed.make({ exitCode }))),
    );
  });

  const goalTaskKey = (goalTask: GoalTaskRef) =>
    `goal-task:${goalTask.goalInstanceId}/${goalTask.goalTaskId}`;
  const goalKey = (goal: GoalRef) => `goal:${goal.goalInstanceId}`;

  /**
   * Starts the Goal task branch at the Goal's HEAD unless it exists; a redelivered Goal task continues on its
   * branch. The Goal's lock is held, so the Goal branch cannot be retargeted in between.
   */
  const startBranch = (goalTask: GoalTaskRef) =>
    serially(
      goalKey(goalTask),
      serially(
        goalTaskKey(goalTask),
        Effect.gen(function* () {
          const { repository, branch } = yield* describe("lease", goalTask);
          yield* Effect.when(
            Effect.flatMap(goalHead("lease", repository, goalTask.goalInstanceId), (head) =>
              expect("lease", repository, ["branch", "--no-track", branch, head]).pipe(
                Effect.uninterruptible,
              ),
            ),
            Effect.map(revision("lease", repository, `refs/heads/${branch}`), Option.isNone),
          );
        }),
      ),
    );

  const presentWorktree = (operation: Operation, goalTask: GoalTaskRef) =>
    Effect.flatMap(lookup(operation, goalTask), (found) =>
      found.state === "present"
        ? Effect.succeed(found.worktree)
        : fail(operation, reasons.WorktreeMissing.make({})),
    );

  /** Whether the Goal task's worktree has no uncommitted change and no merge waiting for its commit. */
  const allCommitted = (worktree: GitWorktree) =>
    Effect.map(
      Effect.all([isClean("sync", worktree.path), merging("sync", worktree.path)], {
        concurrency: 2,
      }),
      ([clean, inMerge]) => clean && !inMerge,
    );

  /** Undoes uncommitted changes and deletes untracked files; ignored files stay. */
  const discardChanges = (operation: Operation, folder: string) =>
    Effect.andThen(
      expect(operation, folder, ["reset", "--hard", "--quiet"]).pipe(Effect.uninterruptible),
      expect(operation, folder, ["clean", "-fd", "--quiet"]),
    );

  /**
   * Runs `change` on the Goal task's worktree while neither the Goal branch nor the Goal task moves, then
   * installs the dependencies again when it brought other manifests in. The install can take
   * minutes, so only the Goal task's lock is held for it: the Goal's other Goal tasks go on joining.
   */
  const movingGoalTask = Effect.fnUntraced(function* <A, E>(
    goalTask: GoalTaskRef,
    change: (worktree: GitWorktree) => Effect.Effect<A, E>,
  ) {
    const head = (worktree: GitWorktree) => expect("sync", worktree.path, ["rev-parse", "HEAD"]);
    const { worktree, before, after, changed } = yield* serially(
      goalKey(goalTask),
      serially(
        goalTaskKey(goalTask),
        Effect.gen(function* () {
          const worktree = yield* presentWorktree("sync", goalTask);
          const before = yield* head(worktree);
          const changed = yield* change(worktree);
          return { worktree, before, after: yield* head(worktree), changed };
        }),
      ),
    );
    yield* serially(
      goalTaskKey(goalTask),
      reinstallIfManifestChanged("sync", worktree.path, before, after),
    );
    return changed;
  });

  const cleanGoalWorktree = Effect.fnUntraced(function* (folder: string) {
    if (yield* merging("goal_worktree", folder))
      yield* run("goal_worktree", folder, ["merge", "--abort"]).pipe(Effect.uninterruptible);
    yield* discardChanges("goal_worktree", folder);
  });

  /**
   * The file, in the Goal worktree's private git folder, that names the commit its dependencies
   * are installed for. There is none after an install that failed or was cut off.
   */
  const installedCommitFile = (folder: string) =>
    expect("goal_worktree", folder, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "goal-board-installed-commit",
    ]);

  /** Installs the Goal worktree's dependencies and records that they are those of `head`. */
  const installInGoalWorktree = Effect.fnUntraced(function* (folder: string, head: string) {
    const installedCommit = yield* installedCommitFile(folder);
    yield* fs
      .remove(installedCommit, { force: true })
      .pipe(Effect.mapError(onDisk("goal_worktree")));
    yield* Effect.when(
      fs.writeFileString(installedCommit, head).pipe(Effect.mapError(onDisk("goal_worktree"))),
      installDependencies(folder),
    );
  });

  const worktreeNeedsInstall = Effect.fnUntraced(function* (folder: string, head: string) {
    const presentInstallers = yield* Effect.filter(installers, (install) =>
      fs.exists(path.join(folder, install.lockfile)).pipe(Effect.orElseSucceed(() => false)),
    );
    if (presentInstallers.length === 0) return false;
    const hasNodeModules = yield* fs
      .exists(path.join(folder, "node_modules"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasNodeModules) return true;
    const installed = yield* fs
      .readFileString(yield* installedCommitFile(folder))
      .pipe(Effect.option);
    return yield* Option.match(installed, {
      onNone: () => Effect.succeed(true),
      onSome: (commit) =>
        commit === head
          ? Effect.succeed(false)
          : names("goal_worktree", folder, ["diff", "--name-only", "-z", commit, head]).pipe(
              Effect.map((files) => files.some(touchesDependencyManifest)),
              // A commit git no longer has says nothing about what is installed.
              Effect.orElseSucceed(() => true),
            ),
    });
  });

  const openGoalWorktree = Effect.fnUntraced(function* (goal: GoalRef, head: string) {
    yield* checkIds("goal_worktree", [goal.goalInstanceId]);
    const { repository, prefix, base } = yield* repositoryOf("goal_worktree", goal.projectRoot);
    const folder = path.join(base, goal.goalInstanceId, goalWorktreeFolder);
    const isRegistered = (yield* registered("goal_worktree", repository)).some(
      (entry) => entry.path === folder,
    );
    const exists = yield* fs.exists(folder).pipe(Effect.mapError(onDisk("goal_worktree")));
    if (isRegistered && exists) {
      if (yield* merging("goal_worktree", folder))
        yield* run("goal_worktree", folder, ["merge", "--abort"]).pipe(Effect.uninterruptible);
      yield* expect("goal_worktree", folder, [
        "checkout",
        "--detach",
        "--force",
        "--quiet",
        head,
      ]).pipe(Effect.uninterruptible);
      yield* expect("goal_worktree", folder, ["reset", "--hard", "--quiet", head]).pipe(
        Effect.uninterruptible,
      );
      yield* expect("goal_worktree", folder, ["clean", "-fd", "--quiet"]);
      yield* Effect.when(installInGoalWorktree(folder, head), worktreeNeedsInstall(folder, head));
      yield* copyIncluded("goal_worktree", repository, folder);
    } else {
      yield* exists
        ? discard("goal_worktree", repository, folder)
        : expect("goal_worktree", repository, ["worktree", "prune"]);
      yield* fs
        .makeDirectory(path.dirname(folder), { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(onDisk("goal_worktree")));
      yield* expect("goal_worktree", repository, [
        "worktree",
        "add",
        "--detach",
        folder,
        head,
      ]).pipe(Effect.uninterruptible);
      yield* installInGoalWorktree(folder, head);
      yield* copyIncluded("goal_worktree", repository, folder);
    }
    yield* Ref.update(projectWorktrees, HashSet.add(goalKey(goal)));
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
   * by `removeGoalFolder` once the Goal finishes. A second worktree scope of the same Goal waits
   * until the first scope closes.
   */
  const goalWorktreeAt = (goal: GoalRef, head: string) =>
    Effect.flatMap(RcMap.get(worktreeHolders, goal.goalInstanceId), (holder) =>
      Effect.acquireRelease(holder.take(1), () => holder.release(1)),
    ).pipe(
      Effect.andThen(
        Effect.acquireRelease(
          serially(`goal-worktree:${goal.goalInstanceId}`, openGoalWorktree(goal, head)),
          (worktree) =>
            cleanGoalWorktree(worktree.path).pipe(
              Effect.catchTag(
                "GoalTaskWorktreeFailed",
                logFailure("Goal worktree was not cleaned"),
              ),
              Effect.ensuring(Ref.update(projectWorktrees, HashSet.remove(goalKey(goal)))),
            ),
        ),
      ),
    );

  return GoalTaskWorktrees.of({
    /** Only a ref is written; the user's worktree, index and current branch stay as they are. */
    prepareGoal: Effect.fn("GoalTaskWorktrees.prepareGoal")(function* (goal: GoalRef) {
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

    lease: (goalTask: GoalTaskRef) =>
      Effect.acquireRelease(
        Effect.andThen(
          startBranch(goalTask),
          serially(
            goalTaskKey(goalTask),
            Effect.gen(function* () {
              const key = goalTaskKey(goalTask);
              yield* Effect.when(
                fail("lease", reasons.InUse.make({})),
                Effect.map(Ref.get(leases), HashSet.has(key)),
              );
              const worktree = yield* ensure(goalTask);
              yield* Ref.update(leases, HashSet.add(key));
              return worktree;
            }),
          ),
        ),
        () => Ref.update(leases, HashSet.remove(goalTaskKey(goalTask))),
      ).pipe(
        Effect.flatMap((worktree) => toolView("lease", goalTask.projectRoot, worktree)),
        Effect.withSpan("GoalTaskWorktrees.lease"),
      ),

    present: (goalTask: GoalTaskRef) =>
      Effect.flatMap(presentWorktree("lease", goalTask), (worktree) =>
        toolView("lease", goalTask.projectRoot, worktree),
      ),

    cleanup: Effect.fn("GoalTaskWorktrees.cleanup")(function* (
      goalTask: GoalTaskRef,
      disposition: WorktreeDisposition,
    ) {
      const retained = Effect.as(
        checkIds("cleanup", [goalTask.goalInstanceId, goalTask.goalTaskId]),
        WorktreeCleanup.Retained(),
      );
      /**
       * `snapshotRef` names a ref outside refs/heads that keeps the Goal task branch's last commit
       * before the branch goes, for a restart whose next lease starts again at the Goal HEAD.
       */
      const remove = (keepBranch: boolean, snapshotRef: Option.Option<string> = Option.none()) =>
        serially(
          goalTaskKey(goalTask),
          Effect.gen(function* (): Effect.fn.Return<WorktreeCleanup, GoalTaskWorktreeFailed> {
            yield* Effect.when(
              fail("cleanup", reasons.InUse.make({})),
              Effect.map(Ref.get(leases), HashSet.has(goalTaskKey(goalTask))),
            );
            const { worktree, state } = yield* lookup("cleanup", goalTask);
            const branchKept = yield* Match.value(state).pipe(
              Match.when("present", () =>
                Effect.gen(function* () {
                  // A cancelled Goal task's work is kept on its branch, and so are changes a finished
                  // Goal task left uncommitted.
                  const snapshot = yield* commitIn(
                    "cleanup",
                    worktree,
                    keepBranch || Option.isSome(snapshotRef)
                      ? `Stopped Goal task ${goalTask.goalTaskId} (snapshot)`
                      : `Changes Goal task ${goalTask.goalTaskId} left uncommitted (snapshot)`,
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
                    baseRefName(goalTask.goalInstanceId, goalTask.goalTaskId),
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
              `refs/goal-board/snapshots/${goalTask.goalInstanceId}/${goalTask.goalTaskId}/g${generation}`,
            ),
          ),
      });
    }),

    commitWork: Effect.fn("GoalTaskWorktrees.commitWork")(function* (
      goalTask: GoalTaskRef,
      message: string,
    ) {
      return yield* serially(
        goalTaskKey(goalTask),
        Effect.flatMap(presentWorktree("commit", goalTask), (worktree) =>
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
     * the Goal task to resolve; one that failed otherwise is aborted.
     */
    syncWithGoal: Effect.fn("GoalTaskWorktrees.syncWithGoal")((goalTask: GoalTaskRef) =>
      movingGoalTask(goalTask, (worktree) =>
        requireClean("sync", worktree.path).pipe(
          Effect.andThen(mergeGoal(worktree, goalTask)),
          // Once resolved, the merge holds the Goal branch, and the next one starts from there.
          Effect.tapErrorTag("GoalTaskIntegrationConflict", () =>
            deleteRefIfPresent(
              "sync",
              worktree.repository,
              baseRefName(goalTask.goalInstanceId, goalTask.goalTaskId),
            ),
          ),
        ),
      ),
    ),

    /**
     * Merges the Goal branch into a clean worktree not already in a merge. A conflict is aborted
     * so the Goal task starts cleanly and syncWithGoal reports the conflict after it finishes.
     */
    catchUpWithGoal: Effect.fn("GoalTaskWorktrees.catchUpWithGoal")((goalTask: GoalTaskRef) =>
      movingGoalTask(goalTask, (worktree) =>
        Effect.flatMap(allCommitted(worktree), (committed) =>
          committed
            ? mergeGoal(worktree, goalTask).pipe(
                Effect.catchTag("GoalTaskIntegrationConflict", () =>
                  expect("sync", worktree.path, ["merge", "--abort"]).pipe(
                    Effect.uninterruptible,
                    Effect.as(GoalSync.UpToDate()),
                  ),
                ),
              )
            : Effect.succeed(GoalSync.UpToDate()),
        ),
      ),
    ),

    /**
     * The Goal task's tree against what it started on: the seeded predecessors' work, or the Goal branch
     * commit it last held. Its commits say nothing, because a Goal branch that moved on since the
     * Goal task branch was made is not the Goal task's work.
     */
    hasOwnWork: Effect.fn("GoalTaskWorktrees.hasOwnWork")(function* (goalTask: GoalTaskRef) {
      return yield* serially(
        goalTaskKey(goalTask),
        Effect.gen(function* () {
          const worktree = yield* presentWorktree("sync", goalTask);
          if (!(yield* allCommitted(worktree))) return true;
          const seeded = yield* revision(
            "sync",
            worktree.repository,
            baseRefName(goalTask.goalInstanceId, goalTask.goalTaskId),
          );
          // An engine stopped between recording a seed and checking it out left HEAD where it was.
          const startedOn = yield* Effect.findFirst(Option.toArray(seeded), (base) =>
            answers("sync", worktree.path, ["merge-base", "--is-ancestor", base, "HEAD"]),
          );
          const start = yield* Option.match(startedOn, {
            onNone: () =>
              Effect.flatMap(
                goalHead("sync", worktree.repository, goalTask.goalInstanceId),
                (head) => expect("sync", worktree.path, ["merge-base", head, "HEAD"]),
              ),
            onSome: Effect.succeed,
          });
          const [startTree, tree] = yield* Effect.all(
            [
              expect("sync", worktree.path, ["rev-parse", `${start}^{tree}`]),
              expect("sync", worktree.path, ["rev-parse", "HEAD^{tree}"]),
            ],
            { concurrency: 2 },
          );
          return startTree !== tree;
        }),
      );
    }),

    /**
     * The predecessors' work is merged without touching the worktree, which moves only once all of
     * it merged. The seeded commit is kept under `refs/goal-board/base/...` before the worktree moves,
     * so a later merge of the Goal branch knows it.
     */
    seedVerifyDependencies: Effect.fn("GoalTaskWorktrees.seedVerifyDependencies")(
      (goalTask: GoalTaskRef, dependencies: readonly string[]) =>
        movingGoalTask(goalTask, (worktree) =>
          Effect.gen(function* (): Effect.fn.Return<DependencySeed, GoalTaskWorktreeFailed> {
            yield* requireClean("sync", worktree.path);
            const found = (yield* Effect.forEach(
              dependencies,
              (goalTaskId) =>
                Effect.map(
                  revision(
                    "sync",
                    worktree.repository,
                    `refs/heads/${goalTaskBranchName(goalTask.goalInstanceId, goalTaskId)}`,
                  ),
                  Option.map((commit) => ({ goalTaskId, commit })),
                ),
              { concurrency: 1 },
            )).flatMap(Option.toArray);
            if (found.length < dependencies.length) return DependencySeed.Missing();
            const head = yield* goalHead("sync", worktree.repository, goalTask.goalInstanceId);
            return yield* Effect.reduce(
              found,
              () => head,
              (onto, { goalTaskId, commit }) =>
                mergedCommit(
                  worktree.repository,
                  onto,
                  commit,
                  `Seed verify dependency ${goalTaskId} into Goal task ${goalTask.goalTaskId}`,
                ),
            ).pipe(
              Effect.flatMap((seeded) =>
                expect("sync", worktree.repository, [
                  "update-ref",
                  baseRefName(goalTask.goalInstanceId, goalTask.goalTaskId),
                  seeded,
                ]).pipe(
                  Effect.andThen(
                    expect("sync", worktree.path, ["reset", "--hard", "--quiet", seeded]),
                  ),
                  Effect.uninterruptible,
                ),
              ),
              Effect.as(DependencySeed.Seeded()),
              Effect.catchTag("Conflicted", Effect.succeed),
            );
          }),
        ),
    ),

    /**
     * Removes tracked edits and untracked non-ignored files left behind by a verifier run, while
     * keeping ignored folders such as `node_modules`. A leased worktree is left alone: an attempt
     * that started while the verifier still ran has its work in it.
     */
    cleanAfterVerify: Effect.fn("GoalTaskWorktrees.cleanAfterVerify")(function* (
      goalTask: GoalTaskRef,
    ) {
      yield* serially(
        goalTaskKey(goalTask),
        Effect.gen(function* () {
          if (HashSet.has(yield* Ref.get(leases), goalTaskKey(goalTask))) return;
          const worktree = yield* presentWorktree("sync", goalTask);
          if (yield* merging("sync", worktree.path)) return;
          yield* discardChanges("sync", worktree.path);
        }),
      );
    }),

    /**
     * One squash commit whose tree is the Goal task branch's, carrying the Goal task's trailer. The ref moves
     * only from the HEAD that was read.
     */
    squashIntoGoal: Effect.fn("GoalTaskWorktrees.squashIntoGoal")(function* (
      goalTask: GoalTaskRef,
      title: string,
    ) {
      return yield* serially(
        goalKey(goalTask),
        serially(
          goalTaskKey(goalTask),
          Effect.gen(function* (): Effect.fn.Return<GoalTaskIntegration, GoalTaskWorktreeFailed> {
            const worktree = yield* presentWorktree("squash", goalTask);
            const trailer = goalTaskTrailer(goalTask.goalInstanceId, goalTask.goalTaskId);
            const goalBranch = `refs/heads/${goalBranchName(goalTask.goalInstanceId)}`;
            const head = yield* goalHead("squash", worktree.repository, goalTask.goalInstanceId);
            const earlier = lines(
              yield* expect("squash", worktree.repository, [
                "log",
                "--format=%H",
                // Ids are plain names, so an anchored trailer is a literal line. Either one matches.
                `--grep=^${trailer}$`,
                `--grep=^${releasedNames.trailer(goalTask.goalInstanceId, goalTask.goalTaskId)}$`,
                head,
              ]),
            )[0];
            if (earlier !== undefined)
              return GoalTaskIntegration.AlreadyIntegrated({ commit: earlier });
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
              return GoalTaskIntegration.NoChanges();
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
              `ctx: integrate Goal task ${goalTask.goalTaskId}`,
              goalBranch,
              commit,
              head,
            ]).pipe(Effect.uninterruptible);
            return GoalTaskIntegration.Integrated({ commit });
          }),
        ),
      );
    }),

    /** Folders git cannot answer for are not remembered: one may become a repository later. */
    repositoryKey: Effect.fn("GoalTaskWorktrees.repositoryKey")(function* (projectRoot: string) {
      const known = HashMap.get(yield* Ref.get(repositoryKeys), projectRoot);
      if (Option.isSome(known)) return known.value;
      return yield* repositoryOf("goal_branch", projectRoot).pipe(
        Effect.map((found) => found.shared),
        Effect.tap((shared) => Ref.update(repositoryKeys, HashMap.set(projectRoot, shared))),
        Effect.catchTag("GoalTaskWorktreeFailed", () => Effect.succeed(projectRoot)),
      );
    }),

    currentBranch: Effect.fn("GoalTaskWorktrees.currentBranch")(function* (projectRoot: string) {
      const output = yield* run("goal_branch", projectRoot, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      return output.exitCode === 0 ? Option.some(output.stdout.trim()) : Option.none<string>();
    }),

    goalHead: Effect.fn("GoalTaskWorktrees.goalHead")(function* (goal: GoalRef) {
      yield* checkIds("goal_merge", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* goalHead("goal_merge", repository, goal.goalInstanceId);
    }),

    /**
     * Only the Goal branch ref moves, and only from the head that was read. Goal task branches start
     * under the same lock (`startBranch`), so none can start from the old head in between.
     */
    retargetGoal: Effect.fn("GoalTaskWorktrees.retargetGoal")(function* (
      goal: GoalRef,
      from: string | null,
      to: string,
    ) {
      yield* checkIds("goal_branch", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_branch", goal.projectRoot);
      return yield* serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<GoalRetarget, GoalTaskWorktreeFailed> {
          yield* renameReleasedBranches("goal_branch", repository, goal.goalInstanceId);
          const branches = lines(
            yield* expect("goal_branch", repository, [
              "for-each-ref",
              "--format=%(refname:short)",
              `refs/heads/${goalTaskBranchFolder(goal.goalInstanceId)}`,
            ]),
          );
          if (branches.length > 0) return GoalRetarget.GoalTasksStarted({ branches });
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
     * The merge commit is written by `merge-tree` and `commit-tree`, so no worktree is touched.
     * Integrations of the same Goal wait for it, and the ref moves only from the HEAD that was read.
     */
    mergeTargetIntoGoal: Effect.fn("GoalTaskWorktrees.mergeTargetIntoGoal")(function* (
      goal: GoalRef,
      target: string,
    ) {
      yield* checkIds("goal_merge", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<
          TargetSync,
          GoalTaskWorktreeFailed | GoalMergeConflict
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
            "-z",
            "--no-messages",
            head,
            targetHead,
          ]);
          const [tree = "", ...conflicted] = nulSeparated(merged.stdout);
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
          const files = yield* names("goal_merge", repository, [
            "diff",
            "--name-only",
            "-z",
            head,
            commit,
          ]);
          return TargetSync.Merged({ from: head, head: commit, files });
        }),
      );
    }),

    /**
     * A branch checked out somewhere moves only through that worktree's own fast-forward, and never
     * while it has uncommitted changes to tracked files; git also refuses to overwrite untracked
     * ones. Elsewhere the ref moves only from the commit that was read.
     */
    advanceTarget: Effect.fn("GoalTaskWorktrees.advanceTarget")(function* (
      goal: GoalRef,
      target: string,
      head: string,
    ) {
      const { repository, shared } = yield* repositoryOf("goal_merge", goal.projectRoot);
      return yield* serially(
        // By the shared git folder: Goals started in different worktrees of one repository move
        // the same branch, so they take the same lock.
        `target:${shared}:${target}`,
        Effect.gen(function* (): Effect.fn.Return<TargetAdvance, GoalTaskWorktreeFailed> {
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
          const worktree = (yield* registered("goal_merge", repository)).find(
            (entry) => entry.branch === target,
          );
          if (worktree === undefined) {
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
          const changes = yield* expect("goal_merge", worktree.path, [
            "status",
            "--porcelain",
            "--untracked-files=no",
          ]);
          if (changes.length > 0) return TargetAdvance.WorktreeBusy({ worktree: worktree.path });
          const moved = yield* run("goal_merge", worktree.path, [
            "merge",
            "--ff-only",
            "--quiet",
            head,
          ]).pipe(Effect.uninterruptible);
          if (moved.exitCode === 0) return TargetAdvance.Advanced({ commit: head });
          const after = yield* read;
          return Option.contains(after, before)
            ? TargetAdvance.WorktreeBusy({ worktree: worktree.path })
            : TargetAdvance.TargetMoved();
        }),
      );
    }),

    goalWorktree: (goal: GoalRef, head: string) =>
      Effect.flatMap(goalWorktreeAt(goal, head), (worktree) =>
        toolView("goal_worktree", goal.projectRoot, worktree),
      ),

    /**
     * The merge runs in the Goal-level worktree as a person's `git merge` would; its commit moves
     * the Goal branch under the Goal's lock, only from the head the merge started at.
     */
    conflictWorktree: Effect.fn("GoalTaskWorktrees.conflictWorktree")(function* (
      goal: GoalRef,
      conflict: GoalMergeConflict,
    ) {
      const worktree = yield* goalWorktreeAt(goal, conflict.goalHead);
      // Exit 1 is the conflict this worktree is for; the markers are checked at commit.
      const merged = yield* run("goal_worktree", worktree.path, [
        "merge",
        "--no-ff",
        "--no-edit",
        "--no-verify",
        "-m",
        `Merge ${conflict.targetBranch} into ${goalBranchName(goal.goalInstanceId)}`,
        conflict.targetHead,
      ]).pipe(Effect.uninterruptible);
      yield* Effect.when(
        fail("goal_worktree", reasons.GitFailed.make({ exitCode: merged.exitCode })),
        Effect.succeed(merged.exitCode > 1),
      );
      const commit = serially(
        goalKey(goal),
        Effect.gen(function* (): Effect.fn.Return<GoalMergeResolution, GoalTaskWorktreeFailed> {
          const files = yield* unresolved("goal_merge", worktree.path);
          if (Arr.isReadonlyArrayNonEmpty(files)) return GoalMergeResolution.Unresolved({ files });
          if (
            (yield* goalHead("goal_merge", worktree.repository, goal.goalInstanceId)) !==
            conflict.goalHead
          )
            return GoalMergeResolution.GoalMoved();
          yield* commitIn(
            "goal_merge",
            worktree,
            `Merge ${conflict.targetBranch} into ${goalBranchName(goal.goalInstanceId)}`,
          );
          const head = yield* expect("goal_merge", worktree.path, ["rev-parse", "HEAD"]);
          // The merge must hold the target; anything else is not this conflict's resolution.
          yield* Effect.when(
            fail("goal_merge", reasons.ConflictUnresolved.make({})),
            Effect.map(
              answers("goal_merge", worktree.path, [
                "merge-base",
                "--is-ancestor",
                conflict.targetHead,
                head,
              ]),
              (contained) => !contained,
            ),
          );
          yield* expect("goal_merge", worktree.repository, [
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
      return { worktree: yield* toolView("goal_worktree", goal.projectRoot, worktree), commit };
    }),

    /** The Goal branch goes to `origin` under its own name. */
    pushGoalBranch: Effect.fn("GoalTaskWorktrees.pushGoalBranch")(function* (goal: GoalRef) {
      yield* checkIds("push", [goal.goalInstanceId]);
      const { repository } = yield* repositoryOf("push", goal.projectRoot);
      const branch = goalBranchName(goal.goalInstanceId);
      const ref = `refs/heads/${branch}`;
      const pushed = yield* run("push", repository, ["push", "origin", `${ref}:${ref}`]).pipe(
        Effect.uninterruptible,
      );
      return pushed.exitCode === 0 ? Option.some(branch) : Option.none<string>();
    }),

    goalFolders: idsIn("list", worktreesBase).pipe(
      Effect.withSpan("GoalTaskWorktrees.goalFolders"),
    ),

    goalFolder: Effect.fn("GoalTaskWorktrees.goalFolder")(function* (goalInstanceId: string) {
      yield* checkIds("list", [goalInstanceId]);
      const folder = path.join(worktreesBase, goalInstanceId);
      return {
        goalTaskIds: yield* idsIn("list", folder),
        goalWorktree: yield* fs
          .exists(path.join(folder, goalWorktreeFolder))
          .pipe(Effect.mapError(onDisk("list"))),
      } satisfies GoalFolder;
    }),

    /** The worktree is a detached copy of the Goal branch, so nothing is lost with it. */
    removeGoalFolder: Effect.fn("GoalTaskWorktrees.removeGoalFolder")(function* (goal: GoalRef) {
      yield* checkIds("remove_goal_folder", [goal.goalInstanceId]);
      const { repository, base } = yield* repositoryOf("remove_goal_folder", goal.projectRoot);
      const folder = path.join(base, goal.goalInstanceId);
      const worktree = path.join(folder, goalWorktreeFolder);
      return yield* serially(
        `goal-worktree:${goal.goalInstanceId}`,
        Effect.gen(function* () {
          if (HashSet.has(yield* Ref.get(projectWorktrees), goalKey(goal))) return false;
          const listed = (yield* registered("remove_goal_folder", repository)).some(
            (entry) => entry.path === worktree,
          );
          const present = yield* fs
            .exists(worktree)
            .pipe(Effect.mapError(onDisk("remove_goal_folder")));
          // A worktree a crash left unregistered goes too.
          yield* present
            ? discard("remove_goal_folder", repository, worktree)
            : Effect.when(
                expect("remove_goal_folder", repository, ["worktree", "prune"]),
                Effect.succeed(listed),
              );
          const entries = yield* fs.exists(folder).pipe(
            Effect.flatMap((exists) => (exists ? fs.readDirectory(folder) : Effect.succeed(null))),
            Effect.mapError(onDisk("remove_goal_folder")),
          );
          if (entries === null) return true;
          // Goal task worktrees still in it are cleaned up one by one; the folder waits for them.
          if (entries.length > 0) return false;
          yield* fs
            .remove(folder, { recursive: true })
            .pipe(Effect.mapError(onDisk("remove_goal_folder")));
          return true;
        }),
      );
    }),

    staleWorktrees: Effect.fn("GoalTaskWorktrees.staleWorktrees")(function* (projectRoot: string) {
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

    prune: Effect.fn("GoalTaskWorktrees.prune")(function* (projectRoot: string) {
      const { repository } = yield* repositoryOf("prune", projectRoot);
      yield* expect("prune", repository, ["worktree", "prune"]);
    }),

    trackedChanges: Effect.fn("GoalTaskWorktrees.trackedChanges")(function* (root: string) {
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

/** {@link GoalTaskWorktrees} on git, with Goal task worktrees below `worktreesBase`. */
export const gitGoalTaskWorktreesLayer = (worktreesBase: string) =>
  Layer.effect(GoalTaskWorktrees, make(worktreesBase));
