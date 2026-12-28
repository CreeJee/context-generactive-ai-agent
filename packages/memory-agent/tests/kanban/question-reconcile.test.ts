import { Array as Arr, Deferred, Effect, Layer, Ref, Schedule } from "effect";
import { SqlClient } from "effect/sql";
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
import { GoalQuestions } from "../../src/questions/questions.ts";
import type { DomainQuestionInput } from "../../src/questions/contracts.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { Workflows, type PlanStep } from "../../src/workflow/workflow.ts";
import { KanbanBoardActions } from "../../src/kanban/board-actions.ts";
import { CardAgentOutcome, type CardAgentRun } from "../../src/kanban/card-agent.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import { CardHoldReason } from "../../src/kanban/failures.ts";
import { GoalMergeState, GoalSchedules } from "../../src/kanban/goal-schedules.ts";
import {
  DecisionKind,
  DecisionOccasion,
  goalDecisionCardId,
  DeveloperDecisions,
} from "../../src/kanban/developer-decision.ts";
import { KanbanOrchestrator } from "../../src/kanban/orchestrator.ts";

const finished = CardAgentOutcome.Finished({ report: "done" });
const gitTimeout = { timeout: 30_000 };
const planner = BoardAuthor.cases.Orchestrator.make({ runId: "planner-run" });

const question = (
  questionId: string,
  affectedCardIds: readonly string[] = [],
): DomainQuestionInput => ({
  questionId,
  recipientRole: "운영 담당자",
  origin: "new_spec",
  question: "환불은 언제 처리할까요?",
  context: "고객이 환불을 요청하는 상황입니다.",
  choices: [
    { id: "now", label: "즉시", experience: "바로", buildCost: "하루" },
    { id: "later", label: "다음 날", experience: "하루 뒤", buildCost: "반나절" },
  ],
  defaultChoiceId: "now",
  defaultRationale: "불만이 적습니다",
  affectedRuleIds: [],
  affectedCardIds,
});

/** The kanban owner leaves the question store out; the tests write and read it. */
const withQuestions = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  GoalQuestions.layer.pipe(
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(program, context)),
    Effect.scoped,
  );

const status = (cards: ReadonlyArray<PlanStep>, id: string) =>
  cards.find((step) => step.id === id)?.status;

const situation = (goalInstanceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly planner_situation: string | null }>`
      SELECT planner_situation FROM kanban_goals WHERE goal_instance_id = ${goalInstanceId}`;
    return rows[0]?.planner_situation ?? "";
  });

const answerOf = (projectId: string, goalInstanceId: string, questionId: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* GoalQuestions).listQuestions(projectId, goalInstanceId);
    return found.find((item) => item.questionId === questionId)?.answer ?? null;
  });

