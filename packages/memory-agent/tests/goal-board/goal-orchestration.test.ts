import * as Num from "effect/Number";
import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Ref,
  Schedule,
  Scope,
} from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { sqlGet, sqlRun } from "../support/sql.ts";
import { Database } from "../../src/db/database.ts";
import type { JsonValue } from "../../src/json.ts";
import { ChangeEvents } from "../../src/events/changes.ts";
import {
  attemptResult,
  goalTask,
  executingBoard,
  executingPlan,
  git,
  goalInput,
  boardOwner,
  boardFixture,
  boardTestLayer,
  replaceGoal,
  scriptedAgent,
  waitForGoalTasks,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { BoardEdit, BoardEditResult, BoardIntent } from "../../src/goals/board-edit-rules.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import type { GoalTask } from "../../src/goals/goal-state.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { ChangeDecision, GoalChangeVerdict, BoardEdits } from "../../src/goal-board/board-edits.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  GoalTaskVerifier,
  type GoalTaskAgentRun,
  type GoalTaskVerification,
} from "../../src/goal-board/goal-task-agent.ts";
import {
  GoalTaskAttemptResult,
  GoalTaskAttempts,
} from "../../src/goal-board/goal-task-attempts.ts";
import {
  ActiveGoalTaskAgents,
  handleGoalTaskAttempt,
} from "../../src/goal-board/goal-task-queue.ts";
import {
  GoalTaskFailure,
  GoalTaskPendingReason,
  VerdictFailure,
} from "../../src/goal-board/goal-task-failure-reasons.ts";
import { GoalMergeSettingsStore } from "../../src/goal-board/goal-merge-settings.ts";
import { BoardTools } from "../../src/goal-board/tools.ts";
import { GoalExecutionOrder } from "../../src/goal-board/goal-execution-order.ts";
import { Boards } from "../../src/goals/board.ts";
import { ExpectedResultVerdicts } from "../../src/goals/expected-result-verdicts.ts";
import {
  DecisionAnswer,
  DecisionKind,
  DecisionState,
  DeveloperDecisionRefused,
  DeveloperDecisions,
  type DeveloperDecisionRequest,
} from "../../src/goal-board/developer-decision.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { GoalTaskWorktrees } from "../../src/goal-board/worktree.ts";

type Owner = Layer.Success<ReturnType<typeof boardOwner>>;

const plannerRun = BoardAuthor.cases.Run.make({ runId: "test-model" });
const user = BoardAuthor.cases.User.make({});
const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });

/** Opens an owner with Goal orchestration over the fixture; closing the scope stops it. */
const openOwner = (
  fixture: BoardFixture,
  agent: (run: GoalTaskAgentRun) => Effect.Effect<GoalTaskAgentResult>,
  scope: Scope.Scope,
  options: {
    readonly verify?: (input: GoalTaskVerification) => Effect.Effect<void>;
    readonly cores?: number;
  } = {},
) =>
  Effect.map(
    Layer.buildWithScope(
      boardOwner({
        fixture,
        agent: scriptedAgent(agent),
        verifier: Layer.succeed(
          GoalTaskVerifier,
          GoalTaskVerifier.of({
            verify: (input) =>
              Effect.as(
                options.verify?.(input) ?? Effect.void,
                VerificationResult.Passed({ evidence: [`verified ${input.goalTask.id}`] }),
              ),
          }),
        ),
        cores: options.cores ?? 2,
      }),
      scope,
    ),
    (context) =>
      <A, E>(effect: Effect.Effect<A, E, Owner>) =>
        Effect.provideContext(effect, context),
  );

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

/** Writes a file in the Goal task's worktree, as the Goal task's agent would. */
const writer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (agent: GoalTaskAgentRun, file: string, text: string) =>
    fs.writeFileString(path.join(agent.worktree.toolRoot, file), text).pipe(Effect.orDie);
});

const status = (goalTasks: ReadonlyArray<GoalTask>, id: string) =>
  goalTasks.find((goalTask) => goalTask.id === id)?.status;
const allDone = (goalTasks: ReadonlyArray<GoalTask>) =>
  goalTasks.length > 0 && goalTasks.every((goalTask) => goalTask.status === "done");

/** Starts the session's Plan as a Goal board. */
const startBoard = Effect.fn("startBoard")(function* (
  fixture: BoardFixture,
  goalTasks: Parameters<typeof executingPlan>[1],
) {
  const board = yield* executingPlan(fixture, goalTasks);
  yield* (yield* GoalOrchestration).start(board.sessionId);
  return board;
});

/** Repeats `check` until `done`, checking as the test's own fiber. */
const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

/** Answers a Goal task's request as a person on the board does, then wakes Goal orchestration. */
const answer = Effect.fn("answer")(function* (
  request: DeveloperDecisionRequest,
  decided: DecisionAnswer,
) {
  const answered = yield* (yield* DeveloperDecisions).answer({ ...request, answer: decided });
  yield* (yield* GoalOrchestration).poke(request.goalInstanceId);
  return answered;
});

const goalFile = (fixture: BoardFixture, goalInstanceId: string, file: string) =>
  git(fixture.project, "show", `ctx/goal/${goalInstanceId}:${file}`);

/** Commits `text` as a.txt on the Goal branch from a worktree of its own, as other work would. */
const advanceGoal = Effect.fn("advanceGoal")(function* (
  fixture: BoardFixture,
  goalInstanceId: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const advance = path.join(fixture.home, "advance");
  yield* git(fixture.project, "worktree", "add", "--quiet", advance, `ctx/goal/${goalInstanceId}`);
  yield* fs.writeFileString(path.join(advance, "a.txt"), text);
  yield* git(advance, "commit", "--quiet", "-am", "elsewhere");
  yield* git(fixture.project, "worktree", "remove", advance);
});

/**
 * A Goal task's attempt whose first delivery and its delivery again both die with their owner before the
 * agent leaves a run: each registers a run with no `chat_runs` row when `registers`, none otherwise.
 * The third delivery does not run the agent; the failure counts and a second attempt starts.
 */
