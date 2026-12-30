import { Array as Arr, Deferred, Effect, Layer, Ref, Schedule } from "effect";
import { SqlClient } from "effect/sql";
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
import { DomainQuestions } from "../../src/questions/questions.ts";
import type { DomainQuestionInput } from "../../src/questions/contracts.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalStates, type GoalTask } from "../../src/goals/goal-state.ts";
import { BoardEdits } from "../../src/goal-board/board-edits.ts";
import {
  GoalTaskAgentResult,
  type GoalTaskAgentRun,
} from "../../src/goal-board/goal-task-agent.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { GoalTaskPendingReason } from "../../src/goal-board/goal-task-failure-reasons.ts";
import {
  GoalMergeState,
  GoalMergeSettingsStore,
} from "../../src/goal-board/goal-merge-settings.ts";
import {
  DecisionKind,
  DecisionOccasion,
  goalWideDecisionId,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { GoalOrchestration } from "../../src/goal-board/goal-orchestration.ts";

const finished = GoalTaskAgentResult.Finished({ report: "done" });
const gitTimeout = { timeout: 30_000 };
const planner = BoardAuthor.cases.Run.make({ runId: "planner-run" });

const question = (
  questionId: string,
  affectedGoalTaskIds: readonly string[] = [],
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
  affectedGoalTaskIds,
});

/** The board owner leaves the question store out; the tests write and read it. */
const withQuestions = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  DomainQuestions.layer.pipe(
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(program, context)),
    Effect.scoped,
  );

const status = (goalTasks: ReadonlyArray<GoalTask>, id: string) =>
  goalTasks.find((goalTask) => goalTask.id === id)?.status;

const situation = (goalInstanceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly planner_situation: string | null }>`
      SELECT planner_situation FROM goal_boards WHERE goal_instance_id = ${goalInstanceId}`;
    return rows[0]?.planner_situation ?? "";
  });

const answerOf = (projectId: string, goalInstanceId: string, questionId: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* DomainQuestions).listQuestions(projectId, goalInstanceId);
    return found.find((item) => item.questionId === questionId)?.answer ?? null;
  });

