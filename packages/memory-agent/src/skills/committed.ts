import { Effect, HashSet, Iterable, Option } from "effect";
import { listGitNames } from "../files/git-names.ts";
import { path } from "../runtime/synchronous-path.ts";

/** More skill folders than any project keeps; past it the listing stops counting as an answer. */
const folderLimit = 10_000;

/**
 * The skill folders under `<root>/.agents/skills` that the commit checked out in `root` has. A
 * Goal task's worktree starts from a commit, so a folder only the user's copy has (saved there
 * and never committed) is not one a Goal task can run. None when git cannot answer (git missing, not a
 * repository, no commit yet): then every folder there counts, as nothing else can see the folder.
 */
export const committedSkillFolders = Effect.fn("Skills.committedFolders")(function* (root: string) {
  const listed = yield* listGitNames({
    cwd: root,
    args: ["ls-tree", "-z", "--name-only", "HEAD", "--", ".agents/skills/"],
    limit: folderLimit,
  });
  return listed.pipe(
    Option.filter(({ exitCode }) => Option.contains(exitCode, 0)),
    Option.map(({ names }) =>
      HashSet.fromIterable(Iterable.map(names, (name) => path.basename(name))),
    ),
  );
});
