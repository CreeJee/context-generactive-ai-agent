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
  card,
  executingPlan,
  kanbanFixture,
  kanbanTestLayer,
  openKanbanOwner,
  waitForCards,
} from "../../src/testing/kanban.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { KanbanBoardActions } from "../../src/kanban/board-actions.ts";
import { CardAgentOutcome, CardVerdict, type CardAgentRun } from "../../src/kanban/card-agent.ts";
import { CardRuns } from "../../src/kanban/card-queue.ts";
import { VerdictFailure } from "../../src/kanban/failures.ts";
import { KanbanOrchestrator } from "../../src/kanban/orchestrator.ts";

const finished: CardAgentOutcome = CardAgentOutcome.Finished({ report: "done" });
const passed: CardVerdict = CardVerdict.Passed({ evidence: ["checked"] });
const rejected: CardVerdict = CardVerdict.Failed({
  failure: VerdictFailure.cases.Rejected.make({ note: "add.js is missing" }),
});
const user = BoardAuthor.cases.User.make({});

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

layer(kanbanTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "a verification that ends after its card was reopened leaves the new attempt's work alone and judges none of it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const verifying = yield* Deferred.make<void>();
        const reopened = yield* Deferred.make<void>();
        const verified = yield* Deferred.make<void>();
        const reports = yield* Ref.make<ReadonlyArray<string>>([]);
        const kept = yield* Ref.make<ReadonlyArray<string>>([]);
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              const file = (name: string) => path.join(agent.worktree.toolRoot, name);
              const report = CardAgentOutcome.Finished({ report: `attempt ${agent.attemptNo}` });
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
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(verifying);
            yield* (yield* KanbanBoardActions).reopenForMessage(
              board.sessionId,
              {
                goalInstanceId: board.goalInstanceId,
                cardId: "a",
                generation: 1,
                note: "add the other file too",
              },
              user,
            );
            yield* waitForCards(board.sessionId, (cards) => cards[0]?.status === "done");
          }),
        );
        expect(yield* Ref.get(kept)).toEqual(["attempt 2\n", "added\n"]);
        expect(yield* Ref.get(reports)).toEqual(["attempt 1", "attempt 2"]);
      }),
    gitTimeout,
  );

  it.effect(
    "a card reopened for a person's message goes on in the conversation of the agent it was sent to",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const runs = yield* Ref.make<
          ReadonlyArray<Pick<CardAgentRun, "attemptNo" | "generation" | "notes" | "previousRun">>
        >([]);
        const verdicts = yield* Ref.make(0);
        const secondStarted = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Effect.orDie(
                agent.register({ runId: `run-${agent.attemptNo}`, traceAttemptId: null }),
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
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(secondStarted);
            // The board can stop the agent once its run is kept with the card.
            const cardRuns = yield* CardRuns;
            yield* FiberMap.has(cardRuns.running, `${board.goalInstanceId}:a`).pipe(
              Effect.repeat({ until: (has) => has, schedule: Schedule.spaced("10 millis") }),
            );
            const actions = yield* KanbanBoardActions;
            const reopen = {
              goalInstanceId: board.goalInstanceId,
              cardId: "a",
              generation: 1,
              note: "The user wrote to you: keep add.js",
            };
            // The running attempt of the later conversation stops; the card waits to start again.
            expect(yield* actions.reopenForMessage(board.sessionId, reopen, user)).toEqual(
              Option.some("ready"),
            );
            yield* waitForCards(board.sessionId, (cards) => cards[0]?.status === "done");
            expect(yield* Ref.get(runs)).toEqual([
              { attemptNo: 1, generation: 1, notes: [], previousRun: Option.none() },
              {
                attemptNo: 2,
                generation: 2,
                notes: ["The verifier did not pass your last work: add.js is missing"],
                previousRun: Option.some({
                  runId: "run-1",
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
                  runId: "run-1",
                  redelivered: false,
                  sameGeneration: true,
                }),
              },
            ]);
            // A card whose work joined the Goal does not reopen.
            expect(yield* actions.reopenForMessage(board.sessionId, reopen, user)).toEqual(
              Option.none(),
            );
          }),
        );
      }),
    gitTimeout,
  );
});
