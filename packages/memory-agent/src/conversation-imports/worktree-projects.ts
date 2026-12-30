import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Array as EffectArray,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { readingGitCommand } from "../files/git-names.ts";
import { canonicalPathEffect, relativeBySpelling } from "../files/paths.ts";
import { findExecutable } from "../runtime/host.ts";
import { path as platformPath } from "../runtime/synchronous-path.ts";
const { basename, dirname, join, relative, sep } = platformPath;

/**
 * Which worktree a recorded working directory belongs to. Coding agents work in git worktrees
 * (Orca, Conductor, `claude --worktree`, Codex): a conversation there belongs to the repository's
 * own project, not to a project per worktree. Only git or the transcript's own git record decides;
 * a folder is never matched by a name that merely looks alike.
 */

/** What a transcript recorded about the repository it ran in. */
export interface RepositoryEvidence {
  readonly remoteUrl: string | null;
  readonly commit: string | null;
}

/** Where a conversation belongs, and the worktree it ran in when that was not the main worktree. */
export interface Placed {
  readonly path: string;
  readonly worktree: string | null;
}

/** What a folder is to a project, when a conversation of the project asks to run in it. */
export type ProjectWorktree = Data.TaggedEnum<{
  /** The project's own folder. */
  ProjectRoot: {};
  /**
   * The project's place in another worktree of its repository: `path` as a real path, and the
   * branch checked out there, null on a detached HEAD.
   */
  OtherWorktree: { readonly path: string; readonly branch: string | null };
  /** Anything else: no folder, another repository, or another place inside the repository. */
  Unrelated: {};
}>;
export const ProjectWorktree = Data.taggedEnum<ProjectWorktree>();

/** A registered root with the folders it was seen making worktrees in on earlier passes. */
export interface KnownRoot {
  readonly root: string;
  readonly worktreeParents: readonly string[];
}

/** A registered project that is a repository's main worktree. */
interface Repository {
  /** As registered. */
  readonly root: string;
  /** As git spells it: links resolved. */
  readonly real: string;
  readonly remote: string | null;
  /** The folders its linked worktrees are made in now, such as `~/orca/workspaces/<repo>`. */
  readonly seenParents: readonly string[];
  /** Those and the ones seen before, whose worktrees may all be gone by now. */
  readonly worktreeParents: readonly string[];
}

/** Repositories looked at at once; each is a handful of short git calls. */
const gitConcurrency = 4;

const commitPattern = /^[0-9a-f]{7,64}$/u;

/** `git@github.com:a/b.git`, `ssh://git@github.com/a/b`, `https://github.com/a/b` → `github.com/a/b`. */
const remoteKey = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//u, "")
    .replace(/^[^@/]+@/u, "")
    .replace(/^([^/:]+):(?!\d)/u, "$1/")
    .replace(/\.git\/?$/u, "")
    .replace(/\/+$/u, "");

