import { layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { expect } from "vite-plus/test";
import { WorkspaceCheckpoints } from "../../src/checkpoints/work-checkpoints.ts";
import type { ToolScope } from "../../src/files/paths.ts";
import type { RunHook, RunScope } from "../../src/runs/run.ts";
import { nodePlatformLayer } from "../../src/runtime/node-platform.ts";
import { git } from "../../src/testing/goal-board.ts";
import { committedRepository, emptyRepository } from "./repository.ts";

/** What of the user's a point must leave as it was. */
const userState = (repository: string) =>
  Effect.all(
    [
      git(repository, "status", "--porcelain"),
      git(repository, "rev-parse", "HEAD"),
      git(repository, "stash", "list"),
      git(repository, "diff", "--cached", "--name-only"),
      git(repository, "for-each-ref", "refs/heads"),
    ],
    { concurrency: 1 },
  );

const checkpointRefs = (repository: string) =>
  Effect.map(git(repository, "for-each-ref", "--format=%(refname)", "refs/context-agent"), (text) =>
    text.split("\n").filter((line) => line.length > 0),
  );

layer(WorkspaceCheckpoints.layer.pipe(Layer.provideMerge(nodePlatformLayer)))((it) => {
  it.effect(
    "holds changed and new files, without the ignored ones, and leaves the user's git",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkpoints = yield* WorkspaceCheckpoints;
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
        (yield* WorkspaceCheckpoints).take({ root: repository, sessionId: "s", key: "k" }),
        Effect.fromOption,
      );
      expect(taken.head).toBeNull();
      expect(yield* git(repository, "show", `${taken.commit}:first.txt`)).toBe("first");
      expect(yield* git(repository, "rev-list", "--count", taken.commit)).toBe("1");
      // Nothing was staged in the user's index.
      expect(yield* git(repository, "status", "--porcelain")).toBe("?? first.txt");
    }),
  );

  it.effect("a run in a copy of the project takes a point unless the board started it", () =>
    Effect.gen(function* () {
      const checkpoints = yield* WorkspaceCheckpoints;
      const repository = yield* committedRepository;
      const scope = (runId: string): RunScope => ({
        threadId: "s",
        runId,
        emit: () => Effect.void,
        inBackground: () => Effect.void,
      });
      const admitted = (toolScope: ToolScope, runId: string) =>
        Effect.gen(function* () {
          const hook: RunHook = yield* checkpoints.hookFor({
            project: { root: repository, toolScope },
            sessionId: "s",
          });
          const call = { id: "c", name: "write_file", params: {} };
          yield* (
            hook.admit?.(scope(runId), { call, written: "{}", requiresApproval: false }) ??
            Effect.void
          );
        });
      const copy = { deniedRoots: [], userRoot: "/elsewhere" };
      yield* admitted({ ...copy, boardRun: true }, "goalTask");
      expect(yield* checkpointRefs(repository)).toEqual([]);
      yield* admitted(copy, "thread");
      expect(yield* checkpointRefs(repository)).toEqual([
        "refs/context-agent/checkpoints/s/thread",
      ]);
    }),
  );

  it.effect("takes nothing outside a repository or for an id that cannot name a ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const checkpoints = yield* WorkspaceCheckpoints;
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
        const checkpoints = yield* WorkspaceCheckpoints;
        const repository = yield* committedRepository;
        const keys = Array.from({ length: 51 }, (_, index) => `k${String(index).padStart(2, "0")}`);
        yield* Effect.forEach(
          keys,
          (key) => checkpoints.take({ root: repository, sessionId: "s", key }),
          { discard: true, concurrency: 1 },
        );
        const listed = yield* checkpoints.list({ root: repository, sessionId: "s" });
        expect(listed.map(({ key }) => key)).toEqual(keys.slice(1).toReversed());
      }),
    { timeout: 60_000 },
  );

  it.effect("puts the folder back as a point has it, and back again with the undo point", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkpoints = yield* WorkspaceCheckpoints;
      const repository = yield* committedRepository;
      const file = (name: string) => path.join(repository, name);
      const slot = { root: repository, sessionId: "s", running: Effect.succeed(false) };
      yield* checkpoints.take({ ...slot, key: "before" });
      const untouched = (yield* fs.stat(file(".gitignore"))).mtime;
      const user = yield* userState(repository);

      yield* fs.writeFileString(file("a.txt"), "changed\n");
      yield* fs.remove(file("staged.txt"));
      yield* fs.writeFileString(file("new.txt"), "new\n");
      yield* fs.writeFileString(file("ignored.log"), "noise\n");
      const restored = yield* checkpoints.restore({ ...slot, key: "before" });

      expect(restored).toMatchObject({
        restored: 2,
        removed: 1,
        headThen: user[1],
        headNow: user[1],
      });
      expect(yield* fs.readFileString(file("a.txt"))).toBe("one\n");
      expect(yield* fs.readFileString(file("staged.txt"))).toBe("one\n");
      expect(yield* fs.exists(file("new.txt"))).toBe(false);
      // A file git ignores is in no point, so it stays.
      expect(yield* fs.readFileString(file("ignored.log"))).toBe("noise\n");
      expect((yield* fs.stat(file(".gitignore"))).mtime).toEqual(untouched);
      expect(yield* userState(repository)).toEqual(user);

      yield* checkpoints.restore({ ...slot, key: restored.undoKey });
      expect(yield* fs.readFileString(file("a.txt"))).toBe("changed\n");
      expect(yield* fs.exists(file("staged.txt"))).toBe(false);
      expect(yield* fs.readFileString(file("new.txt"))).toBe("new\n");
    }),
  );

  it.effect("keeps a file the point's rules ignore when the rule was dropped since", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkpoints = yield* WorkspaceCheckpoints;
      const repository = yield* committedRepository;
      const file = (name: string) => path.join(repository, name);
      const slot = { root: repository, sessionId: "s", running: Effect.succeed(false) };
      yield* fs.writeFileString(file("secret.log"), "kept\n");
      yield* checkpoints.take({ ...slot, key: "before" });

      // Without its rule the ignored file looks like one made since the point.
      yield* fs.writeFileString(file(".gitignore"), "");
      yield* fs.makeDirectory(file("nested"));
      yield* fs.writeFileString(file("nested/.gitignore"), "!*.log\n");
      yield* fs.writeFileString(file("nested/also.log"), "kept\n");
      yield* fs.writeFileString(file("new.txt"), "new\n");
      const restored = yield* checkpoints.restore({ ...slot, key: "before" });

      expect(restored).toMatchObject({ restored: 1, removed: 2 });
      expect(yield* fs.readFileString(file(".gitignore"))).toBe("*.log\n");
      expect(yield* fs.readFileString(file("secret.log"))).toBe("kept\n");
      expect(yield* fs.readFileString(file("nested/also.log"))).toBe("kept\n");
      expect(yield* fs.exists(file("nested/.gitignore"))).toBe(false);
      expect(yield* fs.exists(file("new.txt"))).toBe(false);
    }),
  );

  it.effect("refuses to put the folder back while the conversation's run is going", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkpoints = yield* WorkspaceCheckpoints;
      const repository = yield* committedRepository;
      const slot = { root: repository, sessionId: "s", key: "before" };
      yield* checkpoints.take(slot);
      yield* fs.writeFileString(path.join(repository, "a.txt"), "changed\n");
      const refusal = yield* Effect.flip(
        checkpoints.restore({ ...slot, running: Effect.succeed(true) }),
      );
      expect(refusal.reason).toBe("run_in_progress");
      expect(yield* fs.readFileString(path.join(repository, "a.txt"))).toBe("changed\n");
      expect(yield* checkpoints.list(slot)).toHaveLength(1);
    }),
  );
});
