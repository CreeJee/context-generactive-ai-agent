import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Config, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect, vi } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { StorageRoot } from "../../src/config/storage-root.ts";
import { resolveRootPath } from "../../src/files/path-policy.ts";
import {
  canonicalPathEffect,
  resolveScopedOutsidePath,
  resolveProjectPath,
} from "../../src/files/paths.ts";
import { BoardTemplate, boardTestLayer } from "../../src/testing/goal-board.ts";
import {
  CardIntegration,
  CardIntegrationConflict,
  cardToolProject,
  CardWorktreeFailedReason,
  CardWorktrees,
  DependencySeed,
  GoalRetarget,
  goalsInRepositoryOf,
  GoalSync,
  TargetAdvance,
  WorktreeDisposition,
  WorktreeCleanup,
} from "../../src/goal-board/worktree.ts";
import {
  gitCardWorktreesLayer,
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

/** A user repository with one commit on `main`, plus a worktree base and storage root beside it. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* canonicalPathEffect(yield* fs.makeTempDirectoryScoped());
  const project = path.join(home, "project");
  yield* fs.copy((yield* BoardTemplate).project, project);
  const worktreesLayer = gitCardWorktreesLayer(path.join(home, "worktrees")).pipe(
    Layer.provide(
      Layer.mergeAll(
        StorageRoot.layer(path.join(home, ".context-generactive-agent")),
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
const integrationName = CardIntegration.$match({
  Integrated: () => "Integrated" as const,
  AlreadyIntegrated: () => "AlreadyIntegrated" as const,
  NoChanges: () => "NoChanges" as const,
});

const run = <A, E>(
  program: (
    setup: Effect.Success<typeof fixture>,
  ) => Effect.Effect<A, E, CardWorktrees | NodeServices.NodeServices>,
) =>
  Effect.gen(function* () {
    const setup = yield* fixture;
    return yield* provideLayer(setup.worktreesLayer)(program(setup));
  });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it("keeps an app's card worktrees beside its own storage root", () => {
    expect(worktreesBesideStorage("/Users/me/.context-generactive-agent")).toBe(
      "/Users/me/.context-generactive-agent-worktrees",
    );
    // An app given its own storage never works in the default app's worktrees.
    expect(worktreesBesideStorage("/tmp/run/storage/")).toBe("/tmp/run/storage-worktrees");
  });

  it.effect("asks for sequential execution when the project is not a git repository", () =>
    run(({ fs, path, home }) =>
      Effect.gen(function* () {
        const plain = path.join(home, "plain");
        yield* fs.makeDirectory(plain);
        const worktrees = yield* CardWorktrees;
        const failure = yield* Effect.flip(
          worktrees.prepareGoal({ projectRoot: plain, goalInstanceId: "g1" }),
        );
        expect(failure.reason).toEqual(
          CardWorktreeFailedReason.cases.SequentialRequired.make({ cause: "not_git_repository" }),
        );
      }),
    ),
  );

  it.effect(
    "makes Goal and card branches without touching the user's checkout, and keeps or removes worktrees by result",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          // The user is mid-edit on main; none of this may change.
          yield* fs.writeFileString(path.join(project, "a.txt"), "user edit\n");
          yield* fs.writeFileString(path.join(project, "untracked.txt"), "mine\n");
          const userStatus = yield* git(project, "status", "--porcelain");
          const userHead = yield* git(project, "rev-parse", "HEAD");

          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          expect(yield* git(project, "rev-parse", "ctx/goal/g1")).toBe(userHead);
          const card = { projectRoot: project, goalInstanceId: "g1", cardId: "c1" };
          const cancelled = { ...card, cardId: "c2" };

          const leased = yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(card);
              expect(worktree.toolRoot).toBe(path.join(home, "worktrees", "g1", "c1"));
              expect(yield* git(worktree.toolRoot, "branch", "--show-current")).toBe(
                "ctx/card/g1/c1",
              );
              expect(yield* fs.readFileString(path.join(worktree.toolRoot, "a.txt"))).toBe("one\n");
              expect((yield* Effect.flip(worktrees.lease(card))).reason).toEqual(
                CardWorktreeFailedReason.cases.InUse.make({}),
              );
              expect(
                (yield* Effect.flip(worktrees.cleanup(card, WorktreeDisposition.Done()))).reason,
              ).toEqual(CardWorktreeFailedReason.cases.InUse.make({}));
              yield* fs.writeFileString(path.join(worktree.toolRoot, "progress.txt"), "half\n");
              return worktree;
            }),
          );

          // Blocked keeps the worktree; the next attempt continues in it with the earlier files.
          expect(yield* worktrees.cleanup(card, WorktreeDisposition.Blocked())).toEqual(
            WorktreeCleanup.Retained(),
          );
          const again = yield* Effect.scoped(worktrees.lease(card));
          expect(again.toolRoot).toBe(leased.toolRoot);
          expect(yield* fs.readFileString(path.join(again.toolRoot, "progress.txt"))).toBe(
            "half\n",
          );
          // A finished card's uncommitted changes stay on its branch; a clean one's branch goes.
          expect(yield* worktrees.cleanup(card, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: true }),
          );
          expect(yield* fs.exists(leased.toolRoot)).toBe(false);
          expect(yield* git(project, "show", "ctx/card/g1/c1:progress.txt")).toBe("half");
          const clean = { ...card, cardId: "c3" };
          yield* Effect.scoped(worktrees.lease(clean));
          expect(yield* worktrees.cleanup(clean, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: false }),
          );
          expect(yield* git(project, "branch", "--list", "ctx/card/g1/c3")).toBe("");

          // Cancelled work stays recoverable on the card branch.
          const other = yield* Effect.scoped(worktrees.lease(cancelled));
          yield* fs.writeFileString(path.join(other.toolRoot, "draft.txt"), "draft\n");
          expect(yield* worktrees.cleanup(cancelled, WorktreeDisposition.Cancelled())).toEqual(
            WorktreeCleanup.Removed({ branchKept: true }),
          );
          expect(yield* fs.exists(other.toolRoot)).toBe(false);
          expect(yield* git(project, "show", "ctx/card/g1/c2:draft.txt")).toBe("draft");
          expect((yield* Effect.flip(worktrees.present(cancelled))).reason).toEqual(
            CardWorktreeFailedReason.cases.WorktreeMissing.make({}),
          );

          expect(yield* git(project, "status", "--porcelain")).toBe(userStatus);
          expect(yield* git(project, "branch", "--show-current")).toBe("main");
          expect(yield* git(project, "rev-parse", "HEAD")).toBe(userHead);
        }),
      ),
  );

  it.effect("restarts a card at the Goal HEAD, keeping its old work under a snapshot ref", () =>
    run(({ fs, path, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* CardWorktrees;
        yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g9" });
        const card = { projectRoot: project, goalInstanceId: "g9", cardId: "c1" };
        const first = yield* Effect.scoped(worktrees.lease(card));
        yield* fs.writeFileString(path.join(first.toolRoot, "half.txt"), "half\n");
        // Another card lands on the Goal meanwhile.
        const prerequisite = { ...card, cardId: "pre" };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const worktree = yield* worktrees.lease(prerequisite);
            yield* fs.writeFileString(path.join(worktree.toolRoot, "pre.txt"), "pre\n");
            yield* worktrees.commitWork(prerequisite, "prerequisite");
          }),
        );
        yield* worktrees.squashIntoGoal(prerequisite, "prerequisite");
        const goalHead = yield* git(project, "rev-parse", "ctx/goal/g9");

        yield* worktrees.cleanup(card, WorktreeDisposition.Restarted({ generation: 1 }));
        const again = yield* Effect.scoped(worktrees.lease(card));
        expect(yield* git(again.toolRoot, "rev-parse", "HEAD")).toBe(goalHead);
        expect(yield* fs.exists(path.join(again.toolRoot, "pre.txt"))).toBe(true);
        expect(yield* fs.exists(path.join(again.toolRoot, "half.txt"))).toBe(false);
        expect(yield* git(project, "show", "refs/goal-board/snapshots/g9/c1/g1:half.txt")).toBe(
          "half",
        );
      }),
    ),
  );

  it.effect(
    "squashes cards into the Goal one at a time, merging an advanced Goal first and stopping on conflicts",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g2" });
          const card = (cardId: string) => ({ projectRoot: project, goalInstanceId: "g2", cardId });
          const edit = (cardId: string, file: string, text: string) =>
            Effect.scoped(
              Effect.gen(function* () {
                const worktree = yield* worktrees.lease(card(cardId));
                yield* fs.writeFileString(path.join(worktree.toolRoot, file), text);
                yield* worktrees.commitWork(card(cardId), `${cardId} work`);
              }),
            );
          yield* edit("a", "a.txt", "from a\n");
          yield* edit("b", "b.txt", "from b\n");
          yield* edit("c", "a.txt", "from c\n");

          // Both started from the same Goal HEAD; the owner lets one in and makes the other sync first.
          const results = yield* Effect.forEach(
            ["a", "b"],
            (id) =>
              worktrees.squashIntoGoal(card(id), `Card ${id}`).pipe(
                Effect.map((integration) => ({ id, integration: integrationName(integration) })),
                Effect.catchTag("CardWorktreeFailed", (failure) =>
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
          expect(GoalSync.$is("Merged")(yield* worktrees.syncWithGoal(card(behind)))).toBe(true);
          expect(
            CardIntegration.$is("Integrated")(
              yield* worktrees.squashIntoGoal(card(behind), `Card ${behind}`),
            ),
          ).toBe(true);
          expect(
            CardIntegration.$is("AlreadyIntegrated")(
              yield* worktrees.squashIntoGoal(card("a"), "Card a"),
            ),
          ).toBe(true);

          // One squash commit per card, each with its own parent, ending in both cards' files.
          const history = yield* git(
            project,
            "log",
            "--format=%s|%(trailers:key=Ctx-Card,valueonly)",
            "main..ctx/goal/g2",
          );
          expect(
            history
              .split("\n")
              .filter((line) => line.length > 0)
              .toSorted(),
          ).toEqual(["Card a|g2/a", "Card b|g2/b"]);
          expect(yield* git(project, "show", "ctx/goal/g2:a.txt")).toBe("from a");
          expect(yield* git(project, "show", "ctx/goal/g2:b.txt")).toBe("from b");

          // A conflict stays in the card's worktree as an unfinished merge for the card to resolve.
          const conflict = yield* Effect.flip(worktrees.syncWithGoal(card("c")));
          expect(conflict).toBeInstanceOf(CardIntegrationConflict);
          expect(conflict).toMatchObject({ files: ["a.txt"] });
          const cWorktree = yield* worktrees.present(card("c"));
          expect((yield* git(cWorktree.toolRoot, "status", "--porcelain")).split("\n")).toEqual([
            "UU a.txt",
            "A  b.txt",
          ]);
          expect(yield* git(project, "branch", "--show-current")).toBe("main");

          // Nothing is committed while conflict markers remain; the resolved merge is committed as
          // the merge, and the card then joins the Goal.
          const unresolved = yield* Effect.flip(worktrees.commitWork(card("c"), "c resolves"));
          expect(tagOf(unresolved.reason)).toBe("ConflictUnresolved");
          yield* fs.writeFileString(path.join(cWorktree.toolRoot, "a.txt"), "from a and c\n");
          expect(Option.isSome(yield* worktrees.commitWork(card("c"), "c resolves"))).toBe(true);
          expect(
            (yield* git(cWorktree.toolRoot, "rev-list", "--parents", "-n", "1", "HEAD")).split(" "),
          ).toHaveLength(3);
          expect(
            CardIntegration.$is("Integrated")(yield* worktrees.squashIntoGoal(card("c"), "Card c")),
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
          const worktrees = yield* CardWorktrees;
          const goal = { projectRoot: project, goalInstanceId: "g3" };
          const card = { ...goal, cardId: "c1" };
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
          // A card started now has the new branch's work.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(card);
              expect(yield* fs.readFileString(path.join(worktree.toolRoot, "feature.txt"))).toBe(
                "feature\n",
              );
              yield* fs.writeFileString(path.join(worktree.toolRoot, "card.txt"), "card\n");
            }),
          );
          yield* worktrees.commitWork(card, "c1 work");
          yield* worktrees.squashIntoGoal(card, "Card c1");
          const goalHead = yield* git(project, "rev-parse", "ctx/goal/g3");

          // The card branch started from the Goal head this would leave behind.
          expect(yield* worktrees.retargetGoal(goal, "feature", "main")).toEqual(
            GoalRetarget.CardsStarted({ branches: ["ctx/card/g3/c1"] }),
          );
          expect(yield* worktrees.cleanup(card, WorktreeDisposition.Done())).toEqual(
            WorktreeCleanup.Removed({ branchKept: false }),
          );
          // The card's squash commit is in neither user branch.
          expect(yield* worktrees.retargetGoal(goal, "feature", "main")).toEqual(
            GoalRetarget.GoalHasWork(),
          );
          expect(yield* git(project, "rev-parse", "ctx/goal/g3")).toBe(goalHead);
        }),
      ),
  );

  it.effect(
    "fixes a card's tools to its own worktree and refuses other worktrees, the user tree and storage",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g3" });
          const own = yield* worktrees.lease({
            projectRoot: project,
            goalInstanceId: "g3",
            cardId: "own",
          });
          const other = yield* worktrees.lease({
            projectRoot: project,
            goalInstanceId: "g3",
            cardId: "other",
          });
          const tools = cardToolProject({ id: "p", root: project }, own);
          const storage = path.join(home, ".context-generactive-agent");
          const notes = path.join(home, "notes");
          yield* fs.makeDirectory(notes);

          expect(tools.root).toBe(own.toolRoot);
          expect((yield* resolveProjectPath(tools.root, "a.txt", "file")).absolute).toBe(
            path.join(own.toolRoot, "a.txt"),
          );
          // A path in the user's checkout means the same file in the card's own worktree.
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
    "starts a card on its predecessors' work in verify, and later brings only the card's own edits to their final form",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const card = (cardId: string) => ({ projectRoot: project, goalInstanceId: "g1", cardId });
          const edit = (cardId: string, files: Readonly<Record<string, string>>) =>
            Effect.scoped(
              Effect.gen(function* () {
                const worktree = yield* worktrees.lease(card(cardId));
                yield* Effect.forEach(
                  Object.entries(files),
                  ([file, text]) => fs.writeFileString(path.join(worktree.toolRoot, file), text),
                  { concurrency: 1, discard: true },
                );
                yield* worktrees.commitWork(card(cardId), `${cardId} work`);
              }),
            );
          const join = (cardId: string) =>
            Effect.andThen(
              worktrees.syncWithGoal(card(cardId)),
              worktrees.squashIntoGoal(card(cardId), `Card ${cardId}`),
            );
          yield* edit("a", { "a.txt": "first a\n" });
          yield* edit("b", { "b.txt": "first b\n" });
          yield* edit("same-file", { "a.txt": "not a\n" });

          // Work that conflicts, or that is not there, leaves the card where it was.
          const { toolRoot } = yield* Effect.scoped(worktrees.lease(card("c")));
          const started = yield* git(toolRoot, "rev-parse", "HEAD");
          expect(yield* worktrees.seedVerifyDependencies(card("c"), ["a", "same-file"])).toEqual(
            DependencySeed.Conflicted(),
          );
          expect(yield* worktrees.seedVerifyDependencies(card("c"), ["a", "gone"])).toEqual(
            DependencySeed.Missing(),
          );
          expect(yield* git(toolRoot, "rev-parse", "HEAD")).toBe(started);
          expect(yield* git(toolRoot, "status", "--porcelain")).toBe("");

          expect(yield* worktrees.seedVerifyDependencies(card("c"), ["a", "b"])).toEqual(
            DependencySeed.Seeded(),
          );
          expect(yield* git(toolRoot, "show", "HEAD:a.txt")).toBe("first a");
          expect(yield* git(toolRoot, "show", "HEAD:b.txt")).toBe("first b");
          expect(yield* worktrees.hasOwnWork(card("c"))).toBe(false);
          yield* edit("c", { "c.txt": "from c\n" });
          expect(yield* worktrees.hasOwnWork(card("c"))).toBe(true);

          // The predecessors were sent back, and joined the Goal with other work than c started on.
          yield* edit("a", { "a.txt": "final a\n" });
          yield* edit("b", { "b.txt": "final b\n" });
          yield* join("a");
          yield* join("b");
          expect(CardIntegration.$is("Integrated")(yield* join("c"))).toBe(true);
          expect(yield* git(project, "show", "ctx/goal/g1:a.txt")).toBe("final a");
          expect(yield* git(project, "show", "ctx/goal/g1:b.txt")).toBe("final b");
          expect(yield* git(project, "show", "ctx/goal/g1:c.txt")).toBe("from c");
          expect(yield* git(project, "show", "--format=%s", "--name-only", "ctx/goal/g1")).toBe(
            "Card c\n\nc.txt",
          );
        }),
      ),
  );

  it.effect(
    "keeps an early card's committed work when its own edits conflict with the final form of its predecessor's",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const card = (cardId: string) => ({ projectRoot: project, goalInstanceId: "g1", cardId });
          const edit = (cardId: string, text: string) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { toolRoot } = yield* worktrees.lease(card(cardId));
                yield* fs.writeFileString(path.join(toolRoot, "a.txt"), text);
                yield* worktrees.commitWork(card(cardId), `${cardId} work`);
              }),
            );
          yield* edit("a", "first a\n");
          const { toolRoot } = yield* Effect.scoped(worktrees.lease(card("c")));
          yield* worktrees.seedVerifyDependencies(card("c"), ["a"]);
          yield* edit("c", "from c\n");
          yield* edit("a", "final a\n");
          yield* worktrees.squashIntoGoal(card("a"), "Card a");

          // Taking the Goal in before an attempt never leaves a merge behind.
          expect(yield* worktrees.catchUpWithGoal(card("c"))).toEqual(GoalSync.UpToDate());
          expect(yield* git(toolRoot, "status", "--porcelain")).toBe("");

          const conflict = yield* Effect.flip(worktrees.syncWithGoal(card("c")));
          expect(conflict).toBeInstanceOf(CardIntegrationConflict);
          expect(conflict).toMatchObject({ files: ["a.txt"] });
          expect(yield* git(toolRoot, "show", "HEAD:a.txt")).toBe("from c");
          yield* fs.writeFileString(path.join(toolRoot, "a.txt"), "final a, and c\n");
          yield* worktrees.commitWork(card("c"), "c resolves");
          expect(yield* worktrees.syncWithGoal(card("c"))).toEqual(GoalSync.UpToDate());
          expect(
            CardIntegration.$is("Integrated")(yield* worktrees.squashIntoGoal(card("c"), "Card c")),
          ).toBe(true);
          expect(yield* git(project, "show", "ctx/goal/g1:a.txt")).toBe("final a, and c");
        }),
      ),
  );

  it.effect("does not take a Goal branch that moved on for the card's own work", () =>
    run(({ fs, path, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* CardWorktrees;
        yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
        const card = (cardId: string) => ({ projectRoot: project, goalInstanceId: "g1", cardId });
        const waiting = yield* Effect.scoped(worktrees.lease(card("c")));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { toolRoot } = yield* worktrees.lease(card("a"));
            yield* fs.writeFileString(path.join(toolRoot, "a.txt"), "from a\n");
            yield* worktrees.commitWork(card("a"), "a work");
          }),
        );
        yield* worktrees.squashIntoGoal(card("a"), "Card a");
        expect(yield* worktrees.hasOwnWork(card("c"))).toBe(false);
        expect(GoalSync.$is("Merged")(yield* worktrees.catchUpWithGoal(card("c")))).toBe(true);
        expect(yield* worktrees.hasOwnWork(card("c"))).toBe(false);
        yield* fs.writeFileString(path.join(waiting.toolRoot, "new.txt"), "not committed yet\n");
        expect(yield* worktrees.hasOwnWork(card("c"))).toBe(true);
      }),
    ),
  );

  it.effect(
    "installs the Goal checkout's dependencies again after an install that failed, and only then",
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
            const worktrees = yield* CardWorktrees;
            const goal = { projectRoot: project, goalInstanceId: "g1" };
            yield* worktrees.prepareGoal(goal);
            const head = yield* git(project, "rev-parse", "HEAD");
            const installsAfterCheck = Effect.andThen(
              Effect.scoped(worktrees.goalCheckout(goal, head)),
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
    "installs a new card worktree's dependencies from its lockfile, preferring the local cache, and leases it even when that fails",
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const { fs, path, project } = setup;
        // It records how it was called, and fails for card c2.
        yield* standInPnpm(
          setup,
          'mkdir -p node_modules && echo "$*" > node_modules/.installed\ncase "$PWD" in */c2) exit 1;; esac',
        );
        yield* provideLayer(setup.worktreesLayer)(
          Effect.gen(function* () {
            const worktrees = yield* CardWorktrees;
            yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
            const installed = yield* Effect.scoped(
              Effect.flatMap(
                worktrees.lease({ projectRoot: project, goalInstanceId: "g1", cardId: "c1" }),
                (worktree) =>
                  fs.readFileString(path.join(worktree.toolRoot, "node_modules", ".installed")),
              ),
            );
            expect(installed.trim()).toBe(
              "install --prefer-offline --frozen-lockfile --ignore-scripts",
            );
            const failed = yield* Effect.scoped(
              worktrees.lease({ projectRoot: project, goalInstanceId: "g1", cardId: "c2" }),
            );
            expect(yield* git(failed.toolRoot, "status", "--porcelain")).toBe("");
          }),
        );
      }),
  );

  it.effect(
    "copies the ignored files .worktreeinclude names into a new card worktree, never credentials",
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
          const worktrees = yield* CardWorktrees;
          yield* worktrees.prepareGoal({ projectRoot: project, goalInstanceId: "g1" });
          const built = path.join(project, "build", "nested", "out.js");
          // 2020-01-01T00:00:00Z in Unix seconds.
          yield* fs.utimes(built, 1_577_836_800, 1_577_836_800);
          const [present, copy] = yield* Effect.scoped(
            Effect.flatMap(
              worktrees.lease({ projectRoot: project, goalInstanceId: "g1", cardId: "c1" }),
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
          // The copy is the checkout's file, with its modification time kept.
          expect(copy[0]).toBe("built\n");
          expect(Option.map(copy[1].mtime, (time) => time.toISOString())).toEqual(
            Option.some("2020-01-01T00:00:00.000Z"),
          );
        }),
      ),
  );

  it.effect("lets one check of a Goal hold the Goal checkout at a time", () =>
    run(({ fs, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* CardWorktrees;
        const goal = { projectRoot: project, goalInstanceId: "g1" };
        yield* worktrees.prepareGoal(goal);
        const head = yield* git(project, "rev-parse", "ctx/goal/g1");
        const held = yield* Deferred.make<string>();
        const done = yield* Deferred.make<void>();
        const first = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              const checkout = yield* worktrees.goalCheckout(goal, head);
              yield* Deferred.succeed(held, checkout.toolRoot);
              yield* Deferred.await(done);
              return yield* fs.exists(checkout.toolRoot);
            }),
          ),
        );
        const folder = yield* Deferred.await(held);
        // Without the hold, the second check would remove the first one's folder to make its own.
        const second = yield* worktrees.goalCheckout(goal, head).pipe(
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
    "starts a Goal from a linked worktree's HEAD and moves that worktree's branch, not the main checkout's",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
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

          const card = { ...goal, cardId: "c1" };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const worktree = yield* worktrees.lease(card);
              // The card's copy is the thread's branch, not main.
              expect(yield* fs.exists(path.join(worktree.toolRoot, "thread.txt"))).toBe(true);
              yield* fs.writeFileString(path.join(worktree.toolRoot, "card.txt"), "card\n");
              yield* worktrees.commitWork(card, "card work");
            }),
          );
          expect(integrationName(yield* worktrees.squashIntoGoal(card, "Card c1"))).toBe(
            "Integrated",
          );
          const head = yield* worktrees.goalHead(goal);
          expect(
            TargetAdvance.$is("Advanced")(yield* worktrees.advanceTarget(goal, "thread", head)),
          ).toBe(true);
          // The thread's checkout moved with its branch; the main checkout and its branch did not.
          expect(yield* git(thread, "rev-parse", "HEAD")).toBe(head);
          expect(yield* fs.readFileString(path.join(thread, "card.txt"))).toBe("card\n");
          expect(yield* git(project, "rev-parse", "HEAD")).toBe(mainHead);
          expect(yield* fs.exists(path.join(project, "card.txt"))).toBe(false);
        }),
      ),
  );

  it.effect(
    "keeps a card of a Goal started in a linked worktree out of every checkout of the repository",
    () =>
      run(({ fs, path, home, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
          const thread = path.join(home, "thread");
          const elsewhere = path.join(home, "elsewhere");
          yield* git(project, "worktree", "add", "--quiet", "-b", "thread", thread);
          yield* git(project, "worktree", "add", "--quiet", "-b", "elsewhere", elsewhere);
          const goal = { projectRoot: thread, goalInstanceId: "g1" };
          yield* worktrees.prepareGoal(goal);
          const own = yield* worktrees.lease({ ...goal, cardId: "own" });
          const other = yield* worktrees.lease({ ...goal, cardId: "other" });
          const tools = cardToolProject({ id: "p", root: thread }, own);
          const storage = path.join(home, ".context-generactive-agent");
          const notes = path.join(home, "notes");
          yield* fs.makeDirectory(notes);
          // A path in the thread's folder means the same file in the card's own worktree.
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
          // The Goal-level checkout is scoped the same way.
          const checkout = yield* worktrees.goalCheckout(goal, yield* worktrees.goalHead(goal));
          expect(checkout.deniedRoots).toEqual(
            expect.arrayContaining([thread, project, elsewhere]),
          );
          expect(checkout.deniedRoots).not.toContain(checkout.toolRoot);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("names a repository the same from its main checkout and from a linked worktree", () =>
    run(({ fs, path, home, project }) =>
      Effect.gen(function* () {
        const worktrees = yield* CardWorktrees;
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
    "reuses the Goal checkout across checks while cleaning untracked files and keeping node_modules",
    () =>
      run(({ fs, path, project }) =>
        Effect.gen(function* () {
          const worktrees = yield* CardWorktrees;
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
              const checkout = yield* worktrees.goalCheckout(goal, head1);
              expect(yield* fs.exists(path.join(checkout.toolRoot, "next.txt"))).toBe(false);
              yield* fs.makeDirectory(path.join(checkout.toolRoot, "node_modules"), {
                recursive: true,
              });
              const cached = path.join(checkout.toolRoot, "node_modules", "cached");
              yield* fs.writeFileString(cached, "keep\n");
              yield* fs.writeFileString(path.join(checkout.toolRoot, "litter.tmp"), "drop\n");
              return cached;
            }),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const checkout = yield* worktrees.goalCheckout(goal, head2);
              expect(yield* fs.readFileString(path.join(checkout.toolRoot, "next.txt"))).toBe(
                "v2\n",
              );
              expect(yield* fs.exists(path.join(checkout.toolRoot, "litter.tmp"))).toBe(false);
              expect(yield* fs.exists(cachedPath)).toBe(true);
              expect(yield* fs.readFileString(cachedPath)).toBe("keep\n");
            }),
          );

          expect(yield* worktrees.removeGoalFolder(goal)).toBe(true);
          expect((yield* worktrees.goalFolder(goal.goalInstanceId)).goalCheckout).toBe(false);
        }),
      ),
  );
});
