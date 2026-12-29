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
  card,
  chatRun,
  executingBoard,
  executingPlan,
  executingSession,
  git,
  goalInput,
  boardFixture,
  boardTestLayer,
  openBoardOwner,
  waitForCards,
  type BoardFixture,
} from "../../src/testing/goal-board.ts";
import { SqlClient } from "effect/sql";
import { AppEvents } from "../../src/events/app-events.ts";
import { LoopHealth } from "../../src/runtime/loop-health.ts";
import { Projects } from "../../src/projects/projects.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { BoardIntent } from "../../src/workflow/contracts.ts";
import { ExpectedResultLedger } from "../../src/workflow/expected-result-ledger.ts";
import { Workflows, type Card } from "../../src/workflow/workflow.ts";
import { GoalChangeVerdict, BoardActions } from "../../src/goal-board/board-actions.ts";
import {
  CardAgentResult,
  CardVerdict,
  type CardAgentRun,
  type ExpectedResultVerification,
} from "../../src/goal-board/card-agent.ts";
import { CardAttempts } from "../../src/goal-board/card-attempts.ts";
import {
  CardFailure,
  CardHoldReason,
  CardYieldReason,
  VerdictFailure,
} from "../../src/goal-board/failures.ts";
import { GoalMergeState, GoalSchedules } from "../../src/goal-board/goal-schedules.ts";
import {
  DecisionAnswer,
  goalDecisionCardId,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { tagOf } from "../../src/runtime/failure-tag.ts";
import { BoardHealth } from "../../src/goal-board/board-health.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";
import { ProjectScheduler } from "../../src/goal-board/scheduler.ts";

/**
 * Contracts that cross the Goal board slices: a real git project, owner
 * database, DurableQueue and workflow engine, with only the card agents and verifiers scripted.
 * Closing an owner's scope and opening another over the same files stands for a restart.
 */

const finished: CardAgentResult = CardAgentResult.Finished({ report: "done" });
const passed: CardVerdict = CardVerdict.Passed({ evidence: ["checked"] });
const plannerRun = BoardAuthor.cases.Run.make({ runId: "test-model" });

// These tests run real git repositories and worktrees; beside other test files they pass 5s.
const gitTimeout = { timeout: 30_000 };

const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  check.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("15 seconds"),
  );

/** Writes a file in the card's worktree, as the card's agent would. */
const writer = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (agent: CardAgentRun, file: string, text: string) =>
    fs.writeFileString(path.join(agent.worktree.toolRoot, file), text).pipe(Effect.orDie);
});

const status = (cards: ReadonlyArray<Card>, id: string) =>
  cards.find((card) => card.id === id)?.status;
const allDone = (cards: ReadonlyArray<Card>) =>
  cards.length > 0 && cards.every((card) => card.status === "done");

const mergeOf = (goalInstanceId: string) =>
  Effect.map(
    GoalSchedules.use((schedules) => schedules.get(goalInstanceId)),
    (found): GoalMergeState | null => Option.getOrNull(Option.map(found, (s) => s.merge)),
  );
const mergeIs =
  (tag: keyof typeof GoalMergeState.cases) =>
  (state: GoalMergeState | null): boolean =>
    GoalMergeState.guards[tag](state);

