import { Effect, Option, Result, Schema } from "effect";
import { describe, expect, it as plainIt } from "vite-plus/test";
import { freshSession, TestEnv, testAgent } from "../support/test-env.ts";
import { sqlAll, sqlGet } from "../support/sql.ts";
import { replaceGoal } from "../../src/testing/goal-board.ts";
import { Boards } from "../../src/goals/board.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { BoardAuthor } from "../../src/goals/goal-task.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import {
  type DecisionAsked,
  DecisionAnswer,
  DecisionScope,
  DecisionKind,
  DecisionOccasion,
  DecisionState,
  goalWideDecisionId,
  DeveloperDecisionRefused,
  DeveloperDecisions,
} from "../../src/goal-board/developer-decision.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { goalMergeReviewChoices } from "../../src/goal-board/contracts.ts";

const goal = {
  statement: "Run a Goal as a board",
  expectedResults: [{ id: "O1", text: "Goal tasks wait for people" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const goalTask = (id: string) => ({
  id,
  title: `Goal task ${id}`,
  description: id,
  dependsOn: [],
  acceptanceCriteria: [],
  ruleRefs: [],
  expectedResults: [],
});

const plannerRun = BoardAuthor.cases.Run.make({ runId: "run-1" });
const unclear: DecisionAsked = {
  occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
  kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
};

/** A session whose Goal has Goal tasks `a` and `b`, both ready. */
const boardSession = (sessionId?: string) =>
  Effect.gen(function* () {
    const id = sessionId ?? (yield* freshSession);
    const goalStates = yield* GoalStates;
    yield* goalStates.writeGoal(id, goal);
    yield* goalStates.writePlan(
      id,
      {
        summary: "Board",
        goalTasks: [goalTask("a"), goalTask("b")],
        risks: [],
        openQuestions: [],
        status: "ready",
      },
      plannerRun,
    );
    const goalInstanceId = yield* goalStates.goalInstanceId(id);
    if (goalInstanceId === null) return yield* Effect.die("the Goal has no instance");
    return { sessionId: id, goalInstanceId };
  });

const goalTaskStatus = (sessionId: string, goalTaskId: string) =>
  Effect.map(
    GoalStates.use((goalStates) => goalStates.get(sessionId)),
    (state) => state.plan?.goalTasks.find((goalTask) => goalTask.id === goalTaskId)?.status,
  );

const executionStatus = (requestId: string) =>
  sqlGet("SELECT status FROM durable_workflow_executions WHERE execution_id = ?", requestId);

testAgent()("developer decisions", (it) => {
  it.effect("moves the Goal task on request and on the answer, as the user", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = yield* decisions.request({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        ...unclear,
        author: plannerRun,
      });
      expect(request.state).toEqual(DecisionState.Pending());
      expect(yield* goalTaskStatus(sessionId, "a")).toBe("developer_decision");
      // The same occasion is the same request; the Goal task is not moved again.
      const again = yield* decisions.request({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        ...unclear,
        author: plannerRun,
      });
      expect(again.requestId).toBe(request.requestId);
      expect((yield* decisions.pending(sessionId)).map((entry) => entry.requestId)).toEqual([
        request.requestId,
      ]);

      const answered = yield* decisions.answer({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        requestId: request.requestId,
        factsSeq: request.factsSeq,
        answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "stop" }),
      });
      expect(answered.state).toEqual(
        DecisionState.Answered({
          answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "stop" }),
        }),
      );
      expect(yield* goalTaskStatus(sessionId, "a")).toBe("blocked");
      const board = yield* (yield* Boards).view(sessionId);
      expect(
        board.goalTasks.find(({ goalTask }) => goalTask.id === "a")?.lastChange?.author,
      ).toEqual(BoardAuthor.cases.User.make({}));
      expect(yield* decisions.pending(sessionId)).toEqual([]);
      expect(yield* executionStatus(request.requestId)).toEqual({ status: "completed" });
    }),
  );

  it.effect("reads a Goal task's and a Goal's requests apart from other Goal tasks and Goals", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const first = yield* boardSession();
      const second = yield* boardSession();
      const ask = (board: typeof first, goalTaskId: string) =>
        Effect.map(
          decisions.request({ ...board, goalTaskId, ...unclear, author: plannerRun }),
          (request) => request.requestId,
        );
      const firstA = yield* ask(first, "a");
      const firstB = yield* ask(first, "b");
      yield* ask(second, "a");

      const ids = (requests: ReadonlyArray<{ readonly requestId: string }>) =>
        requests.map((request) => request.requestId).toSorted();
      expect(ids(yield* decisions.forGoalTask(first.sessionId, first.goalInstanceId, "a"))).toEqual(
        [firstA],
      );
      expect(ids(yield* decisions.forGoal(first.sessionId, first.goalInstanceId))).toEqual(
        [firstA, firstB].toSorted(),
      );
    }),
  );

  it.effect("accepts the same answer again and refuses a different or misdirected one", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const other = yield* boardSession();
      const request = yield* decisions.request({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
        kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
        author: plannerRun,
      });
      const answer = (
        fields: Partial<Parameters<typeof decisions.answer>[0]>,
        choice: "requeue" | "stop" = "requeue",
      ) =>
        decisions.answer({
          sessionId,
          goalInstanceId,
          goalTaskId: "a",
          requestId: request.requestId,
          factsSeq: request.factsSeq,
          answer: DecisionAnswer.cases.RetryExhausted.make({ choice }),
          ...fields,
        });

      const misdirected = yield* Effect.forEach(
        [
          answer({ sessionId: other.sessionId }),
          answer({ goalInstanceId: other.goalInstanceId }),
          answer({ goalTaskId: "b" }),
          answer({ requestId: "missing" }),
          answer({ answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" }) }),
        ],
        Effect.flip,
        { concurrency: 1 },
      );
      expect(
        misdirected.map((error) =>
          Schema.is(DeveloperDecisionRefused)(error) ? error.reason : error,
        ),
      ).toEqual([
        "request_mismatch",
        "request_mismatch",
        "request_mismatch",
        "request_missing",
        "answer_invalid",
      ]);
      expect(yield* goalTaskStatus(sessionId, "a")).toBe("developer_decision");

      // Two different answers race: the stored one wins and the other is a conflict.
      const raced = yield* Effect.all([answer({}, "requeue"), answer({}, "stop")], {
        concurrency: "unbounded",
        mode: "result",
      });
      const winner = raced.findIndex(Result.isSuccess);
      expect(raced.filter(Result.isFailure)).toMatchObject([
        { failure: { reason: "answer_conflict" } },
      ]);
      const choice = winner === 0 ? "requeue" : "stop";
      expect((yield* answer({}, choice)).state).toEqual(
        DecisionState.Answered({ answer: DecisionAnswer.cases.RetryExhausted.make({ choice }) }),
      );
      expect(yield* goalTaskStatus(sessionId, "a")).toBe(
        choice === "requeue" ? "ready" : "blocked",
      );
    }),
  );

  it.effect("closes waits by interrupting them, not by refusing the decision", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = (goalTaskId: string) =>
        decisions.request({
          sessionId,
          goalInstanceId,
          goalTaskId,
          ...unclear,
          author: plannerRun,
        });
      const stopped = yield* request("a");
      const cancelled = yield* request("b");

      expect(
        yield* decisions.close(
          DecisionScope.GoalTask({ sessionId, goalInstanceId, goalTaskId: "a" }),
          "goal_task_stopped",
        ),
      ).toBe(1);
      expect(
        yield* decisions.close(
          DecisionScope.Goal({ sessionId, goalInstanceId }),
          "planner_cancelled",
        ),
      ).toBe(1);
      expect(yield* decisions.pending(sessionId)).toEqual([]);
      expect(
        (yield* decisions.forGoalTask(sessionId, goalInstanceId, "a")).map((entry) => entry.state),
      ).toEqual([DecisionState.Closed({ reason: "goal_task_stopped" })]);
      expect(Option.map(yield* decisions.get(cancelled.requestId), (entry) => entry.state)).toEqual(
        Option.some(DecisionState.Closed({ reason: "planner_cancelled" })),
      );
      expect(yield* executionStatus(stopped.requestId)).toEqual({ status: "interrupted" });
      // The Goal task keeps waiting for whoever stopped it; no answer moved it.
      expect(yield* goalTaskStatus(sessionId, "a")).toBe("developer_decision");
      const late = yield* Effect.flip(
        decisions.answer({
          sessionId,
          goalInstanceId,
          goalTaskId: "a",
          requestId: stopped.requestId,
          factsSeq: stopped.factsSeq,
          answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" }),
        }),
      );
      expect(late).toBeInstanceOf(DeveloperDecisionRefused);
      expect(late).toMatchObject({ reason: "request_closed" });
    }),
  );

  it.effect("counts, closes and picks out requests by kind and state in SQL", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const attempts = yield* GoalTaskAttempts;
      const board = yield* boardSession();
      const goalScope = DecisionScope.Goal(board);
      const goalTaskA = DecisionScope.GoalTask({ ...board, goalTaskId: "a" });
      const overlap = (otherGoalInstanceId: string): DecisionAsked => ({
        occasion: DecisionOccasion.FileOverlap({ otherGoalInstanceId }),
        kind: DecisionKind.cases.FileOverlap.make({
          otherGoalInstanceId,
          otherGoalTaskId: "x",
          files: ["src/a.ts"],
        }),
      });
      const waited = yield* decisions.request({
        ...board,
        goalTaskId: "a",
        ...overlap("goal-other"),
        author: plannerRun,
      });
      const unclearOnB = yield* decisions.request({
        ...board,
        goalTaskId: "b",
        ...unclear,
        author: plannerRun,
      });
      expect(yield* decisions.countOpen(goalScope)).toBe(2);
      expect(yield* decisions.overlapChoice(goalTaskA, "goal-other")).toEqual(Option.none());

      yield* decisions.answer({
        ...board,
        goalTaskId: "a",
        requestId: waited.requestId,
        factsSeq: waited.factsSeq,
        answer: DecisionAnswer.cases.FileOverlap.make({ choice: "proceed" }),
      });
      expect(yield* decisions.overlapChoice(goalTaskA, "goal-other")).toEqual(
        Option.some("proceed"),
      );
      expect(yield* decisions.overlapChoice(goalTaskA, "goal-third")).toEqual(Option.none());
      expect(yield* decisions.count(goalScope, "FileOverlap", "Answered")).toBe(1);
      expect(yield* decisions.count(goalScope, "ImpactUnclear", "Answered")).toBe(0);
      expect(yield* decisions.countOpen(goalScope)).toBe(1);

      // Goal orchestration follows each answer once.
      const unfollowed = yield* decisions.unfollowedAnswers(board.sessionId, board.goalInstanceId);
      expect(unfollowed.map(({ request, answer }) => [request.requestId, answer.choice])).toEqual([
        [waited.requestId, "proceed"],
      ]);
      yield* attempts.markDecisionApplied({
        ...board,
        goalTaskId: "a",
        requestId: waited.requestId,
      });
      expect(yield* decisions.unfollowedAnswers(board.sessionId, board.goalInstanceId)).toEqual([]);

      // Closing by kind leaves waits of other kinds.
      expect(yield* decisions.closeKinds(goalScope, ["GoalMergeReview"], "planner_cancelled")).toBe(
        0,
      );
      expect(yield* decisions.closeKinds(goalScope, ["ImpactUnclear"], "planner_cancelled")).toBe(
        1,
      );
      expect(yield* decisions.count(goalScope, "ImpactUnclear", "Closed")).toBe(1);
      expect(
        Option.map(yield* decisions.get(unclearOnB.requestId), (entry) => entry.state),
      ).toEqual(Option.some(DecisionState.Closed({ reason: "planner_cancelled" })));
      expect(yield* decisions.countOpen(goalScope)).toBe(0);
    }),
  );

  it.effect("closes the wait of a replaced Goal when it is answered", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = yield* decisions.request({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
        kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
        author: plannerRun,
      });
      yield* replaceGoal(sessionId);

      expect(yield* decisions.pending(sessionId)).toEqual([]);
      const refused = yield* Effect.flip(
        decisions.answer({
          sessionId,
          goalInstanceId,
          goalTaskId: "a",
          requestId: request.requestId,
          factsSeq: request.factsSeq,
          answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" }),
        }),
      );
      expect(refused).toBeInstanceOf(DeveloperDecisionRefused);
      expect(refused).toMatchObject({ reason: "goal_superseded" });
      expect(Option.map(yield* decisions.get(request.requestId), (entry) => entry.state)).toEqual(
        Option.some(DecisionState.Closed({ reason: "goal_replaced" })),
      );
    }),
  );

  it.effect("keeps one request per occasion and adds the facts that changed while it waits", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const specVersion = yield* (yield* Wiki).specVersion(
        (yield* TestEnv).project.id,
        goalInstanceId,
      );
      const ask = (prAvailable: boolean) =>
        decisions.request({
          sessionId,
          goalInstanceId,
          goalTaskId: goalWideDecisionId,
          occasion: DecisionOccasion.ProtectedBranchMerge({ head: "abc", closed: 0, specVersion }),
          kind: DecisionKind.cases.ProtectedBranchMerge.make({
            targetBranch: "main",
            prAvailable,
            specVersion,
          }),
          author: plannerRun,
        });
      const facts = (requestId: string) =>
        sqlAll(
          "SELECT seq FROM developer_decision_facts WHERE execution_id = ? ORDER BY seq",
          requestId,
        );
      const [first, raced] = yield* Effect.all([ask(false), ask(false)], {
        concurrency: "unbounded",
      });
      expect(raced.requestId).toBe(first.requestId);
      expect(yield* ask(false)).toMatchObject({ factsSeq: 1, factsChanged: false });
      expect(yield* facts(first.requestId)).toEqual([{ seq: 1 }]);

      expect(yield* ask(true)).toMatchObject({
        requestId: first.requestId,
        factsSeq: 2,
        factsChanged: true,
        kind: { prAvailable: true },
      });
      const answer = (factsSeq: number) =>
        decisions.answer({
          sessionId,
          goalInstanceId,
          goalTaskId: goalWideDecisionId,
          requestId: first.requestId,
          factsSeq,
          answer: DecisionAnswer.cases.ProtectedBranchMerge.make({ choice: "create_pr" }),
        });
      expect(yield* Effect.flip(answer(1))).toMatchObject({ reason: "facts_changed" });
      yield* answer(2);
      // The answer was for this occasion, so facts seen after it are not added.
      expect(yield* ask(false)).toMatchObject({ factsSeq: 2 });
      expect(yield* facts(first.requestId)).toEqual([{ seq: 1 }, { seq: 2 }]);
    }),
  );

  it.effect("takes only the GoalMergeReview answers the target branch and gh allow", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const all = DecisionAnswer.cases.GoalMergeReview.to.fields.choice.literals;
      const combos = [
        { protectedBranch: false, prAvailable: true, allowed: ["merge", "rework"] },
        {
          protectedBranch: true,
          prAvailable: true,
          allowed: ["create_pr", "manual_merge", "rework"],
        },
        { protectedBranch: true, prAvailable: false, allowed: ["manual_merge", "rework"] },
      ];
      yield* Effect.forEach(
        combos,
        ({ protectedBranch, prAvailable, allowed }) =>
          Effect.gen(function* () {
            expect(goalMergeReviewChoices({ protectedBranch, prAvailable })).toEqual(allowed);
            const { sessionId, goalInstanceId } = yield* boardSession();
            const specVersion = yield* (yield* Wiki).specVersion(
              (yield* TestEnv).project.id,
              goalInstanceId,
            );
            const asked = yield* decisions.request({
              sessionId,
              goalInstanceId,
              goalTaskId: goalWideDecisionId,
              occasion: DecisionOccasion.GoalMergeReview({ head: "abc", closed: 0, specVersion }),
              kind: DecisionKind.cases.GoalMergeReview.make({
                specVersion,
                targetBranch: "main",
                protectedBranch,
                prAvailable,
                domainChanges: 1,
                adrChanges: 0,
                vocabularyChanges: 0,
                unansweredDefaults: 0,
                assumptions: 0,
              }),
              author: plannerRun,
            });
            const answer = (choice: (typeof all)[number]) =>
              decisions.answer({
                sessionId,
                goalInstanceId,
                goalTaskId: goalWideDecisionId,
                requestId: asked.requestId,
                factsSeq: asked.factsSeq,
                answer: DecisionAnswer.cases.GoalMergeReview.make({ choice }),
              });
            yield* Effect.forEach(
              all.filter((choice) => !allowed.includes(choice)),
              (choice) =>
                Effect.map(Effect.flip(answer(choice)), (refused) =>
                  expect(refused).toMatchObject({ reason: "answer_invalid" }),
                ),
              { concurrency: 1 },
            );
            yield* answer("rework");
          }),
        { concurrency: 1 },
      );
    }),
  );
});

