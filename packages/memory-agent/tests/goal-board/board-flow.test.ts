import * as Num from "effect/Number";
import {
  Array as Arr,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  Schedule,
  Scope,
  Stream,
} from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  goalTask,
  chatRun,
  executingBoard,
  executingPlan,
  executingSession,
  git,
  goalInput,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
  waitForGoalTasks,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { SqlClient } from "effect/sql";
import { ChangeEvents } from "../../src/events/changes.ts";
import { SupervisedRetryHealth } from "../../src/runtime/supervised-retry.ts";
import { Projects } from "../../src/projects/projects.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { BoardIntent } from "../../src/goals/contracts.ts";
import { ExpectedResultVerdicts } from "../../src/goals/expected-result-verdicts.ts";
import { GoalStates, type GoalTask } from "../../src/goals/goal-state.ts";
import { GoalChangeVerdict, BoardEdits } from "../../src/goal-board/board-edits.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  type GoalTaskAgentRun,
  type ExpectedResultVerification,
} from "../../src/goal-board/goal-task-agent.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import {
  GoalTaskFailure,
  GoalTaskPendingReason,
  GoalTaskDecisionRequestReason,
  VerdictFailure,
} from "../../src/goal-board/goal-task-failure-reasons.ts";
import {
  GoalMergeState,
  GoalMergeSettingsStore,
} from "../../src/goal-board/goal-merge-settings.ts";
import {
  DecisionAnswer,
  goalWideDecisionId,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { tagOf } from "../../src/runtime/failure-tag.ts";
import { GoalOrchestrationHealth } from "../../src/goal-board/goal-orchestration-health.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { GoalScheduler } from "../../src/goal-board/goal-scheduler.ts";

/**
 * Contracts that cross the Goal board slices: a real git project, owner
 * database, DurableQueue and workflow engine, with only the Goal task agents and verifiers scripted.
 * Closing an owner's scope and opening another over the same files stands for a restart.
 */

const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });
const passed: VerificationResult = VerificationResult.Passed({ evidence: ["checked"] });
const plannerRun = BoardAuthor.cases.Run.make({ runId: "test-model" });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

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

const mergeOf = (goalInstanceId: string) =>
  Effect.map(
    GoalMergeSettingsStore.use((mergeSettingsStore) => mergeSettingsStore.get(goalInstanceId)),
    (found): GoalMergeState | null => Option.getOrNull(Option.map(found, (s) => s.merge)),
  );
const mergeIs =
  (tag: keyof typeof GoalMergeState.cases) =>
  (state: GoalMergeState | null): boolean =>
    GoalMergeState.guards[tag](state);

/** The board's planner requests that wait in a conversation, oldest first: their ids and reasons. */
const waitingCalls = (sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: string; readonly reasons: string }>`
      SELECT id, json_extract(payload, '$.reasons') AS reasons FROM model_notices
      WHERE session_id = ${sessionId} AND sender = 'board' AND state = 'waiting'
      ORDER BY created_at, id`.pipe(Effect.orDie);
  });

const plannerRounds = (goalInstanceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly rounds: number }>`
      SELECT planner_rounds AS rounds FROM goal_boards
      WHERE goal_instance_id = ${goalInstanceId}`.pipe(Effect.orDie);
    return rows[0]?.rounds;
  });

const goalFile = (fixture: BoardFixture, goalInstanceId: string, file: string) =>
  git(fixture.project, "show", `ctx/goal/${goalInstanceId}:${file}`);

const user = BoardAuthor.cases.User.make({});

/** The planner's run adds Goal task `id` to the session's running board, as edit_plan does. */
const plannerAdds = Effect.fnUntraced(function* (sessionId: string, id: string) {
  const goalStates = yield* GoalStates;
  const planVersion = (yield* goalStates.get(sessionId)).plan?.version ?? 0;
  yield* goalStates.editPlan(
    sessionId,
    { planVersion, edits: [{ action: "add", goalTask: goalTask(id) }] },
    BoardAuthor.cases.Run.make({ runId: "planner-run" }),
  );
  // The planner's Goal tools tell the board its Plan changed.
  yield* (yield* ChangeEvents).publishSession(sessionId, "run-state");
});

