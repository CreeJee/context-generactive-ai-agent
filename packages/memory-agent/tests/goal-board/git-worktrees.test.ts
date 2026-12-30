import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Config, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect, vi } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { StorageFolder } from "../../src/settings/storage-folder.ts";
import { resolveRootPath } from "../../src/files/path-policy.ts";
import {
  canonicalPathEffect,
  resolveScopedOutsidePath,
  resolveProjectPath,
} from "../../src/files/paths.ts";
import { BoardTemplate, boardTestLayer } from "../../src/testing/goal-board.ts";
import {
  GoalTaskIntegration,
  GoalTaskIntegrationConflict,
  goalTaskToolProject,
  GoalTaskWorktreeFailedReason,
  GoalTaskWorktrees,
  DependencySeed,
  GoalRetarget,
  goalsInRepositoryOf,
  GoalSync,
  TargetAdvance,
  WorktreeDisposition,
  WorktreeCleanup,
} from "../../src/goal-board/worktree.ts";
import {
  gitGoalTaskWorktreesLayer,
  worktreesBesideStorage,
} from "../../src/goal-board/git-worktrees.ts";
import { tagOf } from "../../src/runtime/failure-tag.ts";

/** Builds a layer in the test's scope and provides what it made. */
const provideLayer =
  <ROut, E2, RIn>(layer: Layer.Layer<ROut, E2, RIn>) =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Layer.build(layer), (context) => Effect.provideContext(program, context));

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  ).pipe(Effect.map((text) => text.trim()));

