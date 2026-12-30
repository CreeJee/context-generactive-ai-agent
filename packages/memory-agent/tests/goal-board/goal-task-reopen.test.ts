import * as Num from "effect/Number";
import {
  Array as Arr,
  Deferred,
  Effect,
  FiberMap,
  FileSystem,
  Option,
  Path,
  Ref,
  Schedule,
} from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import {
  goalTask,
  executingPlan,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
  waitForGoalTasks,
} from "../../src/testing/goal-board.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { BoardEdits } from "../../src/goal-board/board-edits.ts";
import {
  GoalTaskAgentResult,
  VerificationResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import { ActiveGoalTaskAgents } from "../../src/goal-board/goal-task-queue.ts";
import { VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";

const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });
const passed: VerificationResult = VerificationResult.Passed({ evidence: ["checked"] });
const rejected: VerificationResult = VerificationResult.Failed({
  failure: VerdictFailure.cases.Rejected.make({ note: "add.js is missing" }),
});
const user = BoardAuthor.cases.User.make({});

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "a verification that ends after its Goal task was reopened leaves the new attempt's work alone and judges none of it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const verifying = yield* Deferred.make<void>();
        const reopened = yield* Deferred.make<void>();
        const verified = yield* Deferred.make<void>();
        const reports = yield* Ref.make<ReadonlyArray<string>>([]);
        const kept = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              const file = (name: string) => path.join(agent.worktree.toolRoot, name);
              const report = GoalTaskAgentResult.Finished({ report: `attempt ${agent.attemptNo}` });
              yield* fs.writeFileString(file("work.txt"), `attempt ${agent.attemptNo}\n`);
              if (agent.attemptNo === 1) return report;
              yield* fs.writeFileString(file("added.txt"), "added\n");
              yield* Deferred.succeed(reopened, undefined);
              yield* Deferred.await(verified);
              // The clean-up after the earlier verification has had its time.
              yield* Effect.sleep("300 millis");
              yield* Ref.set(kept, [
                yield* fs.readFileString(file("work.txt")),
                yield* fs.readFileString(file("added.txt")),
              ]);
              return report;
            }).pipe(Effect.orDie),
          verify: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(reports, Arr.append(input.report));
              if (yield* Deferred.succeed(verifying, undefined)) {
                yield* Deferred.await(reopened);
                yield* Deferred.succeed(verified, undefined);
              }
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(verifying);
            yield* (yield* BoardEdits).reopenForMessage(
              board.sessionId,
              {
                goalInstanceId: board.goalInstanceId,
                goalTaskId: "a",
                generation: 1,
                note: "add the other file too",
              },
              user,
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => goalTasks[0]?.status === "done",
            );
          }),
        );
        expect(yield* Ref.get(kept)).toEqual(["attempt 2\n", "added\n"]);
        expect(yield* Ref.get(reports)).toEqual(["attempt 1", "attempt 2"]);
      }),
    gitTimeout,
  );

  it.effect(
    "a Goal task reopened for a person's message goes on in the conversation of the agent it was sent to",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Ref.make<
          ReadonlyArray<
            Pick<GoalTaskAgentRun, "attemptNo" | "generation" | "notes" | "previousRun">
          >
        >([]);
        const verdicts = yield* Ref.make(0);
        const secondStarted = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Effect.orDie(
                agent.register({ subagentRunId: `run-${agent.attemptNo}`, traceAttemptId: null }),
              );
              const { attemptNo, generation, notes, previousRun } = agent;
              const earlier = yield* Ref.getAndUpdate(
                runs,
                Arr.append({ attemptNo, generation, notes, previousRun }),
              );
              // The attempt after the rejection, in a new conversation, runs until it is stopped.
              if (earlier.length === 1) {
                yield* Deferred.succeed(secondStarted, undefined);
                return yield* Effect.never;
              }
              return finished;
            }),
          verify: () =>
            Effect.map(Ref.getAndUpdate(verdicts, Num.increment), (count) =>
              count === 0 ? rejected : passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(secondStarted);
            // The board can stop the agent once its run is kept with the Goal task.
            const goalTaskRuns = yield* ActiveGoalTaskAgents;
            yield* FiberMap.has(goalTaskRuns.running, `${board.goalInstanceId}:a`).pipe(
              Effect.repeat({ until: (has) => has, schedule: Schedule.spaced("10 millis") }),
            );
            const boardEdits = yield* BoardEdits;
            const reopen = {
              goalInstanceId: board.goalInstanceId,
              goalTaskId: "a",
              generation: 1,
              note: "The user wrote to you: keep add.js",
            };
            // The running attempt of the later conversation stops; the Goal task waits to start again.
            expect(yield* boardEdits.reopenForMessage(board.sessionId, reopen, user)).toEqual(
              Option.some("ready"),
            );
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => goalTasks[0]?.status === "done",
            );
            expect(yield* Ref.get(runs)).toEqual([
              { attemptNo: 1, generation: 1, notes: [], previousRun: Option.none() },
              {
                attemptNo: 2,
                generation: 2,
                notes: ["The verifier did not pass your last work: add.js is missing"],
                previousRun: Option.some({
                  subagentRunId: "run-1",
                  redelivered: false,
                  sameGeneration: false,
                }),
              },
              // Back in the first agent's conversation, from the message.
              {
                attemptNo: 3,
                generation: 1,
                notes: ["The user wrote to you: keep add.js"],
                previousRun: Option.some({
                  subagentRunId: "run-1",
                  redelivered: false,
                  sameGeneration: true,
                }),
              },
            ]);
            // A Goal task whose work joined the Goal does not reopen.
            expect(yield* boardEdits.reopenForMessage(board.sessionId, reopen, user)).toEqual(
              Option.none(),
            );
          }),
        );
      }),
    gitTimeout,
  );
});
