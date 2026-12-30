import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../db/database.ts";
import type { Adr, DomainRule, WikiVocabularyEntry } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { preReleaseBriefing } from "./pre-release-briefing.ts";
import type { DomainQuestionInput } from "../questions/contracts.ts";
import { DomainQuestions } from "../questions/questions.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const testLayer = Layer.provideMerge(
  Layer.mergeAll(Wiki.layer, DomainQuestions.layer),
  Database.over(migrated),
);
const withStores = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const provenance = { source: "user", quote: "said so" } as const;
const rule = (ruleId: string, body: string): DomainRule => ({
  slug: "order",
  ruleId,
  body,
  provenance,
  specAnchor: { specKind: "unit", specRef: "order.test.ts" },
});
const adr = (adrId: string, over: Partial<Adr> = {}): Adr => ({
  adrId,
  title: `${adrId} 제목`,
  status: { _tag: "accepted" },
  problem: "p",
  decision: "d",
  rejectedAlternatives: [],
  invariants: [],
  relatedDomainSlugs: [],
  modulePaths: [],
  ...over,
});
const vocabularyEntry = (
  koreanName: string,
  englishName: string,
  meaning = "뜻",
): WikiVocabularyEntry => ({
  koreanName,
  englishName,
  meaning,
  forbiddenSynonyms: [],
  provenance,
});
const question = (questionId: string): DomainQuestionInput => ({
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
  affectedGoalTaskIds: [],
});

/** Base: pages order and old, rules r1·r2, ADRs a1·a2·a3, vocabulary entries 주문·배송. */
const seed = Effect.gen(function* () {
  yield* sqlExec(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
  );
  const wiki = yield* Wiki;
  yield* wiki.overlay.saveDomainPage("project", "seed", {
    slug: "order",
    title: "주문",
    summary: "요약",
  });
  yield* wiki.overlay.saveDomainPage("project", "seed", {
    slug: "old",
    title: "옛것",
    summary: "요약",
  });
  yield* wiki.overlay.saveDomainRule("project", "seed", rule("r1", "하나"));
  yield* wiki.overlay.saveDomainRule("project", "seed", rule("r2", "둘"));
  yield* Effect.forEach(
    ["a1", "a2", "a3"],
    (id) => wiki.overlay.saveAdr("project", "seed", adr(id)),
    {
      concurrency: 1,
    },
  );
  yield* wiki.overlay.saveVocabularyEntry("project", "seed", vocabularyEntry("주문", "Order"));
  yield* wiki.overlay.saveVocabularyEntry("project", "seed", vocabularyEntry("배송", "Shipping"));
  yield* wiki.promoteOverlay("seed");
  return wiki;
});