const goalTaskOf = (goalTasks: ReadonlyArray<GoalTask>, id: string) =>
  goalTasks.find((goalTask) => goalTask.id === id);

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "judges an expected result on the Goal branch once every Goal task serving it is done, and records the verdict",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const releaseB = yield* Deferred.make<void>();
        const checks = yield* Ref.make<ReadonlyArray<ExpectedResultVerification>>([]);
        const seen = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Effect.when(
                Deferred.await(releaseB),
                Effect.succeed(agent.goalTask.id === "b"),
              );
              yield* write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`);
              return finished;
            }),
          verifyExpectedResult: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(checks, (all) => [...all, input]);
              const present = yield* Effect.filter(["a", "b"], (id) =>
                fs.exists(path.join(input.worktree.toolRoot, `${id}.txt`)),
              );
              yield* Ref.set(seen, present);
              return passed;
            }).pipe(Effect.orDie),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a"), goalTask("b")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            // One serving Goal task done is not the expected result done.
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            expect(yield* Ref.get(checks)).toEqual([]);
            yield* Deferred.succeed(releaseB, undefined);
            const expectedResultVerdicts = yield* ExpectedResultVerdicts;
            const [verdict] = yield* eventually(
              expectedResultVerdicts.latest(board.goalInstanceId),
              (latest) => latest.length > 0,
            );
            expect(verdict).toMatchObject({
              expectedResultId: "O1",
              expectedResultText: "Goal tasks are done",
              met: true,
              evidence: ["checked"],
              goalTasks: [{ id: "a" }, { id: "b" }],
            });
            expect(verdict?.goalHead).toMatch(/^[0-9a-f]{40}$/);
            expect(
              (yield* Ref.get(checks)).map((check) => check.goalTasks.map((c) => c.id)),
            ).toEqual([["a", "b"]]);
            // It checked the Goal branch with both Goal tasks' work in it.
            expect(yield* Ref.get(seen)).toEqual(["a", "b"]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "blocks a Goal task that requests a decision without counting a failure, frees its slot and wakes the planner",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const verified = yield* Ref.make<ReadonlyArray<string>>([]);
        // Two cores: one Goal task runs at a time, so b runs only once a's slot is free.
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.succeed(
              agent.goalTask.id === "a" && agent.generation === 1
                ? GoalTaskAgentResult.DecisionRequested({
                    reason: GoalTaskDecisionRequestReason.cases.MissingPrerequisite.make({
                      note: "needs x",
                    }),
                  })
                : finished,
            ),
          verify: (input) =>
            Effect.as(
              Ref.update(verified, (ids) => [...ids, input.goalTask.id]),
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a"), goalTask("b")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const attempts = yield* GoalTaskAttempts;
            const before = yield* attempts.progress(board.goalInstanceId, "a");
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) =>
                status(goalTasks, "a") === "blocked" && status(goalTasks, "b") === "done",
            );
            expect(yield* Ref.get(verified)).not.toContain("a");
            const progress = yield* attempts.progress(board.goalInstanceId, "a");
            expect(GoalTaskPendingReason.guards.DecisionRequested(progress.reason)).toBe(true);
            expect(progress.failureStreak).toBe(before.failureStreak);
            expect(progress.generation).toBe(before.generation);
            const calls = yield* eventually(waitingCalls(board.sessionId), (rows) =>
              rows.some((row) => row.reasons.includes("goal_task_decision_requested")),
            );
            expect(calls.some((row) => row.reasons.includes("goal_task_decision_requested"))).toBe(
              true,
            );
            const boardEdits = yield* BoardEdits;
            const author = BoardAuthor.cases.User.make({});
            // A refused move leaves the progress as it was: no restart ran.
            yield* Effect.flip(
              boardEdits.moveGoalTask(
                board.sessionId,
                { goalTaskId: "a", from: "ready", to: "backlog" },
                author,
              ),
            );
            const refused = yield* attempts.progress(board.goalInstanceId, "a");
            expect(refused.generation).toBe(progress.generation);
            expect(refused.reason).toEqual(progress.reason);
            yield* boardEdits.moveGoalTask(
              board.sessionId,
              { goalTaskId: "a", from: "blocked", to: "backlog" },
              author,
            );
            const restarted = yield* attempts.progress(board.goalInstanceId, "a");
            expect(restarted.generation).toBe(progress.generation + 1);
            expect(restarted.failureStreak).toBe(progress.failureStreak);
            expect(restarted.reason).toBeNull();
            const moved = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            expect(["backlog", "ready", "in_progress", "verify", "done"]).toContain(
              status(moved, "a"),
            );
            expect(
              yield* git(
                fixture.project,
                "rev-parse",
                "--verify",
                `refs/goal-board/snapshots/${board.goalInstanceId}/a/g${progress.generation}`,
              ),
            ).not.toBe("");
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "adds one prerequisite Goal task for two Goal tasks that ask for it and restarts them after it in a new generation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Ref.make(0);
        const bothStarted = yield* Deferred.make<void>();
        const runs = yield* Ref.make<ReadonlyArray<Pick<GoalTaskAgentRun, "generation">>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          // Four cores: two Goal tasks run at once.
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id === "a") yield* Ref.update(runs, Arr.append(agent));
              if (agent.goalTask.id !== "a" && agent.goalTask.id !== "b") return finished;
              if (agent.generation > 1) return finished;
              // Both Goal tasks run at once before either asks for a decision.
              const count = yield* Ref.updateAndGet(started, Num.increment);
              if (count === 2) yield* Deferred.succeed(bothStarted, undefined);
              yield* Deferred.await(bothStarted);
              return GoalTaskAgentResult.DecisionRequested({
                reason: GoalTaskDecisionRequestReason.cases.MissingPrerequisite.make({
                  note: "needs x",
                }),
              });
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a"), goalTask("b")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const attempts = yield* GoalTaskAttempts;
            const boardEdits = yield* BoardEdits;
            const author = BoardAuthor.cases.Run.make({ runId: "planner-run" });
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) =>
                status(goalTasks, "a") === "blocked" && status(goalTasks, "b") === "blocked",
            );
            const before = yield* attempts.progress(board.goalInstanceId, "a");
            const { goalTaskId } = yield* boardEdits.insertPrerequisite(
              board.sessionId,
              { ...goalTask("x"), title: "Goal task x" },
              ["a", "b"],
              author,
            );
            const goalTasks = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            // One Goal task was added: no second prerequisite Goal task exists.
            expect(goalTasks.map((goalTask) => goalTask.id)).toEqual(["a", "b", goalTaskId]);
            expect([goalTaskOf(goalTasks, "a"), goalTaskOf(goalTasks, "b")]).toMatchObject([
              { status: "backlog", dependsOn: [goalTaskId] },
              { status: "backlog", dependsOn: [goalTaskId] },
            ]);
            if (goalTaskOf(goalTasks, goalTaskId!)?.approval !== undefined)
              yield* boardEdits.applyIntent(
                board.sessionId,
                BoardIntent.cases.Approve.make({ goalTaskId: goalTaskId! }),
                BoardAuthor.cases.User.make({}),
              );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, goalTaskId!) === "done",
            );
            yield* eventually(Ref.get(runs), (seen) => seen.length >= 2);
            expect((yield* Ref.get(runs)).map((seen) => seen.generation)).toEqual([
              before.generation,
              before.generation + 1,
            ]);
            const after = yield* attempts.progress(board.goalInstanceId, "a");
            expect(after.failureStreak).toBe(before.failureStreak);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "does not run an expected result verification again at once when it ended without a verdict",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const checks = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.as(
              Ref.update(checks, Num.increment),
              VerificationResult.Failed({ failure: VerdictFailure.cases.Unavailable.make({}) }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(Ref.get(checks), (count) => count > 0);
            // Looks keep coming every 50ms; the same check on the same Goal head is not one of them.
            yield* Effect.sleep("500 millis");
            expect(yield* Ref.get(checks)).toBe(1);
            expect(yield* (yield* ExpectedResultVerdicts).latest(board.goalInstanceId)).toEqual([]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "gives the Goal task's next attempt the reason its verifier did not pass the work, in a new conversation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Ref.make<ReadonlyArray<Pick<GoalTaskAgentRun, "notes" | "generation">>>(
          [],
        );
        const verdicts = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: ({ notes, generation }) =>
            Effect.as(Ref.update(runs, Arr.append({ notes, generation })), finished),
          verify: () =>
            Effect.map(Ref.getAndUpdate(verdicts, Num.increment), (count) =>
              count === 0
                ? VerificationResult.Failed({
                    failure: VerdictFailure.cases.Rejected.make({ note: "add.js is missing" }),
                  })
                : passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(Ref.get(runs), (seen) => seen.length >= 2);
            // The rejected work stays in the worktree; the conversation it was done in does not.
            expect(yield* Ref.get(runs)).toEqual([
              { notes: [], generation: 1 },
              {
                notes: ["The verifier did not pass your last work: add.js is missing"],
                generation: 2,
              },
            ]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "judges an expected result no Goal task names on the whole finished Plan and completes the Goal",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const judged = yield* Ref.make<ReadonlyArray<readonly [string, readonly string[]]>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: (input) =>
            Effect.as(
              Ref.update(
                judged,
                Arr.append([input.served, input.goalTasks.map((goalTask) => goalTask.id)] as const),
              ),
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            // Goal tasks of a Plan saved before steps named their expected results name none.
            const board = yield* executingPlan(fixture, [
              { ...goalTask("a"), expectedResults: [] },
              { ...goalTask("b"), expectedResults: [] },
            ]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            const completed = yield* eventually(
              (yield* GoalStates).get(board.sessionId),
              (state) => state.phase === "completed",
            );
            expect(completed.goal?.status).toBe("completed");
            expect(yield* Ref.get(judged)).toEqual([["whole_plan", ["a", "b"]]]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "merges no Goal with an expected result judged not met and asks the planner for Goal tasks",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const goalVerifications = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.succeed(
              VerificationResult.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
          verifyGoal: () => Effect.as(Ref.update(goalVerifications, Num.increment), passed),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [goalTask("a")]);
              yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
              const goalOrchestration = yield* GoalOrchestration;
              const heard = yield* goalOrchestration.plannerRequests.pipe(
                Stream.filter((request) => request.reasons.includes("expected_results_open")),
                Stream.runHead,
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              expect(Option.map(yield* Fiber.join(heard), (request) => request.sessionId)).toEqual(
                Option.some(board.sessionId),
              );
              const called = yield* waitingCalls(board.sessionId);
              expect(called.map((call) => call.reasons)).toEqual(['["expected_results_open"]']);
              expect(
                yield* (yield* ExpectedResultVerdicts).latest(board.goalInstanceId),
              ).toMatchObject([
                { expectedResultId: "O1", met: false, summary: "search is missing" },
              ]);
              // Looks keep coming; none merges or completes the Goal.
              yield* Effect.sleep("300 millis");
              expect(yield* mergeOf(board.goalInstanceId)).toBeNull();
              expect(yield* Ref.get(goalVerifications)).toBe(0);
              const goalStates = yield* GoalStates;
              expect((yield* goalStates.get(board.sessionId)).goal?.status).toBe("active");
              // The later looks found the same situation: the call is the one row it was.
              expect(yield* waitingCalls(board.sessionId)).toEqual(called);
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "asks the planner once for a situation across a restart",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.succeed(
              VerificationResult.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
        });
        const before = yield* first(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(waitingCalls(board.sessionId), (calls) => calls.length === 1);
            yield* Effect.sleep("300 millis");
            return {
              board,
              calls: yield* waitingCalls(board.sessionId),
              rounds: yield* plannerRounds(board.goalInstanceId),
            };
          }),
        );
        expect(before.calls.map((call) => call.reasons)).toEqual(['["expected_results_open"]']);
        expect(before.rounds).toBeGreaterThan(0);
        yield* Scope.close(firstScope, Exit.void);

        // The second owner continues the running board by itself and finds the same situation.
        const second = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* second(
          Effect.gen(function* () {
            yield* Effect.sleep("400 millis");
            // A call told again would be a new row under a new id.
            expect(yield* waitingCalls(before.board.sessionId)).toEqual(before.calls);
            expect(yield* plannerRounds(before.board.goalInstanceId)).toBe(before.rounds);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "only the Goal tasks serving an expected result whose text changed wait to be classified, none for a new expected result",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Queue.unbounded<string>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 8,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, agent.goalTask.id);
              yield* Deferred.await(release);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              goalTask("a"),
              { ...goalTask("b"), expectedResults: [] },
            ]);
            const goalStates = yield* GoalStates;
            const attempts = yield* GoalTaskAttempts;
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            expect([yield* Queue.take(started), yield* Queue.take(started)].toSorted()).toEqual([
              "a",
              "b",
            ]);
            const stored = attempts.goal(board.goalInstanceId);

            // A new expected result concerns no Goal task: the board only records the Goal version.
            const saved = { id: "O1", text: "Goal tasks are done" };
            const listed = { id: "O2", text: "Goal tasks are listed" };
            yield* goalStates.writeGoal(board.sessionId, {
              ...goalInput,
              expectedResults: [saved, listed],
            });
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* eventually(
              stored,
              Option.exists((goal) => goal.goalVersion === 2),
            );
            expect(Option.map(yield* stored, (goal) => goal.goalChange)).toEqual(Option.some(null));
            // The Plan follows the new version, so the board runs on without a new approval.
            const followed = yield* eventually(
              goalStates.get(board.sessionId),
              (state) => state.plan?.goalVersion === 2,
            );
            expect(followed.phase).toBe("running");

            // O1 is reworded, so a, which serves it, waits; b serves no changed expected result and
            // goes on.
            yield* goalStates.writeGoal(board.sessionId, {
              ...goalInput,
              expectedResults: [{ ...saved, text: "Goal tasks are done twice" }, listed],
            });
            yield* goalOrchestration.poke(board.goalInstanceId);
            const changed = yield* eventually(
              stored,
              Option.exists((goal) => goal.goalChange !== null),
            );
            expect(Option.map(changed, (goal) => goal.goalChange)).toEqual(
              Option.some({ _tag: "GoalChanged", fromVersion: 2, toVersion: 3, goalTasks: ["a"] }),
            );
            // While a Goal task waits the Plan stays with the earlier version.
            expect((yield* goalStates.get(board.sessionId)).plan?.goalVersion).toBe(2);
            yield* Deferred.succeed(release, undefined);
            const goalTasks = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "done",
            );
            // a finished against the earlier Goal; it waits for its verdict.
            expect(status(goalTasks, "a")).toBe("in_progress");

            yield* (yield* BoardEdits).applyGoalChange(
              board.sessionId,
              [GoalChangeVerdict.cases.Continue.make({ goalTaskId: "a" })],
              plannerRun,
            );
            yield* eventually(
              goalStates.get(board.sessionId),
              (state) => state.plan?.goalVersion === 3,
            );
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs a Goal's Goal tasks in parallel by dependency, squashes one commit per Goal task, merges the checked Goal and completes it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const started = yield* Queue.unbounded<string>();
        const release = yield* Deferred.make<void>();
        const verified = yield* Ref.make<ReadonlyArray<string>>([]);
        const goalVerifications = yield* Ref.make(0);
        const base = yield* git(fixture.project, "rev-parse", "main");
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          // Eight cores: up to four Goal tasks at once.
          cores: 8,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, agent.goalTask.id);
              yield* Deferred.await(release);
              yield* write(agent, `${agent.goalTask.id}.txt`, `${agent.goalTask.id}\n`);
              return finished;
            }),
          verify: (input) =>
            Effect.as(
              Ref.update(verified, (ids) => [...ids, input.goalTask.id]),
              passed,
            ),
          verifyGoal: () => Effect.as(Ref.update(goalVerifications, Num.increment), passed),
        });
        const goal = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              goalTask("a"),
              goalTask("b"),
              { ...goalTask("c"), dependsOn: ["a", "b"] },
            ]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            // a and b run together; c waits for both.
            expect([yield* Queue.take(started), yield* Queue.take(started)].toSorted()).toEqual([
              "a",
              "b",
            ]);
            expect(status(yield* waitForGoalTasks(board.sessionId, () => true), "c")).toBe(
              "backlog",
            );
            yield* Deferred.succeed(release, undefined);
            expect(yield* Queue.take(started)).toBe("c");
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            expect(yield* waitForGoalTasks(board.sessionId, allDone)).toHaveLength(3);
            const afterTaskMerge = Option.getOrUndefined(
              yield* (yield* BoardEdits).view(board.sessionId),
            );
            // Merged with its one expected result met, the Goal and its Plan complete from the
            // verdict.
            const goalStates = yield* GoalStates;
            const completed = yield* eventually(
              goalStates.get(board.sessionId),
              (state) => state.phase === "completed",
            );
            expect(completed.goal).toMatchObject({
              status: "completed",
              verification: { status: "passed", evidence: ["O1: expected result O1 met"] },
            });
            expect(completed.plan?.status).toBe("completed");
            return { goalInstanceId: board.goalInstanceId, afterTaskMerge };
          }),
        );
        // The board shows each Goal task's squash commit; c landed last, as the Goal branch head.
        const commitOf = (id: string) =>
          goal.afterTaskMerge?.goalTasks.find((view) => view.goalTaskId === id)?.commitSha;
        expect(commitOf("c")).toBe(
          yield* git(fixture.project, "rev-parse", `ctx/goal/${goal.goalInstanceId}`),
        );
        expect(commitOf("a")).toMatch(/^[0-9a-f]{40}$/);
        // A Goal task that finished beside another syncs with the moved Goal branch and is verified again.
        expect(Arr.dedupe(yield* Ref.get(verified)).toSorted()).toEqual(["a", "b", "c"]);
        expect(yield* Ref.get(goalVerifications)).toBe(1);
        // One squash commit per Goal task, no merge commits, and main is the checked Goal branch.
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(
          yield* git(fixture.project, "rev-parse", `ctx/goal/${goal.goalInstanceId}`),
        );
        expect(yield* git(fixture.project, "rev-list", "--count", `${base}..main`)).toBe("3");
        expect(yield* git(fixture.project, "rev-list", "--merges", `${base}..main`)).toBe("");
        const trailers = yield* git(
          fixture.project,
          "log",
          "--format=%(trailers:key=Ctx-Goal-Task,valueonly)",
          `${base}..main`,
        );
        expect(
          trailers
            .split("\n")
            .filter((line) => line.length > 0)
            .toSorted(),
        ).toEqual([
          `${goal.goalInstanceId}/a`,
          `${goal.goalInstanceId}/b`,
          `${goal.goalInstanceId}/c`,
        ]);
        expect(yield* git(fixture.project, "log", "-1", "--format=%s", "main")).toBe("Goal task c");
        expect(yield* git(fixture.project, "status", "--porcelain")).toBe("");
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.forEach(
          ["a", "b", "c"],
          Effect.fnUntraced(function* (id) {
            expect(yield* fs.readFileString(`${fixture.project}/${id}.txt`)).toBe(`${id}\n`);
          }),
          { discard: true, concurrency: 1 },
        );
      }),
    gitTimeout,
  );

  it.effect(
    "after a crash before the result was recorded, continues Goal tasks in their worktrees without asking about a disconnected run",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writes = yield* Ref.make<ReadonlyArray<string>>([]);
        /** Writes the Goal task's file only when it is not there yet, like an agent reading its worktree. */
        const writeOnce = (agent: GoalTaskAgentRun) =>
          Effect.gen(function* () {
            const file = path.join(agent.worktree.toolRoot, `${agent.goalTask.id}.out`);
            if (yield* fs.exists(file)) return;
            yield* fs.writeFileString(file, `${agent.goalTask.id}\n`);
            yield* Ref.update(writes, (list) => [...list, agent.goalTask.id]);
          }).pipe(Effect.orDie);

        // The first owner's agents register their runs and write, then the owner dies.
        const wrote = yield* Queue.unbounded<string>();
        const crashed = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, crashed, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* agent
                .register({ runId: `run-${agent.goalTask.id}`, traceAttemptId: null })
                .pipe(Effect.orDie);
              yield* writeOnce(agent);
              yield* Queue.offer(wrote, agent.goalTask.id);
              return yield* Effect.never;
            }),
        });
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a"), goalTask("b")]);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Queue.take(wrote);
            yield* Queue.take(wrote);
            // Starting up marks the cut-off chat runs failed. Whether b's last write ran is unknown;
            // its next run hears of the call, nobody is asked.
            yield* chatRun("run-a", "failed");
            yield* chatRun("run-b", "failed");
            return board;
          }),
        );
        const worktreeOf = (goalTaskId: string) =>
          path.join(fixture.worktrees, board.goalInstanceId, goalTaskId);
        yield* Scope.close(crashed, Exit.void);

        const continued = yield* Ref.make<ReadonlyArray<GoalTaskAgentRun>>([]);
        const second = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(continued, (list) => [...list, agent]);
              yield* writeOnce(agent);
              return finished;
            }),
        });
        yield* second(
          Effect.gen(function* () {
            yield* waitForGoalTasks(board.sessionId, allDone);
            expect(
              yield* (yield* DeveloperDecisions).forGoal(board.sessionId, board.goalInstanceId),
            ).toEqual([]);
          }),
        );
        // Each Goal task continued its earlier conversation in the same worktree and did not write again.
        const runs = yield* Ref.get(continued);
        expect(
          runs
            .map((agent) => [
              agent.goalTask.id,
              Option.isSome(agent.previousRun),
              agent.worktree.toolRoot,
            ])
            .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        ).toEqual([
          ["a", true, worktreeOf("a")],
          ["b", true, worktreeOf("b")],
        ]);
        expect((yield* Ref.get(writes)).toSorted()).toEqual(["a", "b"]);
        expect(yield* goalFile(fixture, board.goalInstanceId, "a.out")).toBe("a");
        expect(yield* goalFile(fixture, board.goalInstanceId, "b.out")).toBe("b");
      }),
    gitTimeout,
  );

  it.effect(
    "restarts with a running Goal task whose notes changed, continuing the attempt it started",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, {
          // The first owner's Goal task never finishes: the owner stops while it runs.
          agent: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
        });
        const goal = yield* first(
          Effect.gen(function* () {
            const goal = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalOrchestration).start(goal.sessionId);
            yield* Deferred.await(started);
            // A change made while the attempt runs waits on the Goal task for its next attempt.
            yield* (yield* GoalTaskAttempts).updateProgress(
              goal.goalInstanceId,
              "a",
              (current) => ({
                ...current,
                notes: [...current.notes, "use the new name"],
              }),
            );
            return goal;
          }),
        );
        yield* Scope.close(firstScope, Exit.void);

        const second = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* second(waitForGoalTasks(goal.sessionId, allDone));
      }),
    gitTimeout,
  );

  it.effect(
    "starts with a board whose attempt cannot be recovered, running the other boards",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, {
          agent: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
        });
        const broken = yield* first(
          Effect.gen(function* () {
            const goal = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalOrchestration).start(goal.sessionId);
            yield* Deferred.await(started);
            // The Goal task's stored notes no longer read, so its attempt cannot be offered again.
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE goal_tasks SET notes_json = '{"note": 1}'
              WHERE goal_instance_id = ${goal.goalInstanceId}`.pipe(Effect.orDie);
            return goal;
          }),
        );
        yield* Scope.close(firstScope, Exit.void);

        const second = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: () => Effect.succeed(finished),
        });
        yield* second(
          Effect.gen(function* () {
            const other = yield* executingSession(broken.projectId, [goalTask("b")]);
            yield* (yield* GoalOrchestration).start(other.sessionId);
            yield* waitForGoalTasks(other.sessionId, allDone);
            const health = yield* (yield* GoalOrchestrationHealth).get(broken.goalInstanceId);
            expect(SupervisedRetryHealth.guards.Healthy(health)).toBe(false);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps waits for a protected merge and another Goal across a restart, and continues each on its answer",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const ran = yield* Ref.make<ReadonlyArray<string>>([]);
        const agent = (run: GoalTaskAgentRun) =>
          Effect.as(
            Ref.update(ran, (ids) => [...ids, run.goalTask.id]),
            finished,
          );
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, { cores: 4, agent });
        const goals = yield* first(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const scheduler = yield* GoalScheduler;
            // Goal U's Goal task has an earlier run that was cut off: it continues without asking.
            const goalU = yield* executingPlan(fixture, [goalTask("u")]);
            yield* chatRun("run-0", "failed");
            yield* (yield* GoalTaskAttempts).registerRun(
              { goalInstanceId: goalU.goalInstanceId, goalTaskId: "u", attemptNo: 1 },
              1,
              { runId: "run-0", traceAttemptId: null },
              [],
            );
            yield* goalOrchestration.start(goalU.sessionId);
            // Goal M finishes, but main is protected: a person picks how it merges.
            const goalM = yield* executingSession(goalU.projectId, [goalTask("m")]);
            yield* goalOrchestration.start(goalM.sessionId);
            // Goal W waits for Goal M to merge.
            const goalW = yield* executingSession(goalU.projectId, [goalTask("w")]);
            yield* (yield* GoalMergeSettingsStore).register({
              goalInstanceId: goalW.goalInstanceId,
              targetBranch: "main",
            });
            yield* scheduler.setDependencies(goalW.goalInstanceId, [goalM.goalInstanceId]);
            yield* goalOrchestration.start(goalW.sessionId);

            // U finished without a person: only its merge into the protected branch waits.
            yield* waitForGoalTasks(goalU.sessionId, allDone);
            yield* eventually(mergeOf(goalU.goalInstanceId), mergeIs("AwaitingDecision"));
            yield* eventually(mergeOf(goalM.goalInstanceId), mergeIs("AwaitingDecision"));
            return { goalU, goalM, goalW };
          }),
        );
        yield* Scope.close(firstScope, Exit.void);
        expect((yield* Ref.get(ran)).toSorted()).toEqual(["m", "u"]);

        const second = yield* openBoardOwner(fixture, yield* Effect.scope, { cores: 4, agent });
        yield* second(
          Effect.gen(function* () {
            const { goalU, goalM, goalW } = goals;
            const goalOrchestration = yield* GoalOrchestration;
            const decisions = yield* DeveloperDecisions;
            const waiting = yield* Effect.forEach(
              [goalU, goalM, goalW],
              (goal) => decisions.pending(goal.sessionId),
              { concurrency: 1 },
            );
            expect(
              waiting.map((requests) =>
                requests.map((request) => [request.goalTaskId, tagOf(request.kind)]),
              ),
            ).toEqual([
              [[goalWideDecisionId, "ProtectedBranchMerge"]],
              [[goalWideDecisionId, "ProtectedBranchMerge"]],
              [],
            ]);
            expect(yield* (yield* GoalScheduler).waitingOn(goalW.goalInstanceId)).toEqual([
              goalM.goalInstanceId,
            ]);

            const protectedMerge = waiting[1][0];
            // W still waits: M has not merged.
            expect((yield* Ref.get(ran)).toSorted()).toEqual(["m", "u"]);

            yield* decisions.answer({
              ...protectedMerge,
              answer: DecisionAnswer.cases.ProtectedBranchMerge.make({ choice: "manual_merge" }),
            });
            yield* goalOrchestration.poke(goalM.goalInstanceId);
            yield* eventually(mergeOf(goalM.goalInstanceId), mergeIs("ManualMerge"));
            yield* waitForGoalTasks(goalW.sessionId, allDone);
          }),
        );
        expect((yield* Ref.get(ran)).toSorted()).toEqual(["m", "u", "w"]);
      }),
    gitTimeout,
  );

  it.effect(
    "sends an amendment to a running Goal task, which continues with the changed Goal task",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const runs = yield* Queue.unbounded<GoalTaskAgentRun>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent);
              yield* Deferred.await(release);
              yield* write(agent, "a.txt", `${agent.goalTask.title}\n`);
              return finished;
            }),
        });
        const goalInstanceId = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalStates = yield* GoalStates;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            expect(yield* Queue.take(runs)).toMatchObject({ attemptNo: 1, notes: [] });

            yield* goalStates.writeGoal(board.sessionId, { ...goalInput, statement: "Run v2" });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            const view = Effect.map(
              (yield* BoardEdits).view(board.sessionId),
              Option.getOrUndefined,
            );
            yield* eventually(view, (found) => found?.goalChange !== null);
            yield* (yield* BoardEdits).applyGoalChange(
              board.sessionId,
              [
                GoalChangeVerdict.cases.Amend.make({
                  goalTaskId: "a",
                  patch: { title: "Goal task a v2" },
                  note: "The Goal now wants v2.",
                }),
              ],
              plannerRun,
            );
            expect(yield* Queue.take(runs)).toMatchObject({
              attemptNo: 2,
              goalTask: { title: "Goal task a v2" },
              notes: ["The Goal now wants v2."],
            });
            yield* Deferred.succeed(release, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            return board.goalInstanceId;
          }),
        );
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("Goal task a v2");
      }),
    gitTimeout,
  );

  it.effect(
    "does not merge work verified before the Goal task was amended during its verification",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const verifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a.txt", `${agent.goalTask.title}\n`), finished),
          verify: (input) =>
            Effect.gen(function* () {
              // The first verification is still running when the Goal task changes.
              if (input.goalTask.title === "Goal task a") {
                yield* Deferred.succeed(verifying, undefined);
                yield* Deferred.await(releaseVerify);
              }
              return passed;
            }),
        });
        const goalInstanceId = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalStates = yield* GoalStates;
            const boardEdits = yield* BoardEdits;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(verifying);

            yield* goalStates.writeGoal(board.sessionId, { ...goalInput, statement: "Run v2" });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            const view = Effect.map(boardEdits.view(board.sessionId), Option.getOrUndefined);
            yield* eventually(view, (found) => found?.goalChange !== null);
            yield* boardEdits.applyGoalChange(
              board.sessionId,
              [
                GoalChangeVerdict.cases.Amend.make({
                  goalTaskId: "a",
                  patch: { title: "Goal task a v2" },
                  note: "The Goal now wants v2.",
                }),
              ],
              plannerRun,
            );
            yield* Deferred.succeed(releaseVerify, undefined);
            const goalTasks = yield* waitForGoalTasks(board.sessionId, allDone);
            expect(goalTasks[0]?.title).toBe("Goal task a v2");
            return board.goalInstanceId;
          }),
        );
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("Goal task a v2");
      }),
    gitTimeout,
  );

  it.effect(
    "names a running Goal task's folder and branch, and none for a Goal task without a folder",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const verifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a.txt", `${agent.goalTask.title}\n`), finished),
          verify: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(verifying, undefined);
              yield* Deferred.await(releaseVerify);
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const boardEdits = yield* BoardEdits;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(verifying);

            const folder = yield* boardEdits.goalTaskFolder(board.sessionId, "a");
            expect(Option.getOrThrow(folder).branch).toBe(
              `ctx/goal-task/${board.goalInstanceId}/a`,
            );
            expect(Option.getOrThrow(folder).folder).toContain(board.goalInstanceId);
            // A Goal task the board never started has no folder.
            expect(
              Option.isNone(yield* boardEdits.goalTaskFolder(board.sessionId, "missing")),
            ).toBe(true);

            yield* Deferred.succeed(releaseVerify, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a Goal task's notes when the owner died after opening its attempt and before starting it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<GoalTaskAgentRun>();
        const agent = (run: GoalTaskAgentRun) => Effect.as(Queue.offer(runs, run), finished);
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, { agent });
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [goalTask("a")]);
            const attempts = yield* GoalTaskAttempts;
            // Goal orchestration assigned the Goal task with a person's note and opened its attempt, then died
            // before the attempt's workflow started.
            yield* (yield* GoalStates).transitionGoalTask(
              board.sessionId,
              { goalTaskId: "a", from: "ready", to: "in_progress" },
              plannerRun,
            );
            yield* attempts.updateProgress(board.goalInstanceId, "a", (current) => ({
              ...current,
              notes: ["A person found the earlier work missing."],
            }));
            yield* attempts.open({
              goalInstanceId: board.goalInstanceId,
              goalTaskId: "a",
              attemptNo: 1,
              goalVersion: 1,
              planVersion: 1,
            });
            return board;
          }),
        );
        yield* Scope.close(firstScope, Exit.void);

        const second = yield* openBoardOwner(fixture, yield* Effect.scope, { agent });
        yield* second(
          waitForGoalTasks(
            board.sessionId,
            (goalTasks) => status(goalTasks, "a") !== "in_progress",
          ),
        );
        expect(yield* Queue.take(runs)).toMatchObject({
          attemptNo: 1,
          notes: ["A person found the earlier work missing."],
        });
      }),
    gitTimeout,
  );

  it.effect(
    "suspending a Goal task in retry backoff drops its timer, so the board reads all suspended",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [goalTask("a")]);
            const attempts = yield* GoalTaskAttempts;
            const boardEdits = yield* BoardEdits;
            yield* attempts.updateProgress(board.goalInstanceId, "a", (current) => ({
              ...current,
              notBefore: Number.MAX_SAFE_INTEGER,
              reason: GoalTaskPendingReason.cases.RetryBackoff.make({
                failure: GoalTaskFailure.cases.GoalBranchKeptMoving.make({}),
              }),
            }));
            yield* boardEdits.applyIntent(
              board.sessionId,
              BoardIntent.cases.Suspend.make({ goalTaskId: "a" }),
              BoardAuthor.cases.User.make({}),
            );
            const progress = yield* attempts.progress(board.goalInstanceId, "a");
            expect([progress.notBefore, progress.reason]).toEqual([null, null]);
            const view = Option.getOrThrow(yield* boardEdits.view(board.sessionId));
            expect(view.allGoalTasksSuspended).toBe(true);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "starts a Goal task whose work a new Plan replaces on a fresh progress",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [goalTask("a"), goalTask("b")]);
            const attempts = yield* GoalTaskAttempts;
            const failing = (goalTaskId: string) =>
              attempts.updateProgress(board.goalInstanceId, goalTaskId, (current) => ({
                ...current,
                failureStreak: 3,
                notes: ["An earlier note."],
              }));
            yield* failing("a");
            yield* failing("b");

            yield* (yield* GoalStates).writePlan(
              board.sessionId,
              {
                summary: "Goal tasks",
                goalTasks: [{ ...goalTask("a"), description: "Do a differently" }, goalTask("b")],
                risks: [],
                openQuestions: [],
                status: "ready",
              },
              plannerRun,
            );
            const renewed = yield* attempts.progress(board.goalInstanceId, "a");
            expect([renewed.failureStreak, renewed.generation, renewed.notes.length]).toEqual([
              0, 2, 1,
            ]);
            // A Goal task whose work stays the same keeps its progress.
            expect(yield* attempts.progress(board.goalInstanceId, "b")).toMatchObject({
              failureStreak: 3,
              generation: 1,
              notes: ["An earlier note."],
            });
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "leaves a Goal task the planner did not replan waiting for the user",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [goalTask("a"), goalTask("b")]);
            const attempts = yield* GoalTaskAttempts;
            const goalStates = yield* GoalStates;
            yield* Effect.forEach(
              ["a", "b"],
              (goalTaskId) =>
                Effect.andThen(
                  attempts.updateProgress(board.goalInstanceId, goalTaskId, (current) => ({
                    ...current,
                    reason: GoalTaskPendingReason.cases.ReplanRequested.make({ failure: null }),
                  })),
                  goalStates.transitionGoalTask(
                    board.sessionId,
                    { goalTaskId, from: "ready", to: "blocked" },
                    plannerRun,
                  ),
                ),
              { concurrency: 1 },
            );
            // The planner's run moved one Goal task back; the other stays blocked.
            yield* goalStates.transitionGoalTask(
              board.sessionId,
              { goalTaskId: "b", from: "blocked", to: "ready" },
              plannerRun,
            );

            yield* (yield* GoalOrchestration).replanUnanswered(board.sessionId);
            expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toMatchObject({
              _tag: "ReplanRequested",
              awaitingUser: true,
            });
            expect((yield* attempts.progress(board.goalInstanceId, "b")).reason).not.toHaveProperty(
              "awaitingUser",
            );
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs a Goal task the planner added only once the user approves it when the project asks",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<string>();
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent.goalTask.id);
              if (agent.goalTask.id === "a") yield* Deferred.await(releaseA);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            expect(yield* Queue.take(runs)).toBe("a");

            yield* plannerAdds(board.sessionId, "b");
            const added = goalTaskOf(
              (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks,
              "b",
            );
            expect([added?.status, added?.approval?.requestedBy]).toEqual([
              "backlog",
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            ]);
            // The approved Goal task keeps running and finishes; the waiting one is never assigned.
            yield* Deferred.succeed(releaseA, undefined);
            const waiting = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "done",
            );
            expect(goalTaskOf(waiting, "b")?.status).toBe("backlog");
            expect(yield* Queue.size(runs)).toBe(0);

            yield* (yield* BoardEdits).applyIntent(
              board.sessionId,
              BoardIntent.cases.Approve.make({ goalTaskId: "b" }),
              user,
            );
            expect(yield* Queue.take(runs)).toBe("b");
            const goalTasks = yield* waitForGoalTasks(board.sessionId, allDone);
            expect(goalTaskOf(goalTasks, "b")?.approval).toBeUndefined();
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs the Goal tasks a planner wrote while planning once the Plan is approved, though the board stayed active",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<string>();
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent.goalTask.id);
              if (agent.goalTask.id === "a") yield* Deferred.await(releaseA);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            const goalStates = yield* GoalStates;
            yield* goalOrchestration.start(board.sessionId);
            expect(yield* Queue.take(runs)).toBe("a");

            // Back in planning the board stays active while the planner rewrites the Plan.
            yield* goalStates.move(board.sessionId, "goal");
            yield* goalStates.writePlan(
              board.sessionId,
              {
                summary: "Goal tasks",
                goalTasks: [goalTask("a"), goalTask("b")],
                risks: [],
                openQuestions: [],
                status: "ready",
              },
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            );
            const written = goalTaskOf(
              (yield* goalStates.get(board.sessionId)).plan!.goalTasks,
              "b",
            );
            expect(written?.approval).toBeUndefined();

            // Approving the Plan approves the Goal tasks written with it.
            yield* goalStates.move(board.sessionId, "run");
            yield* goalOrchestration.poke(board.goalInstanceId);
            expect(yield* Queue.take(runs)).toBe("b");
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "approves the Goal tasks a planner adds as the project's permission mode says",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const reviewed = yield* Queue.unbounded<ReadonlyArray<string>>();
        // Goal task a runs until the end, so the Goal does not complete while Goal tasks are added.
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            agent.goalTask.id === "a"
              ? Effect.as(Deferred.await(releaseA), finished)
              : Effect.succeed(finished),
          reviewGoalTasks: (request) =>
            Effect.as(
              Queue.offer(
                reviewed,
                request.goalTasks.map((goalTask) => goalTask.id),
              ),
              Option.some({ decision: "ask" as const, reason: "The Goal never asked for c." }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const projects = yield* Projects;
            const goalOrchestration = yield* GoalOrchestration;
            yield* projects.setPermissionMode(board.projectId, "full");
            yield* goalOrchestration.start(board.sessionId);
            // full: a Goal task the planner adds runs without anyone approving it.
            yield* plannerAdds(board.sessionId, "b");
            const approved = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "b") === "done",
            );
            expect(goalTaskOf(approved, "b")?.approval).toBeUndefined();

            // auto: the reviewer judges it and leaves it to the user with the reason.
            yield* projects.setPermissionMode(board.projectId, "auto");
            yield* plannerAdds(board.sessionId, "c");
            expect(yield* Queue.take(reviewed)).toEqual(["c"]);
            const left = yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => goalTaskOf(goalTasks, "c")?.approval?.review !== undefined,
            );
            expect(goalTaskOf(left, "c")).toMatchObject({
              status: "backlog",
              approval: { review: { decision: "ask", reason: "The Goal never asked for c." } },
            });
            yield* (yield* BoardEdits).applyIntent(
              board.sessionId,
              BoardIntent.cases.Approve.make({ goalTaskId: "c" }),
              user,
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "c") === "done",
            );
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForGoalTasks(board.sessionId, allDone);
            // A reviewed Goal task is not reviewed again.
            expect(yield* Queue.size(reviewed)).toBe(0);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "stops waking the planner after three rounds without a newly met expected result until the user speaks",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.succeed(
              VerificationResult.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [goalTask("a")]);
              yield* (yield* Projects).setPermissionMode(board.projectId, "full");
              const goalOrchestration = yield* GoalOrchestration;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.plannerRequests.pipe(
                Stream.filter((request) => request.reasons.includes("expected_results_open")),
                Stream.runForEach((request) => Queue.offer(heard, request.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              // Each round the planner adds a Goal task for the expected result, which is judged not met
              // again.
              yield* Effect.forEach(
                ["fix1", "fix2", "fix3"],
                (id) => Effect.andThen(Queue.take(heard), plannerAdds(board.sessionId, id)),
                { discard: true, concurrency: 1 },
              );
              const stalled = Effect.map(
                (yield* BoardEdits).view(board.sessionId),
                Option.exists((view) => view.plannerStalled),
              );
              yield* eventually(stalled, (found) => found);
              expect(yield* Queue.size(heard)).toBe(0);

              // The user's statement is the direction it waited for: the planner is woken again.
              yield* goalOrchestration.resumePlanner(board.sessionId);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              expect(yield* stalled).toBe(false);
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "shows why an expected result verification ended without a verdict and verifies it again when asked",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const chosen = yield* Ref.make(false);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: (input) =>
            Effect.map(Ref.get(chosen), (model) =>
              model
                ? VerificationResult.Passed({
                    evidence: [`expected result ${input.expectedResult.id} met`],
                  })
                : VerificationResult.Failed({
                    failure: VerdictFailure.cases.ModelSelectionRequired.make({}),
                  }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            const unjudged = Effect.map(
              (yield* BoardEdits).view(board.sessionId),
              (view) => Option.getOrUndefined(view)?.unjudgedExpectedResults ?? [],
            );
            expect(yield* eventually(unjudged, (found) => found.length > 0)).toEqual([
              {
                expectedResultId: "O1",
                failure: VerdictFailure.cases.ModelSelectionRequired.make({}),
                needsUser: true,
              },
            ]);

            // The user picked a verifier model and asks again.
            yield* Ref.set(chosen, true);
            yield* goalOrchestration.rerunUnjudgedVerifications(board.sessionId);
            const [verdict] = yield* eventually(
              (yield* ExpectedResultVerdicts).latest(board.goalInstanceId),
              (latest) => latest.length > 0,
            );
            expect(verdict).toMatchObject({ expectedResultId: "O1", met: true });
            expect(yield* unjudged).toEqual([]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a Goal task whose verification ended without a verdict in verify instead of re-running its agent",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const agentRuns = yield* Ref.make(0);
        const goalTaskFailure = yield* Ref.make<VerdictFailure | null>(
          VerdictFailure.cases.NotFinished.make({ code: "provider_quota_exhausted" }),
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.as(Ref.update(agentRuns, Num.increment), finished),
          verify: () =>
            Effect.map(Ref.get(goalTaskFailure), (failure) =>
              failure === null ? passed : VerificationResult.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [goalTask("a")]);
              const goalOrchestration = yield* GoalOrchestration;
              const boardEdits = yield* BoardEdits;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.plannerRequests.pipe(
                Stream.filter((request) => request.reasons.includes("verifications_unjudged")),
                Stream.runForEach((request) => Queue.offer(heard, request.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              const viewOf = Effect.map(boardEdits.view(board.sessionId), Option.getOrUndefined);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              const firstView = yield* viewOf;
              expect(firstView?.goalTasks.find((entry) => entry.goalTaskId === "a")).toMatchObject({
                status: "verify",
                failures: 0,
              });
              expect(firstView?.unjudgedGoalTasks).toEqual([
                {
                  goalTaskId: "a",
                  failure: VerdictFailure.cases.NotFinished.make({
                    code: "provider_quota_exhausted",
                  }),
                  needsUser: true,
                },
              ]);
              expect(yield* Ref.get(agentRuns)).toBe(1);
              expect(
                yield* Effect.flip(boardEdits.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardIntentRefused",
                reason: "needs_user",
              });

              // The user switched the account and asked again; now the provider limits requests.
              yield* Ref.set(
                goalTaskFailure,
                VerdictFailure.cases.NotFinished.make({ code: "provider_rate_limited" }),
              );
              yield* goalOrchestration.rerunUnjudgedVerifications(board.sessionId);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              expect((yield* viewOf)?.unjudgedGoalTasks).toMatchObject([
                { goalTaskId: "a", needsUser: false },
              ]);
              expect(yield* Ref.get(agentRuns)).toBe(1);

              // A failure that passes: the planner checks the Goal task again without re-coding it.
              yield* Ref.set(goalTaskFailure, null);
              expect(yield* boardEdits.rerunUnjudgedVerifications(board.sessionId)).toEqual({
                rerun: 1,
              });
              yield* waitForGoalTasks(
                board.sessionId,
                (goalTasks) => status(goalTasks, "a") === "done",
              );
              expect((yield* viewOf)?.unjudgedGoalTasks).toEqual([]);
              expect(yield* Ref.get(agentRuns)).toBe(1);
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "tells the planner about an expected result verification without a verdict, which it verifies again unless only the user can unblock it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const verificationFailure = yield* Ref.make<VerdictFailure | null>(
          VerdictFailure.cases.NotFinished.make({ code: "provider_quota_exhausted" }),
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: (input) =>
            Effect.map(Ref.get(verificationFailure), (failure) =>
              failure === null
                ? VerificationResult.Passed({
                    evidence: [`expected result ${input.expectedResult.id} met`],
                  })
                : VerificationResult.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [goalTask("a")]);
              const goalOrchestration = yield* GoalOrchestration;
              const boardEdits = yield* BoardEdits;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.plannerRequests.pipe(
                Stream.filter((request) => request.reasons.includes("verifications_unjudged")),
                Stream.runForEach((request) => Queue.offer(heard, request.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              const unjudged = Effect.map(
                boardEdits.view(board.sessionId),
                (view) => Option.getOrUndefined(view)?.unjudgedExpectedResults ?? [],
              );
              // The verifier's account limit is spent: the planner hears of it, but only the user
              // can unblock it, so the planner's reverify is refused.
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              expect(yield* unjudged).toEqual([
                {
                  expectedResultId: "O1",
                  failure: VerdictFailure.cases.NotFinished.make({
                    code: "provider_quota_exhausted",
                  }),
                  needsUser: true,
                },
              ]);
              expect(yield* waitingCalls(board.sessionId)).toMatchObject([
                { reasons: '["verifications_unjudged"]' },
              ]);
              expect(
                yield* Effect.flip(boardEdits.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardIntentRefused",
                reason: "needs_user",
              });

              // The user switched the account and asked again; now the provider limits requests.
              yield* Ref.set(
                verificationFailure,
                VerdictFailure.cases.NotFinished.make({ code: "provider_rate_limited" }),
              );
              yield* goalOrchestration.rerunUnjudgedVerifications(board.sessionId);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              expect(yield* unjudged).toMatchObject([{ expectedResultId: "O1", needsUser: false }]);

              // A failure that passes: the planner verifies it again itself.
              yield* Ref.set(verificationFailure, null);
              expect(yield* boardEdits.rerunUnjudgedVerifications(board.sessionId)).toEqual({
                rerun: 1,
              });
              const [verdict] = yield* eventually(
                (yield* ExpectedResultVerdicts).latest(board.goalInstanceId),
                (latest) => latest.length > 0,
              );
              expect(verdict).toMatchObject({ expectedResultId: "O1", met: true });
              expect(
                yield* Effect.flip(boardEdits.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardIntentRefused",
                reason: "nothing_to_reverify",
              });
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "tells the planner about a Goal-level verification without a verdict and lets it verify the Goal again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const goalFailure = yield* Ref.make<VerdictFailure | null>(
          VerdictFailure.cases.NotFinished.make({ code: "provider_failed" }),
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyGoal: () =>
            Effect.map(Ref.get(goalFailure), (failure) =>
              failure === null ? passed : VerificationResult.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const goalOrchestration = yield* GoalOrchestration;
            const boardEdits = yield* BoardEdits;
            yield* goalOrchestration.start(board.sessionId);
            const unjudgedGoal = Effect.map(
              boardEdits.view(board.sessionId),
              (view) => Option.getOrUndefined(view)?.unjudgedGoal ?? null,
            );
            expect(yield* eventually(unjudgedGoal, (found) => found !== null)).toEqual({
              failure: VerdictFailure.cases.NotFinished.make({ code: "provider_failed" }),
              needsUser: false,
            });
            // Not work that failed: the planner is told to verify it again, not to add Goal tasks.
            expect(
              yield* eventually(waitingCalls(board.sessionId), (calls) => calls.length > 0),
            ).toMatchObject([{ reasons: '["verifications_unjudged"]' }]);
            yield* Ref.set(goalFailure, null);
            expect(yield* boardEdits.rerunUnjudgedVerifications(board.sessionId)).toEqual({
              rerun: 1,
            });
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "takes a Goal-level verification that failed at an earlier Goal branch head as one the merge verifies again",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.as(Deferred.await(release), finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            const boardEdits = yield* BoardEdits;
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            yield* goalOrchestration.start(board.sessionId);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "in_progress",
            );
            const rejectedAt = (head: string) =>
              GoalMergeState.cases.VerifyFailed.make({
                head,
                verdict: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              });
            const merge = Effect.map(
              boardEdits.view(board.sessionId),
              (view) => Option.getOrUndefined(view)?.mergeSettings?.merge ?? null,
            );
            // Rejected at a head the Goal branch moved on from: the Goal tasks added since are checked
            // at merge, so the planner is not told to add more and the board shows no failure.
            yield* mergeSettingsStore.setMerge(board.goalInstanceId, rejectedAt("0".repeat(40)));
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* Effect.sleep("300 millis");
            expect(yield* waitingCalls(board.sessionId)).toEqual([]);
            expect(yield* merge).toBeNull();

            // Rejected at the head it has now: the planner adds Goal tasks to fix it.
            const head = yield* git(
              fixture.project,
              "rev-parse",
              `ctx/goal/${board.goalInstanceId}`,
            );
            yield* mergeSettingsStore.setMerge(board.goalInstanceId, rejectedAt(head));
            yield* goalOrchestration.poke(board.goalInstanceId);
            expect(
              yield* eventually(waitingCalls(board.sessionId), (calls) => calls.length > 0),
            ).toMatchObject([{ reasons: '["goal_unverified"]' }]);
            expect(yield* merge).toMatchObject({ _tag: "VerifyFailed", head });
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "counts splits in splitDepth and refuses a split past depth 2, leaving the board as it was",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.as(Deferred.await(release), finished),
        });
        yield* run(
          Effect.gen(function* () {
            // Goal task b waits for a, which never finishes, so b and its parts stay idle.
            const board = yield* executingPlan(fixture, [
              goalTask("a"),
              { ...goalTask("b"), dependsOn: ["a"] },
            ]);
            const boardEdits = yield* BoardEdits;
            const goalStates = yield* GoalStates;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "a") === "in_progress",
            );
            const part = (title: string) => ({
              title,
              description: `Do ${title}`,
              dependsOn: [],
              acceptanceCriteria: [`${title} works`],
              expectedResults: ["O1"],
            });
            const goalTasks = Effect.map(
              goalStates.get(board.sessionId),
              (s) => s.plan?.goalTasks ?? [],
            );
            const depthOf = (id: string) =>
              Effect.map(goalTasks, (found) => goalTaskOf(found, id)?.splitDepth);

            const first = yield* boardEdits.splitGoalTask(
              board.sessionId,
              "b",
              [part("b1"), part("b2")],
              plannerRun,
            );
            expect(yield* Effect.forEach(first.goalTaskIds, depthOf, { concurrency: 1 })).toEqual([
              1, 1,
            ]);
            const second = yield* boardEdits.splitGoalTask(
              board.sessionId,
              first.goalTaskIds[0] ?? "",
              [part("b1x")],
              plannerRun,
            );
            expect(yield* Effect.forEach(second.goalTaskIds, depthOf, { concurrency: 1 })).toEqual([
              2,
            ]);

            const before = yield* goalStates.get(board.sessionId);
            const refused = yield* Effect.flip(
              boardEdits.splitGoalTask(
                board.sessionId,
                second.goalTaskIds[0] ?? "",
                [part("b1y")],
                plannerRun,
              ),
            );
            expect(refused).toMatchObject({
              _tag: "BoardIntentRefused",
              reason: "split_too_deep",
            });
            expect((yield* goalStates.get(board.sessionId)).plan).toEqual(before.plan);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    gitTimeout,
  );
});
