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
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { gitEnvironment } from "../files/git-grep.ts";
import { canonicalPathEffect } from "../files/paths.ts";
import { findExecutable } from "../runtime/host.ts";
// Native host/SDK boundary uses Node types, protocols or synchronous SQLite/filesystem contracts.
import { path as platformPath } from "../runtime/synchronous-path.ts";
const { basename, dirname, isAbsolute, join, relative, sep } = platformPath;

/**
 * Which checkout a recorded working directory belongs to. Coding agents work in git worktrees
 * (Orca, Conductor, `claude --worktree`, Codex): a conversation there belongs to the repository's
 * own project, not to a project per worktree. Only git or the transcript's own git record decides;
 * a folder is never matched by a name that merely looks alike.
 */

/** What a transcript recorded about the repository it ran in. */
export interface RepositoryEvidence {
  readonly remoteUrl: string | null;
  readonly commit: string | null;
}

/** Where a conversation belongs, and the worktree it ran in when that was not the checkout. */
export interface Placed {
  readonly path: string;
  readonly worktree: string | null;
}

/** What a folder is to a project, when a conversation of the project asks to run in it. */
export type ProjectCheckout = Data.TaggedEnum<{
  /** The project's own folder. */
  ProjectRoot: {};
  /**
   * The project's place in another checkout of its repository: `path` as a real path, and the
   * branch checked out there, null on a detached HEAD.
   */
  OtherCheckout: { readonly path: string; readonly branch: string | null };
  /** Anything else: no folder, another repository, or another place inside the repository. */
  Unrelated: {};
}>;
export const ProjectCheckout = Data.taggedEnum<ProjectCheckout>();

/** A registered root with the folders it was seen making worktrees in on earlier passes. */
export interface KnownRoot {
  readonly root: string;
  readonly worktreeParents: readonly string[];
}

/** A registered project that is a repository's main checkout. */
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
export const remoteKey = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//u, "")
    .replace(/^[^@/]+@/u, "")
    .replace(/^([^/:]+):(?!\d)/u, "$1/")
    .replace(/\.git\/?$/u, "")
    .replace(/\/+$/u, "");

/** `child` below `parent`, as the path under it; none when it is `parent` itself or outside. */
const below = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)
    ? Option.none()
    : Option.some(path);
};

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
            const child = yield* spawner.spawn(
              ChildProcess.make(git, args, {
                cwd,
                windowsHide: true,
                env: gitEnvironment(git),
                extendEnv: false,
                stderr: "ignore",
              }),
            );
            const [text, code] = yield* Effect.all(
              [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: 2 },
            );
            return Number(code) === 0 ? Option.some(text.trim()) : Option.none();
          }),
          // A folder git cannot be run in is left as it was recorded, as before worktrees mattered.
        ).pipe(Effect.catchTag("PlatformError", () => Effect.succeedNone));

  const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

  /** True when `candidate` is `root` or below it. Compared by spelling: the path may not exist. */
  const within = (root: string, candidate: string) => {
    const path = relative(root, candidate);
    return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
  };

  /** `cwd`'s place in its repository's main checkout when `cwd` is in a linked worktree. */
  const mainCheckout = (cwd: string): Effect.Effect<Option.Option<Placed>> =>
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

  /** A folder's shared git folder as a real path, and where the folder sits in its checkout. */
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
   * What `folder` is to the project at `root`. Only git decides that it is another checkout of the
   * project's repository: both must answer with the same shared git folder
   * (`git rev-parse --git-common-dir`), which the main checkout and every linked worktree of one
   * repository have in common, and `folder` must be where the project sits in that checkout (a
   * project below the repository top is below the worktree's top by the same path).
   */
  const projectCheckout = (root: string, folder: string): Effect.Effect<ProjectCheckout> =>
    Effect.gen(function* () {
      const [realRoot, realFolder] = yield* Effect.all([fs.realPath(root), fs.realPath(folder)], {
        concurrency: 1,
      });
      if (realFolder === realRoot) return ProjectCheckout.ProjectRoot();
      if ((yield* fs.stat(realFolder)).type !== "Directory") return ProjectCheckout.Unrelated();
      const [project, checkout] = yield* Effect.all(
        [placeInRepository(realRoot), placeInRepository(realFolder)],
        { concurrency: 1 },
      );
      const same = Option.exists(
        Option.all([project, checkout]),
        ([a, b]) => a.shared === b.shared && a.prefix === b.prefix,
      );
      if (!same) return ProjectCheckout.Unrelated();
      const branch = yield* output(realFolder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      return ProjectCheckout.OtherCheckout({ path: realFolder, branch: Option.getOrNull(branch) });
    }).pipe(
      // A folder that is not there, or cannot be read, is no checkout to run in.
      Effect.catchTag("PlatformError", () => Effect.succeed(ProjectCheckout.Unrelated())),
    );

  /**
   * A folder that holds nothing but these worktrees, or is gone. One that also holds other folders
   * (worktrees made among unrelated checkouts) cannot say a gone folder in it was one of them.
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

  /** A registered root that is a main checkout, with what identifies it and its worktrees. */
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
       * that holds a repository itself (worktrees made beside the checkout) names nothing.
       */
      const byWorktreeParent = (cwd: string) =>
        Effect.map(repositories, (all) => {
          const holdsCheckout = (parent: string) =>
            all.some(
              (repository) =>
                repository.real === parent || Option.isSome(below(parent, repository.real)),
            );
          const places = all.flatMap((repository) =>
            repository.worktreeParents
              .filter((parent) => !holdsCheckout(parent))
              .flatMap((parent) =>
                Option.match(below(parent, cwd), {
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
       * Where the conversation in `cwd` belongs: its place in the main checkout when `cwd` is a
       * worktree, `cwd` itself when it is any other folder that exists, and for a folder that is
       * gone the repository its git record or its worktree folder names. Otherwise `cwd` as it is.
       */
      const resolve = (cwd: string, evidence: RepositoryEvidence | null) => {
        const asRecorded: Placed = { path: cwd, worktree: null };
        // A worktree inside another checkout (a linked git worktree of this app's own repository,
        // holding a test's temp folders) maps to a path the main checkout does not have. When that
        // mapped place neither exists nor lies inside a registered project, placing the folder
        // there would only be refused as missing; the folder stays where it was recorded instead.
        const claimable = (placed: Placed) =>
          fs.exists(placed.path).pipe(
            Effect.map((exists) =>
              exists || roots.some((root) => within(root.root, placed.path))
                ? Option.some(placed)
                : Option.none<Placed>(),
            ),
            Effect.catchTag("PlatformError", () => Effect.succeedNone),
          );
        return Effect.firstSuccessOf([
          answer(
            Effect.flatMap(mainCheckout(cwd), (placed) =>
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

  return { forRoots, projectCheckout };
});

/** Git, asked which repository a folder belongs to. */
export class Checkouts extends Context.Service<Checkouts, Effect.Success<typeof make>>()(
  "memory-agent/imports/checkouts",
) {
  static readonly layer = Layer.effect(Checkouts, make).pipe(
    Layer.provide(
      NodeChildProcessSpawner.layer.pipe(
        Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      ),
    ),
  );
}

/** Where one pass places recorded working directories. */
export type Placement = Effect.Success<ReturnType<Checkouts["Service"]["forRoots"]>>;
