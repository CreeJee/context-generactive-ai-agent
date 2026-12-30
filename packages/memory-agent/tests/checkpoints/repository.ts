import { Effect, FileSystem, Path } from "effect";
import { git } from "../../src/testing/goal-board.ts";

/** A git repository in a temporary folder, with no commit yet. */
export const emptyRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  // Git spells the top of a repository by its real path.
  const repository = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  yield* git(repository, "init", "--quiet", "--initial-branch=main");
  yield* git(repository, "config", "user.name", "Checkpoint Test");
  yield* git(repository, "config", "user.email", "checkpoint@test.invalid");
  yield* git(repository, "config", "commit.gpgsign", "false");
  return repository;
});

/** A repository whose one commit holds `a.txt`, `staged.txt` and a `.gitignore` for `*.log`. */
export const committedRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repository = yield* emptyRepository;
  yield* fs.writeFileString(path.join(repository, "a.txt"), "one\n");
  yield* fs.writeFileString(path.join(repository, "staged.txt"), "one\n");
  yield* fs.writeFileString(path.join(repository, ".gitignore"), "*.log\n");
  yield* git(repository, "add", ".");
  yield* git(repository, "commit", "--quiet", "-m", "start");
  return repository;
});