layer(kanbanTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "refuses an unknown choice, keeps cards on the same choice and applies at once before the board runs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            const store = yield* GoalQuestions;
            const actions = yield* KanbanBoardActions;
            yield* store.putQuestion(board.projectId, board.goalInstanceId, question("q"));
            const answer = (choiceId: string, note?: string) =>
              actions.answerQuestion({
                sessionId: board.sessionId,
                questionId: "q",
                choiceId,
                note,
              });

            const refused = yield* Effect.flip(answer("never"));
            expect(refused).toMatchObject({
              _tag: "QuestionAnswerRefused",
              reason: "choice_invalid",
            });

            // The default with a note: only the note changes.
            expect(yield* answer("now", "좋아요")).toMatchObject({
              choiceId: "now",
              note: "좋아요",
              resolution: "confirmed_default",
            });
            const steps = (yield* (yield* Workflows).get(board.sessionId)).plan!.steps;
            expect(status(steps, "a")).toBe("ready");

            // No board runs and no card started: the new choice applies at once.
            expect(yield* answer("later")).toMatchObject({ resolution: "applied_pre_merge" });
            expect(yield* store.hasReconciling(board.goalInstanceId)).toBe(false);
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "holds the affected cards while an answer is reconciled and releases them on mark_reconciled",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const holding = yield* Deferred.make<void>();
        const runs = yield* Ref.make<ReadonlyArray<Pick<CardAgentRun, "card" | "generation">>>([]);
        // Default cores: one card runs at a time, so r stays ready while a runs.
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(runs, Arr.append(agent));
              // Only a's first run waits until the answer stops it.
              if (agent.card.id !== "a" || (yield* Deferred.isDone(holding))) return finished;
              yield* Deferred.succeed(holding, undefined);
              return yield* Effect.never;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              card("z"),
              { ...card("a"), dependsOn: ["z"] },
              { ...card("r"), dependsOn: ["z"] },
            ]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const store = yield* GoalQuestions;
            const actions = yield* KanbanBoardActions;
            const attempts = yield* CardAttempts;
            const schedules = yield* GoalSchedules;
            const decisions = yield* DeveloperDecisions;
            yield* store.putQuestion(
              board.projectId,
              board.goalInstanceId,
              question("q", ["z", "a", "r"]),
            );
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(holding);
            yield* waitForCards(
              board.sessionId,
              (cards) => status(cards, "z") === "done" && status(cards, "r") === "ready",
            );
            const before = yield* attempts.ladder(board.goalInstanceId, "a");

            const review = yield* decisions.request({
              sessionId: board.sessionId,
              goalInstanceId: board.goalInstanceId,
              cardId: goalDecisionCardId,
              occasion: DecisionOccasion.PreReleaseReview({ head: "abc", closed: 0 }),
              kind: DecisionKind.cases.PreReleaseReview.make({
                targetBranch: "main",
                protectedBranch: false,
                prAvailable: false,
                domainChanges: 0,
                adrChanges: 0,
                vocabularyChanges: 0,
                unansweredDefaults: 1,
                assumptions: 0,
              }),
              author: planner,
            });
            yield* schedules.setVerifiedHead(board.goalInstanceId, "abc");
            yield* schedules.setMerge(
              board.goalInstanceId,
              GoalMergeState.cases.AwaitingDecision.make({ requestId: review.requestId }),
            );

            expect(
              yield* actions.answerQuestion({
                sessionId: board.sessionId,
                questionId: "q",
                choiceId: "later",
              }),
            ).toMatchObject({ resolution: "reconciling" });
            expect(yield* store.hasReconciling(board.goalInstanceId)).toBe(true);

            const steps = (yield* (yield* Workflows).get(board.sessionId)).plan!.steps;
            expect([status(steps, "z"), status(steps, "a"), status(steps, "r")]).toEqual([
              "done",
              "blocked",
              "ready",
            ]);
            const held = yield* attempts.ladder(board.goalInstanceId, "a");
            expect(held.reason).toEqual(
              CardHoldReason.cases.QuestionReconciling.make({ questionIds: ["q"] }),
            );
            expect([held.failureStreak, held.generation]).toEqual([
              before.failureStreak,
              before.generation,
            ]);
            expect((yield* attempts.ladder(board.goalInstanceId, "r")).reason).toMatchObject({
              _tag: "QuestionReconciling",
            });
            expect((yield* attempts.ladder(board.goalInstanceId, "z")).reason).toBeNull();

            const closed = (yield* decisions.forGoal(board.sessionId, board.goalInstanceId)).find(
              (request) => request.requestId === review.requestId,
            );
            expect(closed?.state).toMatchObject({
              _tag: "Closed",
              reason: "orchestrator_cancelled",
            });
            const schedule = yield* schedules.get(board.goalInstanceId);
            expect(
              schedule._tag === "Some" && [schedule.value.verifiedHead, schedule.value.merge],
            ).toEqual([null, null]);

            yield* Effect.repeat(situation(board.goalInstanceId), {
              until: (text) => text.includes("question_answered"),
              schedule: Schedule.spaced("20 millis"),
            }).pipe(Effect.timeout("5 seconds"));
            // r stays held: the loop assigns it to nobody.
            yield* Effect.sleep("300 millis");
            expect((yield* Ref.get(runs)).map((seen) => seen.card.id)).toEqual(["z", "a"]);

            expect(
              yield* actions.markReconciled(
                { sessionId: board.sessionId, reconciledCardIds: ["a", "r"] },
                planner,
              ),
            ).toEqual({ reconciledQuestionIds: ["q"] });
            expect(yield* answerOf(board.projectId, board.goalInstanceId, "q")).toMatchObject({
              resolution: "applied_pre_merge",
            });
            const released = yield* attempts.ladder(board.goalInstanceId, "a");
            expect([released.reason, released.failureStreak]).toEqual([null, before.failureStreak]);
            // a went back to ready and runs again; r follows.
            yield* waitForCards(board.sessionId, (cards) => status(cards, "r") === "done");
            expect((yield* Ref.get(runs)).map((seen) => seen.card.id)).toContain("r");
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps an answer that came after the merge as unapplied with a suggested Goal",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const holding = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const store = yield* GoalQuestions;
            const actions = yield* KanbanBoardActions;
            const attempts = yield* CardAttempts;
            const schedules = yield* GoalSchedules;
            yield* store.putQuestion(board.projectId, board.goalInstanceId, question("q1"));
            yield* store.putQuestion(board.projectId, board.goalInstanceId, question("q2"));
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(holding);

            const merged = [
              ["q1", GoalMergeState.cases.Merged.make({ commit: "abc" })],
              [
                "q2",
                GoalMergeState.cases.PullRequestCreated.make({
                  url: "https://example.test/pr/1",
                }),
              ],
            ] as const;
            yield* Effect.forEach(
              merged,
              ([questionId, merge]) =>
                Effect.gen(function* () {
                  yield* schedules.setMerge(board.goalInstanceId, merge);
                  const answer = yield* actions.answerQuestion({
                    sessionId: board.sessionId,
                    questionId,
                    choiceId: "later",
                  });
                  expect(answer.resolution).toBe("unapplied_post_merge");
                  expect(answer.suggestedGoal?.statement).toContain("다음 날");
                  const steps = (yield* (yield* Workflows).get(board.sessionId)).plan!.steps;
                  expect(status(steps, "a")).toBe("in_progress");
                  expect((yield* attempts.ladder(board.goalInstanceId, "a")).reason).toBeNull();
                }),
              { concurrency: 1 },
            );
            expect(yield* store.hasReconciling(board.goalInstanceId)).toBe(false);
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "keeps a card held until every question holding it is reconciled, even when left out",
    () =>
      Effect.gen(function* () {
        const fixture = yield* kanbanFixture;
        const holding = yield* Deferred.make<void>();
        const run = yield* openKanbanOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.card.id !== "a" || (yield* Deferred.isDone(holding))) return finished;
              yield* Deferred.succeed(holding, undefined);
              return yield* Effect.never;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [card("a")]);
            yield* (yield* GoalSchedules).setProtectedBranches(board.projectId, []);
            const store = yield* GoalQuestions;
            const actions = yield* KanbanBoardActions;
            const attempts = yield* CardAttempts;
            yield* store.putQuestion(board.projectId, board.goalInstanceId, question("q1", ["a"]));
            yield* store.putQuestion(board.projectId, board.goalInstanceId, question("q2", ["a"]));
            yield* (yield* KanbanOrchestrator).start(board.sessionId);
            yield* Deferred.await(holding);
            yield* Effect.forEach(
              ["q1", "q2"],
              (questionId) =>
                actions.answerQuestion({
                  sessionId: board.sessionId,
                  questionId,
                  choiceId: "later",
                }),
              { concurrency: 1 },
            );
            expect((yield* attempts.ladder(board.goalInstanceId, "a")).reason).toEqual(
              CardHoldReason.cases.QuestionReconciling.make({ questionIds: ["q1", "q2"] }),
            );
            yield* Effect.repeat(situation(board.goalInstanceId), {
              until: (text) => text.includes("question_answered"),
              schedule: Schedule.spaced("20 millis"),
            }).pipe(Effect.timeout("5 seconds"));

            yield* actions.markReconciled(
              { sessionId: board.sessionId, questionIds: ["q1"], reconciledCardIds: ["a"] },
              planner,
            );
            expect((yield* attempts.ladder(board.goalInstanceId, "a")).reason).toEqual(
              CardHoldReason.cases.QuestionReconciling.make({ questionIds: ["q2"] }),
            );
            const steps = (yield* (yield* Workflows).get(board.sessionId)).plan!.steps;
            expect(status(steps, "a")).toBe("blocked");

            // The planner leaves a out: its last question is reconciled, so it is released.
            yield* actions.markReconciled(
              { sessionId: board.sessionId, questionIds: ["q2"], reconciledCardIds: [] },
              planner,
            );
            expect(yield* answerOf(board.projectId, board.goalInstanceId, "q2")).toMatchObject({
              reconciledCardIds: [],
            });
            expect((yield* attempts.ladder(board.goalInstanceId, "a")).reason).toBeNull();
            const released = (yield* (yield* Workflows).get(board.sessionId)).plan!.steps;
            expect(status(released, "a")).toBe("ready");
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );
});