/** A user repository with one commit on `main`, plus a worktree base and storage folder beside it. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* canonicalPathEffect(yield* fs.makeTempDirectoryScoped());
  const project = path.join(home, "project");
  yield* fs.copy((yield* BoardTemplate).project, project);
  const worktreesLayer = gitGoalTaskWorktreesLayer(path.join(home, "worktrees")).pipe(
    Layer.provide(
      Layer.mergeAll(
        StorageFolder.layer(path.join(home, ".context-generactive-agent")),
        NodeCrypto.layer,
      ),
    ),
  );
  return { fs, path, home, project, worktreesLayer };
});

/** Puts a pnpm that runs `script` first on PATH, and gives the project a lockfile it installs. */
const standInPnpm = Effect.fnUntraced(function* (
  { fs, path, home, project }: Effect.Success<typeof fixture>,
  script: string,
) {
  const bin = path.join(home, "bin");
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(path.join(bin, "pnpm"), `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(path.join(bin, "pnpm"), 0o755);
  const searched = yield* Config.String("PATH").pipe(Config.withDefault(""));
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.stubEnv("PATH", `${bin}:${searched}`)),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );
  yield* fs.writeFileString(path.join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  yield* fs.writeFileString(path.join(project, ".gitignore"), "node_modules\n");
  yield* git(project, "add", "pnpm-lock.yaml", ".gitignore");
  yield* git(project, "commit", "-qm", "lockfile");
});

/** The integration's tag, beside the failure reason's tag, in one list. */
const integrationName = GoalTaskIntegration.$match({
  Integrated: () => "Integrated" as const,
  AlreadyIntegrated: () => "AlreadyIntegrated" as const,
  NoChanges: () => "NoChanges" as const,
});

const run = <A, E>(
  program: (
    setup: Effect.Success<typeof fixture>,
  ) => Effect.Effect<A, E, GoalTaskWorktrees | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const setup = yield* fixture;
    return yield* provideLayer(setup.worktreesLayer)(program(setup));
  });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it("keeps an engine's Goal task worktrees beside its own storage folder", () => {
    expect(worktreesBesideStorage("/Users/me/.context-generactive-agent")).toBe(
      "/Users/me/.context-generactive-agent-worktrees",
    );
    // An engine given its own storage never works in the default engine's worktrees.
    expect(worktreesBesideStorage("/tmp/run/storage/")).toBe("/tmp/run/storage-worktrees");
  });

  it.effect("asks for sequential execution when the project is not a git repository", () =>
    run(({ fs, path, home }) =>
      Effect.gen(function* () {
        const plain = path.join(home, "plain");
        yield* fs.makeDirectory(plain);
        const worktrees = yield* GoalTaskWorktrees;
        const failure = yield* Effect.flip(
          worktrees.prepareGoal({ projectRoot: plain, goalInstanceId: "g1" }),
        );
        expect(failure.reason).toEqual(
          GoalTaskWorktreeFailedReason.cases.SequentialRequired.make({
            cause: "not_git_repository",
          }),
        );
      }),
    ),
  );

  it.effect(
    "makes Goal and Goal task branches without touching the user's worktree, and keeps or removes worktrees by result",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          // The user is mid-edit on main; none of this may change.
          yield* fs.writeFileString(path.join(project, "a.txt"), "user edit\n");
          yield* fs.writeFileString(path.join(project, "untracked.txt"), "mine\n");
          const userStatus = yield* git(project, "status", "--porcelain");
          const userHead = yield* git(project, "rev-parse", "HEAD");

          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          expect(yield* git(project, "rev-parse", "ctx/goal/g1")).toBe(userHead);
          const goalTask = { projectRoot: project, goalInstanceId: "g1", goalTaskId: "c1" };
          const cancelled = { ...goalTask, goalTaskId: "c2" };

          const leased = yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(goalTask);
              expect(worktree.toolRoot).toBe(path.join(home, "worktrees", "g1", "c1"));
              expect(yield* git(worktree.toolRoot, "branch", "--show-current")).toBe(
                "ctx/goal-task/g1/c1",
              );
              expect(yield* fs.readFileString(path.join(worktree.toolRoot, "a.txt"))).toBe("one\n");
              expect((yield* Effect.flip(worktrees.lease(goalTask))).reason).toEqual(
                GoalTaskWorktreeFailedReason.cases.InUse.make({}),
              );
              expect(
                (yield* Effect.flip(worktrees.cleanup(goalTask, WorktreeDisposition.Done())))
                  .reason,
              ).toEqual(GoalTaskWorktreeFailedReason.cases.InUse.make({}));
              yield* fs.writeFileString(path.join(worktree.toolRoot, "progress.txt"), "half\n");
              return worktree;
            }),
          );

          // Blocked keeps the worktree; the next attempt continues in it with the earlier files.
          expect(yield* worktrees.cleanup(goalTask, WorktreeDisposition.Blocked())).toEqual(
            WorktreeCleanup.Retained(),
          );
          const again = yield* Effect.scoped(worktrees.lease(goalTask));
          expect(again.toolRoot).toBe(leased.toolRoot);
          expect(yield* fs.readFileString(path.join(again.toolRoot, "progress.txt"))).toBe(
            "half\n",
          );
          // A finished Goal task's uncommitted changes stay on its branch; a clean one's branch goes.
          expect(yield* worktrees.cleanup(goalTask, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: true }),
          );
          expect(yield* fs.exists(leased.toolRoot)).toBe(false);
          expect(yield* git(project, "show", "ctx/goal-task/g1/c1:progress.txt")).toBe("half");
          const clean = { ...goalTask, goalTaskId: "c3" };
          yield* Effect.scoped(worktrees.lease(clean));
          expect(yield* worktrees.cleanup(clean, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: false }),
          );
          expect(yield* git(project, "branch", "--list", "ctx/goal-task/g1/c3")).toBe("");

          // Cancelled work stays recoverable on the Goal task branch.
          const other = yield* Effect.scoped(worktrees.lease(cancelled));
          yield* fs.writeFileString(path.join(other.toolRoot, "draft.txt"), "draft\n");
          expect(yield* worktrees.cleanup(cancelled, WorktreeDisposition.Cancelled())).toEqual(
            WorktreeCleanup.Removed({ branchKept: true }),
          );
          expect(yield* fs.exists(other.toolRoot)).toBe(false);
          expect(yield* git(project, "show", "ctx/goal-task/g1/c2:draft.txt")).toBe("draft");
          expect((yield* Effect.flip(worktrees.present(cancelled))).reason).toEqual(
            GoalTaskWorktreeFailedReason.cases.WorktreeMissing.make({}),
          );

          expect(yield* git(project, "status", "--porcelain")).toBe(userStatus);
          expect(yield* git(project, "branch", "--show-current")).toBe("main");
          expect(yield* git(project, "rev-parse", "HEAD")).toBe(userHead);
        }),
      ),
  );

  it.effect(
    "restarts a Goal task at the Goal HEAD, keeping its old work under a snapshot ref",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g9" });
          const goalTask = { projectRoot: project, goalInstanceId: "g9", goalTaskId: "c1" };
          const first = yield* Effect.scoped(worktrees.lease(goalTask));
          yield* fs.writeFileString(path.join(first.toolRoot, "half.txt"), "half\n");
          // Another Goal task lands on the Goal meanwhile.
          const prerequisite = { ...goalTask, goalTaskId: "pre" };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(prerequisite);
              yield* fs.writeFileString(path.join(worktree.toolRoot, "pre.txt"), "pre\n");
              yield* worktrees.commitWork(prerequisite, "prerequisite");
            }),
          );
          yield* worktrees.squashIntoGoal(prerequisite, "prerequisite");
          const goalHead = yield* git(project, "rev-parse", "ctx/goal/g9");

          yield* worktrees.cleanup(goalTask, WorktreeDisposition.Restarted({ generation: 1 }));
          const again = yield* Effect.scoped(worktrees.lease(goalTask));
          expect(yield* git(again.toolRoot, "rev-parse", "HEAD")).toBe(goalHead);
          expect(yield* fs.exists(path.join(again.toolRoot, "pre.txt"))).toBe(true);
          expect(yield* fs.exists(path.join(again.toolRoot, "half.txt"))).toBe(false);
          expect(yield* git(project, "show", "refs/goal-board/snapshots/g9/c1/g1:half.txt")).toBe(
            "half",
          );
        }),
      ),
  );

  it.effect("goes on with a Goal whose branches and commits release 0.11.4 named", () =>
    run(({ path, home, project }) =>
      Effect.gen(function* () {
        const folder = path.join(home, "worktrees", "g4", "c1");
        yield* git(project, "worktree", "add", "--quiet", "-b", "ctx/card/g4/c1", folder);
        yield* git(folder, "commit", "--quiet", "--allow-empty", "-m", "c1\n\nCtx-Card: g4/c1");
        yield* git(project, "branch", "ctx/goal/g4", "ctx/card/g4/c1");

        const worktrees = yield* GoalTaskWorktrees;
        const goalTask = { projectRoot: project, goalInstanceId: "g4", goalTaskId: "c1" };
        yield* worktrees.prepareGoal(goalTask);
        yield* Effect.scoped(worktrees.lease(goalTask));
        expect(yield* git(folder, "branch", "--show-current")).toBe("ctx/goal-task/g4/c1");
        expect(yield* git(project, "branch", "--list", "ctx/card/*")).toBe("");
        expect(integrationName(yield* worktrees.squashIntoGoal(goalTask, "c1"))).toBe(
          "AlreadyIntegrated",
        );
      }),
    ),
  );

  it.effect(
    "squashes Goal tasks into the Goal one at a time, merging an advanced Goal first and stopping on conflicts",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g2" });
          const goalTask = (goalTaskId: string) => ({
            projectRoot: project,
            goalInstanceId: "g2",
            goalTaskId,
          });
          const edit = (goalTaskId: string, file: string, text: string) =>
            Effect.scoped(
              Effect.gen(function* () {
                const worktree = yield* worktrees.lease(goalTask(goalTaskId));
                yield* fs.writeFileString(path.join(worktree.toolRoot, file), text);
                yield* worktrees.commitWork(goalTask(goalTaskId), `${goalTaskId} work`);
              }),
            );
          yield* edit("a", "a.txt", "from a\n");
          yield* edit("b", "b.txt", "from b\n");
          yield* edit("c", "a.txt", "from c\n");

          // Both started from the same Goal HEAD; the owner lets one in and makes the other sync first.
          const results = yield* Effect.forEach(
            ["a", "b"],
            (id) =>
              worktrees.squashIntoGoal(goalTask(id), `Goal task ${id}`).pipe(
                Effect.map((integration) => ({ id, integration: integrationName(integration) })),
                Effect.catchTag("GoalTaskWorktreeFailed", (failure) =>
                  Effect.succeed({ id, integration: tagOf(failure.reason) }),
                ),
              ),
            { concurrency: "unbounded" },
          );
          expect(results.map(({ integration }) => integration).toSorted()).toEqual([
            "GoalAdvanced",
            "Integrated",
          ]);
          const behind =
            results.find(({ integration }) => integration === "GoalAdvanced")?.id ?? "";
          expect(GoalSync.$is("Merged")(yield* worktrees.syncWithGoal(goalTask(behind)))).toBe(
            true,
          );
          expect(
            GoalTaskIntegration.$is("Integrated")(
              yield* worktrees.squashIntoGoal(goalTask(behind), `Goal task ${behind}`),
            ),
          ).toBe(true);
          expect(
            GoalTaskIntegration.$is("AlreadyIntegrated")(
              yield* worktrees.squashIntoGoal(goalTask("a"), "Goal task a"),
            ),
          ).toBe(true);

          // One squash commit per Goal task, each with its own parent, ending in both Goal tasks' files.
          const history = yield* git(
            project,
            "log",
            "--format=%s|%(trailers:key=Ctx-Goal-Task,valueonly)",
            "main..ctx/goal/g2",
          );
          expect(
            history
              .split("\n")
              .filter((line) => line.length > 0)
              .toSorted(),
          ).toEqual(["Goal task a|g2/a", "Goal task b|g2/b"]);
          expect(yield* git(project, "show", "ctx/goal/g2:a.txt")).toBe("from a");
          expect(yield* git(project, "show", "ctx/goal/g2:b.txt")).toBe("from b");

          // A conflict stays in the Goal task's worktree as an unfinished merge for the Goal task to resolve.
          const conflict = yield* Effect.flip(worktrees.syncWithGoal(goalTask("c")));
          expect(conflict).toBeInstanceOf(GoalTaskIntegrationConflict);
          expect(conflict).toMatchObject({ files: ["a.txt"] });
          const cWorktree = yield* worktrees.present(goalTask("c"));
          expect((yield* git(cWorktree.toolRoot, "status", "--porcelain")).split("\n")).toEqual([
            "UU a.txt",
            "A  b.txt",
          ]);
          expect(yield* git(project, "branch", "--show-current")).toBe("main");

          // Nothing is committed while conflict markers remain; the resolved merge is committed as
          // the merge, and the Goal task then joins the Goal.
          const unresolved = yield* Effect.flip(worktrees.commitWork(goalTask("c"), "c resolves"));
          expect(tagOf(unresolved.reason)).toBe("ConflictUnresolved");
          yield* fs.writeFileString(path.join(cWorktree.toolRoot, "a.txt"), "from a and c\n");
          expect(Option.isSome(yield* worktrees.commitWork(goalTask("c"), "c resolves"))).toBe(
            true,
          );
          expect(
            (yield* git(cWorktree.toolRoot, "rev-list", "--parents", "-n", "1", "HEAD")).split(" "),
          ).toHaveLength(3);
          expect(
            GoalTaskIntegration.$is("Integrated")(
              yield* worktrees.squashIntoGoal(goalTask("c"), "Goal task c"),
            ),
          ).toBe(true);
          expect(yield* git(project, "show", "ctx/goal/g2:a.txt")).toBe("from a and c");
        }),
      ),
  );

  it.effect(
    "moves an untouched Goal branch onto another user branch, and refuses once that would carry or drop work",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          const goal = { projectRoot: project, goalInstanceId: "g3" };
          const goalTask = { ...goal, goalTaskId: "c1" };
          yield* worktrees.prepareGoal(goal);
          // After the board started, the user moved to another branch with work of its own.
          yield* git(project, "switch", "--quiet", "-c", "feature");
          yield* fs.writeFileString(path.join(project, "feature.txt"), "feature\n");
          yield* git(project, "add", "feature.txt");
          yield* git(project, "commit", "--quiet", "-m", "feature work");
          const featureHead = yield* git(project, "rev-parse", "HEAD");

          expect(yield* worktrees.retargetGoal(goal, "main", "feature")).toEqual(
            GoalRetarget.Moved({ head: featureHead }),
          );
          expect(yield* git(project, "rev-parse", "ctx/goal/g3")).toBe(featureHead);
          // A Goal task started now has the new branch's work.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(goalTask);
              expect(yield* fs.readFileString(path.join(worktree.toolRoot, "feature.txt"))).toBe(
                "feature\n",
              );
              yield* fs.writeFileString(path.join(worktree.toolRoot, "goalTask.txt"), "goalTask\n");
            }),
          );
          yield* worktrees.commitWork(goalTask, "c1 work");
          yield* worktrees.squashIntoGoal(goalTask, "Goal task c1");
          const goalHead = yield* git(project, "rev-parse", "ctx/goal/g3");

          // The Goal task branch started from the Goal head this would leave behind.
          expect(yield* worktrees.retargetGoal(goal, "feature", "main")).toEqual(
            GoalRetarget.GoalTasksStarted({ branches: ["ctx/goal-task/g3/c1"] }),
          );
          expect(yield* worktrees.cleanup(goalTask, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: false }),
          );
          // The Goal task's squash commit is in neither user branch.
          expect(yield* worktrees.retargetGoal(goal, "feature", "main")).toEqual(
            GoalRetarget.GoalHasWork(),
          );
          expect(yield* git(project, "rev-parse", "ctx/goal/g3")).toBe(goalHead);
        }),
      ),
  );

  it.effect(
    "fixes a Goal task's tools to its own worktree and refuses other worktrees, the user tree and storage",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g3" });
          const own = yield* worktrees.lease({
            projectRoot: project,
            goalInstanceId: "g3",
            goalTaskId: "own",
          });
          const other = yield* worktrees.lease({
            projectRoot: project,
            goalInstanceId: "g3",
            goalTaskId: "other",
          });
          const tools = goalTaskToolProject({ id: "p", root: project }, own);
          const storage = path.join(home, ".context-generactive-agent");
          const notes = path.join(home, "notes");
          yield* fs.makeDirectory(notes);

          expect(tools.root).toBe(own.toolRoot);
          expect((yield* resolveProjectPath(tools.root, "a.txt", "file")).absolute).toBe(
            path.join(own.toolRoot, "a.txt"),
          );
          // A path in the user's worktree means the same file in the Goal task's own worktree.
          expect(
            (yield* resolveRootPath(tools, path.join(project, "a.txt"), "file")).absolute,
          ).toBe(path.join(own.toolRoot, "a.txt"));
          const outside = (target: string, kind: "file" | "directory" | "new-or-file") =>
            resolveScopedOutsidePath(tools.toolScope, tools.root, storage, target, kind).pipe(
              Effect.as("allowed"),
              Effect.catchTag("PathRejected", (rejection) => Effect.succeed(rejection.reason)),
            );
          expect(
            yield* Effect.all(
              [
                outside(path.join(other.toolRoot, "a.txt"), "file"),
                outside(path.join(project, "a.txt"), "file"),
                outside(path.join(home, "worktrees", "g3"), "directory"),
                outside(path.join(storage, "config.json"), "new-or-file"),
                outside(path.join(own.toolRoot, "a.txt"), "file"),
                outside(notes, "directory"),
              ],
              { concurrency: 1 },
            ),
          ).toEqual([
            "outside_tool_root",
            "outside_tool_root",
            "outside_tool_root",
            "credential",
            "inside_project",
            "allowed",
          ]);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "starts a Goal task on its predecessors' work in verify, and later brings only the Goal task's own edits to their final form",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const goalTask = (goalTaskId: string) => ({
            projectRoot: project,
            goalInstanceId: "g1",
            goalTaskId,
          });
          const edit = (goalTaskId: string, files: Readonly<Record<string, string>>) =>
            Effect.scoped(
              Effect.gen(function* () {
                const worktree = yield* worktrees.lease(goalTask(goalTaskId));
                yield* Effect.forEach(
                  Object.entries(files),
                  ([file, text]) => fs.writeFileString(path.join(worktree.toolRoot, file), text),
                  { concurrency: 1, discard: true },
                );
                yield* worktrees.commitWork(goalTask(goalTaskId), `${goalTaskId} work`);
              }),
            );
          const join = (goalTaskId: string) =>
            Effect.andThen(
              worktrees.syncWithGoal(goalTask(goalTaskId)),
              worktrees.squashIntoGoal(goalTask(goalTaskId), `Goal task ${goalTaskId}`),
            );
          yield* edit("a", { "a.txt": "first a\n" });
          yield* edit("b", { "b.txt": "first b\n" });
          yield* edit("same-file", { "a.txt": "not a\n" });

          // Work that conflicts, or that is not there, leaves the Goal task where it was.
          const { toolRoot } = yield* Effect.scoped(worktrees.lease(goalTask("c")));
          const started = yield* git(toolRoot, "rev-parse", "HEAD");
          expect(
            yield* worktrees.seedVerifyDependencies(goalTask("c"), ["a", "same-file"]),
          ).toEqual(DependencySeed.Conflicted());
          expect(yield* worktrees.seedVerifyDependencies(goalTask("c"), ["a", "gone"])).toEqual(
            DependencySeed.Missing(),
          );
          expect(yield* git(toolRoot, "rev-parse", "HEAD")).toBe(started);
          expect(yield* git(toolRoot, "status", "--porcelain")).toBe("");

          expect(yield* worktrees.seedVerifyDependencies(goalTask("c"), ["a", "b"])).toEqual(
            DependencySeed.Seeded(),
          );
          expect(yield* git(toolRoot, "show", "HEAD:a.txt")).toBe("first a");
          expect(yield* git(toolRoot, "show", "HEAD:b.txt")).toBe("first b");
          expect(yield* worktrees.hasOwnWork(goalTask("c"))).toBe(false);
          yield* edit("c", { "c.txt": "from c\n" });
          expect(yield* worktrees.hasOwnWork(goalTask("c"))).toBe(true);

          // The predecessors were sent back, and joined the Goal with other work than c started on.
          yield* edit("a", { "a.txt": "final a\n" });
          yield* edit("b", { "b.txt": "final b\n" });
          yield* join("a");
          yield* join("b");
          expect(GoalTaskIntegration.$is("Integrated")(yield* join("c"))).toBe(true);
          expect(yield* git(project, "show", "ctx/goal/g1:a.txt")).toBe("final a");
          expect(yield* git(project, "show", "ctx/goal/g1:b.txt")).toBe("final b");
          expect(yield* git(project, "show", "ctx/goal/g1:c.txt")).toBe("from c");
          expect(yield* git(project, "show", "--format=%s", "--name-only", "ctx/goal/g1")).toBe(
            "Goal task c\n\nc.txt",
          );
        }),
      ),
  );

  it.effect(
    "keeps an early Goal task's committed work when its own edits conflict with the final form of its predecessor's",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const goalTask = (goalTaskId: string) => ({
            projectRoot: project,
            goalInstanceId: "g1",
            goalTaskId,
          });
          const edit = (goalTaskId: string, text: string) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { toolRoot } = yield* worktrees.lease(goalTask(goalTaskId));
                yield* fs.writeFileString(path.join(toolRoot, "a.txt"), text);
                yield* worktrees.commitWork(goalTask(goalTaskId), `${goalTaskId} work`);
              }),
            );
          yield* edit("a", "first a\n");
          const { toolRoot } = yield* Effect.scoped(worktrees.lease(goalTask("c")));
          yield* worktrees.seedVerifyDependencies(goalTask("c"), ["a"]);
          yield* edit("c", "from c\n");
          yield* edit("a", "final a\n");
          yield* worktrees.squashIntoGoal(goalTask("a"), "Goal task a");

          // Taking the Goal in before an attempt never leaves a merge behind.
          expect(yield* worktrees.catchUpWithGoal(goalTask("c"))).toEqual(GoalSync.UpToDate());
          expect(yield* git(toolRoot, "status", "--porcelain")).toBe("");

          const conflict = yield* Effect.flip(worktrees.syncWithGoal(goalTask("c")));
          expect(conflict).toBeInstanceOf(GoalTaskIntegrationConflict);
          expect(conflict).toMatchObject({ files: ["a.txt"] });
          expect(yield* git(toolRoot, "show", "HEAD:a.txt")).toBe("from c");
          yield* fs.writeFileString(path.join(toolRoot, "a.txt"), "final a, and c\n");
          yield* worktrees.commitWork(goalTask("c"), "c resolves");
          expect(yield* worktrees.syncWithGoal(goalTask("c"))).toEqual(GoalSync.UpToDate());
          expect(
            GoalTaskIntegration.$is("Integrated")(
              yield* worktrees.squashIntoGoal(goalTask("c"), "Goal task c"),
            ),
          ).toBe(true);
          expect(yield* git(project, "show", "ctx/goal/g1:a.txt")).toBe("final a, and c");
        }),
      ),
  );

  it.effect("does not take a Goal branch that moved on for the Goal task's own work", () =>
    run(({ fs, path, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* GoalTaskWorktrees;
        yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
        const goalTask = (goalTaskId: string) => ({
          projectRoot: project,
          goalInstanceId: "g1",
          goalTaskId,
        });
        const waiting = yield* Effect.scoped(worktrees.lease(goalTask("c")));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { toolRoot } = yield* worktrees.lease(goalTask("a"));
            yield* fs.writeFileString(path.join(toolRoot, "a.txt"), "from a\n");
            yield* worktrees.commitWork(goalTask("a"), "a work");
          }),
        );
        yield* worktrees.squashIntoGoal(goalTask("a"), "Goal task a");
        expect(yield* worktrees.hasOwnWork(goalTask("c"))).toBe(false);
        expect(GoalSync.$is("Merged")(yield* worktrees.catchUpWithGoal(goalTask("c")))).toBe(true);
        expect(yield* worktrees.hasOwnWork(goalTask("c"))).toBe(false);
        yield* fs.writeFileString(path.join(waiting.toolRoot, "new.txt"), "not committed yet\n");
        expect(yield* worktrees.hasOwnWork(goalTask("c"))).toBe(true);
      }),
    ),
  );

  it.effect(
    "installs the Goal worktree's dependencies again after an install that failed, and only then",
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const { fs, path, home, project } = setup;
        const installs = path.join(home, "installs");
        const online = path.join(home, "online");
        // It leaves a node_modules folder behind even when it fails halfway.
        yield* standInPnpm(
          setup,
          `mkdir -p node_modules && echo install >> "${installs}"\ntest -e "${online}"`,
        );
        yield* provideLayer(setup.worktreesLayer)(
          Effect.gen(function* () {
            const worktrees = yield* GoalTaskWorktrees;
            const goal = { projectRoot: project, goalInstanceId: "g1" };
            yield* worktrees.prepareGoal(goal);
            const head = yield* git(project, "rev-parse", "HEAD");
            const installsAfterCheck = Effect.andThen(
              Effect.scoped(worktrees.goalWorktree(goal, head)),
              Effect.map(fs.readFileString(installs), (text) => text.trim().split("\n").length),
            );
            expect(yield* installsAfterCheck).toBe(1);
            yield* fs.writeFileString(online, "");
            expect(yield* installsAfterCheck).toBe(2);
            expect(yield* installsAfterCheck).toBe(2);
          }),
        );
      }),
  );

  it.effect(
    "installs a new Goal task worktree's dependencies from its lockfile, preferring the local cache, and leases it even when that fails",
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const { fs, path, project } = setup;
        // It records how it was called, and fails for Goal task c2.
        yield* standInPnpm(
          setup,
          'mkdir -p node_modules && echo "$*" > node_modules/.installed\ncase "$PWD" in */c2) exit 1;; esac',
        );
        yield* provideLayer(setup.worktreesLayer)(
          Effect.gen(function* () {
            const worktrees = yield* GoalTaskWorktrees;
            yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
            const installed = yield* Effect.scoped(
              Effect.flatMap(
                worktrees.lease({ projectRoot: project, goalInstanceId: "g1", goalTaskId: "c1" }),
                (worktree) =>
                  fs.readFileString(path.join(worktree.toolRoot, "node_modules", ".installed")),
              ),
            );
            expect(installed.trim()).toBe(
              "install --prefer-offline --frozen-lockfile --ignore-scripts",
            );
            const failed = yield* Effect.scoped(
              worktrees.lease({ projectRoot: project, goalInstanceId: "g1", goalTaskId: "c2" }),
            );
            expect(yield* git(failed.toolRoot, "status", "--porcelain")).toBe("");
          }),
        );
      }),
  );

  it.effect(
    "copies the ignored files .worktreeinclude names into a new Goal task worktree, never credentials",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(
            path.join(project, ".gitignore"),
            "build/\n*.node\n.env\nscratch.txt\n",
          );
          yield* git(project, "add", ".gitignore");
          yield* git(project, "commit", "-qm", "ignore build output");
          yield* fs.makeDirectory(path.join(project, "build", "nested"), { recursive: true });
          yield* fs.writeFileString(path.join(project, "build", "nested", "out.js"), "built\n");
          yield* fs.writeFileString(path.join(project, "build", ".env"), "TOKEN=secret\n");
          yield* fs.writeFileString(path.join(project, "addon.node"), "native\n");
          yield* fs.writeFileString(path.join(project, ".env"), "TOKEN=secret\n");
          yield* fs.writeFileString(path.join(project, "scratch.txt"), "ignored, not named\n");
          yield* fs.writeFileString(path.join(project, "notes.txt"), "named, not ignored\n");
          yield* fs.writeFileString(
            path.join(project, ".worktreeinclude"),
            "build/\n*.node\n.env\nnotes.txt\n",
          );
          const worktrees = yield* GoalTaskWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const built = path.join(project, "build", "nested", "out.js");
          // 2020-01-01T00:00:00Z in Unix seconds.
          yield* fs.utimes(built, 1_577_836_800, 1_577_836_800);
          const [present, copy] = yield* Effect.scoped(
            Effect.flatMap(
              worktrees.lease({ projectRoot: project, goalInstanceId: "g1", goalTaskId: "c1" }),
              (worktree) =>
                Effect.all(
                  [
                    Effect.forEach(
                      [
                        "build/nested/out.js",
                        "addon.node",
                        ".env",
                        "build/.env",
                        "scratch.txt",
                        "notes.txt",
                      ],
                      (file) => fs.exists(path.join(worktree.toolRoot, file)),
                      { concurrency: 1 },
                    ),
                    Effect.all(
                      [
                        fs.readFileString(
                          path.join(worktree.toolRoot, "build", "nested", "out.js"),
                        ),
                        fs.stat(path.join(worktree.toolRoot, "build", "nested", "out.js")),
                      ],
                      { concurrency: 1 },
                    ),
                  ],
                  { concurrency: 1 },
                ),
            ),
          );
          expect(present).toEqual([true, true, false, false, false, false]);
          // The copy is the worktree's file, with its modification time kept.
          expect(copy[0]).toBe("built\n");
          expect(Option.map(copy[1].mtime, (time) => time.toISOString())).toEqual(
            Option.some("2020-01-01T00:00:00.000Z"),
          );
        }),
      ),
  );

  it.effect("lets one check of a Goal hold the Goal worktree at a time", () =>
    run(({ fs, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* GoalTaskWorktrees;
        const goal = { projectRoot: project, goalInstanceId: "g1" };
        yield* worktrees.prepareGoal(goal);
        const head = yield* git(project, "rev-parse", "ctx/goal/g1");
        const held = yield* Deferred.make<string>();
        const done = yield* Deferred.make<void>();
        const first = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.goalWorktree(goal, head);
              yield* Deferred.succeed(held, worktree.toolRoot);
              yield* Deferred.await(done);
              return yield* fs.exists(worktree.toolRoot);
            }),
          ),
        );
        const folder = yield* Deferred.await(held);
        // Without the hold, the second check would remove the first one's folder to make its own.
        const second = yield* worktrees.goalWorktree(goal, head).pipe(
          Effect.map((c) => c.toolRoot),
          Effect.scoped,
          Effect.forkChild,
        );
        yield* Effect.sleep("500 millis");
        expect(yield* fs.exists(folder)).toBe(true);
        yield* Deferred.succeed(done, undefined);
        expect(yield* Fiber.join(first)).toBe(true);
        expect(yield* Fiber.join(second)).toBe(folder);
      }),
    ),
  );

  it.effect(
    "starts a Goal from a linked worktree's HEAD and moves that worktree's branch, not the main worktree's",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          // A thread's folder: a linked worktree on its own branch, one commit ahead of main.
          const thread = path.join(home, "thread");
          yield* git(project, "worktree", "add", "--quiet", "-b", "thread", thread);
          yield* fs.writeFileString(path.join(thread, "thread.txt"), "thread\n");
          yield* git(thread, "add", "thread.txt");
          yield* git(thread, "commit", "--quiet", "-m", "thread work");
          const mainHead = yield* git(project, "rev-parse", "HEAD");
          const threadHead = yield* git(thread, "rev-parse", "HEAD");

          const goal = { projectRoot: thread, goalInstanceId: "g1" };
          yield* worktrees.prepareGoal(goal);
          expect(yield* worktrees.goalHead(goal)).toBe(threadHead);
          expect(yield* worktrees.currentBranch(thread)).toEqual(Option.some("thread"));

          const goalTask = { ...goal, goalTaskId: "c1" };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(goalTask);
              // The Goal task's copy is the thread's branch, not main.
              expect(yield* fs.exists(path.join(worktree.toolRoot, "thread.txt"))).toBe(true);
              yield* fs.writeFileString(path.join(worktree.toolRoot, "goalTask.txt"), "goalTask\n");
              yield* worktrees.commitWork(goalTask, "Goal task work");
            }),
          );
          expect(integrationName(yield* worktrees.squashIntoGoal(goalTask, "Goal task c1"))).toBe(
            "Integrated",
          );
          const head = yield* worktrees.goalHead(goal);
          expect(
            TargetAdvance.$is("Advanced")(yield* worktrees.advanceTarget(goal, "thread", head)),
          ).toBe(true);
          // The thread's worktree moved with its branch; the main worktree and its branch did not.
          expect(yield* git(thread, "rev-parse", "HEAD")).toBe(head);
          expect(yield* fs.readFileString(path.join(thread, "goalTask.txt"))).toBe("goalTask\n");
          expect(yield* git(project, "rev-parse", "HEAD")).toBe(mainHead);
          expect(yield* fs.exists(path.join(project, "goalTask.txt"))).toBe(false);
        }),
      ),
  );

  it.effect(
    "keeps a Goal task of a Goal started in a linked worktree out of every worktree of the repository",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          const thread = path.join(home, "thread");
          const elsewhere = path.join(home, "elsewhere");
          yield* git(project, "worktree", "add", "--quiet", "-b", "thread", thread);
          yield* git(project, "worktree", "add", "--quiet", "-b", "elsewhere", elsewhere);
          const goal = { projectRoot: thread, goalInstanceId: "g1" };
          yield* worktrees.prepareGoal(goal);
          const own = yield* worktrees.lease({ ...goal, goalTaskId: "own" });
          const other = yield* worktrees.lease({ ...goal, goalTaskId: "other" });
          const tools = goalTaskToolProject({ id: "p", root: thread }, own);
          const storage = path.join(home, ".context-generactive-agent");
          const notes = path.join(home, "notes");
          yield* fs.makeDirectory(notes);
          // A path in the thread's folder means the same file in the Goal task's own worktree.
          expect((yield* resolveRootPath(tools, path.join(thread, "a.txt"), "file")).absolute).toBe(
            path.join(own.toolRoot, "a.txt"),
          );
          const outside = (target: string) =>
            resolveScopedOutsidePath(
              tools.toolScope,
              tools.root,
              storage,
              target,
              "new-or-file",
            ).pipe(
              Effect.as("allowed"),
              Effect.catchTag("PathRejected", (rejection) => Effect.succeed(rejection.reason)),
            );
          expect(
            yield* Effect.all(
              [
                outside(path.join(project, "a.txt")),
                outside(path.join(project, "new.txt")),
                outside(path.join(elsewhere, "a.txt")),
                outside(path.join(other.toolRoot, "a.txt")),
                outside(path.join(notes, "note.txt")),
              ],
              { concurrency: 1 },
            ),
          ).toEqual([
            "outside_tool_root",
            "outside_tool_root",
            "outside_tool_root",
            "outside_tool_root",
            "allowed",
          ]);
          // The Goal-level worktree is scoped the same way.
          const worktree = yield* worktrees.goalWorktree(goal, yield* worktrees.goalHead(goal));
          expect(worktree.deniedRoots).toEqual(
            expect.arrayContaining([thread, project, elsewhere]),
          );
          expect(worktree.deniedRoots).not.toContain(worktree.toolRoot);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("names a repository the same from its main worktree and from a linked worktree", () =>
    run(({ fs, path, home, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* GoalTaskWorktrees;
        // A second repository: a copy made before the first one gets its worktree.
        const another = path.join(home, "another");
        yield* fs.copy(project, another);
        const thread = path.join(home, "thread");
        yield* git(project, "worktree", "add", "--quiet", "-b", "thread", thread);
        const plain = path.join(home, "plain");
        yield* fs.makeDirectory(plain);

        const key = yield* worktrees.repositoryKey(project);
        expect(key).toBe(path.join(project, ".git"));
        expect(yield* worktrees.repositoryKey(thread)).toBe(key);
        expect(yield* worktrees.repositoryKey(another)).not.toBe(key);
        // Git cannot say: the folder stands for itself.
        expect(yield* worktrees.repositoryKey(plain)).toBe(plain);

        const goals = [
          { id: "main", projectRoot: project },
          { id: "thread", projectRoot: thread },
          { id: "another", projectRoot: another },
          { id: "plain", projectRoot: plain },
        ];
        expect(
          (yield* goalsInRepositoryOf(worktrees, { projectRoot: thread }, goals)).map(
            (goal) => goal.id,
          ),
        ).toEqual(["main", "thread"]);
      }),
    ),
  );

  it.effect(
    "reuses the Goal worktree across checks while cleaning untracked files and keeping node_modules",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* GoalTaskWorktrees;
          const goal = { projectRoot: project, goalInstanceId: "g1" };
          yield* fs.writeFileString(path.join(project, ".gitignore"), "node_modules/\n");
          yield* git(project, "add", ".gitignore");
          yield* git(project, "commit", "--quiet", "-m", "ignore node_modules");
          yield* worktrees.prepareGoal(goal);
          const head1 = yield* git(project, "rev-parse", "HEAD");
          yield* fs.writeFileString(path.join(project, "next.txt"), "v2\n");
          yield* git(project, "add", "next.txt");
          yield* git(project, "commit", "--quiet", "-m", "second commit");
          const head2 = yield* git(project, "rev-parse", "HEAD");

          const cachedPath = yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.goalWorktree(goal, head1);
              expect(yield* fs.exists(path.join(worktree.toolRoot, "next.txt"))).toBe(false);
              yield* fs.makeDirectory(path.join(worktree.toolRoot, "node_modules"), {
                recursive: true,
              });
              const cached = path.join(worktree.toolRoot, "node_modules", "cached");
              yield* fs.writeFileString(cached, "keep\n");
              yield* fs.writeFileString(path.join(worktree.toolRoot, "litter.tmp"), "drop\n");
              return cached;
            }),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.goalWorktree(goal, head2);
              expect(yield* fs.readFileString(path.join(worktree.toolRoot, "next.txt"))).toBe(
                "v2\n",
              );
              expect(yield* fs.exists(path.join(worktree.toolRoot, "litter.tmp"))).toBe(false);
              expect(yield* fs.exists(cachedPath)).toBe(true);
              expect(yield* fs.readFileString(cachedPath)).toBe("keep\n");
            }),
          );

          expect(yield* worktrees.removeGoalFolder(goal)).toBe(true);
          expect((yield* worktrees.goalFolder(goal.goalInstanceId)).goalWorktree).toBe(false);
        }),
      ),
  );
});
