import { Array as Arr, Effect, FileSystem, Option, Order } from "effect";
import { path } from "../runtime/synchronous-path.ts";

/**
 * Which registered project a folder an editor or another agent works in belongs to. A git
 * worktree of a project's repository belongs to that project, not to a project of its own
 * (decided 2026-12-02).
 */

/**
 * The repository root a git worktree belongs to, or none when the folder is not the top of a
 * linked worktree: its `.git` file names `<repository>/.git/worktrees/<name>`.
 */
export const worktreeRepositoryRoot = Effect.fn("worktreeRepositoryRoot")(function* (
  folder: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dotGit = yield* fileSystem
    .readFileString(path.join(folder, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  return Option.flatMap(
    Arr.findFirst(dotGit.split("\n"), (line) => line.startsWith("gitdir: ")),
    (line) => {
      const gitdir = line.slice("gitdir: ".length).trim();
      const resolved = path.isAbsolute(gitdir) ? gitdir : path.resolve(folder, gitdir);
      const worktrees = path.dirname(resolved);
      const gitDir = path.dirname(worktrees);
      return gitdir.length > 0 &&
        path.basename(worktrees) === "worktrees" &&
        path.basename(gitDir) === ".git"
        ? Option.some(path.dirname(gitDir))
        : Option.none();
    },
  );
});

/** A registered project, as far as finding a folder's project needs it. */
interface RootedProject {
  readonly root: string;
}

/** The project whose root holds the folder; the deepest one, since projects can nest. */
const deepestContaining = <P extends RootedProject>(projects: ReadonlyArray<P>, folder: string) =>
  Arr.head(
    Arr.sort(
      projects.filter(
        (project) => folder === project.root || folder.startsWith(`${project.root}${path.sep}`),
      ),
      Order.flip(Order.mapInput(Order.Number, (project: P) => project.root.length)),
    ),
  );

/**
 * The project a folder belongs to: the deepest project root that holds it, else, for the top of a
 * git worktree, the project registered at its repository's root, as the ACP bridge finds it. The
 * folder is compared as it is given, so callers pass a real path (the app stores project roots as
 * real paths).
 */
export const projectOfFolder = Effect.fn("projectOfFolder")(function* <P extends RootedProject>(
  projects: ReadonlyArray<P>,
  folder: string,
) {
  const held = deepestContaining(projects, folder);
  if (Option.isSome(held)) return held;
  return Option.flatMap(yield* worktreeRepositoryRoot(folder), (repository) =>
    Arr.findFirst(projects, (project) => project.root === repository),
  );
});

/**
 * The project a conversation an editor opens in `folder` belongs to: the one registered at the
 * folder itself, else, for the top of a git worktree, the one registered at its repository's root.
 * Unlike `projectOfFolder`, a folder inside a project is not that project's: an editor that opens
 * it registers it as a project of its own.
 */
export const projectAtFolder = Effect.fn("projectAtFolder")(function* <P extends RootedProject>(
  projects: ReadonlyArray<P>,
  folder: string,
) {
  const registered = Arr.findFirst(projects, (project) => project.root === folder);
  if (Option.isSome(registered)) return registered;
  return Option.flatMap(yield* worktreeRepositoryRoot(folder), (repository) =>
    Arr.findFirst(projects, (project) => project.root === repository),
  );
});