describe("preReleaseBriefing", () => {
  it.effect("classifies the Overlay's wiki changes, questions and assumptions", () =>
    withStores(
      Effect.gen(function* () {
        const wiki = yield* seed;
        const store = yield* DomainQuestions;
        yield* wiki.overlay.saveDomainPage("project", "goal", {
          slug: "refund",
          title: "환불",
          summary: "s",
        });
        yield* wiki.overlay.saveDomainPage("project", "goal", {
          slug: "order",
          title: "주문서",
          summary: "요약",
        });
        yield* wiki.overlay.deleteDomainPage("project", "goal", "old");
        yield* wiki.overlay.saveDomainRule("project", "goal", rule("r1", "하나 바뀜"));
        yield* wiki.overlay.saveDomainRule("project", "goal", rule("r3", "셋"));
        yield* wiki.overlay.deleteDomainRule("project", "goal", "order", "r2");
        yield* wiki.overlay.saveAdr("project", "goal", adr("a4"));
        yield* wiki.overlay.saveAdr("project", "goal", adr("a1", { decision: "d2" }));
        yield* wiki.overlay.saveAdr(
          "project",
          "goal",
          adr("a2", { status: { _tag: "superseded", supersededBy: "a4" } }),
        );
        yield* wiki.overlay.deleteAdr("project", "goal", "a3");
        yield* wiki.overlay.saveVocabularyEntry(
          "project",
          "goal",
          vocabularyEntry("환불", "Refund"),
        );
        yield* wiki.overlay.saveVocabularyEntry(
          "project",
          "goal",
          vocabularyEntry("주문", "Order", "새 뜻"),
        );
        yield* wiki.overlay.deleteVocabularyEntry("project", "goal", "배송");

        yield* store.saveQuestion("project", "goal", question("open"));
        yield* store.saveQuestion("project", "goal", question("late"));
        yield* store.saveQuestion("project", "goal", question("busy"));
        yield* store.saveAnswer("project", "goal", "late", {
          choiceId: "later",
          resolution: "unapplied_post_merge",
          suggestedGoal: { statement: "환불을 다음 날로", rationale: "병합 뒤 답" },
          answeredAt: "t",
        });
        yield* store.saveAnswer("project", "goal", "busy", {
          choiceId: "later",
          resolution: "reconciling",
          answeredAt: "t",
        });
        yield* store.recordAgentAssumption("project", "goal", {
          assumptionId: "as1",
          summary: "요약",
          rationale: "이유",
          goalTaskId: "c1",
          recordedBy: "goal_task_agent",
        });

        const view = yield* preReleaseBriefing("project", "goal");
        const ids = <A>(changes: Record<string, ReadonlyArray<A>>, key: (a: A) => string) =>
          Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.map(key)]));
        const { summaryMarkdown, ...diff } = view.wikiDiff;
        expect(ids(diff.domainPages, (p) => p.slug)).toEqual({
          added: ["refund"],
          modified: ["order"],
          removed: ["old"],
        });
        expect(ids(diff.domainRules, (r) => r.ruleId)).toEqual({
          added: ["r3"],
          modified: ["r1"],
          removed: ["r2"],
        });
        expect(ids(diff.adrs, (a) => a.adrId)).toEqual({
          added: ["a4"],
          modified: ["a1"],
          removed: ["a3"],
          superseded: ["a2"],
        });
        expect(ids(diff.vocabularyEntries, (g) => g.koreanName)).toEqual({
          added: ["환불"],
          modified: ["주문"],
          removed: ["배송"],
        });
        expect(summaryMarkdown).toContain("- 대체됨: a2 a2 제목");
        expect(summaryMarkdown).toContain("- 삭제: 배송 ↔ Shipping");
        expect(summaryMarkdown).toContain("### 도메인 규칙");

        expect(view.questions.implementedDefaults.map((q) => q.questionId)).toEqual(["open"]);
        expect(
          view.questions.answered.map((q) => [q.questionId, q.answer?.suggestedGoal?.statement]),
        ).toEqual([
          ["late", "환불을 다음 날로"],
          ["busy", undefined],
        ]);
        expect(view.questions.reconcilingCount).toBe(1);
        expect(view.assumptions).toEqual([
          expect.objectContaining({
            assumptionId: "as1",
            goalTaskId: "c1",
            recordedBy: "goal_task_agent",
          }),
        ]);
        expect(view.overlayStatus).toBe("draft");
        expect(view.canRelease).toBe(false);

        yield* wiki.approveOverlay("project", "goal");
        expect((yield* preReleaseBriefing("project", "goal")).canRelease).toBe(false);
        yield* store.saveAnswer("project", "goal", "busy", null);
        const released = yield* preReleaseBriefing("project", "goal");
        expect([released.overlayStatus, released.canRelease]).toEqual(["approved", true]);
      }),
    ),
  );

  it.effect("has no Overlay status and an empty diff for a Goal without an Overlay", () =>
    withStores(
      Effect.gen(function* () {
        yield* seed;
        const view = yield* preReleaseBriefing("project", "none");
        expect([view.overlayStatus, view.canRelease, view.wikiDiff.summaryMarkdown]).toEqual([
          null,
          true,
          "## 위키 변경 요약\n\n변경 없음",
        ]);
      }),
    ),
  );
});
