import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Schema } from "effect";
import { GoalMergeQueue } from "../../src/goal-board/goal-merge-queue.ts";
import { GoalTaskAttempts } from "../../src/goal-board/goal-task-attempts.ts";
import { GoalMergeSettingsStore } from "../../src/goal-board/goal-merge-settings.ts";
import { GoalMergeState } from "../../src/goal-board/contracts.ts";
import { VerdictFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import { GoalTools } from "../../src/goals/tools.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { TestEnv, freshSession, testAgent } from "../support/test-env.ts";
import { callTool } from "../support/run-tools.ts";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { sqlExec, sqlRun } from "../support/sql.ts";
import { Database, migrateDatabase } from "../../src/db/database.ts";
import { Wiki } from "../../src/wiki/wiki.ts";
import { Tool } from "effect/ai";
import { toolParameters } from "../../src/model/tool-schema.ts";
import {
  editWikiOverlay,
  wikiToolHandlers,
  type WikiToolSession,
} from "../../src/goals/wiki-tools.ts";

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

const seed = Effect.all(
  [
    sqlExec(
      "INSERT INTO projects (id, root, name, created_at) VALUES ('project', '/test', 'test', 'now')",
    ),
    sqlExec("INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'project', 'now')"),
    sqlExec(
      "INSERT INTO memory_nodes (id, project_id, session_id, kind, text, created_at) VALUES ('n1', 'project', 's', 'user', 'hi', 'now')",
    ),
  ],
  { concurrency: 1 },
);

const session = (goal: { version: number; status: string }, projectRoot = "/test") =>
  wikiToolHandlers(
    Effect.succeed<WikiToolSession>({
      projectId: "project",
      projectRoot,
      goalInstanceId: "g1",
      goal,
      planGoalTasks: [
        { id: "a", dependsOn: [], boundaries: ["a.ts"] },
        { id: "b", dependsOn: [], boundaries: ["b.ts"] },
      ],
    }),
  );

const rule = (
  source: "memory" | "code_confirmed",
  body = "환불은 주문 뒤에만 된다",
  memoryNodeId?: string,
) => ({
  edit: {
    action: "save" as const,
    kind: "domain_rule" as const,
    rule: {
      slug: "refund",
      ruleId: "r1",
      body,
      provenance:
        memoryNodeId === undefined ? { source, quote: "q" } : { source, quote: "q", memoryNodeId },
    },
  },
});

const adrEdit = (
  adrId: string,
  status: { state: "accepted" } | { state: "superseded"; supersededBy: string },
) => ({
  edit: {
    action: "save" as const,
    kind: "adr" as const,
    adr: {
      adrId,
      title: "t",
      status,
      problem: "p",
      decision: "d",
      rejectedAlternatives: [],
      invariants: [],
      relatedDomainSlugs: [],
      modulePaths: ["a.ts"],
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

  it.effect("refuses memory provenance without a memory node of the project", () =>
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
          action: "save",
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
      const approve = Effect.flatMap(wiki.specVersion("project", "g1"), (specVersion) =>
        tools.editWikiOverlay({ edit: { action: "approve", specVersion } }),
      );
      const page = (summary: string) =>
        wiki.overlay.saveDomainPage("project", "g1", { slug: "refund", title: "환불", summary });
      yield* wiki.overlay.deleteDomainPage("project", "g1", "refund");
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

  it.effect("reads an earlier Goal by request without adopting its rules or approval", () =>
    Effect.gen(function* () {
      yield* seed;
      const wiki = yield* Wiki;
      const period = (id: string, summary: string) =>
        Effect.gen(function* () {
          yield* wiki.overlay.saveDomainPage("project", id, {
            slug: "refund",
            title: "환불",
            summary,
          });
          yield* wiki.approveOverlay("project", id);
          yield* wiki.promoteOverlay(id);
        });
      yield* period("before", "7일");
      yield* period("current", "14일");
      yield* wiki.overlay.saveDomainPage("project", "stopped", {
        slug: "refund",
        title: "환불",
        summary: "30일",
      });
      yield* wiki.discardOverlay("stopped");
      const tools = session({ version: 1, status: "active" });
      const initial = yield* tools.readWiki();
      expect(initial.previousGoals.map(({ goalInstanceId }) => goalInstanceId)).toEqual([
        "current",
        "before",
      ]);
      expect(initial.previousGoal).toBeUndefined();
      const old = yield* tools.readWiki({ previousGoalInstanceId: "before" });
      expect(old.previousGoal?.[0]?.entries[0]?.after).toContain("7일");
      expect(old.previousGoal?.[0]?.entries[0]?.current).toContain("14일");
      expect(old.domainPages[0]?.summary).toBe("14일");
      expect(old.overlayStatus).toBeNull();
      expect(old.specVersion).toBe(initial.specVersion);
      expect(
        (yield* tools.readWiki({ previousGoalInstanceId: "stopped" })).previousGoal?.[0]?.action,
      ).toBe("discarded");
    }).pipe(withWiki),
  );

  it.effect("reads the wiki without _tag", () =>
    Effect.gen(function* () {
      yield* seed;
      const tools = session({ version: 2, status: "active" });
      yield* tools.editWikiOverlay({
        edit: {
          action: "save",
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
      const tools = session({ version: 2, status: "active" }, root);
      yield* tools.editWikiOverlay(
        adrEdit("adr-old", { state: "superseded", supersededBy: "adr-new" }),
      );
      yield* tools.editWikiOverlay(adrEdit("adr-new", { state: "accepted" }));
      const report = yield* tools.readPlanCodeDependencyAnalysis({});
      expect(report).toMatchObject({
        missingDependencies: [{ from: "a", to: "b", fromFile: "a.ts", toFile: "b.ts" }],
        relatedAdrs: [{ goalTaskId: "a", adrIds: ["adr-new"] }],
      });
      // read_wiki still shows the superseded one as history.
      const read = yield* tools.readWiki();
      expect(read.adrs.map(({ adrId }) => adrId)).toEqual(["adr-new", "adr-old"]);
    }).pipe(Effect.scoped, withWiki),
  );
});

testAgent()("GoalTools wiki approval", (it) => {
  it.effect("asks the owner's Goal Merge queue to check the Goal again on approve", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.move(id, "goal");
      yield* goalStates.writeGoal(id, {
        statement: "Approve the spec",
        expectedResults: [{ id: "O1", text: "Approved" }],
        constraints: [],
        nonGoals: [],
        assumptions: [],
        openQuestions: [],
        status: "active",
      });
      const goalId = yield* goalStates.goalInstanceId(id);
      const goalMergeQueue = yield* GoalMergeQueue;
      const reverified = yield* Ref.make<ReadonlyArray<string>>([]);
      const toolsLayer = GoalTools.layer.pipe(
        Layer.provide(
          Layer.succeed(GoalMergeQueue, {
            ...goalMergeQueue,
            reverify: (goal: string) => Ref.update(reverified, (goals) => [...goals, goal]),
          }),
        ),
      );
      const runId = `${id}:run`;
      yield* sqlRun(
        "INSERT OR IGNORE INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'running', 1)",
        runId,
        id,
      );
      const tools = yield* Effect.map(Layer.build(toolsLayer), (context) =>
        Context.get(context, GoalTools).toolsFor(id, "planning", runId),
      );
      yield* callTool(tools, "edit_wiki_overlay", {
        edit: {
          action: "save",
          kind: "domain_rule",
          rule: {
            slug: "refund",
            ruleId: "r1",
            body: "환불",
            provenance: { source: "user", quote: "q" },
          },
        },
      });
      const specVersion = yield* (yield* Wiki).specVersion(
        (yield* TestEnv).project.id,
        goalId ?? "missing",
      );
      yield* callTool(tools, "edit_wiki_overlay", { edit: { action: "approve", specVersion } });
      expect(yield* Ref.get(reverified)).toEqual([goalId]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts a failed Goal Verification over through the agent's own tools on approve", () =>
    Effect.gen(function* () {
      const id = yield* freshSession;
      const goalStates = yield* GoalStates;
      yield* goalStates.move(id, "goal");
      yield* goalStates.writeGoal(id, {
        statement: "Approve the spec",
        expectedResults: [{ id: "O1", text: "Approved" }],
        constraints: [],
        nonGoals: [],
        assumptions: [],
        openQuestions: [],
        status: "active",
      });
      const goalId = (yield* goalStates.goalInstanceId(id)) ?? "missing";
      const attempts = yield* GoalTaskAttempts;
      const mergeSettingsStore = yield* GoalMergeSettingsStore;
      yield* attempts.registerGoal({
        goalInstanceId: goalId,
        projectRoot: "/test",
        mode: "sequential",
        goalVersion: 1,
      });
      yield* sqlRun(
        `INSERT INTO goal_merge_settings (goal_instance_id, created_at, updated_at)
         VALUES (?, 1, 1)`,
        goalId,
      );
      yield* mergeSettingsStore.setMerge(
        goalId,
        GoalMergeState.cases.VerifyFailed.make({
          head: "0".repeat(40),
          verdict: VerdictFailure.cases.Rejected.make({ note: "spec" }),
        }),
      );
      const runId = `${id}:run`;
      yield* sqlRun(
        "INSERT OR IGNORE INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, ?, 'running', 1)",
        runId,
        id,
      );
      // The agent's own GoalTools: the fix lets it reach the owner's GoalMergeQueue.
      const goalTools = yield* GoalTools;
      const tools = goalTools.toolsFor(id, "planning", runId);
      yield* callTool(tools, "edit_wiki_overlay", {
        edit: {
          action: "save",
          kind: "domain_rule",
          rule: {
            slug: "refund",
            ruleId: "r1",
            body: "환불",
            provenance: { source: "user", quote: "q" },
          },
        },
      });
      const before = yield* mergeSettingsStore.get(goalId);
      expect(Option.map(before, ({ merge }) => merge?._tag)).toEqual(Option.some("VerifyFailed"));
      const specVersion = yield* (yield* Wiki).specVersion(
        (yield* TestEnv).project.id,
        goalId ?? "missing",
      );
      yield* callTool(tools, "edit_wiki_overlay", { edit: { action: "approve", specVersion } });
      const mergeSettings = yield* mergeSettingsStore.get(goalId);
      expect(Option.map(mergeSettings, ({ merge }) => merge)).toEqual(Option.some(null));
    }).pipe(Effect.scoped),
  );
});
