import * as Num from "effect/Number";
import { Deferred, Effect, Layer, Option, Queue, Ref, Scope } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { BoardSettings } from "../../src/config/board-settings.ts";
import {
  assignCard,
  attemptResult,
  card,
  executingBoard,
  boardFixture,
  boardTestLayer,
  cardQueueOwner,
  replaceGoal,
  scriptedAgent,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { executionSubjects } from "../../src/workflow/execution-subjects.ts";
import { CardAgentResult, type CardAgentRun } from "../../src/goal-board/card-agent.ts";
import { CardAttemptResult, CardAttempts } from "../../src/goal-board/card-attempts.ts";
import { CardAttemptExecution } from "../../src/goal-board/card-queue.ts";

type Owner = Layer.Success<ReturnType<typeof cardQueueOwner>>;

/** Opens an owner over the fixture in its own scope; closing that scope is the owner stopping. */
const openOwner = (
  fixture: BoardFixture,
  agent: (run: CardAgentRun) => Effect.Effect<CardAgentResult>,
  scope: Scope.Scope,
) =>
  Effect.map(
    Layer.buildWithScope(cardQueueOwner({ fixture, agent: scriptedAgent(agent) }), scope),
    (context) =>
      <A, E>(effect: Effect.Effect<A, E, Owner>) =>
        Effect.provideContext(effect, context),
  );

const finished: CardAgentResult = CardAgentResult.Finished({ report: "done" });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "runs no more cards at once than the concurrency setting, and a resize applies at once",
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
              yield* Queue.offer(started, agent.card.id);
              yield* Deferred.await(release);
              yield* Ref.update(running, Num.decrement);
              return finished;
            }),
          yield* Effect.scope,
        );
        yield* run(
          Effect.gen(function* () {
            // Two cores: the default is one card at a time.
            const board = yield* executingBoard(fixture, [card("a"), card("b")]);
            const a = yield* assignCard(board, "a");
            const b = yield* assignCard(board, "b");
            const first = yield* Queue.take(started);
            expect(yield* Ref.get(peak)).toBe(1);

            // Saving the setting resizes the gate. The second card takes the new permit while the
            // first still holds its own.
            yield* (yield* BoardSettings).setConcurrency(2);
            const second = yield* Queue.take(started);
            expect([first, second].toSorted()).toEqual(["a", "b"]);
            expect(yield* Ref.get(peak)).toBe(2);

            yield* Deferred.succeed(release, undefined);
            expect(CardAttemptResult.guards.Completed(yield* attemptResult(a))).toBe(true);
            expect(CardAttemptResult.guards.Completed(yield* attemptResult(b))).toBe(true);
          }),
        );
      }),
  );

  it.effect("completes an earlier Goal instance's card as Superseded without running it", () =>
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
            yield* Ref.update(ran, (ids) => [...ids, agent.card.id]);
            if (agent.card.id === "a") {
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
            }
            return finished;
          }),
        yield* Effect.scope,
      );
      const result = yield* run(
        Effect.gen(function* () {
          const board = yield* executingBoard(fixture, [card("b")]);
          yield* assignCard(yield* executingBoard(elsewhere, [card("a")]), "a");
          // Another board's card a holds the only permit, so b waits in the queue while its own
          // session, with nothing running, starts a new Goal.
          yield* Deferred.await(holding);
          const b = yield* assignCard(board, "b");
          yield* replaceGoal(board.sessionId);
          yield* Deferred.succeed(release, undefined);
          return yield* attemptResult(b);
        }),
      );
      expect(result).toEqual(CardAttemptResult.cases.Superseded.make({}));
      expect(yield* Ref.get(ran)).toEqual(["a"]);
    }),
  );

  it.effect("tells a card's agent whether the latest run is of its own generation", () =>
    Effect.gen(function* () {
      const fixture = yield* boardFixture;
      const told = yield* Queue.unbounded<{
        readonly attemptNo: number;
        readonly previousRun: CardAgentRun["previousRun"];
      }>();
      const run = yield* openOwner(
        fixture,
        (agent) =>
          Effect.gen(function* () {
            yield* agent.register({ runId: `run-${agent.attemptNo}`, traceAttemptId: null });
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
          const board = yield* executingBoard(fixture, [card("a")]);
          const attempts = yield* CardAttempts;
          const first = yield* assignCard(board, "a");
          yield* attemptResult(first);
          expect(yield* Queue.take(told)).toEqual({ attemptNo: 1, previousRun: Option.none() });
          // The card's next attempt is delivered as Goal orchestration delivers it, still in progress.
          const deliverNext = Effect.gen(function* () {
            const payload = {
              ...first,
              attemptNo: yield* attempts.nextAttemptNo(board.goalInstanceId, "a"),
            };
            yield* attempts.open(payload);
            yield* (yield* executionSubjects).record(
              yield* CardAttemptExecution.executionId(payload),
              { sessionId: board.sessionId, runId: null },
            );
            yield* CardAttemptExecution.execute(payload, { discard: true });
            yield* attemptResult(payload);
            return yield* Queue.take(told);
          });

          // Reassigned: the next attempt runs in a new conversation.
          yield* attempts.updateLadder(board.goalInstanceId, "a", (ladder) => ({
            ...ladder,
            generation: ladder.generation + 1,
          }));
          expect(yield* deliverNext).toEqual({
            attemptNo: 2,
            previousRun: Option.some({ runId: "run-1", redelivered: false, sameGeneration: false }),
          });
          // The attempt after it stays in that conversation.
          expect(yield* deliverNext).toEqual({
            attemptNo: 3,
            previousRun: Option.some({ runId: "run-2", redelivered: false, sameGeneration: true }),
          });
        }),
      );
    }),
  );
});
