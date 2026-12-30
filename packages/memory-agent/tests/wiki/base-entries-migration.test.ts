import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import { migrations, wikiBaseEntriesMigration } from "../../src/db/migrations.ts";
import {
  Adr,
  AdrStatus,
  DomainRule,
  WikiVocabularyEntry,
  KnowledgeArticle,
  WikiProvenance,
} from "../../src/wiki/contracts.ts";
import { Wiki } from "../../src/wiki/wiki.ts";

const rule: DomainRule = {
  slug: "order",
  ruleId: "paid-once",
  body: "주문은 한 번만 결제된다.",
  provenance: { source: "user", quote: "한 번만" },
};
const article: KnowledgeArticle = {
  slug: "settlement",
  title: "정산",
  summary: "정산 주기",
  body: "정산은 매주 한다.",
  provenance: { source: "user", quote: "매주" },
  relatedDomainSlugs: ["order"],
};
const adr: Adr = {
  adrId: "adr-1",
  title: "결제 한 번",
  status: AdrStatus.cases.accepted.make({}),
  problem: "중복 결제",
  decision: "멱등 키",
  rejectedAlternatives: [],
  invariants: [],
  relatedDomainSlugs: [],
  modulePaths: [],
};
const vocabularyEntry: WikiVocabularyEntry = {
  koreanName: "Order",
  englishName: "Order",
  meaning: "주문",
  forbiddenSynonyms: ["Purchase"],
  provenance: { source: "user", quote: "주문" },
};

const toJson = <S extends Schema.Top & { readonly EncodingServices: never }>(
  schema: S,
  value: S["Type"],
) => Schema.encodeEffect(Schema.fromJsonString(schema))(value);

/** A database whose Base is still in the five per-kind tables when the migration runs. */
const migratedFromPerKindTables = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    const before = migrations.indexOf(wikiBaseEntriesMigration);
    migrations.slice(0, before).forEach((step) => sqlite.exec(step));
    sqlite.exec(`PRAGMA user_version = ${before};
      INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now');
      INSERT INTO wiki_base_revisions (project_id, base_revision) VALUES ('project', 1);
      INSERT INTO wiki_domain_pages VALUES ('project', 'order', '주문', '주문 요약', 1);`);
    const ruleJson = yield* toJson(DomainRule, rule);
    const articleJson = yield* toJson(KnowledgeArticle, article);
    const adrJson = yield* toJson(Adr, adr);
    const synonymsJson = yield* toJson(
      Schema.Array(Schema.String),
      vocabularyEntry.forbiddenSynonyms,
    );
    const provenanceJson = yield* toJson(WikiProvenance, vocabularyEntry.provenance);
    sqlite
      .prepare("INSERT INTO wiki_domain_rules VALUES ('project', 'order', 'paid-once', ?, 1)")
      .run(ruleJson);
    sqlite
      .prepare("INSERT INTO wiki_knowledge VALUES ('project', 'settlement', ?, 1)")
      .run(articleJson);
    sqlite.prepare("INSERT INTO wiki_adrs VALUES ('project', 'adr-1', ?, 1)").run(adrJson);
    sqlite
      .prepare("INSERT INTO wiki_glossary VALUES ('project', 'Order', 'Order', '주문', ?, ?, 1)")
      .run(synonymsJson, provenanceJson);
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);

const testLayer = Layer.provideMerge(Wiki.layer, Database.over(migratedFromPerKindTables));

describe("wikiBaseEntriesMigration", () => {
  it.effect("moves every per-kind Base row into wiki_base_entries unchanged", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki;
      const view = yield* wiki.readBase("project");
      expect(yield* wiki.readBaseRevision("project")).toBe(1);
      expect(view.domainPages).toEqual([
        {
          value: { slug: "order", title: "주문", summary: "주문 요약", rules: [rule] },
          fromOverlay: false,
        },
      ]);
      expect(view.knowledgeArticles).toEqual([{ value: article, fromOverlay: false }]);
      expect(view.adrs).toEqual([{ value: adr, fromOverlay: false }]);
      expect(view.vocabularyEntries).toEqual([{ value: vocabularyEntry, fromOverlay: false }]);

      const takenEnglishName = yield* Effect.flip(
        wiki.overlay.saveVocabularyEntry("project", "goal", {
          ...vocabularyEntry,
          koreanName: "구매",
        }),
      );
      expect(takenEnglishName._tag).toBe("EnglishNameTaken");
    }).pipe((program) =>
      Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context)),
    ),
  );
});
