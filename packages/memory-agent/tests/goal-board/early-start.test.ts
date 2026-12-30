import * as Num from "effect/Number";
import { Array as Arr, Config, Deferred, Effect, FileSystem, Path, Ref, Schedule } from "effect";
import { expect, vi } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  attemptResult,
  goalTask,
  executingPlan,
  git,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
  waitForGoalTasks,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import {
  GoalTaskAttemptResult,
  GoalTaskAttempts,
} from "../../src/goal-board/goal-task-attempts.ts";
import { GoalTaskFailure, VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import type { GoalTask } from "../../src/goals/goal-state.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";

/**
 * Early starts: a Goal task starts on the committed work of its dependencies while they are still in
 * verify, and waits in verify itself until they are done.
 */

const finished = GoalTaskAgentResult.Finished({ report: "done" });
const passed = VerificationResult.Passed({ evidence: ["ok"] });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const status = (goalTasks: ReadonlyArray<GoalTask>, id: string) =>
  goalTasks.find((goalTask) => goalTask.id === id)?.status;
const allDone = (goalTasks: ReadonlyArray<GoalTask>) =>
  goalTasks.length > 0 && goalTasks.every((goalTask) => goalTask.status === "done");

/** Reads and writes a Goal task's worktree, as the Goal task's agent would. */
const goalTaskFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    write: (agent: GoalTaskAgentRun, file: string, text: string) =>
      fs.writeFileString(path.join(agent.worktree.toolRoot, file), text).pipe(Effect.orDie),
    holds: (agent: GoalTaskAgentRun, file: string) =>
      fs.exists(path.join(agent.worktree.toolRoot, file)).pipe(Effect.orDie),
  };
});

const goalFile = (fixture: BoardFixture, goalInstanceId: string, file: string) =>
  git(fixture.project, "show", `ctx/goal/${goalInstanceId}:${file}`);

const startBoard = Effect.fn("startBoard")(function* (...plan: Parameters<typeof executingPlan>) {
  const board = yield* executingPlan(...plan);
  yield* (yield* GoalOrchestration).start(board.sessionId);
  return board;
});

/**
 * Gives the project a lockfile and a stand-in pnpm on PATH whose install in `goalTaskId`'s worktree
 * goes on until it is let go. `started` returns once that install runs.
 */