const disconnectedDeliveredAgain = (registers: boolean) =>
  Effect.gen(function* () {
    const fixture = yield* boardFixture;
    const disconnectedDelivery =
      (runId: string, started: Deferred.Deferred<number>) => (agent: GoalTaskAgentRun) =>
        Effect.andThen(
          registers
            ? Effect.orDie(agent.register({ subagentRunId: runId, traceAttemptId: null }))
            : Effect.void,
          Effect.andThen(Deferred.succeed(started, agent.attemptNo), Effect.never),
        );

    const firstStarted = yield* Deferred.make<number>();
    const firstCrashed = yield* Scope.make();
    const first = yield* openOwner(
      fixture,
      disconnectedDelivery("first-run", firstStarted),
      firstCrashed,
    );
    const board = yield* first(
      Effect.gen(function* () {
        const board = yield* startBoard(fixture, [goalTask("a")]);
        yield* Deferred.await(firstStarted);
        return board;
      }),
    );
    yield* Scope.close(firstCrashed, Exit.void);

    // The first delivery's cut goes on: the same attempt is delivered again.
    const secondStarted = yield* Deferred.make<number>();
    const secondCrashed = yield* Scope.make();
    yield* openOwner(fixture, disconnectedDelivery("second-run", secondStarted), secondCrashed);
    expect(yield* Deferred.await(secondStarted)).toBe(1);
    yield* Scope.close(secondCrashed, Exit.void);

    const called = yield* Ref.make<ReadonlyArray<number>>([]);
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const third = yield* openOwner(
      fixture,
      (agent) =>
        Effect.andThen(
          Ref.update(called, Arr.append(agent.attemptNo)),
          Effect.andThen(
            Deferred.succeed(held, undefined),
            Effect.as(Deferred.await(release), finished),
          ),
        ),
      yield* Effect.scope,
    );
    yield* third(
      Effect.gen(function* () {
        yield* Deferred.await(held);
        const attempts = yield* GoalTaskAttempts;
        const stalled = yield* attempts.attempt({
          goalInstanceId: board.goalInstanceId,
          goalTaskId: "a",
          attemptNo: 1,
        });
        expect(Option.getOrNull(stalled)?.result).toEqual(
          GoalTaskAttemptResult.cases.Failed.make({
            failure: GoalTaskFailure.cases.Agent.make({ code: "not_started" }),
          }),
        );
        // Read before the Goal task is done, which takes its progress back to zero.
        expect((yield* attempts.progress(board.goalInstanceId, "a")).failureStreak).toBe(1);
        yield* Deferred.succeed(release, undefined);
        yield* waitForGoalTasks(board.sessionId, allDone);
      }),
    );
    expect(yield* Ref.get(called)).toEqual([2]);
  });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "syncs a Goal task with an advanced Goal before verifying it once",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const verified = yield* Ref.make<ReadonlyArray<string>>([]);
        const bSawA = yield* Ref.make(false);
        const bWrote = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              yield* write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`);
              if (agent.goalTask.id === "b") {
                yield* Deferred.succeed(bWrote, undefined);
                yield* Deferred.await(releaseB);
              }
              return finished;
            }),
          yield* Effect.scope,
          {
            cores: 4,
            verify: (input) =>
              Effect.gen(function* () {
                yield* Ref.update(verified, (ids) => [...ids, input.goalTask.id]);
                if (input.goalTask.id === "b") {
                  const hasA = yield* fs
                    .exists(path.join(input.worktree.toolRoot, "a.txt"))
                    .pipe(Effect.orDie);
                  yield* Ref.set(bSawA, hasA);
                }
              }),
          },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b")]);
            // b's worktree exists before a joins the Goal, so b syncs before its single verification.
            yield* Deferred.await(bWrote);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            yield* Deferred.succeed(releaseB, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* Ref.get(verified)).toEqual(["a", "b"]);
        expect(yield* Ref.get(bSawA)).toBe(true);
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("a");
        expect(yield* goalFile(fixture, goalInstanceId, "b.txt")).toBe("b");
      }),
    gitTimeout,
  );

  it.effect(
    "re-syncs and verifies a Goal task again when the Goal branch advances during verification",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const verified = yield* Ref.make<ReadonlyArray<string>>([]);
        const bVerifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.as(write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`), finished),
          yield* Effect.scope,
          {
            verify: (input) =>
              Effect.gen(function* () {
                const seen = yield* Ref.updateAndGet(verified, (ids) => [
                  ...ids,
                  input.goalTask.id,
                ]);
                if (seen.length === 1) {
                  yield* Deferred.succeed(bVerifying, undefined);
                  yield* Deferred.await(releaseVerify);
                }
              }),
          },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("b")]);
            yield* Deferred.await(bVerifying);
            yield* advanceGoal(fixture, board.goalInstanceId, "from elsewhere\n");
            yield* Deferred.succeed(releaseVerify, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* Ref.get(verified)).toEqual(["b", "b"]);
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("from elsewhere");
        expect(yield* goalFile(fixture, goalInstanceId, "b.txt")).toBe("b");
      }),
    gitTimeout,
  );

  it.effect(
    "catches a retried Goal task's clean worktree up with a merged sibling before running again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const bStarted = yield* Deferred.make<void>();
        const aMerged = yield* Deferred.make<void>();
        const retrySawShared = yield* Ref.make(false);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") {
                yield* Deferred.await(bStarted);
                yield* write(agent, "shared.txt", "from a\n");
                return finished;
              }
              if (agent.attemptNo === 1) {
                yield* agent
                  .register({ subagentRunId: "b-attempt-1", traceAttemptId: null })
                  .pipe(Effect.orDie);
                yield* Deferred.succeed(bStarted, undefined);
                yield* Deferred.await(aMerged);
                return GoalTaskAgentResult.Failed({
                  failure: GoalTaskFailure.cases.Agent.make({ code: "failed" }),
                });
              }
              const hasShared = yield* fs
                .exists(path.join(agent.worktree.toolRoot, "shared.txt"))
                .pipe(Effect.orDie);
              yield* Ref.set(retrySawShared, hasShared);
              yield* write(agent, "b.txt", "from b\n");
              return finished;
            }),
          yield* Effect.scope,
          { cores: 4 },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b")]);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            yield* Deferred.succeed(aMerged, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* Ref.get(retrySawShared)).toBe(true);
        expect(yield* goalFile(fixture, goalInstanceId, "shared.txt")).toBe("from a");
        expect(yield* goalFile(fixture, goalInstanceId, "b.txt")).toBe("from b");
      }),
    gitTimeout,
  );

  it.effect(
    "has a conflicting Goal task resolve the Goal branch merge in its own worktree and join",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const bWrote = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const bRuns = yield* Ref.make<ReadonlyArray<GoalTaskAgentRun>>([]);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") {
                yield* write(agent, "a.txt", "from a\n");
                return finished;
              }
              const earlier = yield* Ref.getAndUpdate(bRuns, (runs) => [...runs, agent]);
              if (earlier.length > 0) {
                // The run after the conflict resolves the merge left in the worktree.
                yield* write(agent, "a.txt", "from a and b\n");
                return finished;
              }
              yield* write(agent, "a.txt", "from b\n");
              yield* Deferred.succeed(bWrote, undefined);
              yield* Deferred.await(releaseB);
              return finished;
            }),
          yield* Effect.scope,
          { cores: 4 },
        );
        const { goalInstanceId, goalTasks } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b")]);
            yield* Deferred.await(bWrote);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            yield* Deferred.succeed(releaseB, undefined);
            const goalTasks = yield* waitForGoalTasks(board.sessionId, allDone);
            return { goalInstanceId: board.goalInstanceId, goalTasks };
          }),
        );
        // The same Goal task, not a new one, joined the Goal; its second run was told what conflicted.
        expect(goalTasks.map((goalTask) => goalTask.id)).toEqual(["a", "b"]);
        const runs = yield* Ref.get(bRuns);
        expect(runs.map((agent) => agent.notes)).toEqual([
          [],
          [expect.stringContaining("conflicts in a.txt")],
        ]);
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("from a and b");
      }),
    gitTimeout,
  );

  it.effect(
    "asks a person about a Goal task that keeps conflicting, with the merge left in its worktree, and joins the person's resolution",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const bWrote = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const resolving = yield* Queue.unbounded<void>();
        const released = yield* Queue.unbounded<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") {
                yield* write(agent, "a.txt", "from a\n");
                return finished;
              }
              if (agent.notes.length > 0) {
                yield* write(agent, "a.txt", "from a and b\n");
                yield* Queue.offer(resolving, undefined);
                yield* Queue.take(released);
                return finished;
              }
              yield* write(agent, "a.txt", "from b\n");
              yield* Deferred.succeed(bWrote, undefined);
              yield* Deferred.await(releaseB);
              return finished;
            }),
          yield* Effect.scope,
          { cores: 4 },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b")]);
            yield* Deferred.await(bWrote);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            yield* Deferred.succeed(releaseB, undefined);

            // Someone else changes the same file on the Goal branch each time b resolves a merge.
            yield* Effect.forEach(
              ["first", "second", "third"],
              (round) =>
                Effect.gen(function* () {
                  yield* Queue.take(resolving);
                  yield* advanceGoal(fixture, board.goalInstanceId, `from elsewhere, ${round}\n`);
                  yield* Queue.offer(released, undefined);
                }),
              { discard: true, concurrency: 1 },
            );

            const goalTasks = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "developer_decision",
            );
            expect(goalTasks.map((goalTask) => goalTask.id)).toEqual(["a", "b"]);
            const progress = yield* (yield* GoalTaskAttempts).progress(board.goalInstanceId, "b");
            expect(progress.conflictRounds).toBe(3);
            expect(progress.reason).toEqual(
              GoalTaskPendingReason.cases.MergeConflict.make({ files: ["a.txt"] }),
            );
            const [request] = yield* (yield* DeveloperDecisions).pending(board.sessionId);
            expect(request).toMatchObject({
              goalTaskId: "b",
              kind: DecisionKind.cases.IntegrationConflict.make({ files: ["a.txt"] }),
            });

            // The merge waits in the kept worktree; the person resolves it there and answers. Goal
            // orchestration commits the merge, verifies the Goal task again and lets it join the Goal.
            const worktree = path.join(fixture.worktrees, board.goalInstanceId, "b");
            expect(yield* git(worktree, "status", "--porcelain")).toBe("UU a.txt");
            yield* fs.writeFileString(path.join(worktree, "a.txt"), "resolved\n");
            yield* answer(
              request,
              DecisionAnswer.cases.IntegrationConflict.make({ choice: "resolved" }),
            );
            yield* waitForGoalTasks(board.sessionId, allDone);
            expect(
              (yield* (yield* GoalTaskAttempts).progress(board.goalInstanceId, "b")).conflictRounds,
            ).toBe(0);
            return { goalInstanceId: board.goalInstanceId };
          }),
        );
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("resolved");
      }),
    gitTimeout,
  );

  const boom = GoalTaskFailure.cases.Agent.make({ code: "failed" });

  it.effect(
    "retries a failing Goal task, backs off, asks for a replan, and sends it to a person after replanning",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const calls = yield* Ref.make(0);
        const failing = yield* Ref.make(true);
        const run = yield* openOwner(
          fixture,
          () =>
            Effect.gen(function* () {
              yield* Ref.update(calls, Num.increment);
              return (yield* Ref.get(failing))
                ? GoalTaskAgentResult.Failed({ failure: boom })
                : finished;
            }),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            const attempts = yield* GoalTaskAttempts;
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "blocked",
            );
            expect(yield* Ref.get(calls)).toBe(3);
            expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toEqual(
              GoalTaskPendingReason.cases.ReplanRequested.make({ failure: boom }),
            );

            yield* (yield* BoardEdits).moveGoalTask(
              board.sessionId,
              { goalTaskId: "a", from: "blocked", to: "ready" },
              plannerRun,
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "developer_decision",
            );
            expect(yield* Ref.get(calls)).toBe(6);
            expect(yield* attempts.progress(board.goalInstanceId, "a")).toMatchObject({
              replans: 1,
              reason: GoalTaskPendingReason.cases.RepeatedFailure.make({ failure: boom }),
            });
            const decisions = yield* DeveloperDecisions;
            // The request moves the Goal task before its wait is stored.
            const [request] = yield* eventually(
              decisions.pending(board.sessionId),
              (pending) => pending.length > 0,
            );
            expect(request?.kind).toEqual(DecisionKind.cases.RetryExhausted.make({ attempts: 6 }));

            // Goal orchestration takes the same failure up again, as after a crash before it was marked
            // handled: it is the same occasion, so nobody is asked twice.
            const last = { goalInstanceId: board.goalInstanceId, goalTaskId: "a", attemptNo: 6 };
            yield* sqlRun("UPDATE goal_task_attempts SET handled = 0 WHERE attempt_no = 6");
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            yield* eventually(
              attempts.attempt(last),
              Option.exists((found) => found.handled),
            );
            expect(
              yield* decisions.forGoalTask(board.sessionId, board.goalInstanceId, "a"),
            ).toHaveLength(1);

            // "다시 큐에 넣기": the Goal task is ready again with a fresh streak, and Goal orchestration runs it.
            yield* Ref.set(failing, false);
            yield* answer(request, DecisionAnswer.cases.RetryExhausted.make({ choice: "requeue" }));
            yield* waitForGoalTasks(board.sessionId, allDone);
            expect(yield* Ref.get(calls)).toBe(7);
            expect(yield* attempts.progress(board.goalInstanceId, "a")).toMatchObject({
              failureStreak: 0,
              reason: null,
            });
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "an idle board whose Plan executes again looks when its conversation changes",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.as(agent.goalTask.id === "a" ? Deferred.await(releaseA) : Effect.void, finished),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const goalStates = yield* GoalStates;
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
            ]);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "in_progress",
            );
            // The Plan stops executing while a runs; once a is done no attempt runs, and b waits.
            yield* goalStates.move(board.sessionId, "goal");
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            // The looks that a's end set off finish first.
            yield* Effect.sleep("1 second");
            // The idle board polls once a minute, though a running one here every 50 ms.
            yield* goalStates.move(board.sessionId, "run");
            yield* Effect.sleep("300 millis");
            expect(
              status((yield* goalStates.get(board.sessionId)).plan?.goalTasks ?? [], "b"),
            ).toBe("ready");
            // The change to its conversation wakes it.
            yield* (yield* ChangeEvents).publishSession(board.sessionId, "run-state");
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "delivers a Goal task again after its owner died during its third delivery",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const crashed = yield* Scope.make();
        const first = yield* openOwner(
          fixture,
          () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
          crashed,
        );
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            yield* Deferred.await(started);
            return board;
          }),
        );
        yield* Scope.close(crashed, Exit.void);
        // Three crashes spent the deliveries an earlier version allowed; there is no limit now.
        yield* sqlRun("UPDATE persisted_queue_items SET attempts = 3, acquired_by = NULL").pipe(
          Effect.provideContext(yield* Layer.build(Database.layer(fixture.database))),
        );

        const continued = yield* Deferred.make<boolean>();
        const second = yield* openOwner(
          fixture,
          (agent) =>
            Effect.as(Deferred.succeed(continued, Option.isSome(agent.previousRun)), finished),
          yield* Effect.scope,
        );
        yield* second(waitForGoalTasks(board.sessionId, allDone));
        expect(Deferred.isDoneUnsafe(continued)).toBe(true);
      }),
    gitTimeout,
  );

  it.effect(
    "refuses to start a board while the Goal's spec Overlay is a draft, and starts once approved",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, () => Effect.succeed(finished), yield* Effect.scope);
        const wikiContext = yield* run(Layer.build(Wiki.layer).pipe(Effect.scoped));
        const wiki = Context.get(wikiContext, Wiki);
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* wiki.overlay.saveDomainPage(board.projectId, board.goalInstanceId, {
              slug: "orders",
              title: "Orders",
              summary: "How an order is placed.",
            });
            const goalOrchestration = yield* GoalOrchestration;
            expect(yield* Effect.flip(goalOrchestration.start(board.sessionId))).toMatchObject({
              _tag: "BoardStartRefused",
              reason: "spec_not_approved",
            });
            yield* wiki.approveOverlay(board.projectId, board.goalInstanceId);
            yield* goalOrchestration.start(board.sessionId);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "stops redelivering a Goal task whose delivery again was cut before its agent ran",
    () => disconnectedDeliveredAgain(false),
    gitTimeout,
  );

  it.effect(
    "stops redelivering a Goal task whose delivery again registered a run that never started",
    () => disconnectedDeliveredAgain(true),
    gitTimeout,
  );

  it.effect(
    "runs a Goal task an outside cause cut off again, off its failure progress",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const calls = yield* Ref.make(0);
        const cut = GoalTaskFailure.cases.Disconnected.make({ code: "provider_failed" });
        const run = yield* openOwner(
          fixture,
          () =>
            Effect.map(Ref.updateAndGet(calls, Num.increment), (count) =>
              count <= 3 ? GoalTaskAgentResult.Failed({ failure: cut }) : finished,
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            // Three counted failures would have asked for a replan.
            yield* waitForGoalTasks(board.sessionId, allDone);
            expect(yield* Ref.get(calls)).toBe(4);
            expect(
              yield* (yield* GoalTaskAttempts).progress(board.goalInstanceId, "a"),
            ).toMatchObject({
              failureStreak: 0,
              replans: 0,
            });
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "blocks a Goal task whose item was dead-lettered, and a requeue continues it to done",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const crashed = yield* Scope.make();
        const first = yield* openOwner(
          fixture,
          () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
          crashed,
        );
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            yield* Deferred.await(started);
            return board;
          }),
        );
        yield* Scope.close(crashed, Exit.void);
        // The queue dead-lettered the item while its owner was down, as it does one it cannot read.
        yield* sqlRun("UPDATE persisted_queue_items SET state = 'failed', acquired_by = NULL").pipe(
          Effect.provideContext(yield* Layer.build(Database.layer(fixture.database))),
        );

        const continued = yield* Deferred.make<boolean>();
        const second = yield* openOwner(
          fixture,
          (agent) =>
            Effect.as(Deferred.succeed(continued, Option.isSome(agent.previousRun)), finished),
          yield* Effect.scope,
        );
        yield* second(
          Effect.gen(function* () {
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "blocked",
            );
            expect(
              (yield* (yield* GoalTaskAttempts).progress(board.goalInstanceId, "a")).reason,
            ).toEqual(GoalTaskPendingReason.cases.DeadLettered.make({}));
            // Dragging the blocked Goal task to ready puts the same item back on the queue.
            yield* (yield* BoardEdits).applyIntent(
              board.sessionId,
              BoardIntent.cases.Requeue.make({ goalTaskId: "a" }),
              user,
            );
            yield* waitForGoalTasks(board.sessionId, allDone);
            // A person put the attempt back: its deliveries started again from the first.
            expect(
              yield* sqlGet(
                "SELECT delivery FROM goal_task_attempts WHERE goal_task_id = 'a' AND attempt_no = 1",
              ),
            ).toEqual({ delivery: "first" });
          }),
        );
        expect(Deferred.isDoneUnsafe(continued)).toBe(true);
      }),
    gitTimeout,
  );

  it.effect(
    "refuses a board intent the Goal task's state does not fit",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<GoalTaskAgentRun>();
        const release = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.andThen(Queue.offer(runs, agent), Effect.as(Deferred.await(release), finished)),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            // One slot: a runs, c waits in ready, b waits for a.
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
              goalTask("c"),
            ]);
            const boardEdits = yield* BoardEdits;
            yield* Queue.take(runs);
            const refused = (intent: BoardIntent) =>
              boardEdits.applyIntent(board.sessionId, intent, user).pipe(
                Effect.as(null),
                Effect.catchTags({
                  BoardIntentRefused: (error) => Effect.succeed(error.reason),
                  BoardEditRefused: (error) => Effect.succeed(error.reason),
                }),
              );

            expect(yield* refused(BoardIntent.cases.Requeue.make({ goalTaskId: "a" }))).toBe(
              "goal_task_not_blocked",
            );
            expect(
              yield* refused(
                BoardIntent.cases.ChangeRequest.make({ goalTaskId: "c", patch: { title: "C" } }),
              ),
            ).toBe("goal_task_not_running");
            expect(yield* refused(BoardIntent.cases.Suspend.make({ goalTaskId: "a" }))).toBe(
              "goal_task_not_waiting",
            );
            expect(yield* refused(BoardIntent.cases.Resume.make({ goalTaskId: "c" }))).toBe(
              "goal_task_not_suspended",
            );
            expect(
              yield* refused(BoardIntent.cases.Reorder.make({ goalTaskId: "c", at: "a" })),
            ).toBe("reorder_across_columns");
            // Nothing moved, and the running Goal task kept its attempt.
            expect(
              ((yield* (yield* GoalStates).get(board.sessionId)).plan?.goalTasks ?? []).map(
                (goalTask) => goalTask.status,
              ),
            ).toEqual(["in_progress", "backlog", "ready"]);

            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "targets the branch the user checked out while no Goal task branch exists",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, () => Effect.never, yield* Effect.scope);
        yield* run(
          Effect.gen(function* () {
            // Registered without Goal orchestration, so no Goal task starts on its own.
            const board = yield* executingBoard(fixture, [goalTask("a")]);
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            yield* mergeSettingsStore.register({
              goalInstanceId: board.goalInstanceId,
              targetBranch: "main",
            });
            const boardEdits = yield* BoardEdits;
            const refused = boardEdits.retarget(board.sessionId).pipe(
              Effect.as(null),
              Effect.catchTag("BoardIntentRefused", (error) => Effect.succeed(error.reason)),
            );
            const target = Effect.map(
              mergeSettingsStore.get(board.goalInstanceId),
              Option.map((schedule) => schedule.targetBranch),
            );

            yield* git(fixture.project, "switch", "--quiet", "--detach");
            expect(yield* refused).toBe("detached_head");
            yield* git(fixture.project, "switch", "--quiet", "-c", "feature");
            yield* git(fixture.project, "commit", "--quiet", "--allow-empty", "-m", "feature work");
            const featureHead = yield* git(fixture.project, "rev-parse", "HEAD");
            expect(yield* boardEdits.retarget(board.sessionId)).toEqual({
              targetBranch: "feature",
              goalHead: featureHead,
            });
            expect(yield* target).toEqual(Option.some("feature"));

            yield* Effect.scoped(
              (yield* GoalTaskWorktrees).lease({
                projectRoot: fixture.project,
                goalInstanceId: board.goalInstanceId,
                goalTaskId: "a",
              }),
            );
            yield* git(fixture.project, "switch", "--quiet", "main");
            expect(yield* refused).toBe("goal_tasks_started");
            expect(yield* target).toEqual(Option.some("feature"));
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "shows the model each Goal expected result's status and the expected results each Goal task serves",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, () => Effect.never, yield* Effect.scope);
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingBoard(fixture, [
                goalTask("a"),
                { ...goalTask("b"), expectedResults: [] },
              ]);
              const tools = Context.get(
                yield* Layer.build(
                  BoardTools.layer.pipe(
                    Layer.provide(Boards.layer),
                    Layer.provide([GoalExecutionOrder.layer, ExpectedResultVerdicts.layer]),
                  ),
                ),
                BoardTools,
              ).toolsFor(board.sessionId, "test-model");
              const read = yield* Effect.flatMap(Effect.fromNullishOr(tools[0]), (tool) =>
                tool.prepare({}),
              ).pipe(Effect.flatMap((call) => call({ toolCallId: "call-1" })));
              expect(read).toMatchObject({
                goalTasks: [
                  { goalTaskId: "a", expectedResults: ["O1"] },
                  { goalTaskId: "b", expectedResults: [] },
                ],
                expectedResults: [
                  {
                    id: "O1",
                    text: "Goal tasks are done",
                    status: "in_progress",
                    pendingGoalTasks: ["a"],
                  },
                ],
              });
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "answers the model's refused move with the Goal task's status and where it may go",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openOwner(fixture, () => Effect.never, yield* Effect.scope);
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingBoard(fixture, [goalTask("a")]);
              const tools = Context.get(
                yield* Layer.build(
                  BoardTools.layer.pipe(
                    Layer.provide(Boards.layer),
                    Layer.provide([GoalExecutionOrder.layer, ExpectedResultVerdicts.layer]),
                  ),
                ),
                BoardTools,
              ).toolsFor(board.sessionId, "test-model");
              const edit = (change: JsonValue) =>
                Effect.flatMap(Effect.fromNullishOr(tools[1]), (tool) =>
                  tool.prepare({ edit: change }),
                ).pipe(Effect.flatMap((call) => call({ toolCallId: "call-1" })));

              const events = yield* ChangeEvents;
              const published = yield* events.revision;
              expect(
                yield* edit({ action: "move", goalTaskId: "a", from: "backlog", to: "done" }),
              ).toEqual({
                error: "board_edit_refused",
                reason: "goal_task_status_changed",
                status: "ready",
                allowed: ["backlog", "in_progress", "developer_decision", "blocked"],
              });
              // Nothing changed, so pages are not told the board moved.
              expect(yield* events.revision).toBe(published);
              // A rejection without the reason the user is shown does not decode.
              expect(
                Exit.isFailure(
                  yield* Effect.exit(
                    edit({ action: "resolve_change_request", requestId: 1, decision: "reject" }),
                  ),
                ),
              ).toBe(true);
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a suspended Goal task off the queue after its dependencies finish and across a restart, and runs reordered Goal tasks in their new order",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const ran = yield* Ref.make<readonly string[]>([]);
        const gate = yield* Deferred.make<void>();
        const record = (agent: GoalTaskAgentRun) =>
          Ref.update(ran, (ids) => [...ids, agent.goalTask.id]);
        const first = yield* Scope.make();
        const before = yield* openOwner(
          fixture,
          (agent) =>
            Effect.andThen(
              record(agent),
              agent.goalTask.id === "a"
                ? Effect.as(Deferred.await(gate), finished)
                : Effect.succeed(finished),
            ),
          first,
        );
        const board = yield* before(
          Effect.gen(function* () {
            // One slot: a runs while c and d wait in ready, and b waits for a.
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
              goalTask("c"),
              goalTask("d"),
            ]);
            const boardEdits = yield* BoardEdits;
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "in_progress",
            );
            yield* boardEdits.applyIntent(
              board.sessionId,
              BoardIntent.cases.Suspend.make({ goalTaskId: "b" }),
              user,
            );
            yield* boardEdits.applyIntent(
              board.sessionId,
              BoardIntent.cases.Reorder.make({ goalTaskId: "d", at: "c" }),
              user,
            );
            yield* Deferred.succeed(gate, undefined);
            yield* waitForGoalTasks(board.sessionId, (goalTasks) =>
              ["a", "c", "d"].every((id) => status(goalTasks, id) === "done"),
            );
            return board;
          }),
        );
        expect(yield* Ref.get(ran)).toEqual(["a", "d", "c"]);
        yield* Scope.close(first, Exit.void);

        const after = yield* openOwner(
          fixture,
          (agent) => Effect.as(record(agent), finished),
          yield* Effect.scope,
        );
        yield* after(
          Effect.gen(function* () {
            const { plan } = yield* (yield* GoalStates).get(board.sessionId);
            expect(plan?.goalTasks.find((goalTask) => goalTask.id === "b")).toMatchObject({
              status: "backlog",
              suspended: { by: user },
            });
            yield* (yield* BoardEdits).applyIntent(
              board.sessionId,
              BoardIntent.cases.Resume.make({ goalTaskId: "b" }),
              user,
            );
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
        expect(yield* Ref.get(ran)).toEqual(["a", "d", "c", "b"]);
      }),
    gitTimeout,
  );

  it.effect(
    "resolves users' change requests to a running Goal task: rejected, applied, reassigned",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<GoalTaskAgentRun>();
        const release = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.andThen(Queue.offer(runs, agent), Effect.as(Deferred.await(release), finished)),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            const goalStates = yield* GoalStates;
            const boardEdits = yield* BoardEdits;
            const request = Effect.fnUntraced(function* (title: string) {
              const plan = (yield* goalStates.get(board.sessionId)).plan;
              const result = yield* goalStates.editBoard(
                board.sessionId,
                BoardEdit.cases.EditGoalTask.make({
                  planVersion: plan?.version ?? 0,
                  goalTaskId: "a",
                  patch: { title },
                }),
                user,
              );
              expect(BoardEditResult.$is("Requested")(result)).toBe(true);
              return BoardEditResult.$match(result, {
                Applied: () => -1,
                Requested: ({ request }) => request.id,
              });
            });
            const requestStatus = (id: number) =>
              sqlGet("SELECT status, reason FROM board_change_requests WHERE id = ?", id);

            expect(yield* Queue.take(runs)).toMatchObject({ attemptNo: 1, generation: 1 });

            const rejected = yield* request("Rejected title");
            expect(
              yield* boardEdits.resolveChangeRequest(
                board.sessionId,
                rejected,
                ChangeDecision.cases.Reject.make({ reason: "out of scope" }),
                plannerRun,
              ),
            ).toEqual({ status: "rejected" });
            expect(yield* requestStatus(rejected)).toEqual({
              status: "rejected",
              reason: "out of scope",
            });

            const applied = yield* request("Applied title");
            yield* boardEdits.resolveChangeRequest(
              board.sessionId,
              applied,
              ChangeDecision.cases.Apply.make({}),
              plannerRun,
            );
            const second = yield* Queue.take(runs);
            expect(second).toMatchObject({
              attemptNo: 2,
              generation: 1,
              previousRun: Option.none(),
              goalTask: { title: "Applied title" },
            });
            expect(second.notes).toEqual([
              'The user changed this Goal task (title: "Applied title").',
            ]);
            expect(yield* requestStatus(applied)).toMatchObject({ status: "applied" });

            const reassigned = yield* request("Reassigned title");
            yield* boardEdits.resolveChangeRequest(
              board.sessionId,
              reassigned,
              ChangeDecision.cases.Reassign.make({}),
              plannerRun,
            );
            expect(yield* Queue.take(runs)).toMatchObject({
              attemptNo: 3,
              generation: 2,
              goalTask: { title: "Reassigned title" },
            });
            expect(yield* requestStatus(reassigned)).toMatchObject({ status: "reassigned" });

            yield* Deferred.succeed(release, undefined);
            const goalTasks = yield* waitForGoalTasks(board.sessionId, allDone);
            expect(goalTasks[0]?.title).toBe("Reassigned title");
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "starts no Goal task after the Goal changes until the model's verdicts are applied",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const ran = yield* Ref.make<ReadonlyArray<string>>([]);
        const aStarted = yield* Deferred.make<void>();
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(ran, (ids) => [...ids, agent.goalTask.title]);
              if (agent.goalTask.id === "a") {
                yield* Deferred.succeed(aStarted, undefined);
                yield* Deferred.await(releaseA);
              }
              return finished;
            }),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b"), goalTask("c")]);
            const goalStates = yield* GoalStates;
            const attempts = yield* GoalTaskAttempts;
            yield* Deferred.await(aStarted);
            yield* goalStates.writeGoal(board.sessionId, {
              ...goalInput,
              statement: "Run fewer Goal tasks",
            });
            yield* attempts
              .goal(board.goalInstanceId)
              .pipe(Effect.repeat({ until: Option.exists((goal) => goal.goalChange !== null) }));
            // a finishes against the earlier Goal; it waits for the verdicts, and nothing else starts.
            yield* Deferred.succeed(releaseA, undefined);
            yield* attemptResult({
              goalInstanceId: board.goalInstanceId,
              goalTaskId: "a",
              attemptNo: 1,
            });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            expect(status(yield* waitForGoalTasks(board.sessionId, () => true), "a")).toBe(
              "in_progress",
            );

            yield* (yield* BoardEdits).applyGoalChange(
              board.sessionId,
              [
                GoalChangeVerdict.cases.Continue.make({ goalTaskId: "a" }),
                GoalChangeVerdict.cases.Stop.make({ goalTaskId: "b", reason: "no longer wanted" }),
                GoalChangeVerdict.cases.Replace.make({
                  goalTaskId: "c",
                  goalTask: {
                    title: "Goal task d",
                    description: "Do d instead",
                    dependsOn: [],
                    acceptanceCriteria: ["d works"],
                  },
                }),
              ],
              plannerRun,
            );
            const goalTasks = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => Arr.countBy(goalTasks, (goalTask) => goalTask.status === "done") === 2,
            );
            expect(goalTasks.map((goalTask) => [goalTask.title, goalTask.status])).toEqual([
              ["Goal task a", "done"],
              ["Goal task b", "blocked"],
              ["Goal task d", "done"],
            ]);
            expect(yield* attempts.goal(board.goalInstanceId)).toMatchObject({
              value: { goalChange: null, goalVersion: 2 },
            });
          }),
        );
        expect(yield* Ref.get(ran)).toEqual(["Goal task a", "Goal task d"]);
      }),
    gitTimeout,
  );

  it.effect(
    "asks a person when a Goal change's effect is unclear, and closes waits of stopped Goal tasks and replaced Goals",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Queue.unbounded<string>();
        const release = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.andThen(
              Queue.offer(started, agent.goalTask.id),
              Effect.as(Deferred.await(release), finished),
            ),
          yield* Effect.scope,
          { cores: 4 },
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a"), goalTask("b"), goalTask("c")]);
            const goalStates = yield* GoalStates;
            const attempts = yield* GoalTaskAttempts;
            const decisions = yield* DeveloperDecisions;
            const boardEdits = yield* BoardEdits;
            const changeGoal = Effect.fnUntraced(function* (statement: string) {
              yield* goalStates.writeGoal(board.sessionId, { ...goalInput, statement });
              yield* eventually(
                attempts.goal(board.goalInstanceId),
                Option.exists((goal) => goal.goalChange !== null),
              );
            });
            const requestOf = (goalTaskId: string) =>
              Effect.map(
                decisions.forGoalTask(board.sessionId, board.goalInstanceId, goalTaskId),
                (requests) => requests[0],
              );
            // Two cores run two Goal tasks; c waits.
            expect([yield* Queue.take(started), yield* Queue.take(started)].toSorted()).toEqual([
              "a",
              "b",
            ]);

            yield* changeGoal("Run other Goal tasks");
            yield* boardEdits.applyGoalChange(
              board.sessionId,
              ["a", "b", "c"].map((goalTaskId) =>
                GoalChangeVerdict.cases.NeedsDecision.make({
                  goalTaskId,
                  question: "Does the new Goal still need this?",
                }),
              ),
              plannerRun,
            );
            const goalTasks = yield* waitForGoalTasks(board.sessionId, () => true);
            expect(goalTasks.map((goalTask) => goalTask.status)).toEqual([
              "developer_decision",
              "developer_decision",
              "developer_decision",
            ]);
            expect(yield* decisions.pending(board.sessionId)).toMatchObject(
              ["a", "b", "c"].map((goalTaskId) => ({
                goalTaskId,
                kind: DecisionKind.cases.ImpactUnclear.make({
                  fromGoalVersion: 1,
                  toGoalVersion: 2,
                }),
              })),
            );

            // "그대로 진행": the stopped attempt's Goal task runs again and finishes.
            yield* Deferred.succeed(release, undefined);
            yield* answer(
              yield* requestOf("a"),
              DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" }),
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );

            // The model stops b after another Goal change: its wait closes without an answer.
            yield* changeGoal("Run fewer Goal tasks");
            yield* boardEdits.applyGoalChange(
              board.sessionId,
              [GoalChangeVerdict.cases.Stop.make({ goalTaskId: "b", reason: "no longer wanted" })],
              plannerRun,
            );
            const b = yield* requestOf("b");
            expect(b.state).toEqual(DecisionState.Closed({ reason: "goal_task_stopped" }));
            expect(status(yield* waitForGoalTasks(board.sessionId, () => true), "b")).toBe(
              "blocked",
            );
            const late = yield* Effect.flip(
              answer(b, DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" })),
            );
            expect(late).toBeInstanceOf(DeveloperDecisionRefused);
            expect(late).toMatchObject({ reason: "request_closed" });

            // Back in Plan, a new Goal takes over the session: Goal orchestration stops and closes c's wait.
            const worktrees = yield* GoalTaskWorktrees;
            expect((yield* worktrees.goalFolder(board.goalInstanceId)).goalTaskIds).toContain("b");
            yield* replaceGoal(board.sessionId);
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            const c = yield* eventually(
              requestOf("c"),
              (request) => !DecisionState.$is("Pending")(request.state),
            );
            expect(c.state).toEqual(DecisionState.Closed({ reason: "goal_replaced" }));
            expect(yield* decisions.pending(board.sessionId)).toEqual([]);
            // The replaced Goal's worktrees go; b's work stays on its branch.
            yield* eventually(
              worktrees.goalFolder(board.goalInstanceId),
              (folder) => folder.goalTaskIds.length === 0,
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
    "stops a closed Plan's running Goal task and its board",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
            ]);
            const goalStates = yield* GoalStates;
            yield* Deferred.await(started);
            // The agent signals before its delivery registers it; close once it can be stopped.
            const { running } = yield* ActiveGoalTaskAgents;
            yield* eventually(FiberMap.has(running, `${board.goalInstanceId}:a`), Boolean);
            const planVersion = (yield* goalStates.get(board.sessionId)).plan?.version ?? 0;
            yield* goalStates.editBoard(
              board.sessionId,
              BoardEdit.cases.ClosePlan.make({ planVersion }),
              user,
            );
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);

            yield* Deferred.await(stopped);
            yield* eventually(
              (yield* GoalTaskAttempts).goal(board.goalInstanceId),
              Option.exists((goal) => !goal.active),
            );
            const state = yield* goalStates.get(board.sessionId);
            expect(state.plan?.goalTasks.map((goalTask) => goalTask.status)).toEqual([
              "blocked",
              "blocked",
            ]);
            // The running Goal task's worktree goes once its delivery ends, and the Goal's folder with it;
            // its work stays on its branch.
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* eventually(
              fs.exists(path.join(fixture.worktrees, board.goalInstanceId)),
              (exists) => !exists,
            );
            expect(
              yield* git(
                fixture.project,
                "branch",
                "--list",
                `ctx/goal-task/${board.goalInstanceId}/a`,
              ),
            ).not.toBe("");
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "starts no Goal task while its Goal is paused and stops the board once the Goal is stopped",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const ran = yield* Ref.make<readonly string[]>([]);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Ref.update(ran, Arr.append(agent.goalTask.id)).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(finished),
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
            ]);
            const goalStates = yield* GoalStates;
            const goalOrchestration = yield* GoalOrchestration;
            yield* Deferred.await(started);
            yield* goalStates.controlGoal(board.sessionId, "pause");
            // The running Goal task finishes; the Goal task it unblocks waits for the Goal to resume.
            yield* Deferred.succeed(release, undefined);
            yield* eventually(
              Effect.map(goalStates.get(board.sessionId), (state) =>
                status(state.plan?.goalTasks ?? [], "a"),
              ),
              (found) => found === "done",
            );
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* Effect.sleep("300 millis");
            expect(yield* Ref.get(ran)).toEqual(["a"]);
            expect(
              status((yield* goalStates.get(board.sessionId)).plan?.goalTasks ?? [], "b"),
            ).toBe("ready");

            yield* goalStates.controlGoal(board.sessionId, "stop");
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* eventually(
              (yield* GoalTaskAttempts).goal(board.goalInstanceId),
              Option.exists((goal) => !goal.active),
            );
            expect(yield* Ref.get(ran)).toEqual(["a"]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "the user's stop puts a running Goal task back to ready without a failure, and a resumed Goal runs it again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const ran = yield* Ref.make<readonly string[]>([]);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Ref.updateAndGet(ran, Arr.append(agent.goalTask.id)).pipe(
              Effect.flatMap((calls) =>
                calls.length === 1
                  ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed(finished),
              ),
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            const goalStates = yield* GoalStates;
            const goalOrchestration = yield* GoalOrchestration;
            const attempts = yield* GoalTaskAttempts;
            yield* Deferred.await(started);
            const { running } = yield* ActiveGoalTaskAgents;
            yield* eventually(FiberMap.has(running, `${board.goalInstanceId}:a`), Boolean);
            yield* goalStates.controlGoal(board.sessionId, "pause");
            yield* goalOrchestration.stopGoalTasks(board.sessionId);

            expect(
              status((yield* goalStates.get(board.sessionId)).plan?.goalTasks ?? [], "a"),
            ).toBe("ready");
            const stopped = yield* eventually(
              attempts.attempt({
                goalInstanceId: board.goalInstanceId,
                goalTaskId: "a",
                attemptNo: 1,
              }),
              Option.exists((attempt) => attempt.result !== null),
            );
            expect(Option.getOrNull(stopped)?.result?._tag).toBe("Stopped");
            expect((yield* attempts.progress(board.goalInstanceId, "a")).failureStreak).toBe(0);
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* Effect.sleep("300 millis");
            expect(yield* Ref.get(ran)).toEqual(["a"]);

            yield* goalStates.controlGoal(board.sessionId, "resume");
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* eventually(Ref.get(ran), (calls) => calls.length === 2);
            expect(yield* Ref.get(ran)).toEqual(["a", "a"]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "a paused Goal's queued delivery does not start its agent",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const ran = yield* Ref.make<readonly string[]>([]);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Ref.update(ran, Arr.append(agent.goalTask.id)).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(finished),
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            const goalStates = yield* GoalStates;
            yield* Deferred.await(started);
            yield* goalStates.controlGoal(board.sessionId, "pause");
            const state = yield* goalStates.get(board.sessionId);
            expect(status(state.plan?.goalTasks ?? [], "a")).toBe("in_progress");
            // A second delivery of the Goal task, as one waiting in the queue would be taken.
            const result = yield* handleGoalTaskAttempt({
              sessionId: board.sessionId,
              goalInstanceId: board.goalInstanceId,
              goalTaskId: "a",
              attemptNo: 2,
              goalVersion: state.goal?.version ?? 0,
              planVersion: state.plan?.version ?? 0,
              notes: [],
            });
            expect(result).toEqual(
              GoalTaskAttemptResult.cases.Stopped.make({ goalTaskStatus: "in_progress" }),
            );
            expect(yield* Ref.get(ran)).toEqual(["a"]);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "stops a conversation's running Goal task and board before it returns",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const run = yield* openOwner(
          fixture,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            ),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("a")]);
            yield* Deferred.await(started);
            const { running } = yield* ActiveGoalTaskAgents;
            yield* eventually(FiberMap.has(running, `${board.goalInstanceId}:a`), Boolean);

            // A deleted conversation's records go right after this; nothing may still run then.
            yield* (yield* GoalOrchestration).stopSession(board.sessionId);
            expect(yield* Deferred.isDone(stopped)).toBe(true);
            const attempts = yield* GoalTaskAttempts;
            expect(
              Option.exists(yield* attempts.goal(board.goalInstanceId), (goal) => goal.active),
            ).toBe(false);
            // It keeps what is on disk, also once the stopped Goal task's delivery ended.
            yield* eventually(
              attempts.attempt({
                goalInstanceId: board.goalInstanceId,
                goalTaskId: "a",
                attemptNo: 1,
              }),
              Option.exists((attempt) => attempt.result !== null),
            );
            expect(
              (yield* (yield* GoalTaskWorktrees).goalFolder(board.goalInstanceId)).goalTaskIds,
            ).toEqual(["a"]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "cleans untracked files left by a verifier so the next sync round succeeds",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const verifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const rounds = yield* Ref.make(0);
        const sawLitter = yield* Ref.make(false);
        const run = yield* openOwner(
          fixture,
          (agent) => write(agent, "goalTask.txt", "done\n").pipe(Effect.as(finished)),
          yield* Effect.scope,
          {
            verify: (input) =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(rounds, Num.increment);
                const litter = path.join(input.worktree.toolRoot, "verifier-litter.tmp");
                if (count === 1) {
                  yield* fs.writeFileString(litter, "temp\n").pipe(Effect.orDie);
                  yield* Deferred.succeed(verifying, undefined);
                  yield* Deferred.await(releaseVerify);
                  return VerificationResult.Passed({ evidence: ["round 1"] });
                }
                yield* Ref.set(sawLitter, yield* fs.exists(litter).pipe(Effect.orDie));
                return VerificationResult.Passed({ evidence: ["round 2"] });
              }),
          },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [goalTask("c")]);
            yield* Deferred.await(verifying);
            yield* advanceGoal(fixture, board.goalInstanceId, "sibling\n");
            yield* Deferred.succeed(releaseVerify, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* Ref.get(rounds)).toBe(2);
        expect(yield* Ref.get(sawLitter)).toBe(false);
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("sibling");
        expect(yield* goalFile(fixture, goalInstanceId, "goalTask.txt")).toBe("done");
      }),
    gitTimeout,
  );

  it.effect(
    "starts a dependent Goal task from its predecessor's verify commit and waits for done before verifying it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const aVerifying = yield* Deferred.make<void>();
        const releaseA = yield* Deferred.make<void>();
        const bSawA = yield* Ref.make<string | null>(null);
        const bVerifiedWhileAOpen = yield* Ref.make(false);
        const aDone = yield* Ref.make(false);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") {
                yield* write(agent, "a.txt", "from a\n");
                return finished;
              }
              const content = yield* fs
                .readFileString(path.join(agent.worktree.toolRoot, "a.txt"))
                .pipe(
                  Effect.map((text) => text.trim()),
                  Effect.orElseSucceed(() => null),
                );
              yield* Ref.set(bSawA, content);
              yield* write(agent, "b.txt", "from b\n");
              return finished;
            }),
          yield* Effect.scope,
          {
            cores: 2,
            verify: (input) =>
              Effect.gen(function* () {
                if (input.goalTask.id === "a") {
                  yield* Deferred.succeed(aVerifying, undefined);
                  yield* Deferred.await(releaseA);
                  yield* Ref.set(aDone, true);
                  return;
                }
                if (!(yield* Ref.get(aDone))) yield* Ref.set(bVerifiedWhileAOpen, true);
              }),
          },
        );
        const { goalInstanceId } = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(
              fixture,
              [goalTask("a"), { ...goalTask("b"), dependsOn: ["a"] }],
              { a: ["shared/"], b: ["shared/"] },
            );
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(aVerifying);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "verify",
            );
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
        );
        expect(yield* Ref.get(bSawA)).toBe("from a");
        expect(yield* Ref.get(bVerifiedWhileAOpen)).toBe(false);
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("from a");
        expect(yield* goalFile(fixture, goalInstanceId, "b.txt")).toBe("from b");
      }),
    gitTimeout,
  );

  it.effect(
    "transplants a dependent that started early onto its predecessor's fixed Goal commit without resurrecting dropped files",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const write = yield* writer;
        const aVerifying = yield* Deferred.make<void>();
        const releaseA = yield* Deferred.make<void>();
        const aVerifyCount = yield* Ref.make(0);
        const bVerifySaw = yield* Ref.make<{
          readonly aText: string | null;
          readonly discardedExists: boolean;
        } | null>(null);
        const context = yield* Layer.buildWithScope(
          boardOwner({
            fixture,
            agent: scriptedAgent((agent) =>
              Effect.gen(function* () {
                if (agent.goalTask.id === "a") {
                  if (agent.attemptNo === 1) {
                    yield* write(agent, "a.txt", "v1\n");
                    yield* write(agent, "discarded.txt", "bad\n");
                    return finished;
                  }
                  yield* fs
                    .remove(path.join(agent.worktree.toolRoot, "discarded.txt"))
                    .pipe(Effect.orDie);
                  yield* write(agent, "a.txt", "v2\n");
                  return finished;
                }
                yield* write(agent, "b.txt", "from b\n");
                return finished;
              }),
            ),
            verifier: Layer.succeed(
              GoalTaskVerifier,
              GoalTaskVerifier.of({
                verify: (input) =>
                  Effect.gen(function* () {
                    if (input.goalTask.id === "a") {
                      const count = yield* Ref.updateAndGet(aVerifyCount, Num.increment);
                      if (count === 1) {
                        yield* Deferred.succeed(aVerifying, undefined);
                        yield* Deferred.await(releaseA);
                        return VerificationResult.Failed({
                          failure: VerdictFailure.cases.Rejected.make({
                            note: "remove discarded.txt",
                          }),
                        });
                      }
                      return VerificationResult.Passed({ evidence: ["a ok"] });
                    }
                    const aText = yield* fs
                      .readFileString(path.join(input.worktree.toolRoot, "a.txt"))
                      .pipe(
                        Effect.map((text) => text.trim()),
                        Effect.orElseSucceed(() => null),
                      );
                    const discardedExists = yield* fs
                      .exists(path.join(input.worktree.toolRoot, "discarded.txt"))
                      .pipe(Effect.orDie);
                    yield* Ref.set(bVerifySaw, { aText, discardedExists });
                    return VerificationResult.Passed({ evidence: ["b ok"] });
                  }),
              }),
            ),
            cores: 2,
          }),
          yield* Effect.scope,
        );
        const { goalInstanceId } = yield* Effect.provideContext(
          Effect.gen(function* () {
            const board = yield* startBoard(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
            ]);
            yield* Deferred.await(aVerifying);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "verify",
            );
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board;
          }),
          context,
        );
        expect(yield* Ref.get(bVerifySaw)).toEqual({ aText: "v2", discardedExists: false });
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("v2");
        expect(yield* goalFile(fixture, goalInstanceId, "b.txt")).toBe("from b");
        const files = yield* git(
          fixture.project,
          "ls-tree",
          "--name-only",
          `ctx/goal/${goalInstanceId}`,
        );
        expect(files.split("\n")).not.toContain("discarded.txt");
      }),
    gitTimeout,
  );
});
