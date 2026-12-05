import { NodeServices } from "@effect/platform-node";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { expect } from "vite-plus/test";
import { WorkCheckpoints } from "../../src/checkpoints/work-checkpoints.ts";
import { git } from "../../src/testing/kanban.ts";
import { committedRepository, emptyRepository } from "./repository.ts";

/** What of the user's a point must leave as it was. */
const userState = (repository: string) =>
  Effect.all([
    git(repository, "status", "--porcelain"),
    git(repository, "rev-parse", "HEAD"),
    git(repository, "stash", "list"),
    git(repository, "diff", "--cached", "--name-only"),
    git(repository, "for-each-ref", "refs/heads"),
  ]);

const checkpointRefs = (repository: string) =>
  Effect.map(git(repository, "for-each-ref", "--format=%(refname)", "refs/context-agent"), (text) =>
    text.split("\n").filter((line) => line.length > 0),
  );

layer(WorkCheckpoints.layer.pipe(Layer.provideMerge(NodeServices.layer)))((it) => {
  it.effect(
    "holds changed and new files, without the ignored ones, and leaves the user's git",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkpoints = yield* WorkCheckpoints;
        const repository = yield* committedRepository;
        yield* fs.writeFileString(path.join(repository, "a.txt"), "changed\n");
        yield* fs.writeFileString(path.join(repository, "new.txt"), "new\n");
        yield* fs.writeFileString(path.join(repository, "ignored.log"), "noise\n");
        // A change the user staged stays staged, and is in the point as the file is on disk.
        yield* fs.writeFileString(path.join(repository, "staged.txt"), "staged\n");
        yield* git(repository, "add", "staged.txt");
        yield* fs.writeFileString(path.join(repository, "staged.txt"), "staged, then edited\n");
        const before = yield* userState(repository);

        const taken = yield* Effect.flatMap(
          checkpoints.take({ root: repository, sessionId: "session-1", key: "run-1" }),
          Effect.fromOption,
        );

        expect(yield* userState(repository)).toEqual(before);
        expect(yield* checkpointRefs(repository)).toEqual([
          "refs/context-agent/checkpoints/session-1/run-1",
        ]);
        expect(taken.head).toBe(before[1]);
        expect(yield* git(repository, "show", `${taken.commit}:a.txt`)).toBe("changed");
        expect(yield* git(repository, "show", `${taken.commit}:new.txt`)).toBe("new");
        expect(yield* git(repository, "show", `${taken.commit}:staged.txt`)).toBe(
          "staged, then edited",
        );
        expect(yield* git(repository, "ls-tree", "-r", "--name-only", taken.commit)).not.toContain(
          "ignored.log",
        );
        expect(yield* checkpoints.list({ root: repository, sessionId: "session-1" })).toMatchObject(
          [{ key: "run-1", commit: taken.commit, head: taken.head }],
        );
      }),
  );

  it.effect("takes a point before the first commit, as a commit without a parent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* emptyRepository;
      yield* fs.writeFileString(path.join(repository, "first.txt"), "first\n");
      const taken = yield* Effect.flatMap(
        (yield* WorkCheckpoints).take({ root: repository, sessionId: "s", key: "k" }),
        Effect.fromOption,
      );
      expect(taken.head).toBeNull();
      expect(yield* git(repository, "show", `${taken.commit}:first.txt`)).toBe("first");
      expect(yield* git(repository, "rev-list", "--count", taken.commit)).toBe("1");
      // Nothing was staged in the user's index.
      expect(yield* git(repository, "status", "--porcelain")).toBe("?? first.txt");
    }),
  );

  it.effect("takes nothing outside a repository or for an id that cannot name a ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const checkpoints = yield* WorkCheckpoints;
      const folder = yield* fs.makeTempDirectoryScoped();
      expect(yield* checkpoints.take({ root: folder, sessionId: "s", key: "k" })).toEqual(
        Option.none(),
      );
      const repository = yield* committedRepository;
      expect(yield* checkpoints.take({ root: repository, sessionId: "a/b", key: "k" })).toEqual(
        Option.none(),
      );
      expect(yield* checkpointRefs(repository)).toEqual([]);
    }),
  );

  it.effect(
    "keeps a conversation's newest 50 points",
    () =>
      Effect.gen(function* () {
        const checkpoints = yield* WorkCheckpoints;
        const repository = yield* committedRepository;
        const keys = Array.from({ length: 51 }, (_, index) => `k${String(index).padStart(2, "0")}`);
        yield* Effect.forEach(
          keys,
          (key) => checkpoints.take({ root: repository, sessionId: "s", key }),
          { discard: true },
        );
        const listed = yield* checkpoints.list({ root: repository, sessionId: "s" });
        expect(listed.map(({ key }) => key)).toEqual(keys.slice(1).toReversed());
      }),
    { timeout: 60_000 },
  );
});
