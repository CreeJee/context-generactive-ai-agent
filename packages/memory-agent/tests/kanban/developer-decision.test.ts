import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Array as Arr, Effect, FileSystem, Iterable, Option, Path, Result, Schema } from "effect";
import { describe, expect, it as plainIt } from "vite-plus/test";
import { freshSession, TestEnv, testAgent } from "../../tests/support/test-env.ts";
import { sqlAll, sqlGet } from "../../tests/support/sql.ts";
import { Projects } from "../../src/projects/projects.ts";
import { replaceGoal } from "../../src/testing/kanban.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { Boards } from "../../src/workflow/board.ts";
import { BoardAuthor } from "../../src/workflow/card.ts";
import { Workflows } from "../../src/workflow/workflow.ts";
import {
  type DecisionAsked,
  DecisionAnswer,
  DecisionScope,
  DecisionKind,
  DecisionOccasion,
  DecisionState,
  goalDecisionCardId,
  DeveloperDecisionRefused,
  DeveloperDecisions,
} from "../../src/kanban/developer-decision.ts";
import { CardAttempts } from "../../src/kanban/card-attempts.ts";
import { VerdictFailure } from "../../src/kanban/failures.ts";
import { preReleaseChoices } from "../../src/kanban/contracts.ts";

const goal = {
  statement: "Run a Goal as a board",
  outcomes: [{ id: "O1", text: "Cards wait for people" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

const step = (id: string) => ({
  id,
  title: `Card ${id}`,
  description: id,
  dependsOn: [],
  acceptanceCriteria: [],
  ruleRefs: [],
  outcomes: [],
});

const orchestrator = BoardAuthor.cases.Orchestrator.make({ runId: "run-1" });
const unclear: DecisionAsked = {
  occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
  kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
};

/** A session whose Goal has cards `a` and `b`, both ready. */
const boardSession = (sessionId?: string) =>
  Effect.gen(function* () {
    const id = sessionId ?? (yield* freshSession);
    const workflows = yield* Workflows;
    yield* workflows.updateGoal(id, goal);
    yield* workflows.updatePlan(
      id,
      {
        summary: "Board",
        steps: [step("a"), step("b")],
        risks: [],
        openQuestions: [],
        status: "ready",
      },
      orchestrator,
    );
    const goalInstanceId = yield* workflows.goalInstanceId(id);
    if (goalInstanceId === null) return yield* Effect.die("the Goal has no instance");
    return { sessionId: id, goalInstanceId };
  });

const cardStatus = (sessionId: string, cardId: string) =>
  Effect.map(
    Workflows.use((workflows) => workflows.get(sessionId)),
    (state) => state.plan?.steps.find((step) => step.id === cardId)?.status,
  );

const executionStatus = (requestId: string) =>
  sqlGet("SELECT status FROM owner_workflow_executions WHERE execution_id = ?", requestId);

testAgent()("developer decisions", (it) => {
  it.effect("moves the card on request and on the answer, as the user", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = yield* decisions.request({
        sessionId,
        goalInstanceId,
        cardId: "a",
        ...unclear,
        author: orchestrator,
      });
      expect(request.state).toEqual(DecisionState.Pending());
      expect(yield* cardStatus(sessionId, "a")).toBe("developer_decision");
      // The same occasion is the same request; the card is not moved again.
      const again = yield* decisions.request({
        sessionId,
        goalInstanceId,
        cardId: "a",
        ...unclear,
        author: orchestrator,
      });
      expect(again.requestId).toBe(request.requestId);
      expect((yield* decisions.pending(sessionId)).map((entry) => entry.requestId)).toEqual([
        request.requestId,
      ]);

      const answered = yield* decisions.answer({
        sessionId,
        goalInstanceId,
        cardId: "a",
        requestId: request.requestId,
        factsSeq: request.factsSeq,
        answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "stop" }),
      });
      expect(answered.state).toEqual(
        DecisionState.Answered({
          answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "stop" }),
        }),
      );
      expect(yield* cardStatus(sessionId, "a")).toBe("blocked");
      const board = yield* (yield* Boards).view(sessionId);
      expect(board.cards.find(({ card }) => card.id === "a")?.lastChange?.author).toEqual(
        BoardAuthor.cases.User.make({}),
      );
      expect(yield* decisions.pending(sessionId)).toEqual([]);
      expect(yield* executionStatus(request.requestId)).toEqual({ status: "completed" });
    }),
  );

  it.effect("reads a card's and a Goal's requests apart from other cards and Goals", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const first = yield* boardSession();
      const second = yield* boardSession();
      const ask = (board: typeof first, cardId: string) =>
        Effect.map(
          decisions.request({ ...board, cardId, ...unclear, author: orchestrator }),
          (request) => request.requestId,
        );
      const firstA = yield* ask(first, "a");
      const firstB = yield* ask(first, "b");
      yield* ask(second, "a");

      const ids = (requests: ReadonlyArray<{ readonly requestId: string }>) =>
        requests.map((request) => request.requestId).toSorted();
      expect(ids(yield* decisions.forCard(first.sessionId, first.goalInstanceId, "a"))).toEqual([
        firstA,
      ]);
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
        cardId: "a",
        occasion: DecisionOccasion.RetryExhausted({ attemptNo: 3 }),
        kind: DecisionKind.cases.RetryExhausted.make({ attempts: 3 }),
        author: orchestrator,
      });
      const answer = (
        fields: Partial<Parameters<typeof decisions.answer>[0]>,
        choice: "requeue" | "stop" = "requeue",
      ) =>
        decisions.answer({
          sessionId,
          goalInstanceId,
          cardId: "a",
          requestId: request.requestId,
          factsSeq: request.factsSeq,
          answer: DecisionAnswer.cases.RetryExhausted.make({ choice }),
          ...fields,
        });

      const misdirected = yield* Effect.forEach(
        [
          answer({ sessionId: other.sessionId }),
          answer({ goalInstanceId: other.goalInstanceId }),
          answer({ cardId: "b" }),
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
      expect(yield* cardStatus(sessionId, "a")).toBe("developer_decision");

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
      expect(yield* cardStatus(sessionId, "a")).toBe(choice === "requeue" ? "ready" : "blocked");
    }),
  );

  it.effect("closes waits by interrupting them, not by refusing the decision", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const { sessionId, goalInstanceId } = yield* boardSession();
      const request = (cardId: string) =>
        decisions.request({
          sessionId,
          goalInstanceId,
          cardId,
          ...unclear,
          author: orchestrator,
        });
      const stopped = yield* request("a");
      const cancelled = yield* request("b");

      expect(
        yield* decisions.close(
          DecisionScope.Card({ sessionId, goalInstanceId, cardId: "a" }),
          "card_stopped",
        ),
      ).toBe(1);
      expect(
        yield* decisions.close(
          DecisionScope.Goal({ sessionId, goalInstanceId }),
          "orchestrator_cancelled",
        ),
      ).toBe(1);
      expect(yield* decisions.pending(sessionId)).toEqual([]);
      expect(
        (yield* decisions.forCard(sessionId, goalInstanceId, "a")).map((entry) => entry.state),
      ).toEqual([DecisionState.Closed({ reason: "card_stopped" })]);
      expect(Option.map(yield* decisions.get(cancelled.requestId), (entry) => entry.state)).toEqual(
        Option.some(DecisionState.Closed({ reason: "orchestrator_cancelled" })),
      );
      expect(yield* executionStatus(stopped.requestId)).toEqual({ status: "interrupted" });
      // The card keeps waiting for whoever stopped it; no answer moved it.
      expect(yield* cardStatus(sessionId, "a")).toBe("developer_decision");
      const late = yield* Effect.flip(
        decisions.answer({
          sessionId,
          goalInstanceId,
          cardId: "a",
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
      const attempts = yield* CardAttempts;
      const board = yield* boardSession();
      const goalScope = DecisionScope.Goal(board);
      const cardA = DecisionScope.Card({ ...board, cardId: "a" });
      const overlap = (otherGoalInstanceId: string): DecisionAsked => ({
        occasion: DecisionOccasion.FileOverlap({ otherGoalInstanceId }),
        kind: DecisionKind.cases.FileOverlap.make({
          otherGoalInstanceId,
          otherCardId: "x",
          files: ["src/a.ts"],
        }),
      });
      const waited = yield* decisions.request({
        ...board,
        cardId: "a",
        ...overlap("goal-other"),
        author: orchestrator,
      });
      const unclearOnB = yield* decisions.request({
        ...board,
        cardId: "b",
        ...unclear,
        author: orchestrator,
      });
      expect(yield* decisions.countOpen(goalScope)).toBe(2);
      expect(yield* decisions.overlapChoice(cardA, "goal-other")).toEqual(Option.none());

      yield* decisions.answer({
        ...board,
        cardId: "a",
        requestId: waited.requestId,
        factsSeq: waited.factsSeq,
        answer: DecisionAnswer.cases.FileOverlap.make({ choice: "proceed" }),
      });
      expect(yield* decisions.overlapChoice(cardA, "goal-other")).toEqual(Option.some("proceed"));
      expect(yield* decisions.overlapChoice(cardA, "goal-third")).toEqual(Option.none());
      expect(yield* decisions.count(goalScope, "FileOverlap", "Answered")).toBe(1);
      expect(yield* decisions.count(goalScope, "ImpactUnclear", "Answered")).toBe(0);
      expect(yield* decisions.countOpen(goalScope)).toBe(1);

      // The loop follows each answer once.
      const unfollowed = yield* decisions.unfollowedAnswers(board.sessionId, board.goalInstanceId);
      expect(unfollowed.map(({ request, answer }) => [request.requestId, answer.choice])).toEqual([
        [waited.requestId, "proceed"],
      ]);
      yield* attempts.markDecisionFollowed({ ...board, cardId: "a", requestId: waited.requestId });
      expect(yield* decisions.unfollowedAnswers(board.sessionId, board.goalInstanceId)).toEqual([]);

      // Closing by kind leaves waits of other kinds.
      expect(
        yield* decisions.closeKinds(goalScope, ["PreReleaseReview"], "orchestrator_cancelled"),
      ).toBe(0);
      expect(
        yield* decisions.closeKinds(goalScope, ["ImpactUnclear"], "orchestrator_cancelled"),
      ).toBe(1);
      expect(yield* decisions.count(goalScope, "ImpactUnclear", "Closed")).toBe(1);
      expect(
        Option.map(yield* decisions.get(unclearOnB.requestId), (entry) => entry.state),
      ).toEqual(Option.some(DecisionState.Closed({ reason: "orchestrator_cancelled" })));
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
        cardId: "a",
        occasion: DecisionOccasion.ImpactUnclear({ fromVersion: 1, toVersion: 2 }),
        kind: DecisionKind.cases.ImpactUnclear.make({ fromGoalVersion: 1, toGoalVersion: 2 }),
        author: orchestrator,
      });
      yield* replaceGoal(sessionId);

      expect(yield* decisions.pending(sessionId)).toEqual([]);
      const refused = yield* Effect.flip(
        decisions.answer({
          sessionId,
          goalInstanceId,
          cardId: "a",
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
      const ask = (prAvailable: boolean) =>
        decisions.request({
          sessionId,
          goalInstanceId,
          cardId: goalDecisionCardId,
          occasion: DecisionOccasion.ProtectedBranchMerge({ head: "abc" }),
          kind: DecisionKind.cases.ProtectedBranchMerge.make({ targetBranch: "main", prAvailable }),
          author: orchestrator,
        });
      const facts = (requestId: string) =>
        sqlAll(
          "SELECT seq FROM human_decision_facts WHERE execution_id = ? ORDER BY seq",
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
          cardId: goalDecisionCardId,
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

  it.effect("gathers the unanswered requests of every Goal in the project", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const env = yield* TestEnv;
      const root = (yield* Path.Path).join(env.base, "inbox-project");
      yield* (yield* FileSystem.FileSystem).makeDirectory(root);
      const project = yield* (yield* Projects).add(root);
      const sessions = yield* Sessions;
      const sessionIn = Effect.map(sessions.create(project.id), (session) => session.id);
      const first = yield* boardSession(yield* sessionIn);
      const second = yield* boardSession(yield* sessionIn);
      const elsewhere = yield* boardSession();
      const ask = (target: typeof first, cardId: string) =>
        decisions.request({ ...target, cardId, ...unclear, author: orchestrator });

      const waiting = yield* ask(first, "a");
      const answered = yield* ask(first, "b");
      const other = yield* ask(second, "a");
      yield* ask(elsewhere, "a");
      yield* decisions.answer({
        ...first,
        cardId: "b",
        requestId: answered.requestId,
        factsSeq: answered.factsSeq,
        answer: DecisionAnswer.cases.ImpactUnclear.make({ choice: "continue" }),
      });

      const inbox = yield* decisions.inbox(project.id);
      expect(inbox.map((item) => [item.requestId, item.cardTitle])).toEqual([
        [waiting.requestId, "Card a"],
        [other.requestId, "Card a"],
      ]);
      expect(Arr.dedupe(Iterable.map(inbox, (item) => item.goalInstanceId)).toSorted()).toEqual(
        [first.goalInstanceId, second.goalInstanceId].toSorted(),
      );
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.effect("takes only the PreReleaseReview answers the target branch and gh allow", () =>
    Effect.gen(function* () {
      const decisions = yield* DeveloperDecisions;
      const all = DecisionAnswer.cases.PreReleaseReview.to.fields.choice.literals;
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
            expect(preReleaseChoices({ protectedBranch, prAvailable })).toEqual(allowed);
            const { sessionId, goalInstanceId } = yield* boardSession();
            const asked = yield* decisions.request({
              sessionId,
              goalInstanceId,
              cardId: goalDecisionCardId,
              occasion: DecisionOccasion.PreReleaseReview({ head: "abc", closed: 0 }),
              kind: DecisionKind.cases.PreReleaseReview.make({
                targetBranch: "main",
                protectedBranch,
                prAvailable,
                domainChanges: 1,
                adrChanges: 0,
                vocabularyChanges: 0,
                unansweredDefaults: 0,
                assumptions: 0,
              }),
              author: orchestrator,
            });
            const answer = (choice: (typeof all)[number]) =>
              decisions.answer({
                sessionId,
                goalInstanceId,
                cardId: goalDecisionCardId,
                requestId: asked.requestId,
                factsSeq: asked.factsSeq,
                answer: DecisionAnswer.cases.PreReleaseReview.make({ choice }),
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
        cardId: "a",
        occasion: DecisionOccasion.IntegrationConflict({ attemptNo: 1, answered: 0 }),
        kind: DecisionKind.cases.IntegrationConflict.make({ files: ["src/a.ts"] }),
        author: orchestrator,
      });
      yield* env.reopen;

      const reopened = yield* env.use(
        Effect.gen(function* () {
          const decisions = yield* DeveloperDecisions;
          const pending = yield* decisions.pending(sessionId);
          const answered = yield* decisions.answer({
            sessionId,
            goalInstanceId,
            cardId: "a",
            requestId: request.requestId,
            factsSeq: request.factsSeq,
            answer: DecisionAnswer.cases.IntegrationConflict.make({ choice: "resolved" }),
          });
          return {
            pending: pending.map((entry) => entry.requestId),
            answered: DecisionState.$is("Answered")(answered.state),
            card: yield* cardStatus(sessionId, "a"),
            execution: yield* executionStatus(request.requestId),
          };
        }),
      );
      expect(reopened).toEqual({
        pending: [request.requestId],
        answered: true,
        card: "verify",
        execution: { status: "completed" },
      });
    }),
  );
});

describe("spec check schemas", () => {
  const verdictJson = Schema.fromJsonString(VerdictFailure);
  plainIt("decodes a Rejected without specCheck and round-trips one with it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const old = yield* Schema.decodeEffect(verdictJson)('{"type":"Rejected","note":"short"}');
        expect(old).toEqual({ _tag: "Rejected", note: "short" });
        const withCheck = VerdictFailure.cases.Rejected.make({
          note: "spec",
          specCheck: {
            check: "behavioral_spec",
            specSummary: "s",
            extractedSignature: "x",
            rejectionReason: "r",
          },
        });
        const json = yield* Schema.encodeEffect(verdictJson)(withCheck);
        expect(yield* Schema.decodeEffect(verdictJson)(json)).toEqual(withCheck);
      }),
    ),
  );

  plainIt("accepts only redesign and update_wiki for SpecCheckRejected", () => {
    const decode = Schema.decodeUnknownResult(DecisionAnswer);
    expect(Result.isSuccess(decode({ type: "SpecCheckRejected", choice: "redesign" }))).toBe(true);
    expect(Result.isSuccess(decode({ type: "SpecCheckRejected", choice: "update_wiki" }))).toBe(
      true,
    );
    expect(Result.isFailure(decode({ type: "SpecCheckRejected", choice: "skip" }))).toBe(true);
  });
});
