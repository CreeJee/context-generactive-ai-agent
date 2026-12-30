import { Effect, Exit, FileSystem, Layer, Option, Path, Scope } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  goalTask,
  executingBoard,
  executingSession,
  git,
  boardFixture,
  boardTestLayer,
  goalTaskQueueOwner,
  scriptedAgent,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { BoardEdit } from "../../src/goals/board-edit-rules.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { GoalTaskWorktreeCleanup } from "../../src/goal-board/worktree-cleanup.ts";
import { GoalTaskWorktrees } from "../../src/goal-board/worktree.ts";

type Owner = Layer.Success<ReturnType<typeof goalTaskQueueOwner>>;

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

/** An owner without Goal orchestration: nothing runs a Goal task unless a test offers one. */
const openOwner = (fixture: BoardFixture, scope: Scope.Scope) =>
  Effect.map(
    Layer.buildWithScope(
      goalTaskQueueOwner({ fixture, agent: scriptedAgent(() => Effect.never) }),
      scope,
    ),
    (context) =>
      <A, E>(effect: Effect.Effect<A, E, Owner>) =>
        Effect.provideContext(effect, context),
  );

const closePlan = Effect.fn("closePlan")(function* (sessionId: string) {
  const goalStates = yield* GoalStates;
  const planVersion = (yield* goalStates.get(sessionId)).plan?.version ?? 0;
  yield* goalStates.editBoard(
    sessionId,
    BoardEdit.cases.ClosePlan.make({ planVersion }),
    BoardAuthor.cases.User.make({}),
  );
});

const goalTaskOf =
  (fixture: BoardFixture, board: { readonly goalInstanceId: string }) => (goalTaskId: string) => ({
    projectRoot: fixture.project,
    goalInstanceId: board.goalInstanceId,
    goalTaskId,
  });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "cleans up a Goal that ended, keeping each Goal task's work on its branch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, yield* Effect.scope);
        yield* run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const worktrees = yield* GoalTaskWorktrees;
            const attempts = yield* GoalTaskAttempts;
            const worktreeCleanup = yield* GoalTaskWorktreeCleanup;
            const board = yield* executingBoard(fixture, [goalTask("a"), goalTask("b")]);
            const ref = goalTaskOf(fixture, board);
            // a waits for a person with work nobody committed; b's attempt still holds its worktree.
            const a = yield* Effect.scoped(worktrees.lease(ref("a")));
            yield* fs.writeFileString(path.join(a.toolRoot, "draft.txt"), "draft\n");
            const attempt = yield* Scope.make();
            yield* worktrees.lease(ref("b")).pipe(Effect.provideService(Scope.Scope, attempt));

            yield* closePlan(board.sessionId);
            yield* attempts.stopGoal(board.goalInstanceId);
            yield* worktreeCleanup.cleanupEndedGoal(
              Option.getOrThrow(yield* attempts.goal(board.goalInstanceId)),
            );
            expect(yield* worktrees.goalFolder(board.goalInstanceId)).toEqual({
              goalTaskIds: ["b"],
              goalWorktree: false,
            });
            expect(
              yield* git(
                fixture.project,
                "show",
                `ctx/goal-task/${board.goalInstanceId}/a:draft.txt`,
              ),
            ).toBe("draft");

            // The attempt ends: its delivery cleans up b, and the Goal's folder goes with it.
            yield* Scope.close(attempt, Exit.void);
            yield* worktreeCleanup.cleanupDeliveredGoalTask(board.goalInstanceId, "b");
            expect(yield* fs.exists(path.join(fixture.worktrees, board.goalInstanceId))).toBe(
              false,
            );
            expect(
              yield* git(
                fixture.project,
                "branch",
                "--list",
                `ctx/goal-task/${board.goalInstanceId}/b`,
              ),
            ).not.toBe("");
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "cleans up by reporting what nothing uses again, and deletes only when told to",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, yield* Effect.scope);
        yield* run(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const worktrees = yield* GoalTaskWorktrees;
            const attempts = yield* GoalTaskAttempts;
            const worktreeCleanup = yield* GoalTaskWorktreeCleanup;
            // A Goal whose Plan closed while its owner was down.
            const ended = yield* executingBoard(fixture, [goalTask("a")]);
            yield* Effect.scoped(worktrees.lease(goalTaskOf(fixture, ended)("a")));
            yield* closePlan(ended.sessionId);
            yield* attempts.stopGoal(ended.goalInstanceId);
            // A running board: b is still on its Plan, `gone` was taken off it, and someone deleted
            // `lost`'s folder by hand.
            const running = yield* executingSession(ended.projectId, [goalTask("b")]);
            yield* worktrees.prepareGoal({
              projectRoot: fixture.project,
              goalInstanceId: running.goalInstanceId,
            });
            yield* attempts.registerGoal({
              ...running,
              projectRoot: fixture.project,
              mode: "worktree",
              goalVersion: 1,
            });
            const ref = goalTaskOf(fixture, running);
            yield* Effect.scoped(worktrees.lease(ref("b")));
            yield* Effect.scoped(worktrees.lease(ref("gone")));
            const lost = yield* Effect.scoped(worktrees.lease(ref("lost")));
            yield* fs.remove(lost.toolRoot, { recursive: true });
            // Another install shares the worktrees base.
            yield* fs.makeDirectory(path.join(fixture.worktrees, "other-goal", "goalTask"), {
              recursive: true,
            });

            const listed = git(fixture.project, "worktree", "list", "--porcelain");
            const before = yield* listed;
            expect(yield* worktreeCleanup.cleanupLeftovers("report")).toEqual({
              found: 7,
              orphaned: 4,
              cleaned: 0,
              skipped: 4,
            });
            expect(yield* listed).toBe(before);
            expect((yield* worktrees.goalFolder(ended.goalInstanceId)).goalTaskIds).toEqual(["a"]);

            expect(yield* worktreeCleanup.cleanupLeftovers("delete")).toEqual({
              found: 7,
              orphaned: 4,
              cleaned: 4,
              skipped: 4,
            });
            expect(yield* fs.exists(path.join(fixture.worktrees, ended.goalInstanceId))).toBe(
              false,
            );
            expect(
              yield* git(
                fixture.project,
                "branch",
                "--list",
                `ctx/goal-task/${ended.goalInstanceId}/a`,
              ),
            ).not.toBe("");
            const after = yield* listed;
            expect(after).not.toContain(ended.goalInstanceId);
            expect(after).not.toContain(`${running.goalInstanceId}/gone`);
            expect(after).not.toContain(`${running.goalInstanceId}/lost`);
            expect((yield* worktrees.goalFolder(running.goalInstanceId)).goalTaskIds).toEqual([
              "b",
            ]);
            expect((yield* worktrees.goalFolder("other-goal")).goalTaskIds).toEqual(["goalTask"]);
          }),
        );
      }),
    gitTimeout,
  );
});
