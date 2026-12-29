import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import type { Adr, WikiVocabularyEntry, KnowledgeArticle } from "../../src/wiki/contracts.ts";
import { Wiki } from "../../src/wiki/wiki.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const testLayer = Layer.provideMerge(Wiki.layer, Database.over(migrated));

const withWiki = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const vocabularyEntry = (
  koreanName: string,
  englishName: string,
  nodeId?: string,
): WikiVocabularyEntry => ({
  koreanName,
  englishName,
  meaning: `${koreanName} meaning`,
  forbiddenSynonyms: [],
  provenance:
    nodeId === undefined
      ? { source: "user", quote: "said so" }
      : { source: "memory", quote: "said so", nodeId },
});

const page = (slug: string, title: string) => ({ slug, title, summary: `${title} 요약` });

const article = (slug: string, title: string): KnowledgeArticle => ({
  slug,
  title,
  summary: `${title} 요약`,
  body: `${title} 본문`,
  provenance: { source: "user", quote: "said so" },
  relatedDomainSlugs: [],
});

const adr = (adrId: string, status: Adr["status"]): Adr => ({
  adrId,
  title: `${adrId} 제목`,
  status,
  problem: "문제",
  decision: "결정",
  rejectedAlternatives: [],
  invariants: [],
  relatedDomainSlugs: [],
  modulePaths: [`src/${adrId}`],
});

const rule = (slug: string, ruleId: string, body: string) => ({
  slug,
  ruleId,
  body,
  provenance: { source: "user" as const, quote: "said so" },
});

/**
 * Base: page `order` with rule order/r1, article `settlement`, ADRs adr-1 and adr-2 (accepted),
 * vocabulary entries 주문 ↔ Order and 환불 ↔ Refund.
 */
const seededBase = Effect.gen(function* () {
  yield* sqlExec(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
  );
  const wiki = yield* Wiki;
  yield* wiki.overlay.putDomainPage("project", "seed", page("order", "주문"));
  yield* wiki.overlay.putDomainRule("project", "seed", rule("order", "r1", "주문은 하나다"));
  yield* wiki.overlay.putKnowledgeArticle("project", "seed", article("settlement", "정산"));
  yield* wiki.overlay.putAdr("project", "seed", adr("adr-1", { _tag: "accepted" }));
  yield* wiki.overlay.putAdr("project", "seed", adr("adr-2", { _tag: "accepted" }));
  yield* wiki.overlay.putVocabularyEntry("project", "seed", vocabularyEntry("주문", "Order"));
  yield* wiki.overlay.putVocabularyEntry("project", "seed", vocabularyEntry("환불", "Refund"));
  yield* wiki.promoteOverlay("seed");
  return wiki;
});

