import {
  Context,
  Duration,
  Effect,
  FileSystem,
  HashSet,
  Layer,
  Option,
  Path,
  Predicate,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { WithToolScope } from "../files/paths.ts";
import type { RunHook } from "../loop/run.ts";
import type { Project } from "../projects/projects.ts";
import { findExecutable } from "../runtime/host.ts";
import { changesWorkFolder } from "../tools/effects.ts";

/**
 * Points a project's work folder can be put back to, kept in the project's own git repository as
 * commits under hidden refs (`refs/context-agent/checkpoints/<sessionId>/<key>`). A point holds the
 * whole work tree: tracked files and untracked files git does not ignore. Ignored files are not in
 * it.
 *
 * Taking a point never touches the user's index, HEAD, branches or stash: the files are added in a
 * copy of the index, and the commit is written with `commit-tree` and `update-ref`.
 */

/** A session id and a key become parts of a ref name, so only plain names pass. */
const CheckpointId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));

const refsRoot = "refs/context-agent/checkpoints";

/** How many points a conversation keeps; older ones are deleted when a new one is taken. */
const keptPerSession = 50;

/** Longest taking a point may hold up the call that waits for it. */
const takeTimeout = Duration.seconds(30);

/** The commits' author, so a point never depends on the user's git identity being set. */
const identity = {
  GIT_AUTHOR_NAME: "context-agent",
  GIT_AUTHOR_EMAIL: "context-agent@localhost",
  GIT_COMMITTER_NAME: "context-agent",
  GIT_COMMITTER_EMAIL: "context-agent@localhost",
};

const SkipReason = Schema.Literals([
  "git_unavailable",
  "not_a_repository",
  "invalid_id",
  "git_failed",
  "file_system",
  "timeout",
]);

/** Why a point was not taken. Only this tag is logged: paths and git's output never are. */
class CheckpointSkipped extends Schema.TaggedError<
  CheckpointSkipped,
  { readonly brand: unique symbol }
>()("CheckpointSkipped", { reason: SkipReason }) {}

const RestoreRefusal = Schema.Literals([
  "run_in_progress",
  "checkpoint_not_found",
  "undo_not_taken",
  "restore_failed",
]);

/**
 * A work folder that was not put back. `run_in_progress`, `checkpoint_not_found` and
 * `undo_not_taken` changed no file; `restore_failed` may have changed some, and the point taken
 * just before (`before-restore-…`, the conversation's newest) holds the folder as it was.
 */
export class CheckpointRestoreRefused extends Schema.TaggedError<
  CheckpointRestoreRefused,
  { readonly brand: unique symbol }
>()("CheckpointRestoreRefused", { reason: RestoreRefusal }) {}

/** A point as it was taken. */
export interface WorkCheckpoint {
  readonly key: string;
  /** The commit holding the work tree. */
  readonly commit: string;
  /** The repository's HEAD when the point was taken; null before the first commit. */
  readonly head: string | null;
}

/** A point as the repository lists it. */
export interface ListedCheckpoint extends WorkCheckpoint {
  /** When the point was taken, as ISO 8601. */
  readonly takenAt: string;
}

/** What putting the work folder back did. */
export interface WorkRestore {
  /** Files written back as the point has them. */
  readonly restored: number;
  /** Files deleted because the point does not have them. */
  readonly removed: number;
  /** HEAD when the point was taken, and now. They differ when a commit or checkout came between. */
  readonly headThen: string | null;
  readonly headNow: string | null;
  /** The key of the point taken just before, which puts the folder back as it was. */
  readonly undoKey: string;
}

export interface CheckpointSlot {
  /** The project's folder; the point covers the whole repository that holds it. */
  readonly root: string;
  readonly sessionId: string;
  readonly key: string;
}

interface GitOptions {
  readonly index?: string;
  readonly input?: string;
}

interface GitOutput {
  readonly exitCode: number;
  readonly stdout: string;
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

const nulSeparated = (text: string) => text.split("\0").filter((entry) => entry.length > 0);

/** A file whose lines say what git ignores below its folder. */
const isIgnoreFile = (name: string) => name === ".gitignore" || name.endsWith("/.gitignore");

const skipped = (reason: CheckpointSkipped["reason"]) =>
  Effect.fail(CheckpointSkipped.make({ reason }));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crypto = yield* SecureRandom.SecureRandom;
  const git = yield* findExecutable("git");

