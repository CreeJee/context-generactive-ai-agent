import * as Num from "effect/Number";
import { Deferred, Effect, Layer, Option, Queue, Ref, Scope } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { BoardSettings } from "../../src/settings/board-settings.ts";
import {
  assignGoalTask,
  attemptResult,
  goalTask,
  executingBoard,
  boardFixture,
  boardTestLayer,
  goalTaskQueueOwner,
  replaceGoal,
  scriptedAgent,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { executionSubjects } from "../../src/goals/execution-subjects.ts";
import {
  GoalTaskAgentResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import {
  GoalTaskAttemptResult,
  GoalTaskAttempts,
} from "../../src/goal-board/goal-task-attempts.ts";
import { GoalTaskAttemptExecution } from "../../src/goal-board/goal-task-queue.ts";

type Owner = Layer.Success<ReturnType<typeof goalTaskQueueOwner>>;

/** Opens an owner over the fixture in its own scope; closing that scope is the owner stopping. */
const openOwner = (
  fixture: BoardFixture,
  agent: (run: GoalTaskAgentRun) => Effect.Effect<GoalTaskAgentResult>,
  scope: Scope.Scope,
) =>
  Effect.map(
    Layer.buildWithScope(goalTaskQueueOwner({ fixture, agent: scriptedAgent(agent) }), scope),
    (context) =>
      <A, E>(effect: Effect.Effect<A, E, Owner>) =>
        Effect.provideContext(effect, context),
  );

const finished: GoalTaskAgentResult = GoalTaskAgentResult.Finished({ report: "done" });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "runs no more Goal tasks at once than the concurrency setting, and a resize applies at once",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Queue.unbounded<string>();
        const release = yield* Deferred.make<void>();
        const running = yield* Ref.make(0);
        const peak = yield* Ref.make(0);
        const run = yield* openOwner(
          fixture,
          (agent) =>
            Effect.gen(function* () {
              const now = yield* Ref.updateAndGet(running, Num.increment);
              yield* Ref.update(peak, (max) => Math.max(max, now));
              yield* Queue.offer(started, agent.goalTask.id);
              yield* Deferred.await(release);
              yield* Ref.update(running, Num.decrement);
              return finished;
            }),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            // Two cores: the default is one Goal task at a time.
            const board = yield* executingBoard(fixture, [goalTask("a"), goalTask("b")]);
            const a = yield* assignGoalTask(board, "a");
            const b = yield* assignGoalTask(board, "b");
            const first = yield* Queue.take(started);
            expect(yield* Ref.get(peak)).toBe(1);

            // Saving the setting resizes the gate. The second Goal task takes the new permit while the
            // first still holds its own.
            yield* (yield* BoardSettings).setConcurrency(2);
            const second = yield* Queue.take(started);
            expect([first, second].toSorted()).toEqual(["a", "b"]);
            expect(yield* Ref.get(peak)).toBe(2);

            yield* Deferred.succeed(release, undefined);
            expect(GoalTaskAttemptResult.guards.Completed(yield* attemptResult(a))).toBe(true);
            expect(GoalTaskAttemptResult.guards.Completed(yield* attemptResult(b))).toBe(true);
          }),
        );
      }),
  );

  it.effect("completes an earlier Goal instance's Goal task as Superseded without running it", () =>
    Effect.gen(function* () {
      const fixture = yield* boardFixture;
      const elsewhere = yield* boardFixture;
      const ran = yield* Ref.make<ReadonlyArray<string>>([]);
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const run = yield* openOwner(
        fixture,
        (agent) =>
          Effect.gen(function* () {
            yield* Ref.update(ran, (ids) => [...ids, agent.goalTask.id]);
            if (agent.goalTask.id === "a") {
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
            }
            return finished;
          }),
        yield* Effect.scope,
      );
      const result = yield* run(
        Effect.gen(function* () {
          const board = yield* executingBoard(fixture, [goalTask("b")]);
          yield* assignGoalTask(yield* executingBoard(elsewhere, [goalTask("a")]), "a");
          // Another board's Goal task a holds the only permit, so b waits in the queue while its own
          // session, with nothing running, starts a new Goal.
          yield* Deferred.await(holding);
          const b = yield* assignGoalTask(board, "b");
          yield* replaceGoal(board.sessionId);
          yield* Deferred.succeed(release, undefined);
          return yield* attemptResult(b);
        }),
      );
      expect(result).toEqual(GoalTaskAttemptResult.cases.Superseded.make({}));
      expect(yield* Ref.get(ran)).toEqual(["a"]);
    }),
  );

  it.effect("tells a Goal task's agent whether the latest run is of its own generation", () =>
    Effect.gen(function* () {
      const fixture = yield* boardFixture;
      const told = yield* Queue.unbounded<{
        readonly attemptNo: number;
        readonly previousRun: GoalTaskAgentRun["previousRun"];
      }>();
      const run = yield* openOwner(
        fixture,
        (agent) =>
          Effect.gen(function* () {
            yield* agent.register({
              subagentRunId: `run-${agent.attemptNo}`,
              traceAttemptId: null,
            });
            yield* Queue.offer(told, {
              attemptNo: agent.attemptNo,
              previousRun: agent.previousRun,
            });
            return finished;
          }).pipe(Effect.orDie),
        yield* Effect.scope,
      );
      yield* run(
        Effect.gen(function* () {
          const board = yield* executingBoard(fixture, [goalTask("a")]);
          const attempts = yield* GoalTaskAttempts;
          const first = yield* assignGoalTask(board, "a");
          yield* attemptResult(first);
          expect(yield* Queue.take(told)).toEqual({ attemptNo: 1, previousRun: Option.none() });
          // The Goal task's next attempt is delivered as Goal orchestration delivers it, still in progress.
          const deliverNext = Effect.gen(function* () {
            const payload = {
              ...first,
              attemptNo: yield* attempts.nextAttemptNo(board.goalInstanceId, "a"),
            };
            yield* attempts.open(payload);
            yield* (yield* executionSubjects).record(
              yield* GoalTaskAttemptExecution.executionId(payload),
              { sessionId: board.sessionId, runId: null },
            );
            yield* GoalTaskAttemptExecution.execute(payload, { discard: true });
            yield* attemptResult(payload);
            return yield* Queue.take(told);
          });

          // Reassigned: the next attempt runs in a new conversation.
          yield* attempts.updateProgress(board.goalInstanceId, "a", (progress) => ({
            ...progress,
            generation: progress.generation + 1,
          }));
          expect(yield* deliverNext).toEqual({
            attemptNo: 2,
            previousRun: Option.some({
              subagentRunId: "run-1",
              redelivered: false,
              sameGeneration: false,
            }),
          });
          // The attempt after it stays in that conversation.
          expect(yield* deliverNext).toEqual({
            attemptNo: 3,
            previousRun: Option.some({
              subagentRunId: "run-2",
              redelivered: false,
              sameGeneration: true,
            }),
          });
        }),
      );
    }),
  );
});