/** The board's calls that wait in a conversation, oldest first: their ids and reasons. */
const waitingCalls = (sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: string; readonly reasons: string }>`
      SELECT id, json_extract(payload, '$.reasons') AS reasons FROM app_notifications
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

/** The planner's run adds card `id` to the session's running board, as edit_plan does. */
const plannerAdds = Effect.fnUntraced(function* (sessionId: string, id: string) {
  const workflows = yield* Workflows;
  const planVersion = (yield* workflows.get(sessionId)).plan?.version ?? 0;
  yield* workflows.editPlan(
    sessionId,
    { planVersion, edits: [{ action: "add", card: card(id) }] },
    BoardAuthor.cases.Run.make({ runId: "planner-run" }),
  );
  // The planner's workflow tools tell the board its Plan changed.
  yield* (yield* AppEvents).publishSession(sessionId, "run-state");
});

const cardOf = (cards: ReadonlyArray<Card>, id: string) => cards.find((card) => card.id === id);

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "judges an expected result on the Goal branch once every card serving it is done, and records the verdict",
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
              yield* Effect.when(Deferred.await(releaseB), Effect.succeed(agent.card.id === "b"));
              yield* write(agent, `${agent.card.id}.txt`, `${agent.card.id}\n`);
              return finished;
            }),
          verifyExpectedResult: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(checks, (all) => [...all, input]);
              const present = yield* Effect.filter(["a", "b"], (id) =>
                fs.exists(path.join(input.checkout.toolRoot, `${id}.txt`)),
              );
              yield* Ref.set(seen, present);
              return passed;
            }).pipe(Effect.orDie),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a"), card("b")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            // One serving card done is not the expected result done.
            yield* waitForCards(board.sessionId, (cards) => status(cards, "a") === "done");
            expect(yield* Ref.get(checks)).toEqual([]);
            yield* Deferred.succeed(releaseB, undefined);
            const ledger = yield* ExpectedResultLedger;
            const [verdict] = yield* eventually(
              ledger.latest(board.goalInstanceId),
              (latest) => latest.length > 0,
            );
            expect(verdict).toMatchObject({
              expectedResultId: "O1",
              expectedResultText: "Cards are done",
              met: true,
              evidence: ["checked"],
              cards: [{ id: "a" }, { id: "b" }],
            });
            expect(verdict?.goalHead).toMatch(/^[0-9a-f]{40}$/);
            expect((yield* Ref.get(checks)).map((check) => check.cards.map((c) => c.id))).toEqual([
              ["a", "b"],
            ]);
            // It checked the Goal branch with both cards' work in it.
            expect(yield* Ref.get(seen)).toEqual(["a", "b"]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "holds a yielded card without penalty, frees its slot and wakes the planner with card_yielded",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const verified = yield* Ref.make<ReadonlyArray<string>>([]);
        // Two cores: one card runs at a time, so b runs only once a's slot is free.
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.succeed(
              agent.card.id === "a" && agent.generation === 1
                ? CardAgentResult.Yielded({
                    reason: CardYieldReason.cases.MissingPrerequisite.make({ note: "needs x" }),
                  })
                : finished,
            ),
          verify: (input) =>
            Effect.as(
              Ref.update(verified, (ids) => [...ids, input.card.id]),
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a"), card("b")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const attempts = yield* CardAttempts;
            const before = yield* attempts.ladder(board.goalInstanceId, "a");
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "a") === "blocked" && status(cards, "b") === "done",
            );
            expect(yield* Ref.get(verified)).not.toContain("a");
            const ladder = yield* attempts.ladder(board.goalInstanceId, "a");
            expect(CardHoldReason.guards.Yielded(ladder.reason)).toBe(true);
            expect(ladder.failureStreak).toBe(before.failureStreak);
            expect(ladder.generation).toBe(before.generation);
            const calls = yield* eventually(waitingCalls(board.sessionId), (rows) =>
              rows.some((row) => row.reasons.includes("card_yielded")),
            );
            expect(calls.some((row) => row.reasons.includes("card_yielded"))).toBe(true);
            const actions = yield* BoardActions;
            const author = BoardAuthor.cases.User.make({});
            // A refused move leaves the ladder as it was: no restart ran.
            yield* Effect.flip(
              actions.moveCard(
                board.sessionId,
                { cardId: "a", from: "ready", to: "backlog" },
                author,
              ),
            );
            const refused = yield* attempts.ladder(board.goalInstanceId, "a");
            expect(refused.generation).toBe(ladder.generation);
            expect(refused.reason).toEqual(ladder.reason);
            yield* actions.moveCard(
              board.sessionId,
              { cardId: "a", from: "blocked", to: "backlog" },
              author,
            );
            const restarted = yield* attempts.ladder(board.goalInstanceId, "a");
            expect(restarted.generation).toBe(ladder.generation + 1);
            expect(restarted.failureStreak).toBe(ladder.failureStreak);
            expect(restarted.reason).toBeNull();
            const moved = (yield* (yield* Workflows).get(board.sessionId)).plan!.cards;
            expect(["backlog", "ready", "in_progress", "verify", "done"]).toContain(
              status(moved, "a"),
            );
            expect(
              yield* git(
                fixture.project,
                "rev-parse",
                "--verify",
                `refs/goal-board/snapshots/${board.goalInstanceId}/a/g${ladder.generation}`,
              ),
            ).not.toBe("");
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "adds one prerequisite card for two yielded cards and restarts them after it in a new generation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Ref.make(0);
        const bothStarted = yield* Deferred.make<void>();
        const runs = yield* Ref.make<ReadonlyArray<Pick<CardAgentRun, "generation">>>([]);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          // Four cores: two cards run at once.
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.card.id === "a") yield* Ref.update(runs, Arr.append(agent));
              if (agent.card.id !== "a" && agent.card.id !== "b") return finished;
              if (agent.generation > 1) return finished;
              // Both cards run at once before either yields.
              const count = yield* Ref.updateAndGet(started, Num.increment);
              if (count === 2) yield* Deferred.succeed(bothStarted, undefined);
              yield* Deferred.await(bothStarted);
              return CardAgentResult.Yielded({
                reason: CardYieldReason.cases.MissingPrerequisite.make({ note: "needs x" }),
              });
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a"), card("b")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const attempts = yield* CardAttempts;
            const actions = yield* BoardActions;
            const author = BoardAuthor.cases.Run.make({ runId: "planner-run" });
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "a") === "blocked" && status(cards, "b") === "blocked",
            );
            const before = yield* attempts.ladder(board.goalInstanceId, "a");
            const { cardId } = yield* actions.insertPrerequisite(
              board.sessionId,
              { ...card("x"), title: "Card x" },
              ["a", "b"],
              author,
            );
            const cards = (yield* (yield* Workflows).get(board.sessionId)).plan!.cards;
            // One card was added: no second prerequisite card exists.
            expect(cards.map((card) => card.id)).toEqual(["a", "b", cardId]);
            expect([cardOf(cards, "a"), cardOf(cards, "b")]).toMatchObject([
              { status: "backlog", dependsOn: [cardId] },
              { status: "backlog", dependsOn: [cardId] },
            ]);
            if (cardOf(cards, cardId!)?.approval !== undefined)
              yield* actions.applyIntent(
                board.sessionId,
                BoardIntent.cases.Approve.make({ cardId: cardId! }),
                BoardAuthor.cases.User.make({}),
              );
            yield* waitForCards(board.sessionId, (cards) => status(cards, cardId!) === "done");
            yield* eventually(Ref.get(runs), (seen) => seen.length >= 2);
            expect((yield* Ref.get(runs)).map((seen) => seen.generation)).toEqual([
              before.generation,
              before.generation + 1,
            ]);
            const after = yield* attempts.ladder(board.goalInstanceId, "a");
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
              CardVerdict.Failed({ failure: VerdictFailure.cases.Unavailable.make({}) }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(Ref.get(checks), (count) => count > 0);
            // Looks keep coming every 50ms; the same check on the same Goal head is not one of them.
            yield* Effect.sleep("500 millis");
            expect(yield* Ref.get(checks)).toBe(1);
            expect(yield* (yield* ExpectedResultLedger).latest(board.goalInstanceId)).toEqual([]);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "gives the card's next attempt the reason its verifier did not pass the work, in a new conversation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Ref.make<ReadonlyArray<Pick<CardAgentRun, "notes" | "generation">>>([]);
        const verdicts = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: ({ notes, generation }) =>
            Effect.as(Ref.update(runs, Arr.append({ notes, generation })), finished),
          verify: () =>
            Effect.map(Ref.getAndUpdate(verdicts, Num.increment), (count) =>
              count === 0
                ? CardVerdict.Failed({
                    failure: VerdictFailure.cases.Rejected.make({ note: "add.js is missing" }),
                  })
                : passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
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
    "judges an expected result no card names on the whole finished Plan and completes the Goal",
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
                Arr.append([input.served, input.cards.map((card) => card.id)] as const),
              ),
              passed,
            ),
        });
        yield* run(
          Effect.gen(function* () {
            // Cards of a Plan saved before steps named their expected results name none.
            const board = yield* executingPlan(fixture, [
              { ...card("a"), expectedResults: [] },
              { ...card("b"), expectedResults: [] },
            ]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            const completed = yield* eventually(
              (yield* Workflows).get(board.sessionId),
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
    "merges no Goal with an expected result judged not met and asks the planner for cards",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const goalVerifications = yield* Ref.make(0);
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.succeed(
              CardVerdict.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
          verifyGoal: () => Effect.as(Ref.update(goalVerifications, Num.increment), passed),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [card("a")]);
              yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
              const goalOrchestration = yield* GoalOrchestration;
              const heard = yield* goalOrchestration.attention.pipe(
                Stream.filter((attention) => attention.reasons.includes("expected_results_open")),
                Stream.runHead,
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              expect(
                Option.map(yield* Fiber.join(heard), (attention) => attention.sessionId),
              ).toEqual(Option.some(board.sessionId));
              const called = yield* waitingCalls(board.sessionId);
              expect(called.map((call) => call.reasons)).toEqual(['["expected_results_open"]']);
              expect(
                yield* (yield* ExpectedResultLedger).latest(board.goalInstanceId),
              ).toMatchObject([
                { expectedResultId: "O1", met: false, summary: "search is missing" },
              ]);
              // Looks keep coming; none merges or completes the Goal.
              yield* Effect.sleep("300 millis");
              expect(yield* mergeOf(board.goalInstanceId)).toBeNull();
              expect(yield* Ref.get(goalVerifications)).toBe(0);
              const workflows = yield* Workflows;
              expect((yield* workflows.get(board.sessionId)).goal?.status).toBe("active");
              // The later looks found the same situation: the call is the one row it was.
              expect(yield* waitingCalls(board.sessionId)).toEqual(called);
            }),
          ),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "calls the planner once for a situation across a restart",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, {
          agent: () => Effect.succeed(finished),
          verifyExpectedResult: () =>
            Effect.succeed(
              CardVerdict.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
        });
        const before = yield* first(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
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
    "holds only the cards serving an expected result whose text changed, and no card for a new expected result",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Queue.unbounded<string>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 8,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, agent.card.id);
              yield* Deferred.await(release);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              card("a"),
              { ...card("b"), expectedResults: [] },
            ]);
            const workflows = yield* Workflows;
            const attempts = yield* CardAttempts;
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            expect([yield* Queue.take(started), yield* Queue.take(started)].toSorted()).toEqual([
              "a",
              "b",
            ]);
            const stored = attempts.goal(board.goalInstanceId);

            // A new expected result concerns no card: the board only records the Goal version.
            const saved = { id: "O1", text: "Cards are done" };
            const listed = { id: "O2", text: "Cards are listed" };
            yield* workflows.writeGoal(board.sessionId, {
              ...goalInput,
              expectedResults: [saved, listed],
            });
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* eventually(
              stored,
              Option.exists((goal) => goal.goalVersion === 2),
            );
            expect(Option.map(yield* stored, (goal) => goal.hold)).toEqual(Option.some(null));
            // The Plan follows the new version, so the board runs on without a new approval.
            const followed = yield* eventually(
              workflows.get(board.sessionId),
              (state) => state.plan?.goalVersion === 2,
            );
            expect(followed.phase).toBe("running");

            // O1 reworded holds a, which serves it; b serves no changed expected result and goes
            // on.
            yield* workflows.writeGoal(board.sessionId, {
              ...goalInput,
              expectedResults: [{ ...saved, text: "Cards are done twice" }, listed],
            });
            yield* goalOrchestration.poke(board.goalInstanceId);
            const held = yield* eventually(
              stored,
              Option.exists((goal) => goal.hold !== null),
            );
            expect(Option.map(held, (goal) => goal.hold)).toEqual(
              Option.some({ _tag: "GoalChanged", fromVersion: 2, toVersion: 3, cards: ["a"] }),
            );
            // While a card is held the Plan stays with the earlier version.
            expect((yield* workflows.get(board.sessionId)).plan?.goalVersion).toBe(2);
            yield* Deferred.succeed(release, undefined);
            const cards = yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "b") === "done",
            );
            // a finished against the earlier Goal; it waits for its verdict.
            expect(status(cards, "a")).toBe("in_progress");

            yield* (yield* BoardActions).applyGoalChange(
              board.sessionId,
              [GoalChangeVerdict.cases.Continue.make({ cardId: "a" })],
              plannerRun,
            );
            yield* eventually(
              workflows.get(board.sessionId),
              (state) => state.plan?.goalVersion === 3,
            );
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs a Goal's cards in parallel by dependency, squashes one commit per card, merges the checked Goal and completes it",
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
          // Eight cores: up to four cards at once.
          cores: 8,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(started, agent.card.id);
              yield* Deferred.await(release);
              yield* write(agent, `${agent.card.id}.txt`, `${agent.card.id}\n`);
              return finished;
            }),
          verify: (input) =>
            Effect.as(
              Ref.update(verified, (ids) => [...ids, input.card.id]),
              passed,
            ),
          verifyGoal: () => Effect.as(Ref.update(goalVerifications, Num.increment), passed),
        });
        const goal = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              card("a"),
              card("b"),
              { ...card("c"), dependsOn: ["a", "b"] },
            ]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            yield* (yield* GoalOrchestration).start(board.sessionId);
            // a and b run together; c waits for both.
            expect([yield* Queue.take(started), yield* Queue.take(started)].toSorted()).toEqual([
              "a",
              "b",
            ]);
            expect(status(yield* waitForCards(board.sessionId, () => true), "c")).toBe("backlog");
            yield* Deferred.succeed(release, undefined);
            expect(yield* Queue.take(started)).toBe("c");
            yield* eventually(mergeOf(board.goalInstanceId), mergeIs("Merged"));
            expect(yield* waitForCards(board.sessionId, allDone)).toHaveLength(3);
            const integrated = Option.getOrUndefined(
              yield* (yield* BoardActions).view(board.sessionId),
            );
            // Merged with its one expected result met, the Goal and its Plan complete from the
            // verdict.
            const workflows = yield* Workflows;
            const completed = yield* eventually(
              workflows.get(board.sessionId),
              (state) => state.phase === "completed",
            );
            expect(completed.goal).toMatchObject({
              status: "completed",
              verification: { status: "passed", evidence: ["O1: expected result O1 met"] },
            });
            expect(completed.plan?.status).toBe("completed");
            return { goalInstanceId: board.goalInstanceId, integrated };
          }),
        );
        // The board shows each card's squash commit; c landed last, as the Goal branch head.
        const commitOf = (id: string) =>
          goal.integrated?.cards.find((view) => view.cardId === id)?.commitSha;
        expect(commitOf("c")).toBe(
          yield* git(fixture.project, "rev-parse", `ctx/goal/${goal.goalInstanceId}`),
        );
        expect(commitOf("a")).toMatch(/^[0-9a-f]{40}$/);
        // A card that finished beside another syncs with the moved Goal branch and is verified again.
        expect(Arr.dedupe(yield* Ref.get(verified)).toSorted()).toEqual(["a", "b", "c"]);
        expect(yield* Ref.get(goalVerifications)).toBe(1);
        // One squash commit per card, no merge commits, and main is the checked Goal branch.
        expect(yield* git(fixture.project, "rev-parse", "main")).toBe(
          yield* git(fixture.project, "rev-parse", `ctx/goal/${goal.goalInstanceId}`),
        );
        expect(yield* git(fixture.project, "rev-list", "--count", `${base}..main`)).toBe("3");
        expect(yield* git(fixture.project, "rev-list", "--merges", `${base}..main`)).toBe("");
        const trailers = yield* git(
          fixture.project,
          "log",
          "--format=%(trailers:key=Ctx-Card,valueonly)",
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
        expect(yield* git(fixture.project, "log", "-1", "--format=%s", "main")).toBe("Card c");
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
    "after a crash before the result was recorded, continues cards in their worktrees without asking about a cut run",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writes = yield* Ref.make<ReadonlyArray<string>>([]);
        /** Writes the card's file only when it is not there yet, like an agent reading its worktree. */
        const writeOnce = (agent: CardAgentRun) =>
          Effect.gen(function* () {
            const file = path.join(agent.worktree.toolRoot, `${agent.card.id}.out`);
            if (yield* fs.exists(file)) return;
            yield* fs.writeFileString(file, `${agent.card.id}\n`);
            yield* Ref.update(writes, (list) => [...list, agent.card.id]);
          }).pipe(Effect.orDie);

        // The first owner's agents register their runs and write, then the owner dies.
        const wrote = yield* Queue.unbounded<string>();
        const crashed = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, crashed, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* agent
                .register({ runId: `run-${agent.card.id}`, traceAttemptId: null })
                .pipe(Effect.orDie);
              yield* writeOnce(agent);
              yield* Queue.offer(wrote, agent.card.id);
              return yield* Effect.never;
            }),
        });
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a"), card("b")]);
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
        const worktreeOf = (cardId: string) =>
          path.join(fixture.worktrees, board.goalInstanceId, cardId);
        yield* Scope.close(crashed, Exit.void);

        const continued = yield* Ref.make<ReadonlyArray<CardAgentRun>>([]);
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
            yield* waitForCards(board.sessionId, allDone);
            expect(
              yield* (yield* DeveloperDecisions).forGoal(board.sessionId, board.goalInstanceId),
            ).toEqual([]);
          }),
        );
        // Each card continued its earlier conversation in the same worktree and did not write again.
        const runs = yield* Ref.get(continued);
        expect(
          runs
            .map((agent) => [
              agent.card.id,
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
    "restarts with a running card whose notes changed, continuing the attempt it started",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const started = yield* Deferred.make<void>();
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, {
          // The first owner's card never finishes: the owner stops while it runs.
          agent: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
        });
        const goal = yield* first(
          Effect.gen(function* () {
            const goal = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalOrchestration).start(goal.sessionId);
            yield* Deferred.await(started);
            // A change made while the attempt runs waits on the card for its next attempt.
            yield* (yield* CardAttempts).updateLadder(goal.goalInstanceId, "a", (current) => ({
              ...current,
              notes: [...current.notes, "use the new name"],
            }));
            return goal;
          }),
        );
        yield* Scope.close(firstScope, Exit.void);

        const second = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* second(waitForCards(goal.sessionId, allDone));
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
            const goal = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalOrchestration).start(goal.sessionId);
            yield* Deferred.await(started);
            // The card's stored notes no longer read, so its attempt cannot be offered again.
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE board_cards SET notes_json = '{"note": 1}'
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
            const other = yield* executingSession(broken.projectId, [card("b")]);
            yield* (yield* GoalOrchestration).start(other.sessionId);
            yield* waitForCards(other.sessionId, allDone);
            const health = yield* (yield* BoardHealth).get(broken.goalInstanceId);
            expect(LoopHealth.guards.Healthy(health)).toBe(false);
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
        const agent = (run: CardAgentRun) =>
          Effect.as(
            Ref.update(ran, (ids) => [...ids, run.card.id]),
            finished,
          );
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, { cores: 4, agent });
        const goals = yield* first(
          Effect.gen(function* () {
            const goalOrchestration = yield* GoalOrchestration;
            const scheduler = yield* ProjectScheduler;
            // Goal U's card has an earlier run that was cut off: it continues without asking.
            const goalU = yield* executingPlan(fixture, [card("u")]);
            yield* chatRun("run-0", "failed");
            yield* (yield* CardAttempts).registerRun(
              { goalInstanceId: goalU.goalInstanceId, cardId: "u", attemptNo: 1 },
              1,
              { runId: "run-0", traceAttemptId: null },
              [],
            );
            yield* goalOrchestration.start(goalU.sessionId);
            // Goal M finishes, but main is protected: a person picks how it merges.
            const goalM = yield* executingSession(goalU.projectId, [card("m")]);
            yield* goalOrchestration.start(goalM.sessionId);
            // Goal W waits for Goal M to merge.
            const goalW = yield* executingSession(goalU.projectId, [card("w")]);
            yield* (yield* GoalSchedules).register({
              goalInstanceId: goalW.goalInstanceId,
              targetBranch: "main",
            });
            yield* scheduler.setDependencies(goalW.goalInstanceId, [goalM.goalInstanceId]);
            yield* goalOrchestration.start(goalW.sessionId);

            // U finished without a person: only its merge into the protected branch waits.
            yield* waitForCards(goalU.sessionId, allDone);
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
                requests.map((request) => [request.cardId, tagOf(request.kind)]),
              ),
            ).toEqual([
              [[goalDecisionCardId, "ProtectedBranchMerge"]],
              [[goalDecisionCardId, "ProtectedBranchMerge"]],
              [],
            ]);
            expect(yield* (yield* ProjectScheduler).waitingOn(goalW.goalInstanceId)).toEqual([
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
            yield* waitForCards(goalW.sessionId, allDone);
          }),
        );
        expect((yield* Ref.get(ran)).toSorted()).toEqual(["m", "u", "w"]);
      }),
    gitTimeout,
  );

  it.effect(
    "sends an amendment to a running card, which continues with the changed card",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const runs = yield* Queue.unbounded<CardAgentRun>();
        const release = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent);
              yield* Deferred.await(release);
              yield* write(agent, "a.txt", `${agent.card.title}\n`);
              return finished;
            }),
        });
        const goalInstanceId = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const workflows = yield* Workflows;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            expect(yield* Queue.take(runs)).toMatchObject({ attemptNo: 1, notes: [] });

            yield* workflows.writeGoal(board.sessionId, { ...goalInput, statement: "Run v2" });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            const view = Effect.map(
              (yield* BoardActions).view(board.sessionId),
              Option.getOrUndefined,
            );
            yield* eventually(view, (found) => found?.goalChange !== null);
            yield* (yield* BoardActions).applyGoalChange(
              board.sessionId,
              [
                GoalChangeVerdict.cases.Amend.make({
                  cardId: "a",
                  patch: { title: "Card a v2" },
                  note: "The Goal now wants v2.",
                }),
              ],
              plannerRun,
            );
            expect(yield* Queue.take(runs)).toMatchObject({
              attemptNo: 2,
              card: { title: "Card a v2" },
              notes: ["The Goal now wants v2."],
            });
            yield* Deferred.succeed(release, undefined);
            yield* waitForCards(board.sessionId, allDone);
            return board.goalInstanceId;
          }),
        );
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("Card a v2");
      }),
    gitTimeout,
  );

  it.effect(
    "does not integrate work verified before the card was amended during its verification",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const verifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a.txt", `${agent.card.title}\n`), finished),
          verify: (input) =>
            Effect.gen(function* () {
              // The first verification is still running when the card changes.
              if (input.card.title === "Card a") {
                yield* Deferred.succeed(verifying, undefined);
                yield* Deferred.await(releaseVerify);
              }
              return passed;
            }),
        });
        const goalInstanceId = yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const workflows = yield* Workflows;
            const actions = yield* BoardActions;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(verifying);

            yield* workflows.writeGoal(board.sessionId, { ...goalInput, statement: "Run v2" });
            yield* (yield* GoalOrchestration).poke(board.goalInstanceId);
            const view = Effect.map(actions.view(board.sessionId), Option.getOrUndefined);
            yield* eventually(view, (found) => found?.goalChange !== null);
            yield* actions.applyGoalChange(
              board.sessionId,
              [
                GoalChangeVerdict.cases.Amend.make({
                  cardId: "a",
                  patch: { title: "Card a v2" },
                  note: "The Goal now wants v2.",
                }),
              ],
              plannerRun,
            );
            yield* Deferred.succeed(releaseVerify, undefined);
            const cards = yield* waitForCards(board.sessionId, allDone);
            expect(cards[0]?.title).toBe("Card a v2");
            return board.goalInstanceId;
          }),
        );
        expect(yield* goalFile(fixture, goalInstanceId, "a.txt")).toBe("Card a v2");
      }),
    gitTimeout,
  );

  it.effect(
    "names a running card's folder and branch, and none for a card without a folder",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const write = yield* writer;
        const verifying = yield* Deferred.make<void>();
        const releaseVerify = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) => Effect.as(write(agent, "a.txt", `${agent.card.title}\n`), finished),
          verify: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(verifying, undefined);
              yield* Deferred.await(releaseVerify);
              return passed;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const actions = yield* BoardActions;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(verifying);

            const folder = yield* actions.cardFolder(board.sessionId, "a");
            expect(Option.getOrThrow(folder).branch).toBe(`ctx/card/${board.goalInstanceId}/a`);
            expect(Option.getOrThrow(folder).folder).toContain(board.goalInstanceId);
            // A card the board never started has no folder.
            expect(Option.isNone(yield* actions.cardFolder(board.sessionId, "missing"))).toBe(true);

            yield* Deferred.succeed(releaseVerify, undefined);
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a card's notes when the owner died after opening its attempt and before starting it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<CardAgentRun>();
        const agent = (run: CardAgentRun) => Effect.as(Queue.offer(runs, run), finished);
        const firstScope = yield* Scope.make();
        const first = yield* openBoardOwner(fixture, firstScope, { agent });
        const board = yield* first(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [card("a")]);
            const attempts = yield* CardAttempts;
            // Goal orchestration assigned the card with a person's note and opened its attempt, then died
            // before the attempt's workflow started.
            yield* (yield* Workflows).transitionCard(
              board.sessionId,
              { cardId: "a", from: "ready", to: "in_progress" },
              plannerRun,
            );
            yield* attempts.updateLadder(board.goalInstanceId, "a", (current) => ({
              ...current,
              notes: ["A person found the earlier work missing."],
            }));
            yield* attempts.open({
              goalInstanceId: board.goalInstanceId,
              cardId: "a",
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
          waitForCards(board.sessionId, (cards) => status(cards, "a") !== "in_progress"),
        );
        expect(yield* Queue.take(runs)).toMatchObject({
          attemptNo: 1,
          notes: ["A person found the earlier work missing."],
        });
      }),
    gitTimeout,
  );

  it.effect(
    "holding a card in retry backoff drops its timer, so the board reads all held",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [card("a")]);
            const attempts = yield* CardAttempts;
            const actions = yield* BoardActions;
            yield* attempts.updateLadder(board.goalInstanceId, "a", (current) => ({
              ...current,
              notBefore: Number.MAX_SAFE_INTEGER,
              reason: CardHoldReason.cases.RetryBackoff.make({
                failure: CardFailure.cases.GoalBranchKeptMoving.make({}),
              }),
            }));
            yield* actions.applyIntent(
              board.sessionId,
              BoardIntent.cases.Hold.make({ cardId: "a" }),
              BoardAuthor.cases.User.make({}),
            );
            const ladder = yield* attempts.ladder(board.goalInstanceId, "a");
            expect([ladder.notBefore, ladder.reason]).toEqual([null, null]);
            const view = Option.getOrThrow(yield* actions.view(board.sessionId));
            expect(view.allHeld).toBe(true);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "starts a card whose work a new Plan replaces on a fresh ladder",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [card("a"), card("b")]);
            const attempts = yield* CardAttempts;
            const failing = (cardId: string) =>
              attempts.updateLadder(board.goalInstanceId, cardId, (current) => ({
                ...current,
                failureStreak: 3,
                notes: ["An earlier note."],
              }));
            yield* failing("a");
            yield* failing("b");

            yield* (yield* Workflows).writePlan(
              board.sessionId,
              {
                summary: "Cards",
                cards: [{ ...card("a"), description: "Do a differently" }, card("b")],
                risks: [],
                openQuestions: [],
                status: "ready",
              },
              plannerRun,
            );
            const renewed = yield* attempts.ladder(board.goalInstanceId, "a");
            expect([renewed.failureStreak, renewed.generation, renewed.notes.length]).toEqual([
              0, 2, 1,
            ]);
            // A card whose work stays the same keeps its ladder.
            expect(yield* attempts.ladder(board.goalInstanceId, "b")).toMatchObject({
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
    "leaves a card the planner did not replan waiting for the user",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingBoard(fixture, [card("a"), card("b")]);
            const attempts = yield* CardAttempts;
            const workflows = yield* Workflows;
            yield* Effect.forEach(
              ["a", "b"],
              (cardId) =>
                Effect.andThen(
                  attempts.updateLadder(board.goalInstanceId, cardId, (current) => ({
                    ...current,
                    reason: CardHoldReason.cases.ReplanRequested.make({ failure: null }),
                  })),
                  workflows.transitionCard(
                    board.sessionId,
                    { cardId, from: "ready", to: "blocked" },
                    plannerRun,
                  ),
                ),
              { concurrency: 1 },
            );
            // The planner's run moved one card back; the other stays blocked.
            yield* workflows.transitionCard(
              board.sessionId,
              { cardId: "b", from: "blocked", to: "ready" },
              plannerRun,
            );

            yield* (yield* GoalOrchestration).replanUnanswered(board.sessionId);
            expect((yield* attempts.ladder(board.goalInstanceId, "a")).reason).toMatchObject({
              _tag: "ReplanRequested",
              awaitingUser: true,
            });
            expect((yield* attempts.ladder(board.goalInstanceId, "b")).reason).not.toHaveProperty(
              "awaitingUser",
            );
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs a card the planner added only once the user approves it when the project asks",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<string>();
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent.card.id);
              if (agent.card.id === "a") yield* Deferred.await(releaseA);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            expect(yield* Queue.take(runs)).toBe("a");

            yield* plannerAdds(board.sessionId, "b");
            const added = cardOf((yield* (yield* Workflows).get(board.sessionId)).plan!.cards, "b");
            expect([added?.status, added?.approval?.requestedBy]).toEqual([
              "backlog",
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            ]);
            // The approved card keeps running and finishes; the waiting one is never assigned.
            yield* Deferred.succeed(releaseA, undefined);
            const waiting = yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "a") === "done",
            );
            expect(cardOf(waiting, "b")?.status).toBe("backlog");
            expect(yield* Queue.size(runs)).toBe(0);

            yield* (yield* BoardActions).applyIntent(
              board.sessionId,
              BoardIntent.cases.Approve.make({ cardId: "b" }),
              user,
            );
            expect(yield* Queue.take(runs)).toBe("b");
            const cards = yield* waitForCards(board.sessionId, allDone);
            expect(cardOf(cards, "b")?.approval).toBeUndefined();
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "runs the cards a planner wrote while planning once the Plan is approved, though the board stayed active",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const runs = yield* Queue.unbounded<string>();
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Queue.offer(runs, agent.card.id);
              if (agent.card.id === "a") yield* Deferred.await(releaseA);
              return finished;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            const workflows = yield* Workflows;
            yield* goalOrchestration.start(board.sessionId);
            expect(yield* Queue.take(runs)).toBe("a");

            // Back in planning the board stays active while the planner rewrites the Plan.
            yield* workflows.move(board.sessionId, "goal");
            yield* workflows.writePlan(
              board.sessionId,
              {
                summary: "Cards",
                cards: [card("a"), card("b")],
                risks: [],
                openQuestions: [],
                status: "ready",
              },
              BoardAuthor.cases.Run.make({ runId: "planner-run" }),
            );
            const written = cardOf((yield* workflows.get(board.sessionId)).plan!.cards, "b");
            expect(written?.approval).toBeUndefined();

            // Approving the Plan approves the cards written with it.
            yield* workflows.move(board.sessionId, "run");
            yield* goalOrchestration.poke(board.goalInstanceId);
            expect(yield* Queue.take(runs)).toBe("b");
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForCards(board.sessionId, allDone);
          }),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "approves the cards a planner adds as the project's permission mode says",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const reviewed = yield* Queue.unbounded<ReadonlyArray<string>>();
        // Card a runs until the end, so the Goal does not complete while cards are added.
        const releaseA = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          cores: 4,
          agent: (agent) =>
            agent.card.id === "a"
              ? Effect.as(Deferred.await(releaseA), finished)
              : Effect.succeed(finished),
          reviewCards: (request) =>
            Effect.as(
              Queue.offer(
                reviewed,
                request.cards.map((card) => card.id),
              ),
              Option.some({ decision: "ask" as const, reason: "The Goal never asked for c." }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const projects = yield* Projects;
            const goalOrchestration = yield* GoalOrchestration;
            yield* projects.setPermissionMode(board.projectId, "full");
            yield* goalOrchestration.start(board.sessionId);
            // full: a card the planner adds runs without anyone approving it.
            yield* plannerAdds(board.sessionId, "b");
            const approved = yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "b") === "done",
            );
            expect(cardOf(approved, "b")?.approval).toBeUndefined();

            // auto: the reviewer judges it and leaves it to the user with the reason.
            yield* projects.setPermissionMode(board.projectId, "auto");
            yield* plannerAdds(board.sessionId, "c");
            expect(yield* Queue.take(reviewed)).toEqual(["c"]);
            const left = yield* waitForCards(
              board.sessionId,
              (cards) => cardOf(cards, "c")?.approval?.review !== undefined,
            );
            expect(cardOf(left, "c")).toMatchObject({
              status: "backlog",
              approval: { review: { decision: "ask", reason: "The Goal never asked for c." } },
            });
            yield* (yield* BoardActions).applyIntent(
              board.sessionId,
              BoardIntent.cases.Approve.make({ cardId: "c" }),
              user,
            );
            yield* waitForCards(board.sessionId, (cards) => status(cards, "c") === "done");
            yield* Deferred.succeed(releaseA, undefined);
            yield* waitForCards(board.sessionId, allDone);
            // A reviewed card is not reviewed again.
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
              CardVerdict.Failed({
                failure: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [card("a")]);
              yield* (yield* Projects).setPermissionMode(board.projectId, "full");
              const goalOrchestration = yield* GoalOrchestration;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.attention.pipe(
                Stream.filter((attention) => attention.reasons.includes("expected_results_open")),
                Stream.runForEach((attention) => Queue.offer(heard, attention.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              // Each round the planner adds a card for the expected result, which is judged not met
              // again.
              yield* Effect.forEach(
                ["fix1", "fix2", "fix3"],
                (id) => Effect.andThen(Queue.take(heard), plannerAdds(board.sessionId, id)),
                { discard: true, concurrency: 1 },
              );
              const stalled = Effect.map(
                (yield* BoardActions).view(board.sessionId),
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
                ? CardVerdict.Passed({
                    evidence: [`expected result ${input.expectedResult.id} met`],
                  })
                : CardVerdict.Failed({
                    failure: VerdictFailure.cases.ModelSelectionRequired.make({}),
                  }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            yield* goalOrchestration.start(board.sessionId);
            const unjudged = Effect.map(
              (yield* BoardActions).view(board.sessionId),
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
              (yield* ExpectedResultLedger).latest(board.goalInstanceId),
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
    "holds a card whose verification ended without a verdict instead of re-running its agent",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const agentRuns = yield* Ref.make(0);
        const cardFailure = yield* Ref.make<VerdictFailure | null>(
          VerdictFailure.cases.NotFinished.make({ code: "provider_quota_exhausted" }),
        );
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.as(Ref.update(agentRuns, Num.increment), finished),
          verify: () =>
            Effect.map(Ref.get(cardFailure), (failure) =>
              failure === null ? passed : CardVerdict.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [card("a")]);
              const goalOrchestration = yield* GoalOrchestration;
              const actions = yield* BoardActions;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.attention.pipe(
                Stream.filter((attention) => attention.reasons.includes("verifications_unjudged")),
                Stream.runForEach((attention) => Queue.offer(heard, attention.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              const viewOf = Effect.map(actions.view(board.sessionId), Option.getOrUndefined);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              const firstView = yield* viewOf;
              expect(firstView?.cards.find((entry) => entry.cardId === "a")).toMatchObject({
                status: "verify",
                failures: 0,
              });
              expect(firstView?.unjudgedCards).toEqual([
                {
                  cardId: "a",
                  failure: VerdictFailure.cases.NotFinished.make({
                    code: "provider_quota_exhausted",
                  }),
                  needsUser: true,
                },
              ]);
              expect(yield* Ref.get(agentRuns)).toBe(1);
              expect(
                yield* Effect.flip(actions.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardActionRefused",
                reason: "needs_user",
              });

              // The user switched the account and asked again; now the provider limits requests.
              yield* Ref.set(
                cardFailure,
                VerdictFailure.cases.NotFinished.make({ code: "provider_rate_limited" }),
              );
              yield* goalOrchestration.rerunUnjudgedVerifications(board.sessionId);
              expect(yield* Queue.take(heard)).toBe(board.sessionId);
              expect((yield* viewOf)?.unjudgedCards).toMatchObject([
                { cardId: "a", needsUser: false },
              ]);
              expect(yield* Ref.get(agentRuns)).toBe(1);

              // A failure that passes: the planner checks the card again without re-coding it.
              yield* Ref.set(cardFailure, null);
              expect(yield* actions.rerunUnjudgedVerifications(board.sessionId)).toEqual({
                rerun: 1,
              });
              yield* waitForCards(board.sessionId, (cards) => status(cards, "a") === "done");
              expect((yield* viewOf)?.unjudgedCards).toEqual([]);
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
                ? CardVerdict.Passed({
                    evidence: [`expected result ${input.expectedResult.id} met`],
                  })
                : CardVerdict.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.scoped(
            Effect.gen(function* () {
              const board = yield* executingPlan(fixture, [card("a")]);
              const goalOrchestration = yield* GoalOrchestration;
              const actions = yield* BoardActions;
              const heard = yield* Queue.unbounded<string>();
              yield* goalOrchestration.attention.pipe(
                Stream.filter((attention) => attention.reasons.includes("verifications_unjudged")),
                Stream.runForEach((attention) => Queue.offer(heard, attention.sessionId)),
                Effect.forkScoped,
              );
              yield* goalOrchestration.start(board.sessionId);
              const unjudged = Effect.map(
                actions.view(board.sessionId),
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
                yield* Effect.flip(actions.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardActionRefused",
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
              expect(yield* actions.rerunUnjudgedVerifications(board.sessionId)).toEqual({
                rerun: 1,
              });
              const [verdict] = yield* eventually(
                (yield* ExpectedResultLedger).latest(board.goalInstanceId),
                (latest) => latest.length > 0,
              );
              expect(verdict).toMatchObject({ expectedResultId: "O1", met: true });
              expect(
                yield* Effect.flip(actions.rerunUnjudgedVerifications(board.sessionId)),
              ).toMatchObject({
                _tag: "BoardActionRefused",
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
              failure === null ? passed : CardVerdict.Failed({ failure }),
            ),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const goalOrchestration = yield* GoalOrchestration;
            const actions = yield* BoardActions;
            yield* goalOrchestration.start(board.sessionId);
            const unjudgedGoal = Effect.map(
              actions.view(board.sessionId),
              (view) => Option.getOrUndefined(view)?.unjudgedGoal ?? null,
            );
            expect(yield* eventually(unjudgedGoal, (found) => found !== null)).toEqual({
              failure: VerdictFailure.cases.NotFinished.make({ code: "provider_failed" }),
              needsUser: false,
            });
            // Not work that failed: the planner is told to verify it again, not to add cards.
            expect(
              yield* eventually(waitingCalls(board.sessionId), (calls) => calls.length > 0),
            ).toMatchObject([{ reasons: '["verifications_unjudged"]' }]);
            yield* Ref.set(goalFailure, null);
            expect(yield* actions.rerunUnjudgedVerifications(board.sessionId)).toEqual({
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
            const board = yield* executingPlan(fixture, [card("a")]);
            const goalOrchestration = yield* GoalOrchestration;
            const actions = yield* BoardActions;
            const schedules = yield* GoalSchedules;
            yield* goalOrchestration.start(board.sessionId);
            yield* waitForCards(board.sessionId, (cards) => status(cards, "a") === "in_progress");
            const rejectedAt = (head: string) =>
              GoalMergeState.cases.VerifyFailed.make({
                head,
                verdict: VerdictFailure.cases.Rejected.make({ note: "search is missing" }),
              });
            const merge = Effect.map(
              actions.view(board.sessionId),
              (view) => Option.getOrUndefined(view)?.schedule?.merge ?? null,
            );
            // Rejected at a head the Goal branch moved on from: the cards added since are checked
            // at merge, so the planner is not told to add more and the board shows no failure.
            yield* schedules.setMerge(board.goalInstanceId, rejectedAt("0".repeat(40)));
            yield* goalOrchestration.poke(board.goalInstanceId);
            yield* Effect.sleep("300 millis");
            expect(yield* waitingCalls(board.sessionId)).toEqual([]);
            expect(yield* merge).toBeNull();

            // Rejected at the head it has now: the planner adds cards to fix it.
            const head = yield* git(
              fixture.project,
              "rev-parse",
              `ctx/goal/${board.goalInstanceId}`,
            );
            yield* schedules.setMerge(board.goalInstanceId, rejectedAt(head));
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
            // Card b waits for a, which never finishes, so b and its parts stay idle.
            const board = yield* executingPlan(fixture, [
              card("a"),
              { ...card("b"), dependsOn: ["a"] },
            ]);
            const actions = yield* BoardActions;
            const workflows = yield* Workflows;
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* waitForCards(board.sessionId, (cards) => status(cards, "a") === "in_progress");
            const part = (title: string) => ({
              title,
              description: `Do ${title}`,
              dependsOn: [],
              acceptanceCriteria: [`${title} works`],
              expectedResults: ["O1"],
            });
            const cards = Effect.map(workflows.get(board.sessionId), (s) => s.plan?.cards ?? []);
            const depthOf = (id: string) =>
              Effect.map(cards, (found) => cardOf(found, id)?.splitDepth);

            const first = yield* actions.splitCard(
              board.sessionId,
              "b",
              [part("b1"), part("b2")],
              plannerRun,
            );
            expect(yield* Effect.forEach(first.cardIds, depthOf, { concurrency: 1 })).toEqual([
              1, 1,
            ]);
            const second = yield* actions.splitCard(
              board.sessionId,
              first.cardIds[0] ?? "",
              [part("b1x")],
              plannerRun,
            );
            expect(yield* Effect.forEach(second.cardIds, depthOf, { concurrency: 1 })).toEqual([2]);

            const before = yield* workflows.get(board.sessionId);
            const refused = yield* Effect.flip(
              actions.splitCard(
                board.sessionId,
                second.cardIds[0] ?? "",
                [part("b1y")],
                plannerRun,
              ),
            );
            expect(refused).toMatchObject({
              _tag: "BoardActionRefused",
              reason: "split_too_deep",
            });
            expect((yield* workflows.get(board.sessionId)).plan).toEqual(before.plan);
            yield* Deferred.succeed(release, undefined);
          }),
        );
      }),
    gitTimeout,
  );
});
