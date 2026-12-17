import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec, sqlGet } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../db/database.ts";
import type { GlossaryEntry } from "./contracts.ts";
import { Wiki } from "./wiki.ts";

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

const term = (domainTerm: string, codeTerm: string): GlossaryEntry => ({
  domainTerm,
  codeTerm,
  meaning: `${domainTerm} meaning`,
  forbiddenSynonyms: [],
  provenance: { source: "user", quote: "said so" },
});

const page = (slug: string, title: string) => ({ slug, title, summary: `${title} 요약` });

/** Base holds page `order` and term Order, promoted from Goal `seed`. */
const seedBase = Effect.gen(function* () {
  const wiki = yield* Wiki;
  yield* seedProject;
  yield* wiki.putDomainPage("project", "seed", page("order", "주문"));
  yield* wiki.putGlossaryEntry("project", "seed", term("주문", "Order"));
  yield* wiki.promoteOverlay("seed");
  return wiki;
});

describe("Wiki", () => {
  it.effect("marks in the Goal's view what its Overlay changed and leaves Base alone", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.putDomainPage("project", "goal", page("order", "주문서"));
      yield* wiki.putDomainPage("project", "goal", page("refund", "환불"));

      const base = yield* wiki.readView("project", null);
      expect(base.domainPages.map(({ value, fromOverlay }) => [value.title, fromOverlay])).toEqual([
        ["주문", false],
      ]);
      const view = yield* wiki.readView("project", "goal");
      expect(view.goalInstanceId).toBe("goal");
      expect(view.domainPages.map(({ value, fromOverlay }) => [value.title, fromOverlay])).toEqual([
        ["주문서", true],
        ["환불", true],
      ]);
      expect(view.glossary.map(({ fromOverlay }) => fromOverlay)).toEqual([false]);
    }).pipe(withWiki),
  );

  it.effect("refuses a codeTerm Base or the same Overlay already holds, case aside", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      const fromBase = yield* Effect.flip(
        wiki.putGlossaryEntry("project", "goal", term("발주", "ORDER")),
      );
      expect(fromBase._tag).toBe("GlossaryTermTaken");
      yield* wiki.putGlossaryEntry("project", "goal", term("환불", "Refund"));
      const fromOverlay = yield* Effect.flip(
        wiki.putGlossaryEntry("project", "goal", term("반품", "refund")),
      );
      expect(fromOverlay._tag).toBe("GlossaryTermTaken");
    }).pipe(withWiki),
  );

  it.effect("promotes an Overlay into Base at base_revision + 1", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.putGlossaryEntry("project", "goal", term("환불", "Refund"));
      expect(yield* wiki.promoteOverlay("goal")).toEqual(Option.some(2));

      const base = yield* wiki.readView("project", null);
      expect(base.baseRevision).toBe(2);
      expect(base.glossary.map(({ value }) => value.codeTerm)).toEqual(["Order", "Refund"]);
      expect(
        yield* sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = 'goal'"),
      ).toEqual({
        status: "promoted",
      });
      expect(yield* wiki.promoteOverlay("goal")).toEqual(Option.none());
    }).pipe(withWiki),
  );

  it.effect("promotes an Overlay that moves a codeTerm to another domainTerm", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.putGlossaryEntry("project", "goal", term("주문", "Purchase"));
      yield* wiki.putGlossaryEntry("project", "goal", term("발주", "Order"));
      expect(yield* wiki.promoteOverlay("goal")).toEqual(Option.some(2));

      const base = yield* wiki.readView("project", null);
      expect(base.glossary.map(({ value }) => [value.domainTerm, value.codeTerm]).sort()).toEqual([
        ["발주", "Order"],
        ["주문", "Purchase"],
      ]);
    }).pipe(withWiki),
  );

  it.effect("discards an Overlay without changing Base", () =>
    Effect.gen(function* () {
      const wiki = yield* seedBase;
      yield* wiki.putDomainPage("project", "goal", page("order", "주문서"));
      yield* wiki.discardOverlay("goal");

      const view = yield* wiki.readView("project", "goal");
      expect(view.baseRevision).toBe(1);
      expect(view.goalInstanceId).toBeNull();
      expect(view.domainPages.map(({ value }) => value.title)).toEqual(["주문"]);
      expect(yield* wiki.activeOverlay("project", "goal")).toEqual(Option.none());
      expect(
        yield* sqlGet("SELECT status FROM wiki_overlays WHERE goal_instance_id = 'goal'"),
      ).toEqual({
        status: "discarded",
      });
    }).pipe(withWiki),
  );
});