  /**
   * One git process, scoped so interruption ends it. `index` is the index file it works on in
   * place of the user's, and `input` is what it reads on stdin.
   */
  const run = (cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}) =>
    git === null
      ? skipped("git_unavailable")
      : Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make(git, args, {
                cwd,
                // The user's own git config applies; repository overrides never leak in.
                env: {
                  GIT_DIR: undefined,
                  GIT_WORK_TREE: undefined,
                  GIT_INDEX_FILE: options.index,
                  GIT_TERMINAL_PROMPT: "0",
                  LC_ALL: "C",
                  ...identity,
                },
                extendEnv: true,
                windowsHide: true,
                stdin:
                  options.input === undefined
                    ? "ignore"
                    : Stream.make(new TextEncoder().encode(options.input)),
                stderr: "ignore",
              }),
            );
            const [stdout, exitCode] = yield* Effect.all(
              [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: 2 },
            );
            return { exitCode: Number(exitCode), stdout } satisfies GitOutput;
          }),
        ).pipe(Effect.catchTag("PlatformError", () => skipped("git_failed")));

  /** A git call that must succeed; its trimmed output. */
  const expect = (cwd: string, args: ReadonlyArray<string>, options?: GitOptions) =>
    Effect.flatMap(run(cwd, args, options), (output) =>
      output.exitCode === 0 ? Effect.succeed(output.stdout.trim()) : skipped("git_failed"),
    );

  const revision = (cwd: string, name: string) =>
    Effect.map(run(cwd, ["rev-parse", "--verify", "--quiet", name]), (output) =>
      output.exitCode === 0 ? Option.some(output.stdout.trim()) : Option.none<string>(),
    );

  const checkIds = (ids: ReadonlyArray<string>) =>
    ids.every(Schema.is(CheckpointId)) ? Effect.void : skipped("invalid_id");

  /** The top of the repository holding `root`. */
  const topOf = (root: string) =>
    Effect.flatMap(
      run(root, ["rev-parse", "--path-format=absolute", "--show-toplevel"]),
      (output) =>
        output.exitCode === 0 ? Effect.succeed(output.stdout.trim()) : skipped("not_a_repository"),
    );

  /**
   * A copy of the user's index in a folder that goes with the scope. A copy keeps git's record of
   * which files are unchanged, so adding the work tree reads only the files that changed; an index
   * made from nothing would read every file. A repository without an index starts from none.
   */
  const indexCopy = Effect.fnUntraced(function* (top: string) {
    const source = yield* expect(top, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
    ]);
    return yield* Effect.gen(function* () {
      const copy = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "work-checkpoint-" }),
        "index",
      );
      yield* Effect.when(fs.copyFile(source, copy), fs.exists(source));
      return copy;
    }).pipe(Effect.catchTag("PlatformError", () => skipped("file_system")));
  });

  const sessionRefs = (sessionId: string) => `${refsRoot}/${sessionId}/`;

  /** Newest first. Points of one second, which is as fine as git dates them, go by name. */
  const newestFirst = ["for-each-ref", "--sort=-refname", "--sort=-creatordate"];

  /** Deletes the conversation's points past the newest `keptPerSession`; `taken` always stays. */
  const prune = Effect.fnUntraced(function* (top: string, sessionId: string, taken: string) {
    const refs = lines(
      yield* expect(top, [...newestFirst, "--format=%(refname)", sessionRefs(sessionId)]),
    );
    yield* Effect.forEach(
      refs.filter((ref) => ref !== taken).slice(keptPerSession - 1),
      (ref) => expect(top, ["update-ref", "-d", ref]),
      { discard: true },
    );
  });

  /** Takes a point, failing with why it could not. */
  const snapshot = Effect.fnUntraced(function* ({ root, sessionId, key }: CheckpointSlot) {
    yield* checkIds([sessionId, key]);
    const top = yield* topOf(root);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const index = yield* indexCopy(top);
        // A split index would be written back into the repository's own folder.
        yield* expect(top, ["-c", "core.splitIndex=false", "add", "-A"], { index });
        const tree = yield* expect(top, ["write-tree"], { index });
        const head = yield* revision(top, "HEAD");
        const commit = yield* expect(top, [
          "commit-tree",
          tree,
          ...Option.match(head, { onNone: () => [], onSome: (parent) => ["-p", parent] }),
          "-m",
          `checkpoint ${sessionId}/${key}`,
        ]);
        const ref = `${sessionRefs(sessionId)}${key}`;
        yield* expect(top, ["update-ref", ref, commit]).pipe(Effect.uninterruptible);
        // The point stands whether or not older ones could be deleted.
        yield* prune(top, sessionId, ref).pipe(
          Effect.catch(({ reason }) =>
            Effect.logWarning("work_checkpoint_prune_failed", { reason }),
          ),
        );
        return { key, commit, head: Option.getOrNull(head) } satisfies WorkCheckpoint;
      }),
    );
  });

  /** A point in time: one that ran past `takeTimeout` is given up. */
  const timely = (slot: CheckpointSlot) =>
    snapshot(slot).pipe(
      Effect.timeoutOrElse({ duration: takeTimeout, orElse: () => skipped("timeout") }),
    );

  /**
   * Takes a point of the work tree as it is now. None when it could not be taken (no git, not a
   * repository, an id that cannot name a ref, a failed command, or `takeTimeout` passed), which is
   * logged by its reason and never fails the caller.
   */
  const take = (slot: CheckpointSlot): Effect.Effect<Option.Option<WorkCheckpoint>> =>
    timely(slot).pipe(
      Effect.asSome,
      Effect.catch(({ reason }) =>
        Effect.as(
          Effect.logWarning("work_checkpoint_skipped", { reason }),
          Option.none<WorkCheckpoint>(),
        ),
      ),
      Effect.withSpan("WorkCheckpoints.take"),
    );

  const refused = (reason: CheckpointRestoreRefused["reason"]) => () =>
    CheckpointRestoreRefused.make({ reason });

  /**
   * Deletes a file the point does not have: 1 when it was deleted. A folder is left alone: it is
   * another repository inside this one, which a point does not hold.
   */
  const removeAdded = (file: string) =>
    fs.remove(file).pipe(
      Effect.as(1),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(0)),
      Effect.catch((error) =>
        Effect.flatMap(fs.stat(file), (info) =>
          info.type === "Directory" ? Effect.succeed(0) : Effect.fail(error),
        ),
      ),
    );

  const restore = Effect.fnUntraced(function* (
    input: CheckpointSlot & {
      /** Whether a run of the conversation is going now, which would write beside the restore. */
      readonly running: Effect.Effect<boolean>;
    },
  ) {
    yield* Effect.when(Effect.fail(refused("run_in_progress")()), input.running);
    const { top, target } = yield* Effect.gen(function* () {
      yield* checkIds([input.sessionId, input.key]);
      const top = yield* topOf(input.root);
      const target = yield* Effect.flatMap(
        revision(top, `${sessionRefs(input.sessionId)}${input.key}^{commit}`),
        Option.match({ onNone: () => skipped("git_failed"), onSome: Effect.succeed }),
      );
      return { top, target };
    }).pipe(Effect.mapError(refused("checkpoint_not_found")));
    // Without a point of the folder as it is now, the restore itself could not be undone.
    const undoKey = `before-restore-${yield* crypto.uuidV7()}`;
    const undo = yield* timely({ ...input, key: undoKey }).pipe(
      Effect.mapError(refused("undo_not_taken")),
    );
    return yield* Effect.gen(function* () {
      // Names are read as git wrote them: a name may begin or end with a space.
      const differing = (filter: string) =>
        Effect.flatMap(
          run(top, [
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            `--diff-filter=${filter}`,
            target,
            undo.commit,
          ]),
          (output) =>
            output.exitCode === 0
              ? Effect.succeed(nulSeparated(output.stdout))
              : skipped("git_failed"),
        );
      const added = yield* differing("A");
      // Only files that differ are written, so an unchanged file keeps its modification time.
      const changed = yield* differing("MDT");
      const remove = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) => removeAdded(path.join(top, name))).pipe(
          Effect.mapError(() => CheckpointSkipped.make({ reason: "file_system" })),
          Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)),
        );
      const writeBack = (names: ReadonlyArray<string>) =>
        Effect.when(
          Effect.scoped(
            Effect.gen(function* () {
              const index = path.join(
                yield* fs
                  .makeTempDirectoryScoped({ prefix: "work-checkpoint-" })
                  .pipe(Effect.mapError(() => CheckpointSkipped.make({ reason: "file_system" }))),
                "index",
              );
              yield* expect(top, ["read-tree", target], { index });
              yield* expect(top, ["checkout-index", "-f", "-z", "--stdin"], {
                index,
                input: names.map((name) => `${name}\0`).join(""),
              });
            }),
          ),
          Effect.succeed(names.length > 0),
        );
      // The ignore files go back first: a file the point's rules ignore was never in the point, so
      // it only looks added when a rule that ignored it was changed since, and it must stay.
      const addedFiles = added.filter(Predicate.not(isIgnoreFile));
      const changedFiles = changed.filter(Predicate.not(isIgnoreFile));
      const removedRules = yield* remove(added.filter(isIgnoreFile));
      yield* writeBack(changed.filter(isIgnoreFile));
      const ignored =
        addedFiles.length === 0
          ? HashSet.empty<string>()
          : yield* Effect.flatMap(
              run(top, ["check-ignore", "--no-index", "-z", "--stdin"], {
                input: addedFiles.map((name) => `${name}\0`).join(""),
              }),
              // Exit 1 says none of them is ignored.
              (output) =>
                output.exitCode === 0 || output.exitCode === 1
                  ? Effect.succeed(HashSet.fromIterable(nulSeparated(output.stdout)))
                  : skipped("git_failed"),
            );
      const removedFiles = yield* remove(addedFiles.filter((name) => !HashSet.has(ignored, name)));
      yield* writeBack(changedFiles);
      return {
        restored: changed.length,
        removed: removedRules + removedFiles,
        headThen: Option.getOrNull(yield* revision(top, `${target}^`)),
        headNow: undo.head,
        undoKey,
      } satisfies WorkRestore;
    }).pipe(Effect.mapError(refused("restore_failed")), Effect.uninterruptible);
  });

  return {
    take,

    /**
     * Puts the work folder back as the point `key` has it: files the point does not have are
     * deleted, and files that differ or are gone are written back. Files git ignores, HEAD, the
     * branches and the user's index stay as they are. A point of the folder as it is now is taken
     * first, and its key is in the result.
     */
    restore: (input: Parameters<typeof restore>[0]) =>
      restore(input).pipe(Effect.withSpan("WorkCheckpoints.restore")),

    /**
     * The hook of one chat run: before the run's first call that can change the work folder
     * (`changesWorkFolder`) runs, it takes a point keyed by the run. It is listed after
     * permission approval hooks, so a call that is asked about or refused takes none. It never decides a call. A run takes at
     * most one point and does not try again after one that could not be taken. A run the board
     * started (a card's agent, a verifier, a conflict resolver) gets a hook that does nothing.
     */
    hookFor: Effect.fnUntraced(function* (binding: {
      readonly project: WithToolScope<Pick<Project, "root">>;
      readonly sessionId: string;
    }) {
      if (binding.project.toolScope?.boardRun === true) return {} satisfies RunHook;
      const tried = yield* Ref.make(false);
      // Calls admitted at once wait for the point the first of them takes.
      const one = yield* Semaphore.make(1);
      return {
        admit: (scope, { call, requiresApproval }) =>
          Effect.as(
            Effect.when(
              one.withPermits(1)(
                Effect.when(
                  take({
                    root: binding.project.root,
                    sessionId: binding.sessionId,
                    key: scope.runId,
                  }),
                  Effect.map(Ref.getAndSet(tried, true), (was) => !was),
                ),
              ),
              Effect.succeed(changesWorkFolder({ name: call.name, requiresApproval })),
            ),
            Option.none(),
          ),
      } satisfies RunHook;
    }),

    /** The conversation's points, newest first; none when the repository cannot be read. */
    list: (input: {
      readonly root: string;
      readonly sessionId: string;
    }): Effect.Effect<ReadonlyArray<ListedCheckpoint>> =>
      Effect.gen(function* () {
        yield* checkIds([input.sessionId]);
        const top = yield* topOf(input.root);
        const listed = yield* expect(top, [
          ...newestFirst,
          "--format=%(refname:lstrip=4)%09%(objectname)%09%(creatordate:iso-strict)%09%(parent)",
          sessionRefs(input.sessionId),
        ]);
        return lines(listed).flatMap((line): ReadonlyArray<ListedCheckpoint> => {
          const [key, commit, takenAt, parent] = line.split("\t");
          return key === undefined || commit === undefined || takenAt === undefined
            ? []
            : [
                {
                  key,
                  commit,
                  takenAt,
                  head: parent === undefined || parent === "" ? null : parent,
                },
              ];
        });
      }).pipe(
        Effect.orElseSucceed((): ReadonlyArray<ListedCheckpoint> => []),
        Effect.withSpan("WorkCheckpoints.list"),
      ),
  };
});

/** The work folder's points to go back to, in the project's git repository. */
export class WorkCheckpoints extends Context.Service<
  WorkCheckpoints,
  Effect.Success<typeof make>
>()("memory-agent/checkpoints/work-checkpoints/WorkCheckpoints") {
  static readonly layer = Layer.effect(WorkCheckpoints, make);
}
