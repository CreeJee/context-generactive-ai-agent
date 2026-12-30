import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import { createEngineApi } from "../../src/acp/engine-api.ts";
import { DomainQuestions } from "../../src/questions/questions.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { sqlGet } from "../support/sql.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { engineFetch } from "./engine-fetch.ts";
import { idleBoard } from "./agent-env.ts";
import {
  GoalMergeSettingsStore,
  GoalMergeState,
} from "../../src/goal-board/goal-merge-settings.ts";
import { VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";

const goal = {
  statement: "Refunds go out the same day",
  expectedResults: [{ id: "O1", text: "Refunds are paid" }],
  constraints: [],
  nonGoals: [],
  assumptions: [],
  openQuestions: [],
  status: "active" as const,
};

/** The engine API over the in-process routes, and a conversation with a Goal. */
const withGoal = Effect.gen(function* () {
  const api = createEngineApi("http://app.test", yield* engineFetch);
  const id = yield* freshSession;
  const goalStates = yield* GoalStates;
  yield* goalStates.move(id, "goal");
  yield* goalStates.writeGoal(id, goal);
  const row = yield* sqlGet(
    "SELECT goal_instance_id FROM goal_identities WHERE session_id = ?",
    id,
  );
  return {
    api,
    id,
    project: (yield* TestEnv).project.id,
    goalId: String(row?.["goal_instance_id"]),
  };
});

const refusedCode = <A, E extends { readonly code: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (failure) => failure.code);

testAgent()("SessionsGroup wiki, questions and briefing", (it) => {
  it.effect("a conversation without a Goal is refused on every factory endpoint", () =>
    Effect.gen(function* () {
      const api = createEngineApi("http://app.test", yield* engineFetch);
      const id = yield* freshSession;
      expect(yield* refusedCode(api.wiki(id))).toBe("goal_missing");
      expect(yield* refusedCode(api.changeWiki(id, { _tag: "ApproveOverlay" }))).toBe(
        "goal_missing",
      );
      expect(yield* refusedCode(api.questions(id))).toBe("goal_missing");
      expect(yield* refusedCode(api.answerQuestion(id, "q", { choiceId: "now" }))).toBe(
        "goal_missing",
      );
      expect(yield* refusedCode(api.briefing(id))).toBe("goal_missing");
    }),
  );

  it.effect("shows the Goal's wiki diff and locks and reopens its spec", () =>
    Effect.gen(function* () {
      const { api, id, project, goalId } = yield* withGoal;
      const wiki = yield* Wiki;
      const approval = Effect.map(api.wiki(id), (view) => ({
        goalInstanceId: goalId,
        specVersion: view.specVersion ?? "",
      }));
      // A vocabulary alone is no spec to lock.
      yield* wiki.overlay.saveVocabularyEntry(project, goalId, {
        koreanName: "환불",
        englishName: "Refund",
        meaning: "환불 뜻",
        forbiddenSynonyms: [],
        provenance: { source: "user", quote: "said so" },
      });
      expect(
        yield* refusedCode(
          api.changeWiki(id, { _tag: "ApproveOverlay", approval: yield* approval }),
        ),
      ).toBe("spec_empty");
      yield* wiki.overlay.saveDomainPage(project, goalId, {
        slug: "refund",
        title: "환불",
        summary: "환불 요약",
      });
      const shown = yield* api.wiki(id);
      expect(shown).toMatchObject({
        goalInstanceId: goalId,
        overlayStatus: "draft",
        conflicts: [],
      });
      expect(shown.diff.domainPages.added).toHaveLength(1);
      const stale = yield* approval;
      yield* wiki.overlay.saveDomainPage(project, goalId, {
        slug: "refund",
        title: "환불",
        summary: "환불은 14일 이내",
      });
      expect(
        yield* refusedCode(api.changeWiki(id, { _tag: "ApproveOverlay", approval: stale })),
      ).toBe("spec_changed");
      expect((yield* api.wiki(id)).overlayStatus).toBe("draft");
      expect(
        yield* api.changeWiki(id, { _tag: "ApproveOverlay", approval: yield* approval }),
      ).toEqual({
        overlayStatus: "approved",
      });
      expect(
        yield* api.changeWiki(id, { _tag: "ReopenOverlay", approval: yield* approval }),
      ).toEqual({
        overlayStatus: "draft",
      });
      yield* wiki.overlay.saveDomainRule(project, goalId, {
        slug: "refund",
        ruleId: "r1",
        body: "환불은 refund.ts 가 처리한다",
        provenance: { source: "user", quote: "said so" },
      });
      const impure = yield* Effect.flip(
        api.changeWiki(id, { _tag: "ApproveOverlay", approval: yield* approval }),
      );
      expect([impure.code, impure.refusalReason]).toEqual(["domain_impure", "body: .ts"]);
      // A closed Overlay still shows its status.
      yield* wiki.discardOverlay(goalId);
      expect((yield* api.wiki(id)).overlayStatus).toBe("discarded");
    }),
  );

  it.effect("resumes a failed Goal verification at the same head only after spec approval", () =>
    Effect.gen(function* () {
      const { api, id, project, goalId } = yield* withGoal;
      yield* idleBoard({ goalInstanceId: goalId, projectRoot: (yield* TestEnv).project.root });
      const settings = yield* GoalMergeSettingsStore;
      const failed = GoalMergeState.cases.VerifyFailed.make({
        head: "a".repeat(40),
        verdict: VerdictFailure.cases.Rejected.make({ note: "spec" }),
      });
      yield* settings.setMerge(goalId, failed);
      yield* (yield* Wiki).overlay.saveDomainPage(project, goalId, {
        slug: "refund",
        title: "Refunds",
        summary: "Paid the same day",
      });
      const merge = Effect.map(
        settings.get(goalId),
        Option.map((row) => row.merge),
      );
      expect(yield* merge).toEqual(Option.some(failed));
      const { specVersion } = yield* api.wiki(id);
      yield* api.changeWiki(id, {
        _tag: "ApproveOverlay",
        approval: { goalInstanceId: goalId, specVersion: specVersion ?? "" },
      });
      expect(yield* merge).toEqual(Option.some(null));
    }),
  );

  it.effect("lists questions with copy text, takes an answer and refuses an unknown choice", () =>
    Effect.gen(function* () {
      const { api, id, project, goalId } = yield* withGoal;
      yield* (yield* DomainQuestions).saveQuestion(project, goalId, {
        questionId: "q",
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
        affectedGoalTaskIds: [],
      });
      const listed = yield* api.questions(id);
      expect(listed.specVersion).toEqual((yield* api.briefing(id)).specVersion);
      expect(listed.questions.map((question) => question.questionId)).toEqual(["q"]);
      expect(listed.bundles).toMatchObject([{ recipientRole: "운영 담당자", questionIds: ["q"] }]);
      expect(listed.allCopyText).toContain("환불은 언제 처리할까요?");

      expect(yield* refusedCode(api.answerQuestion(id, "q", { choiceId: "never" }))).toBe(
        "choice_invalid",
      );
      expect(yield* refusedCode(api.answerQuestion(id, "gone", { choiceId: "now" }))).toBe(
        "question_not_found",
      );
      // Before the board runs a different choice applies at once.
      expect(yield* api.answerQuestion(id, "q", { choiceId: "later", note: "내일" })).toMatchObject(
        { choiceId: "later", note: "내일", resolution: "applied_pre_merge" },
      );
      expect((yield* api.questions(id)).questions[0]?.answer?.choiceId).toBe("later");
    }),
  );

  it.effect("gives the Goal merge briefing", () =>
    Effect.gen(function* () {
      const { api, id } = yield* withGoal;
      expect(yield* api.briefing(id)).toMatchObject({
        questions: { reconcilingCount: 0 },
        assumptions: [],
      });
    }),
  );
});