const heldInstall = Effect.fn("heldInstall")(function* (fixture: BoardFixture, goalTaskId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = path.join(fixture.home, "bin");
  const running = path.join(fixture.home, "install-running");
  const released = path.join(fixture.home, "install-released");
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(
    path.join(bin, "pnpm"),
    `#!/bin/sh\ncase "$PWD" in */${goalTaskId}) touch "${running}"; while [ ! -e "${released}" ]; do sleep 0.02; done;; esac\nmkdir -p node_modules\n`,
  );
  yield* fs.chmod(path.join(bin, "pnpm"), 0o755);
  const searched = yield* Config.String("PATH").pipe(Config.withDefault(""));
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.stubEnv("PATH", `${bin}:${searched}`)),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );
  yield* fs.writeFileString(
    path.join(fixture.project, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\n",
  );
  yield* fs.writeFileString(path.join(fixture.project, ".gitignore"), "node_modules\n");
  yield* git(fixture.project, "add", "-A");
  yield* git(fixture.project, "commit", "--quiet", "-m", "lockfile");
  return {
    started: fs
      .exists(running)
      .pipe(
        Effect.repeat({ until: (exists) => exists, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("15 seconds"),
        Effect.orDie,
      ),
    letGo: fs.writeFileString(released, "").pipe(Effect.orDie),
  };
});

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "sends a rejected dependency back to work while the Goal task built on it, whose files overlap, waits in verify",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const { write } = yield* goalTaskFiles;
        const builtOn = yield* Deferred.make<void>();
        const checks = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.as(
              write(agent, `${agent.goalTask.id}.txt`, `attempt ${agent.attemptNo}\n`),
              finished,
            ),
          verify: (input) =>
            Effect.gen(function* () {
              if (input.goalTask.id !== "a") return passed;
              if ((yield* Ref.updateAndGet(checks, Num.increment)) > 1) return passed;
              yield* Deferred.await(builtOn);
              return VerificationResult.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "fix it" }),
              });
            }),
        });
        const board = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(
              fixture,
              [goalTask("a"), { ...goalTask("b"), dependsOn: ["a"] }],
              { a: ["shared/"], b: ["shared/"] },
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "verify",
            );
            yield* Deferred.succeed(builtOn, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* goalFile(fixture, board.goalInstanceId, "a.txt")).toBe("attempt 2");
        expect(yield* goalFile(fixture, board.goalInstanceId, "b.txt")).toBe("attempt 1");
      }),
    gitTimeout,
  );

  it.effect(
    "tries an early start on conflicting dependencies once, then starts the Goal task on their joined work",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const { write, holds } = yield* goalTaskFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              const { id } = agent.goalTask;
              if (id === "d") {
                const x = yield* holds(agent, "x.txt");
                const y = yield* holds(agent, "y.txt");
                yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, x, y }));
              } else {
                // Their first attempts cannot be merged with one another.
                yield* write(agent, "same.txt", agent.attemptNo === 1 ? `${id}\n` : "x and y\n");
              }
              yield* write(agent, `${id}.txt`, `${id}\n`);
              return finished;
            }),
          verify: (input) =>
            input.goalTask.id === "d"
              ? Effect.succeed(passed)
              : Effect.as(Deferred.await(release), passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("x"),
              goalTask("y"),
              { ...goalTask("d"), dependsOn: ["x", "y"] },
            ]);
            const attempts = yield* GoalTaskAttempts;
            const first = { goalInstanceId: board.goalInstanceId, goalTaskId: "d", attemptNo: 1 };
            expect(yield* attemptResult(first)).toEqual(
              GoalTaskAttemptResult.cases.DependenciesUnmet.make({}),
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "d") === "backlog",
            );
            // The board looks every 50 ms: none of those looks starts the Goal task again.
            yield* Effect.sleep("500 millis");
            expect(yield* attempts.nextAttemptNo(board.goalInstanceId, "d")).toBe(2);
            // Nothing the Goal task did failed.
            expect((yield* attempts.progress(board.goalInstanceId, "d")).failureStreak).toBe(0);
            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 2, x: true, y: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "starts a Goal task on its dependency's work when that joins the Goal branch while the Goal task's worktree installs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const install = yield* heldInstall(fixture, "d");
        const { write, holds } = yield* goalTaskFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "d")
                yield* Ref.update(
                  found,
                  Arr.append({ attempt: agent.attemptNo, a: yield* holds(agent, "from-a.txt") }),
                );
              yield* write(agent, `from-${agent.goalTask.id}.txt`, "x\n");
              return finished;
            }),
          verify: (input) =>
            input.goalTask.id === "a"
              ? Effect.as(Deferred.await(release), passed)
              : Effect.succeed(passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("d"), dependsOn: ["a"] },
            ]);
            yield* install.started;
            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            yield* install.letGo;
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 1, a: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "starts a Goal task on its dependency's work in verify after another Goal task joined the Goal branch while the Goal task's worktree installs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const install = yield* heldInstall(fixture, "d");
        const { write, holds } = yield* goalTaskFiles;
        const release = yield* Deferred.make<void>();
        const releaseSibling = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "d") {
                const a = yield* holds(agent, "from-a.txt");
                const s = yield* holds(agent, "from-s.txt");
                yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, a, s }));
              }
              yield* write(agent, `from-${agent.goalTask.id}.txt`, "x\n");
              return finished;
            }),
          verify: (input) =>
            Effect.as(
              input.goalTask.id === "a"
                ? Deferred.await(release)
                : input.goalTask.id === "s"
                  ? Deferred.await(releaseSibling)
                  : Effect.void,
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              goalTask("s"),
              { ...goalTask("d"), dependsOn: ["a"] },
            ]);
            yield* install.started;
            yield* Deferred.succeed(releaseSibling, undefined);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "s") === "done",
            );
            yield* install.letGo;
            const waiting = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "d") === "verify",
            );
            expect(status(waiting, "a")).toBe("verify");
            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([{ attempt: 1, a: true, s: true }]);
      }),
    gitTimeout,
  );

  it.effect(
    "goes on with an early-started Goal task's own work and its dependency's after its agent failed",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const { write, holds } = yield* goalTaskFiles;
        const release = yield* Deferred.make<void>();
        const found = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 6,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") {
                yield* write(agent, "from-a.txt", "x\n");
                return finished;
              }
              const a = yield* holds(agent, "from-a.txt");
              const own = yield* holds(agent, "from-d.txt");
              yield* Ref.update(found, Arr.append({ attempt: agent.attemptNo, a, own }));
              yield* write(agent, "from-d.txt", "x\n");
              return agent.attemptNo === 1
                ? GoalTaskAgentResult.Failed({
                    failure: GoalTaskFailure.cases.Agent.make({ code: "failed" }),
                  })
                : finished;
            }),
          verify: (input) =>
            input.goalTask.id === "a"
              ? Effect.as(Deferred.await(release), passed)
              : Effect.succeed(passed),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("d"), dependsOn: ["a"] },
            ]);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "d") === "verify",
            );
            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(found)).toEqual([
          { attempt: 1, a: true, own: false },
          { attempt: 2, a: true, own: true },
        ]);
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a Goal task's notes for the next attempt when its Goal is paused before the agent ran",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const install = yield* heldInstall(fixture, "a");
        const told = yield* Ref.make<ReadonlyArray<object>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* agent
                .register({ subagentRunId: `run-${agent.attemptNo}`, traceAttemptId: null })
                .pipe(Effect.orDie);
              yield* Ref.update(told, Arr.append({ attempt: agent.attemptNo, notes: agent.notes }));
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const attempts = yield* GoalTaskAttempts;
            const goalStates = yield* GoalStates;
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* attempts.updateProgress(board.goalInstanceId, "a", (current) => ({
              ...current,
              notes: ["use the shared helper"],
            }));
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* install.started;
            yield* goalStates.controlGoal(board.sessionId, "pause");
            yield* install.letGo;
            const first = { goalInstanceId: board.goalInstanceId, goalTaskId: "a", attemptNo: 1 };
            expect(yield* attemptResult(first)).toEqual(
              GoalTaskAttemptResult.cases.Stopped.make({ goalTaskStatus: "in_progress" }),
            );
            yield* goalStates.controlGoal(board.sessionId, "resume");
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            yield* waitForGoalTasks(board.sessionId, allDone);
            expect((yield* attempts.progress(board.goalInstanceId, "a")).notes).toEqual([]);
          }),
        );
        expect(yield* Ref.get(told)).toEqual([{ attempt: 2, notes: ["use the shared helper"] }]);
      }),
    gitTimeout,
  );
});
