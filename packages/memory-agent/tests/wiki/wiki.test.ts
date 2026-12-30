import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { sqlExec, sqlGet } from "../support/sql.ts";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import type { WikiVocabularyEntry } from "../../src/wiki/contracts.ts";
import { Wiki } from "../../src/wiki/wiki.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const database = Database.over(migrated);
const testLayer = Layer.provideMerge(Wiki.layer, database);

/** Builds a fresh database and wiki in the test's scope. */
const withWiki = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const seedProject = sqlExec(
  "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
);

const vocabularyEntry = (koreanName: string, englishName: string): WikiVocabularyEntry => ({
  koreanName,
  englishName,
  meaning: `${koreanName} meaning`,
  forbiddenSynonyms: [],
  provenance: { source: "user", quote: "said so" },
});

const page = (slug: string, title: string) => ({ slug, title, summary: `${title} 요약` });

/** Base holds page `order` and the vocabulary entry 주문 ↔ Order, promoted from Goal `seed`. */
const seedBase = Effect.gen(function* () {
  const wiki = yield* Wiki;
  yield* seedProject;
  yield* wiki.overlay.saveDomainPage("project", "seed", page("order", "주문"));
  yield* wiki.overlay.saveVocabularyEntry("project", "seed", vocabularyEntry("주문", "Order"));
  yield* wiki.promoteOverlay("seed");
  return wiki;
});

