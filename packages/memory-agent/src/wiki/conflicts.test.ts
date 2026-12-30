import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../db/database.ts";
import type { WikiVocabularyEntry } from "./contracts.ts";
import { Wiki } from "./wiki.ts";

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

const seeded = Effect.gen(function* () {
  yield* sqlExec(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
  );
  return yield* Wiki;
});

const page = (slug: string, title: string) => ({ slug, title, summary: `${title} 요약` });

describe("Wiki.detectOverlayConflicts", () => {
  it.effect("finds the same key in another active Overlay, in the same order each call", () =>
    Effect.gen(function* () {
      const wiki = yield* seeded;
      yield* wiki.overlay.saveDomainPage("project", "goal", page("refund", "환불"));
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "주문"));
      yield* wiki.overlay.saveDomainPage("project", "zeta", page("refund", "환불2"));
      yield* wiki.overlay.saveDomainPage("project", "alpha", page("refund", "환불3"));
      yield* wiki.overlay.saveDomainPage("project", "alpha", page("order", "주문3"));
      yield* wiki.overlay.saveDomainPage("project", "alpha", page("other", "기타"));

      const first = yield* wiki.detectOverlayConflicts("project", "goal");
      expect(
        first.map((c) => [
          c._tag,
          c.key,
          c._tag === "overlay_overlap" ? c.otherGoalInstanceId : "",
        ]),
      ).toEqual([
        ["overlay_overlap", "order", "alpha"],
        ["overlay_overlap", "refund", "alpha"],
        ["overlay_overlap", "refund", "zeta"],
      ]);
      expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual(first);
    }).pipe(withWiki),
  );

  it.effect("finds a key Base changed after the Overlay opened and ignores closed Overlays", () =>
    Effect.gen(function* () {
      const wiki = yield* seeded;
      yield* wiki.overlay.saveDomainPage("project", "early", page("order", "주문0"));
      yield* wiki.promoteOverlay("early");
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "주문"));
      yield* wiki.overlay.saveDomainPage("project", "promoted", page("order", "주문2"));
      yield* wiki.overlay.saveDomainPage("project", "dropped", page("order", "주문3"));
      yield* wiki.discardOverlay("dropped");
      expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual([
        {
          _tag: "overlay_overlap",
          kind: "domain_page",
          key: "order",
          otherGoalInstanceId: "promoted",
        },
      ]);

      yield* wiki.promoteOverlay("promoted");
      expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual([
        {
          _tag: "base_changed",
          kind: "domain_page",
          key: "order",
          baseRevisionAtOpen: 1,
          changedRevision: 2,
        },
      ]);
      expect(Option.isNone(yield* wiki.activeOverlay("project", "dropped"))).toBe(true);
    }).pipe(withWiki),
  );

  it.effect("finds nothing for an entry the Overlay sets as Base has it", () =>
    Effect.gen(function* () {
      const wiki = yield* seeded;
      const word = (meaning: string): WikiVocabularyEntry => ({
        koreanName: "단어",
        englishName: "word",
        meaning,
        forbiddenSynonyms: [],
        provenance: { source: "user", quote: "네" },
      });
      yield* wiki.overlay.saveDomainPage("project", "goal", page("refund", "환불"));
      yield* wiki.overlay.saveVocabularyEntry("project", "edit", word("공백으로 나눈 글"));
      yield* wiki.promoteOverlay("edit");
      yield* wiki.overlay.saveVocabularyEntry("project", "goal", word("공백으로 나눈 글"));
      yield* wiki.overlay.saveVocabularyEntry("project", "other", word("다른 뜻"));
      expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual([]);

      yield* wiki.overlay.saveVocabularyEntry("project", "goal", word("또 다른 뜻"));
      expect(
        (yield* wiki.detectOverlayConflicts("project", "goal")).map(({ _tag, key }) => [_tag, key]),
      ).toEqual([
        ["base_changed", "englishName:word"],
        ["overlay_overlap", "englishName:word"],
        ["base_changed", "단어"],
        ["overlay_overlap", "단어"],
      ]);
    }).pipe(withWiki),
  );

  it.effect("finds nothing for what another Overlay left as Base has it when it was promoted", () =>
    Effect.gen(function* () {
      const wiki = yield* seeded;
      yield* wiki.overlay.saveDomainPage("project", "first", page("order", "주문"));
      yield* wiki.promoteOverlay("first");
      yield* wiki.overlay.saveDomainPage("project", "goal", page("order", "발주"));
      yield* wiki.overlay.saveDomainPage("project", "same", page("order", "주문"));
      yield* wiki.overlay.saveDomainPage("project", "same", page("refund", "환불"));
      yield* wiki.overlay.deleteDomainPage("project", "same", "gone");
      yield* wiki.promoteOverlay("same");

      expect(yield* wiki.detectOverlayConflicts("project", "goal")).toEqual([]);
      expect(yield* wiki.listOverlays("project")).toContainEqual(
        expect.objectContaining({ goalInstanceId: "same", promotedRevision: 2, entryCount: 1 }),
      );
    }).pipe(withWiki),
  );
});