testAgent()("developer decisions across a restart", (it) => {
  it.effect("restores the wait and takes its answer after the agent reopens", () =>
    Effect.gen(function* () {
      const env = yield* TestEnv;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = yield* (yield* DeveloperDecisions).request({
        sessionId,
        goalInstanceId,
        goalTaskId: "a",
        occasion: DecisionOccasion.IntegrationConflict({ attemptNo: 1, answered: 0 }),
        kind: DecisionKind.cases.IntegrationConflict.make({ files: ["src/a.ts"] }),
        author: plannerRun,
      });
      yield* env.reopen;

      const reopened = yield* env.use(
        Effect.gen(function* () {
          const decisions = yield* DeveloperDecisions;
          const pending = yield* decisions.pending(sessionId);
          const answered = yield* decisions.answer({
            sessionId,
            goalInstanceId,
            goalTaskId: "a",
            requestId: request.requestId,
            factsSeq: request.factsSeq,
            answer: DecisionAnswer.cases.IntegrationConflict.make({ choice: "resolved" }),
          });
          return {
            pending: pending.map((entry) => entry.requestId),
            answered: DecisionState.$is("Answered")(answered.state),
            goalTask: yield* goalTaskStatus(sessionId, "a"),
            execution: yield* executionStatus(request.requestId),
          };
        }),
      );
      expect(reopened).toEqual({
        pending: [request.requestId],
        answered: true,
        goalTask: "verify",
        execution: { status: "completed" },
      });
    }),
  );
});

describe("spec verification schemas", () => {
  plainIt("accepts only redesign and update_wiki for a rejected spec verification", () => {
    const decode = (choice: string) =>
      Schema.decodeUnknownResult(DecisionAnswer)({ type: "SpecVerificationRejected", choice });
    expect(Result.isSuccess(decode("redesign"))).toBe(true);
    expect(Result.isSuccess(decode("update_wiki"))).toBe(true);
    expect(Result.isFailure(decode("skip"))).toBe(true);
  });
});