describe("Wiki", () => {
  it.effect("keeps the reviewed rules separate from Base and rejects a stale approval", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const save = (goal: string, ruleId: string, body: string) =>
        wiki.overlay.saveDomainRule("project", goal, {
          slug: "refund",
          ruleId,
          body,
          provenance: { source: "user", quote: body },
        });
      yield* save("initial", "period", "7일");
      yield* wiki.promoteOverlay("initial");
      yield* save("notice", "notify", "만료 전날 알림");
      const approval = Effect.map(wiki.specVersion("project", "notice"), (specVersion) => ({
        goalInstanceId: "notice",
        specVersion,
      }));
      const initial = yield* approval;
      yield* wiki.changeSpec("project", "notice", initial, "approve");
      yield* save("next", "period", "14일");
      yield* wiki.promoteOverlay("next");
      const records = yield* wiki.readGoalHistory({
        projectId: "project",
        goalInstanceId: "notice",
      });
      const rule = records[0]?.entries.find((entry) => entry.dependency);
      expect(rule?.after).toContain("7일");
      expect(rule?.current).toContain("14일");
      expect(yield* wiki.changedRules("project", "notice")).toEqual(["refund/period"]);
      expect(
        (yield* wiki.goalHistorySources("project")).map((goal) => goal.goalInstanceId),
      ).toContain("next");
      expect(yield* wiki.goalHistorySources("other")).toEqual([]);
      expect(yield* wiki.readGoalHistory({ projectId: "other", goalInstanceId: "notice" })).toEqual(
        [],
      );
      yield* wiki.changeSpec("project", "notice", yield* approval, "reopen");
      expect(yield* wiki.relockForVerification("project", "notice")).toBe(false);
      expect(
        (yield* Effect.flip(wiki.changeSpec("project", "notice", initial, "approve")))._tag,
      ).toBe("SpecChanged");
      expect(
        (yield* wiki.readGoalHistory({ projectId: "project", goalInstanceId: "notice" })).map(
          (h) => h.action,
        ),
      ).toEqual(["reopened", "approved"]);
    }).pipe(withWiki),
  );
  it.effect("refuses to rewrite or remove a promotion, and still lets a draft change", () =>
    Effect.gen(function* () {
      yield* seedBase;
      const sqlErrorMessageOf = (statement: string) =>
        Effect.map(Effect.flip(sqlExec(statement)), (failure) => inspect(failure, { depth: 8 }));
      const appendOnlyErrorMessage = "wiki history is append-only";
      expect(
        yield* sqlErrorMessageOf(
          "UPDATE wiki_overlay_entries SET entry = '{}' WHERE goal_instance_id = 'seed'",
        ),
      ).toContain(appendOnlyErrorMessage);
      expect(
        yield* sqlErrorMessageOf(
          "DELETE FROM wiki_overlay_entries WHERE goal_instance_id = 'seed'",
        ),
      ).toContain(appendOnlyErrorMessage);
      expect(
        yield* sqlErrorMessageOf(
          "INSERT INTO wiki_overlay_entries (project_id, goal_instance_id, kind, entry_key, entry, saved_at) VALUES ('project', 'seed', 'adr', 'late', '{}', 'now')",
        ),
      ).toContain(appendOnlyErrorMessage);
      expect(
        yield* sqlErrorMessageOf(
          "UPDATE wiki_overlays SET status = 'draft' WHERE goal_instance_id = 'seed'",
        ),
      ).toContain(appendOnlyErrorMessage);
      expect(
        yield* sqlErrorMessageOf("DELETE FROM wiki_overlays WHERE goal_instance_id = 'seed'"),
      ).toContain(appendOnlyErrorMessage);

      const wiki = yield* Wiki;
      yield* wiki.overlay.saveDomainPage("project", "draft", page("refund", "환불"));
      yield* wiki.overlay.saveDomainPage("project", "draft", page("refund", "환불 정책"));
      yield* wiki.discardOverlay("draft");

      yield* sqlExec("DELETE FROM projects WHERE id = 'project'");
      expect(yield* sqlGet("SELECT count(*) AS count FROM wiki_overlays")).toEqual({ count: 0 });
    }).pipe(withWiki),
  );

  it.effect("marks in the Goal's view what its Overlay changed and leaves Base alone", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "주문서"));
      yield* wiki.overlay.saveDomainPage("project", "goal", page("refund", "환불"));

      const base = yield* wiki.readBase("project");
      expect(base.domainPages.map(({ value, fromOverlay }) => [value.title, fromOverlay])).toEqual([
        ["주문", false],
      ]);
      const view = yield* wiki.readGoalView("project", "goal");
      expect(view.domainPages.map(({ value, fromOverlay }) => [value.title, fromOverlay])).toEqual([
        ["주문서", true],
        ["환불", true],
      ]);
      expect(view.vocabularyEntries.map(({ fromOverlay }) => fromOverlay)).toEqual([false]);
    }).pipe(withWiki),
  );

  it.effect("refuses an English name Base or the same Overlay already holds, case aside", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const fromBase = yield* Effect.flip(
        wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("발주", "ORDER")),
      );
      expect(fromBase._tag).toBe("EnglishNameTaken");
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("환불", "Refund"));
      const fromOverlay = yield* Effect.flip(
        wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("반품", "refund")),
      );
      expect(fromOverlay._tag).toBe("EnglishNameTaken");
    }).pipe(withWiki),
  );

  it.effect("a Goal holds its English name until it closes, and a wiki proposal holds none", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.openWikiProposal("project", "proposal");
      yield* wiki.overlay.saveVocabularyEntry(
        "project",
        "proposal",
        vocabularyEntry("반품", "Refund"),
      );
      yield* wiki.overlay.saveDomainPage("project", "proposal", page("return", "반품"));
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("환불", "Refund"));

      yield* wiki.openUserEdit("project", "edit");
      const refund = wiki.overlay.saveVocabularyEntry(
        "project",
        "edit",
        vocabularyEntry("되돌림", "refund"),
      );
      expect((yield* Effect.flip(refund))._tag).toBe("EnglishNameTaken");
      // The name is another word's by the time the proposal is approved: the rest is promoted.
      yield* wiki.promoteOverlay("goal");
      yield* wiki.promoteOverlay("proposal");
      const base = yield* wiki.readBase("project");
      expect(base.vocabularyEntries.map(({ value }) => value.koreanName)).toEqual(["주문", "환불"]);
      expect(base.domainPages.map(({ value }) => value.slug)).toEqual(["order", "return"]);

      yield* wiki.overlay.saveVocabularyEntry(
        "project",
        "stopped",
        vocabularyEntry("배송", "Shipment"),
      );
      const shipment = wiki.overlay.saveVocabularyEntry(
        "project",
        "edit",
        vocabularyEntry("발송", "Shipment"),
      );
      expect((yield* Effect.flip(shipment))._tag).toBe("EnglishNameTaken");
      yield* wiki.discardOverlay("stopped");
      yield* shipment;
    }).pipe(withWiki),
  );

  it.effect("promotes an Overlay into Base at base_revision + 1", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("환불", "Refund"));
      expect(yield* wiki.promoteOverlay("goal")).toEqual(2);

      const base = yield* wiki.readBase("project");
      expect(yield* wiki.readBaseRevision("project")).toBe(2);
      expect(base.vocabularyEntries.map(({ value }) => value.englishName)).toEqual([
        "Order",
        "Refund",
      ]);
      expect(
        yield* sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = 'goal'"),
      ).toEqual({
        status: "promoted",
      });
      const promotedAgain = yield* Effect.flip(wiki.promoteOverlay("goal"));
      expect(promotedAgain).toMatchObject({ _tag: "OverlayNotActive", status: "promoted" });
      const promotedWithoutOverlay = yield* Effect.flip(wiki.promoteOverlay("none"));
      expect(promotedWithoutOverlay._tag).toBe("OverlayNotFound");
    }).pipe(withWiki),
  );

  it.effect("promotes an Overlay that moves an English name to another entry", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveVocabularyEntry(
        "project",
        "goal",
        vocabularyEntry("주문", "Purchase"),
      );
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", vocabularyEntry("발주", "Order"));
      expect(yield* wiki.promoteOverlay("goal")).toEqual(2);

      const base = yield* wiki.readBase("project");
      expect(
        base.vocabularyEntries
          .map(({ value }) => [value.koreanName, value.englishName])
          .toSorted(([left], [right]) => left.localeCompare(right)),
      ).toEqual([
        ["발주", "Order"],
        ["주문", "Purchase"],
      ]);
    }).pipe(withWiki),
  );

  it.effect(
    "leaves out an entry whose name is taken, and one that waits for that entry's name",
    () =>
      Effect.gen(function* () {
        const wiki = yield* seedBase;
        const save = (goalInstanceId: string, koreanName: string, englishName: string) =>
          wiki.overlay.saveVocabularyEntry(
            "project",
            goalInstanceId,
            vocabularyEntry(koreanName, englishName),
          );
        yield* wiki.openWikiProposal("project", "proposal");
        yield* save("proposal", "가", "First");
        yield* save("proposal", "나", "Second");
        yield* wiki.openUserEdit("project", "edit");
        yield* save("edit", "다", "First");
        yield* save("edit", "가", "Second");
        yield* wiki.promoteOverlay("edit");
        yield* save("goal", "나", "Third");
        yield* wiki.promoteOverlay("proposal");

        const base = yield* wiki.readBase("project");
        expect(
          base.vocabularyEntries.map(({ value }) => [value.koreanName, value.englishName]),
        ).toEqual([
          ["가", "Second"],
          ["다", "First"],
          ["주문", "Order"],
        ]);
        expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual([]);
      }).pipe(withWiki),
  );

  it.effect("approves a draft spec once, locks writes and reopens to draft", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const approvedWithoutOverlay = yield* Effect.flip(wiki.approveOverlay("project", "none"));
      expect(approvedWithoutOverlay._tag).toBe("OverlayNotFound");
      yield* wiki.overlay.saveDomainPage("project", "goal", page("refund", "환불"));
      const approved = yield* wiki.approveOverlay("project", "goal");
      expect(approved.status).toBe("approved");
      expect(yield* wiki.approveOverlay("project", "goal")).toEqual(approved);
      const locked = yield* Effect.flip(
        wiki.overlay.saveDomainPage("project", "goal", page("x", "엑스")),
      );
      expect(locked._tag).toBe("OverlayLocked");
      yield* wiki.reopenOverlay("goal");
      yield* wiki.overlay.saveDomainPage("project", "goal", page("x", "엑스"));
      expect((yield* wiki.readGoalView("project", "goal")).domainPages).toHaveLength(3);
      yield* wiki.promoteOverlay("goal");
      const closed = yield* Effect.flip(wiki.approveOverlay("project", "goal"));
      expect(closed._tag).toBe("OverlayNotActive");
    }).pipe(withWiki),
  );

  it.effect(
    "refuses a spec that changes only the vocabulary, and takes one that only deletes",
    () =>
      Effect.gen(function* () {
        const wiki = yield* seedBase;
        yield* wiki.overlay.saveVocabularyEntry(
          "project",
          "goal",
          vocabularyEntry("환불", "Refund"),
        );
        yield* wiki.overlay.deleteDomainPage("project", "goal", "never-written");
        const empty = yield* Effect.flip(wiki.approveOverlay("project", "goal"));
        expect(empty._tag).toBe("OverlayEmpty");
        yield* wiki.overlay.deleteDomainPage("project", "goal", "order");
        expect((yield* wiki.approveOverlay("project", "goal")).status).toBe("approved");
      }).pipe(withWiki),
  );

  it.effect("refuses code paths in domain pages and rules but not in ADRs or the vocabulary", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveAdr("project", "goal", {
        adrId: "adr-1",
        title: "결정",
        status: { _tag: "accepted" },
        problem: "p",
        decision: "d",
        rejectedAlternatives: [],
        invariants: [],
        relatedDomainSlugs: [],
        modulePaths: ["packages/memory-agent/src/wiki/wiki.ts"],
      });
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", {
        ...vocabularyEntry("환불", "Refund"),
        meaning: "src/refund.ts 에 있다",
      });
      expect((yield* wiki.approveOverlay("project", "goal")).status).toBe("approved");
      yield* wiki.reopenOverlay("goal");
      yield* wiki.overlay.saveDomainRule("project", "goal", {
        slug: "order",
        ruleId: "r1",
        body: "주문은 order.ts 가 처리한다",
        provenance: { source: "user", quote: "q" },
      });
      const impure = yield* Effect.flip(wiki.approveOverlay("project", "goal"));
      expect(impure).toMatchObject({ _tag: "DomainLayerImpure", field: "body", matched: ".ts" });
    }).pipe(withWiki),
  );

  it.effect("hides deleted entries from the Goal's view, and from Base once promoted", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.deleteDomainPage("project", "goal", "order");
      yield* wiki.overlay.deleteVocabularyEntry("project", "goal", "주문");
      const view = yield* wiki.readGoalView("project", "goal");
      expect(view.domainPages).toEqual([]);
      expect(view.vocabularyEntries).toEqual([]);
      expect((yield* wiki.readBase("project")).domainPages).toHaveLength(1);

      yield* wiki.promoteOverlay("goal");
      const base = yield* wiki.readBase("project");
      expect(base.domainPages).toEqual([]);
      expect(base.vocabularyEntries).toEqual([]);
    }).pipe(withWiki),
  );

  it.effect("discards an Overlay without changing Base", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "주문서"));
      yield* wiki.discardOverlay("goal");

      const view = yield* wiki.readGoalView("project", "goal");
      expect(yield* wiki.readBaseRevision("project")).toBe(1);
      expect(view.domainPages.map(({ value }) => value.title)).toEqual(["주문"]);
      expect(yield* wiki.activeOverlay("project", "goal")).toEqual(Option.none());
      expect(
        yield* sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = 'goal'"),
      ).toEqual({
        status: "discarded",
      });
    }).pipe(withWiki),
  );

  it.effect("shows rules saved without a page head, with their spec anchors", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const rule = {
        slug: "refund",
        ruleId: "r1",
        body: "환불은 주문 뒤에만 된다",
        provenance: { source: "user" as const, quote: "q" },
        specAnchor: { specKind: "e2e" as const, specRef: "refund.e2e" },
      };
      yield* wiki.overlay.saveDomainRule("project", "goal", rule);
      expect((yield* wiki.approveOverlay("project", "goal")).status).toBe("approved");
      const view = yield* wiki.readGoalView("project", "goal");
      expect(view.domainPages.find(({ value }) => value.slug === "refund")).toEqual({
        fromOverlay: true,
        value: { slug: "refund", title: "refund", summary: "", rules: [rule] },
      });
    }).pipe(withWiki),
  );

  it.effect("deletes a page's rules with it, so a page opened again starts empty", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveDomainRule("project", "seed2", {
        slug: "order",
        ruleId: "r1",
        body: "주문은 취소할 수 있다",
        provenance: { source: "user", quote: "q" },
      });
      yield* wiki.promoteOverlay("seed2");
      yield* wiki.overlay.deleteDomainPage("project", "goal", "order");
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "새 주문"));
      const view = yield* wiki.readGoalView("project", "goal");
      expect(view.domainPages.map(({ value }) => [value.title, value.rules])).toEqual([
        ["새 주문", []],
      ]);
    }).pipe(withWiki),
  );

  it.effect("manages non-normative Knowledge articles and lists project overlays", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const article = {
        slug: "settlement-cycle",
        title: "정산 주기 배경",
        summary: "카드사 정산이 며칠 걸리는지에 대한 배경 설명",
        body: "국내 카드사는 영업일 기준으로 매입과 입금을 나눠 처리한다.",
        provenance: { source: "user" as const, quote: "카드사 정산은 영업일 기준" },
        relatedDomainSlugs: ["order"],
      };
      yield* wiki.overlay.saveKnowledgeArticle("project", "goal", article);
      expect((yield* wiki.approveOverlay("project", "goal")).status).toBe("approved");
      const overlayView = yield* wiki.readGoalView("project", "goal");
      expect(overlayView.knowledgeArticles).toEqual([{ fromOverlay: true, value: article }]);
      yield* wiki.promoteOverlay("goal");
      const base = yield* wiki.readBase("project");
      expect(base.knowledgeArticles).toEqual([{ fromOverlay: false, value: article }]);

      const overlays = yield* wiki.listOverlays("project");
      expect(overlays.map((entry) => entry.goalInstanceId)).toEqual(["goal", "seed"]);
      expect(overlays[0]?.entryCount).toBe(1);

      yield* wiki.overlay.deleteKnowledgeArticle("project", "goal2", "settlement-cycle");
      const afterDelete = yield* wiki.readGoalView("project", "goal2");
      expect(afterDelete.knowledgeArticles).toEqual([]);
    }).pipe(withWiki),
  );

  it.effect("refuses Knowledge articles with implementation paths or normative prescriptions", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.overlay.saveKnowledgeArticle("project", "goal-path", {
        slug: "bad-path",
        title: "경로 포함",
        summary: "배경 설명",
        body: "세부 구현은 packages/memory-agent/foo.ts 참고",
        provenance: { source: "user", quote: "q" },
        relatedDomainSlugs: [],
      });
      expect(yield* Effect.flip(wiki.approveOverlay("project", "goal-path"))).toMatchObject({
        _tag: "DomainLayerImpure",
        kind: "knowledge_article",
        field: "body",
        reason: "implementation_detail",
      });

      yield* wiki.overlay.saveKnowledgeArticle("project", "goal-norm", {
        slug: "bad-norm",
        title: "규범 포함",
        summary: "배경 설명",
        body: "환불 요청은 반드시 승인해야 한다.",
        provenance: { source: "user", quote: "q" },
        relatedDomainSlugs: [],
      });
      expect(yield* Effect.flip(wiki.approveOverlay("project", "goal-norm"))).toMatchObject({
        _tag: "DomainLayerImpure",
        kind: "knowledge_article",
        field: "body",
        reason: "normative_statement",
      });
    }).pipe(withWiki),
  );
});