describe("Wiki narrow reads", () => {
  it.effect("lists what an Overlay adds, modifies, removes and supersedes, and nothing else", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      yield* wiki.overlay.putDomainPage("project", "goal", page("refund", "환불"));
      yield* wiki.overlay.putDomainPage("project", "goal", page("order", "주문서"));
      yield* wiki.overlay.deleteKnowledgeArticle("project", "goal", "settlement");
      yield* wiki.overlay.putAdr(
        "project",
        "goal",
        adr("adr-1", { _tag: "superseded", supersededBy: "adr-3" }),
      );
      // Set as Base has it, and deleted where Base has none: no change either way.
      yield* wiki.overlay.putAdr("project", "goal", adr("adr-2", { _tag: "accepted" }));
      yield* wiki.overlay.deleteKnowledgeArticle("project", "goal", "never-written");

      const changes = yield* wiki.readOverlayChanges("project", "goal");
      expect(changes.domainPages).toEqual({
        added: [page("refund", "환불")],
        modified: [page("order", "주문서")],
        removed: [],
      });
      expect(changes.knowledgeArticles).toEqual({
        added: [],
        modified: [],
        removed: [article("settlement", "정산")],
      });
      expect(changes.adrs).toEqual({
        added: [],
        modified: [],
        removed: [],
        superseded: [adr("adr-1", { _tag: "superseded", supersededBy: "adr-3" })],
      });
      expect(changes.vocabularyEntries).toEqual({ added: [], modified: [], removed: [] });

      yield* wiki.discardOverlay("goal");
      expect((yield* wiki.readOverlayChanges("project", "goal")).domainPages.added).toEqual([]);
    }).pipe(withWiki),
  );

  it.effect("reads one page, article or ADR as the view holds it", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      yield* wiki.overlay.putDomainRule("project", "goal", rule("order", "r2", "주문은 취소된다"));
      const overlay = yield* wiki.activeOverlay("project", "goal");
      const view = yield* wiki.readGoalView("project", "goal");

      expect(yield* wiki.findDomainPage("project", overlay, "order")).toEqual(
        Option.some(view.domainPages[0]),
      );
      expect(
        Option.map(yield* wiki.findDomainPage("project", Option.none(), "order"), (found) => [
          found.fromOverlay,
          found.value.rules.length,
        ]),
      ).toEqual(Option.some([false, 1]));
      expect(yield* wiki.findKnowledgeArticle("project", overlay, "settlement")).toEqual(
        Option.some(view.knowledgeArticles[0]),
      );
      expect(yield* wiki.findAdr("project", overlay, "adr-2")).toEqual(Option.some(view.adrs[1]));
      expect(yield* wiki.findAdr("project", overlay, "adr-9")).toEqual(Option.none());
    }).pipe(withWiki),
  );

  it.effect("indexes the wiki by title and filters the vocabulary, case aside", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      yield* wiki.overlay.putAdr(
        "project",
        "goal",
        adr("adr-2", { _tag: "superseded", supersededBy: "adr-1" }),
      );
      const overlay = yield* wiki.activeOverlay("project", "goal");

      expect(yield* wiki.readWikiIndex("project", overlay)).toEqual({
        domainPages: [{ slug: "order", title: "주문", ruleCount: 1, fromOverlay: false }],
        knowledgeArticles: [
          { slug: "settlement", title: "정산", summary: "정산 요약", fromOverlay: false },
        ],
        adrs: [
          { adrId: "adr-1", title: "adr-1 제목", status: "accepted", fromOverlay: false },
          { adrId: "adr-2", title: "adr-2 제목", status: "superseded", fromOverlay: true },
        ],
        vocabularyEntryCount: 2,
      });
      expect((yield* wiki.listAcceptedAdrs("project", overlay)).map(({ adrId }) => adrId)).toEqual([
        "adr-1",
      ]);
      expect(
        (yield* wiki.readVocabularyEntries("project", overlay, "oRdEr")).map(
          ({ value }) => value.koreanName,
        ),
      ).toEqual(["주문"]);
      expect(
        (yield* wiki.readVocabularyEntries("project", overlay, "환")).map(
          ({ value }) => value.englishName,
        ),
      ).toEqual(["Refund"]);
      expect((yield* wiki.readVocabularyEntries("project", overlay, "")).length).toBe(2);
    }).pipe(withWiki),
  );

  it.effect("gives Base's keys each kind apart", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      expect(yield* wiki.readBaseKeys("project")).toEqual({
        pageSlugs: ["order"],
        ruleKeys: ["order/r1"],
        knowledgeSlugs: ["settlement"],
        adrIds: ["adr-1", "adr-2"],
        koreanNames: ["주문", "환불"],
        englishNames: ["order", "refund"],
      });
    }).pipe(withWiki),
  );

  it.effect("lists Overlays with their conflict counts and discards pending proposals", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      yield* wiki.overlay.putDomainPage("project", "goal", page("refund", "환불"));
      yield* wiki.overlay.putDomainPage("project", "other", page("refund", "환불2"));
      yield* wiki.openWikiProposal("project", "proposal");

      expect(
        (yield* wiki.listOverlays("project")).map(({ goalInstanceId, status, conflictCount }) => [
          goalInstanceId,
          status,
          conflictCount,
        ]),
      ).toEqual([
        ["proposal", "draft", 0],
        ["other", "draft", 1],
        ["goal", "draft", 1],
        ["seed", "promoted", 0],
      ]);

      yield* wiki.discardPendingWikiProposals("project");
      expect(yield* wiki.listPendingWikiProposals("project")).toEqual([]);
      expect(Option.isSome(yield* wiki.activeOverlay("project", "goal"))).toBe(true);
    }).pipe(withWiki),
  );

  it.effect("summarizes the challenges of the memory nodes the view cites", () =>
    Effect.gen(function* () {
      const wiki = yield* seededBase;
      yield* sqlExec(`INSERT INTO nodes (id, project_id, kind, text, created_at) VALUES
        ('cited', 'project', 'topic', '옛 기준', '2026-01-01'),
        ('fix-1', 'project', 'topic', '새 기준', '2026-01-02'),
        ('fix-2', 'project', 'topic', '더 새 기준', '2026-01-03')`);
      yield* sqlExec(`INSERT INTO interpretations
        (node_id, kind, target_id, status, reason, model, created_at) VALUES
        ('fix-1', 'corrects', 'cited', 'applied', '정책 변경', 'test', '2026-01-02'),
        ('fix-2', 'retracts', 'cited', 'unconfirmed', '다시 변경', 'test', '2026-01-03')`);
      yield* wiki.overlay.putVocabularyEntry(
        "project",
        "goal",
        vocabularyEntry("정산", "Settlement", "cited"),
      );
      const overlay = yield* wiki.activeOverlay("project", "goal");

      expect(yield* wiki.listChallengedProvenance("project", overlay)).toEqual([
        {
          nodeId: "cited",
          appliedCount: 1,
          unconfirmedCount: 1,
          latestReason: "다시 변경",
          latestChallengingNodeId: "fix-2",
        },
      ]);
      expect(yield* wiki.listChallengedProvenance("project", Option.none())).toEqual([]);
    }).pipe(withWiki),
  );
});
