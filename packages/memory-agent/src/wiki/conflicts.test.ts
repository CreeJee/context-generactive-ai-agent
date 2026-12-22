import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../../tests/support/sql.ts";
import { Database, migrateDatabase } from "../db/database.ts";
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
      yield* wiki.putDomainPage("project", "goal", page("refund", "환불"));
      yield* wiki.putDomainPage("project", "goal", page("order", "주문"));
      yield* wiki.putDomainPage("project", "zeta", page("refund", "환불2"));
      yield* wiki.putDomainPage("project", "alpha", page("refund", "환불3"));
      yield* wiki.putDomainPage("project", "alpha", page("order", "주문3"));
      yield* wiki.putDomainPage("project", "alpha", page("other", "기타"));

      const first = yield* Effect.flatMap(
        wiki.openOverlay("project", "goal"),
        wiki.detectOverlayConflicts,
      );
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
      expect(
        yield* Effect.flatMap(wiki.openOverlay("project", "goal"), wiki.detectOverlayConflicts),
      ).toEqual(first);
    }).pipe(withWiki),
  );

  it.effect("finds a key Base changed after the Overlay opened and ignores closed Overlays", () =>
    Effect.gen(function* () {
      const wiki = yield* seeded;
      yield* wiki.putDomainPage("project", "early", page("order", "주문0"));
      yield* wiki.promoteOverlay("early");
      yield* wiki.putDomainPage("project", "goal", page("order", "주문"));
      yield* wiki.putDomainPage("project", "promoted", page("order", "주문2"));
      yield* wiki.putDomainPage("project", "dropped", page("order", "주문3"));
      yield* wiki.discardOverlay("dropped");
      expect(
        yield* Effect.flatMap(wiki.openOverlay("project", "goal"), wiki.detectOverlayConflicts),
      ).toEqual([
        {
          _tag: "overlay_overlap",
          kind: "domain_page",
          key: "order",
          otherGoalInstanceId: "promoted",
        },
      ]);

      yield* wiki.promoteOverlay("promoted");
      expect(
        yield* Effect.flatMap(wiki.openOverlay("project", "goal"), wiki.detectOverlayConflicts),
      ).toEqual([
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
});