layer(boardTestLayer, { excludeTestServices: true })((it) => {
  it.effect(
    "refuses an unknown choice, keeps Goal tasks on the same choice and applies at once before the board runs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.succeed(finished),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            const store = yield* DomainQuestions;
            const boardEdits = yield* BoardEdits;
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q"));
            const answer = (choiceId: string, note?: string) =>
              boardEdits.answerQuestion({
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
            const goalTasks = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            expect(status(goalTasks, "a")).toBe("ready");

            // No board runs and no Goal task started: the new choice applies at once.
            expect(yield* answer("later")).toMatchObject({ resolution: "applied_pre_merge" });
            expect(yield* store.hasReconciling(board.goalInstanceId)).toBe(false);
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "stops the affected Goal tasks while an answer is reconciled and lets them go on after mark_reconciled",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const holding = yield* Deferred.make<void>();
        const runs = yield* Ref.make<
          ReadonlyArray<Pick<GoalTaskAgentRun, "goalTask" | "generation">>
        >([]);
        // Default cores: one Goal task runs at a time, so r stays ready while a runs.
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              yield* Ref.update(runs, Arr.append(agent));
              // Only a's first run waits until the answer stops it.
              if (agent.goalTask.id !== "a" || (yield* Deferred.isDone(holding))) return finished;
              yield* Deferred.succeed(holding, undefined);
              return yield* Effect.never;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [
              goalTask("z"),
              { ...goalTask("a"), dependsOn: ["z"] },
              { ...goalTask("r"), dependsOn: ["z"] },
            ]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const store = yield* DomainQuestions;
            const boardEdits = yield* BoardEdits;
            const attempts = yield* GoalTaskAttempts;
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            const decisions = yield* DeveloperDecisions;
            yield* store.saveQuestion(
              board.projectId,
              board.goalInstanceId,
              question("q", ["z", "a", "r"]),
            );
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(holding);
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) =>
                status(goalTasks, "z") === "done" && status(goalTasks, "r") === "ready",
            );
            const before = yield* attempts.progress(board.goalInstanceId, "a");

            const review = yield* decisions.request({
              sessionId: board.sessionId,
              goalInstanceId: board.goalInstanceId,
              goalTaskId: goalWideDecisionId,
              occasion: DecisionOccasion.GoalMergeReview({
                head: "abc",
                closed: 0,
                specVersion: "before-answer",
              }),
              kind: DecisionKind.cases.GoalMergeReview.make({
                specVersion: "before-answer",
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
            yield* mergeSettingsStore.setVerifiedHead(board.goalInstanceId, "abc");
            yield* mergeSettingsStore.setMerge(
              board.goalInstanceId,
              GoalMergeState.cases.AwaitingDecision.make({ requestId: review.requestId }),
            );

            expect(
              yield* boardEdits.answerQuestion({
                sessionId: board.sessionId,
                questionId: "q",
                choiceId: "later",
              }),
            ).toMatchObject({ resolution: "reconciling" });
            expect(yield* store.hasReconciling(board.goalInstanceId)).toBe(true);

            const goalTasks = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            expect([
              status(goalTasks, "z"),
              status(goalTasks, "a"),
              status(goalTasks, "r"),
            ]).toEqual(["done", "blocked", "ready"]);
            const waiting = yield* attempts.progress(board.goalInstanceId, "a");
            expect(waiting.reason).toEqual(
              GoalTaskPendingReason.cases.QuestionReconciling.make({ questionIds: ["q"] }),
            );
            expect([waiting.failureStreak, waiting.generation]).toEqual([
              before.failureStreak,
              before.generation,
            ]);
            expect((yield* attempts.progress(board.goalInstanceId, "r")).reason).toMatchObject({
              _tag: "QuestionReconciling",
            });
            expect((yield* attempts.progress(board.goalInstanceId, "z")).reason).toBeNull();

            const closed = (yield* decisions.forGoal(board.sessionId, board.goalInstanceId)).find(
              (request) => request.requestId === review.requestId,
            );
            expect(closed?.state).toMatchObject({
              _tag: "Closed",
              reason: "planner_cancelled",
            });
            const schedule = yield* mergeSettingsStore.get(board.goalInstanceId);
            expect(
              schedule._tag === "Some" && [schedule.value.verifiedHead, schedule.value.merge],
            ).toEqual([null, null]);

            yield* Effect.repeat(situation(board.goalInstanceId), {
              until: (text) => text.includes("goal_task_reconciliation"),
              schedule: Schedule.spaced("20 millis"),
            }).pipe(Effect.timeout("5 seconds"));
            // r keeps waiting: Goal orchestration assigns it to nobody.
            yield* Effect.sleep("300 millis");
            expect((yield* Ref.get(runs)).map((seen) => seen.goalTask.id)).toEqual(["z", "a"]);

            expect(
              yield* boardEdits.markReconciled(
                { sessionId: board.sessionId, reconciledGoalTaskIds: ["a", "r"] },
                planner,
              ),
            ).toEqual({ reconciledQuestionIds: ["q"] });
            expect(yield* answerOf(board.projectId, board.goalInstanceId, "q")).toMatchObject({
              resolution: "applied_pre_merge",
            });
            const reconciled = yield* attempts.progress(board.goalInstanceId, "a");
            expect([reconciled.reason, reconciled.failureStreak]).toEqual([
              null,
              before.failureStreak,
            ]);
            // a went back to ready and runs again; r follows.
            yield* waitForGoalTasks(
              board.sessionId,
              (goalTasks) => status(goalTasks, "r") === "done",
            );
            expect((yield* Ref.get(runs)).map((seen) => seen.goalTask.id)).toContain("r");
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );

  it.effect(
    "suggests a follow-up Goal after merging, choosing manual merge or trying to open a pull request",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const holding = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const store = yield* DomainQuestions;
            const boardEdits = yield* BoardEdits;
            const attempts = yield* GoalTaskAttempts;
            const mergeSettingsStore = yield* GoalMergeSettingsStore;
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q1"));
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q2"));
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q3"));
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q4"));
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(holding);

            const mergeCases = [
              ["q1", GoalMergeState.cases.Merged.make({ commit: "abc" })],
              [
                "q2",
                GoalMergeState.cases.PullRequestCreated.make({
                  url: "https://example.test/pr/1",
                }),
              ],
              ["q3", GoalMergeState.cases.PullRequestFailed.make({ stage: "create" })],
              ["q4", GoalMergeState.cases.ManualMerge.make({})],
            ] as const;
            yield* Effect.forEach(
              mergeCases,
              ([questionId, merge]) =>
                Effect.gen(function* () {
                  yield* mergeSettingsStore.setMerge(board.goalInstanceId, merge);
                  const answer = yield* boardEdits.answerQuestion({
                    sessionId: board.sessionId,
                    questionId,
                    choiceId: "later",
                  });
                  expect(answer.resolution).toBe("unapplied_post_merge");
                  expect(answer.suggestedGoal?.statement).toContain("다음 날");
                  expect(answer.suggestedGoal?.rationale).toContain(
                    "현재 Goal에 반영되지 않았습니다",
                  );
                  const goalTasks = (yield* (yield* GoalStates).get(board.sessionId)).plan!
                    .goalTasks;
                  expect(status(goalTasks, "a")).toBe("in_progress");
                  expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toBeNull();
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
    "keeps a Goal task waiting until every question it waits for is reconciled, even when left out",
    () =>
      Effect.gen(function* () {
        const fixture = yield* boardFixture;
        const holding = yield* Deferred.make<void>();
        const run = yield* openBoardOwner(fixture, yield* Effect.scope, {
          agent: (agent) =>
            Effect.gen(function* () {
              if (agent.goalTask.id !== "a" || (yield* Deferred.isDone(holding))) return finished;
              yield* Deferred.succeed(holding, undefined);
              return yield* Effect.never;
            }),
        });
        yield* run(
          Effect.gen(function* () {
            const board = yield* executingPlan(fixture, [goalTask("a")]);
            yield* (yield* GoalMergeSettingsStore).setProtectedBranches(board.projectId, []);
            const store = yield* DomainQuestions;
            const boardEdits = yield* BoardEdits;
            const attempts = yield* GoalTaskAttempts;
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q1", ["a"]));
            yield* store.saveQuestion(board.projectId, board.goalInstanceId, question("q2", ["a"]));
            yield* (yield* GoalOrchestration).start(board.sessionId);
            yield* Deferred.await(holding);
            yield* Effect.forEach(
              ["q1", "q2"],
              (questionId) =>
                boardEdits.answerQuestion({
                  sessionId: board.sessionId,
                  questionId,
                  choiceId: "later",
                }),
              { concurrency: 1 },
            );
            expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toEqual(
              GoalTaskPendingReason.cases.QuestionReconciling.make({ questionIds: ["q1", "q2"] }),
            );
            yield* Effect.repeat(situation(board.goalInstanceId), {
              until: (text) => text.includes("goal_task_reconciliation"),
              schedule: Schedule.spaced("20 millis"),
            }).pipe(Effect.timeout("5 seconds"));

            yield* boardEdits.markReconciled(
              { sessionId: board.sessionId, questionIds: ["q1"], reconciledGoalTaskIds: ["a"] },
              planner,
            );
            expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toEqual(
              GoalTaskPendingReason.cases.QuestionReconciling.make({ questionIds: ["q2"] }),
            );
            const goalTasks = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            expect(status(goalTasks, "a")).toBe("blocked");

            // The planner leaves a out: its last question is reconciled, so it goes on.
            yield* boardEdits.markReconciled(
              { sessionId: board.sessionId, questionIds: ["q2"], reconciledGoalTaskIds: [] },
              planner,
            );
            expect(yield* answerOf(board.projectId, board.goalInstanceId, "q2")).toMatchObject({
              reconciledGoalTaskIds: [],
            });
            expect((yield* attempts.progress(board.goalInstanceId, "a")).reason).toBeNull();
            const reconciled = (yield* (yield* GoalStates).get(board.sessionId)).plan!.goalTasks;
            expect(status(reconciled, "a")).toBe("ready");
          }).pipe(withQuestions),
        );
      }),
    gitTimeout,
  );
});