const single = <A>(found: readonly A[]) =>
  found.length === 1 ? Option.fromNullishOr(found[0]) : Option.none<A>();

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = yield* findExecutable("git");
  const canonicalPath = (path: string) =>
    canonicalPathEffect(path).pipe(Effect.provideService(FileSystem.FileSystem, fs));

  /** Git's output when it answered; none when it could not (no git, no repository, no folder). */
  const output = (cwd: string, args: readonly string[]) =>
    git === null
      ? Effect.succeedNone
      : Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(readingGitCommand({ git, args, cwd }));
            const [text, code] = yield* Effect.all(
              [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: 2 },
            );
            return Number(code) === 0 ? Option.some(text.trim()) : Option.none();
          }),
          // A folder git cannot be run in is left as it was recorded, as before worktrees mattered.
        ).pipe(Effect.catchTag("PlatformError", () => Effect.succeedNone));

  const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

  /** `cwd`'s place in its repository's main worktree when `cwd` is in a linked worktree. */
  const mainWorktree = (cwd: string): Effect.Effect<Option.Option<Placed>> =>
    output(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
    ]).pipe(
      Effect.zipWith(
        canonicalPath(cwd).pipe(Effect.catchTag("PlatformError", () => Effect.succeed(cwd))),
        (answer, real) =>
          Option.flatMap(answer, (text) => {
            const [top, gitDir, common] = lines(text);
            const linked =
              top !== undefined &&
              common !== undefined &&
              gitDir !== common &&
              basename(common) === ".git";
            return linked
              ? Option.some({ path: join(dirname(common), relative(top, real)), worktree: top })
              : Option.none();
          }),
      ),
    );

  /** A folder's shared git folder as a real path, and where the folder sits in its worktree. */
  const placeInRepository = (folder: string) =>
    Effect.all(
      [
        output(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        output(folder, ["rev-parse", "--show-prefix"]),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.flatMap(([common, prefix]) =>
        Option.match(Option.all({ common, prefix }), {
          onNone: () => Effect.succeedNone,
          onSome: (found) =>
            canonicalPath(found.common).pipe(
              Effect.map((shared) => Option.some({ shared, prefix: found.prefix })),
              Effect.catchTag("PlatformError", () => Effect.succeedNone),
            ),
        }),
      ),
    );

  /**
   * What `folder` is to the project at `root`. Only git decides that it is another worktree of the
   * project's repository: both must answer with the same shared git folder
   * (`git rev-parse --git-common-dir`), which the main worktree and every linked worktree of one
   * repository have in common, and `folder` must be where the project sits in that worktree (a
   * project below the repository top is below the worktree's top by the same path).
   */
  const projectWorktree = (root: string, folder: string): Effect.Effect<ProjectWorktree> =>
    Effect.gen(function* () {
      const [realRoot, realFolder] = yield* Effect.all([fs.realPath(root), fs.realPath(folder)], {
        concurrency: 1,
      });
      if (realFolder === realRoot) return ProjectWorktree.ProjectRoot();
      if ((yield* fs.stat(realFolder)).type !== "Directory") return ProjectWorktree.Unrelated();
      const [project, worktree] = yield* Effect.all(
        [placeInRepository(realRoot), placeInRepository(realFolder)],
        { concurrency: 1 },
      );
      const same = Option.exists(
        Option.all([project, worktree]),
        ([a, b]) => a.shared === b.shared && a.prefix === b.prefix,
      );
      if (!same) return ProjectWorktree.Unrelated();
      const branch = yield* output(realFolder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      return ProjectWorktree.OtherWorktree({ path: realFolder, branch: Option.getOrNull(branch) });
    }).pipe(
      // A folder that is not there, or cannot be read, is no worktree to run in.
      Effect.catchTag("PlatformError", () => Effect.succeed(ProjectWorktree.Unrelated())),
    );

  /**
   * A folder that holds nothing but these worktrees, or is gone. One that also holds other folders
   * (worktrees made among unrelated worktrees) cannot say a gone folder in it was one of them.
   */
  const holdsOnly = (parent: string, linked: readonly string[]) => {
    const others = fs.readDirectory(parent).pipe(
      Effect.flatMap((names) =>
        Effect.filter(
          EffectArray.filterMap(names, (name) => {
            const path = join(parent, name);
            return linked.includes(path) ? Result.failVoid : Result.succeed(path);
          }),
          (path) => Effect.map(fs.stat(path), (info) => info.type === "Directory"),
        ),
      ),
    );
    return fs.exists(parent).pipe(
      Effect.flatMap((exists) =>
        exists ? Effect.map(others, EffectArray.isArrayEmpty) : Effect.succeed(true),
      ),
      Effect.catchTag("PlatformError", () => Effect.succeed(false)),
    );
  };

  /** A registered root that is a main worktree, with what identifies it and its worktrees. */
  const repositoryAt = ({ root, worktreeParents: known }: KnownRoot) =>
    Effect.gen(function* () {
      const answer = yield* output(root, [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
      ]);
      const real = yield* canonicalPath(root).pipe(
        Effect.catchTag("PlatformError", () => Effect.succeed(root)),
      );
      const isMain = Option.exists(answer, (text) => {
        const [top, common] = lines(text);
        return top === real && common === join(real, ".git");
      });
      const described = Effect.all(
        [
          output(root, ["config", "--get", "remote.origin.url"]),
          output(root, ["worktree", "list", "--porcelain"]),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.flatMap(([remote, worktrees]) => {
          const linked = Option.match(worktrees, {
            onNone: () => [],
            onSome: (text) =>
              lines(text)
                .filter((line) => line.startsWith("worktree ") && line !== `worktree ${real}`)
                .map((line) => line.slice("worktree ".length)),
          });
          const seenParents = EffectArray.dedupe(linked.map(dirname));
          return Effect.map(
            Effect.filter(
              EffectArray.dedupe([...seenParents, ...known]),
              (parent) => holdsOnly(parent, linked),
              { concurrency: gitConcurrency },
            ),
            (worktreeParents) =>
              Option.some<Repository>({
                root,
                real,
                remote: Option.getOrNull(Option.map(remote, remoteKey)),
                seenParents,
                worktreeParents,
              }),
          );
        }),
      );
      return yield* isMain ? described : Effect.succeedNone;
    });

  const hasCommit = (repository: Repository, commit: string) =>
    Effect.map(output(repository.root, ["cat-file", "-e", `${commit}^{commit}`]), Option.isSome);

  /**
   * Resolves working directories against the registered roots of one pass. The repositories are
   * read once, the first time a folder needs them.
   */
  const forRoots = (roots: readonly KnownRoot[]) =>
    Effect.gen(function* () {
      const repositories = yield* Effect.cached(
        Effect.forEach(roots, repositoryAt, { concurrency: gitConcurrency }).pipe(
          Effect.map(EffectArray.getSomes),
        ),
      );

      /** The one repository the transcript's remote, or else its commit, points to. */
      const byEvidence = (cwd: string, evidence: RepositoryEvidence) =>
        Effect.gen(function* () {
          const all = yield* repositories;
          const remote = evidence.remoteUrl === null ? null : remoteKey(evidence.remoteUrl);
          const byRemote = all.filter(
            (repository) => remote !== null && repository.remote === remote,
          );
          // Two clones of one remote, or no remote recorded: the commit tells them apart.
          const commit = Option.filter(Option.fromNullishOr(evidence.commit), (hash) =>
            commitPattern.test(hash),
          );
          const byCommit = (hash: string) =>
            Effect.filter(
              byRemote.length > 1 ? byRemote : all,
              (repository) => hasCommit(repository, hash),
              { concurrency: gitConcurrency },
            ).pipe(Effect.map(single));
          const found = yield* Option.match(single(byRemote), {
            onSome: (repository) => Effect.succeedSome(repository),
            onNone: () =>
              Option.match(commit, { onNone: () => Effect.succeedNone, onSome: byCommit }),
          });
          // Only the folder is known to have been a worktree, not where its top was.
          return Option.map(found, (repository): Placed => ({
            path: repository.root,
            worktree: cwd,
          }));
        });

      /**
       * A worktree that is gone, found by the folder its repository makes worktrees in. A folder
       * that holds a repository itself (worktrees made beside the main worktree) names nothing.
       */
      const byWorktreeParent = (cwd: string) =>
        Effect.map(repositories, (all) => {
          const holdsWorktree = (parent: string) =>
            all.some((repository) =>
              Option.isSome(relativeBySpelling({ directory: parent, candidate: repository.real })),
            );
          const belowParent = (parent: string) =>
            Option.filter(
              relativeBySpelling({ directory: parent, candidate: cwd }),
              (path) => path !== "",
            );
          const places = all.flatMap((repository) =>
            repository.worktreeParents
              .filter((parent) => !holdsWorktree(parent))
              .flatMap((parent) =>
                Option.match(belowParent(parent), {
                  onNone: () => [],
                  // The first segment is the worktree's own folder; the rest is where in it.
                  onSome: (path): Placed[] => {
                    const [name = "", ...inside] = path.split(sep);
                    return [
                      { path: join(repository.root, ...inside), worktree: join(parent, name) },
                    ];
                  },
                }),
              ),
          );
          return single(EffectArray.dedupeWith(places, (a, b) => a.path === b.path));
        });

      const answer = (step: Effect.Effect<Option.Option<Placed>>) =>
        Effect.flatMap(step, (found) => Effect.fromOption(found));

      /**
       * Where the conversation in `cwd` belongs: its place in the main worktree when `cwd` is a
       * worktree, `cwd` itself when it is any other folder that exists, and for a folder that is
       * gone the repository its git record or its worktree folder names. Otherwise `cwd` as it is.
       */
      const resolve = (cwd: string, evidence: RepositoryEvidence | null) => {
        const asRecorded: Placed = { path: cwd, worktree: null };
        // A worktree inside another worktree (a linked git worktree of this engine's own repository,
        // holding a test's temp folders) maps to a path the main worktree does not have. When that
        // mapped place neither exists nor lies inside a registered project, placing the folder
        // there would only be refused as missing; the folder stays where it was recorded instead.
        const claimable = (placed: Placed) =>
          fs.exists(placed.path).pipe(
            Effect.map((exists) =>
              exists ||
              roots.some(({ root }) =>
                Option.isSome(relativeBySpelling({ directory: root, candidate: placed.path })),
              )
                ? Option.some(placed)
                : Option.none<Placed>(),
            ),
            Effect.catchTag("PlatformError", () => Effect.succeedNone),
          );
        return Effect.firstSuccessOf([
          answer(
            Effect.flatMap(mainWorktree(cwd), (placed) =>
              Option.match(placed, {
                onNone: () => Effect.succeedNone,
                onSome: claimable,
              }),
            ),
          ),
          answer(
            fs.exists(cwd).pipe(
              Effect.map((exists) => (exists ? Option.some(asRecorded) : Option.none())),
              Effect.catchTag("PlatformError", () => Effect.succeedNone),
            ),
          ),
          answer(evidence === null ? Effect.succeedNone : byEvidence(cwd, evidence)),
          answer(byWorktreeParent(cwd)),
        ]).pipe(Effect.catchTag("NoSuchElementError", () => Effect.succeed(asRecorded)));
      };

      /** The worktree folders git showed for each repository this pass, to keep for later passes. */
      const seen = Effect.map(repositories, (all) =>
        all.map((repository) => ({ root: repository.root, parents: repository.seenParents })),
      );

      return { resolve, seen };
    });

  return { forRoots, projectWorktree };
});

/** Git, asked which repository a folder belongs to. */
export class ProjectWorktrees extends Context.Service<
  ProjectWorktrees,
  Effect.Success<typeof make>
>()("memory-agent/conversation-imports/worktree-projects/ProjectWorktrees") {
  static readonly layer = Layer.effect(ProjectWorktrees, make).pipe(
    Layer.provide(
      NodeChildProcessSpawner.layer.pipe(
        Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      ),
    ),
  );
}

/** Where one pass places recorded working directories. */
export type Placement = Effect.Success<ReturnType<ProjectWorktrees["Service"]["forRoots"]>>;
