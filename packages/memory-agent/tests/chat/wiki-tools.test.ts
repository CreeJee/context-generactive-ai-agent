import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec } from "../support/sql.ts";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { Tool } from "effect/ai";
import { toolParameters } from "../../src/model/tool-schema.ts";
import {
  editWikiOverlay,
  wikiToolHandlers,
  type WikiToolSession,
} from "../../src/workflow/wiki-tools.ts";

const migrated = Effect.acquireRelease(
  Effect.gen(function* () {
    const sqlite = new DatabaseSync(":memory:");
    yield* migrateDatabase(sqlite);
    return sqlite;
  }),
  (sqlite) => Effect.sync(() => sqlite.close()),
);
const testLayer = Layer.mergeAll(
  Layer.provideMerge(Wiki.layer, Database.over(migrated)),
  NodeServices.layer,
);
const withWiki = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(testLayer), (context) => Effect.provideContext(program, context));

const seed = Effect.all([
  sqlExec(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
  ),
  sqlExec("INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'project', 'now')"),
  sqlExec(
    "INSERT INTO nodes (id, project_id, session_id, kind, text, created_at) VALUES ('n1', 'project', 's', 'user', 'hi', 'now')",
  ),
]);

const session = (goal: { version: number; status: string }, projectRoot = "/test") =>
  wikiToolHandlers(
    Effect.succeed<WikiToolSession>({
      projectId: "project",
      projectRoot,
      goalInstanceId: "g1",
      goal,
      planCards: [
        { id: "a", dependsOn: [], boundaries: ["a.ts"] },
        { id: "b", dependsOn: [], boundaries: ["b.ts"] },
      ],
    }),
  );

const rule = (
  source: "memory" | "code_confirmed",
  body = "환불은 주문 뒤에만 된다",
  nodeId?: string,
) => ({
  edit: {
    action: "put" as const,
    kind: "domain_rule" as const,
    rule: {
      slug: "refund",
      ruleId: "r1",
      body,
      provenance: nodeId === undefined ? { source, quote: "q" } : { source, quote: "q", nodeId },
    },
  },
});

describe("wiki tools", () => {
  it("sends edit_wiki_overlay to providers as an object schema", () => {
    const tool = Tool.make(editWikiOverlay.name, {
      description: editWikiOverlay.description,
      parameters: editWikiOverlay.parameters,
    });
    expect(toolParameters(tool).type).toBe("object");
  });

  it.effect("refuses memory provenance without a node of the project", () =>
    Effect.gen(function* () {
      yield* seed;
      const tools = session({ version: 2, status: "active" });
      expect(yield* tools.editWikiOverlay(rule("memory"))).toMatchObject({
        error: "unverified_memory_node",
      });
      expect(yield* tools.editWikiOverlay(rule("memory", undefined, "missing"))).toMatchObject({
        error: "unverified_memory_node",
      });
      expect(yield* tools.editWikiOverlay(rule("memory", undefined, "n1"))).toMatchObject({
        saved: true,
      });
    }).pipe(withWiki),
  );

  it.effect("refuses code_confirmed only on the first draft Goal", () =>
    Effect.gen(function* () {
      yield* seed;
      expect(
        yield* session({ version: 1, status: "draft" }).editWikiOverlay(rule("code_confirmed")),
      ).toEqual({ error: "unconfirmed_code_behavior" });
      expect(
        yield* session({ version: 2, status: "draft" }).editWikiOverlay(rule("code_confirmed")),
      ).toMatchObject({ saved: true });
    }).pipe(withWiki),
  );

  it.effect("refuses impure domain text and writes to an approved Overlay", () =>
    Effect.gen(function* () {
      yield* seed;
      const tools = session({ version: 2, status: "active" });
      expect(
        yield* tools.editWikiOverlay(rule("code_confirmed", "src/refund.ts 에서 처리")),
      ).toMatchObject({ error: "domain_impure", field: "body" });
      yield* tools.editWikiOverlay({
        edit: {
          action: "put",
          kind: "domain_page",
          page: { slug: "refund", title: "환불", summary: "주문 환불" },
        },
      });
      yield* Effect.flatMap(Wiki, (wiki) => wiki.approveOverlay("project", "g1"));
      expect(
        yield* tools.editWikiOverlay({
          edit: { action: "delete", kind: "domain_page", slug: "refund" },
        }),
      ).toEqual({ error: "overlay_locked" });
    }).pipe(withWiki),
  );

  it.effect("approves a draft spec and refuses an empty or impure one", () =>
    Effect.gen(function* () {
      yield* seed;
      const wiki = yield* Wiki;
      const tools = session({ version: 2, status: "active" });
      const approve = tools.editWikiOverlay({ edit: { action: "approve" } });
      const page = (summary: string) =>
        wiki.putDomainPage("project", "g1", { slug: "refund", title: "환불", summary });
      yield* wiki.deleteDomainPage("project", "g1", "refund");
      expect(yield* approve).toEqual({ error: "spec_empty" });
      // The tool refuses impure text, so it is written beneath it.
      yield* page("src/refund.ts 에서 처리");
      expect(yield* approve).toMatchObject({ error: "domain_impure", field: "summary" });
      yield* page("주문 환불");
      expect(yield* approve).toEqual({ approved: true, status: "approved" });
      const overlay = yield* wiki.activeOverlay("project", "g1");
      expect(overlay.pipe(Option.map(({ status }) => status))).toEqual(Option.some("approved"));
    }).pipe(withWiki),
  );

  it.effect("reads the wiki without _tag", () =>
    Effect.gen(function* () {
      yield* seed;
      const tools = session({ version: 2, status: "active" });
      yield* tools.editWikiOverlay({
        edit: {
          action: "put",
          kind: "adr",
          adr: {
            adrId: "adr-1",
            title: "t",
            status: { state: "superseded", supersededBy: "adr-2" },
            problem: "p",
            decision: "d",
            rejectedAlternatives: [],
            invariants: [],
            relatedDomainSlugs: [],
            modulePaths: ["a.ts"],
          },
        },
      });
      const read = yield* tools.readWiki();
      expect(read.overlayStatus).toBe("draft");
      expect(read.adrs[0]?.status).toEqual({ state: "superseded", supersededBy: "adr-2" });
      const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(read);
      expect(text).not.toContain("_tag");
    }).pipe(withWiki),
  );

  it.effect("reports a missing dependency from the project's import graph", () =>
    Effect.gen(function* () {
      yield* seed;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(root, "a.ts"),
        'import { b } from "./b.ts";\nexport const a = b;\n',
      );
      yield* fs.writeFileString(path.join(root, "b.ts"), "export const b = 1;\n");
      const git = (...args: ReadonlyArray<string>) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
          spawner.string(ChildProcess.make("git", args, { cwd: root })),
        );
      yield* git("init", "-q", "-b", "main");
      yield* git("add", "-A");
      yield* git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
      const report = yield* session({ version: 2, status: "active" }, root).resolvePlanGraph({});
      expect(report).toMatchObject({
        missingDependencies: [{ from: "a", to: "b", fromFile: "a.ts", toFile: "b.ts" }],
      });
    }).pipe(Effect.scoped, withWiki),
  );
});
