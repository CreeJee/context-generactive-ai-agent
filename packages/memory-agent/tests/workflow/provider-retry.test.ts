import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Fiber, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";
import { Database } from "../../src/db/database.ts";
import { migrations } from "../../src/db/migrations.ts";
import {
  ExecutionAdmission,
  defaultExecutionAdmissionLimits,
} from "../../src/runtime/execution-admission.ts";
import { WorkflowExecution, WorkflowExecutionState } from "../../src/workflow/execution.ts";
import { ProviderRetries, providerRetryLayer } from "../../src/workflow/provider-retry.ts";
import { sqlAll, sqlRun } from "../support/sql.ts";

const open = Effect.fnUntraced(function* (file: string) {
  const scope = yield* Scope.make();
  const databaseContext = yield* Layer.build(Database.layer(file)).pipe(
    Effect.provideService(Scope.Scope, scope),
  );
  const context = yield* Layer.build(
    Layer.merge(providerRetryLayer, WorkflowExecution.layer).pipe(
      Layer.provide(ExecutionAdmission.layer(defaultExecutionAdmissionLimits)),
      Layer.provide(Layer.succeedContext(databaseContext)),
    ),
  ).pipe(Effect.provideService(Scope.Scope, scope));
  return {
    sql: Context.get(databaseContext, SqlClient.SqlClient),
    retries: yield* Effect.provideContext(ProviderRetries, context),
    execution: yield* Effect.provideContext(WorkflowExecution, context),
    scope,
  };
});

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "provider-retry-" }), "owner.db");
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

const request = { sessionId: "s", runId: "run-1" } as const;

const StoredWait = Schema.Struct({
  status: Schema.String,
  payload: Schema.fromJsonString(Schema.Struct({ retryAt: Schema.Finite, sequence: Schema.Int })),
});
const storedWaits = (sql: SqlClient.SqlClient) =>
  sqlAll(
    "SELECT status, payload_json AS payload FROM owner_workflow_executions WHERE workflow_name = 'ProviderRetryWait' ORDER BY execution_id",
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(StoredWait))),
    Effect.provideService(SqlClient.SqlClient, sql),
  );

/** Lets forked fibers run up to their next wait on the test clock. */
const letFibersRun = Effect.repeat(Effect.yieldNow, { times: 50 });

/** A running Goal execution whose run the previous process left failed. */
const runningGoal = Effect.fnUntraced(function* (runId: string) {
  yield* sqlRun(
    "INSERT OR IGNORE INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old')",
  );
  yield* sqlRun(
    "INSERT OR IGNORE INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old')",
  );
  yield* sqlRun(
    `INSERT OR REPLACE INTO workflow_executions
      (session_id, state, run_id, goal_version, plan_version)
      VALUES ('s', 'running', ?, 1, 1)`,
    runId,
  );
  yield* sqlRun(
    "INSERT INTO chat_runs (run_id, thread_id, status, started_at) VALUES (?, 's', 'failed', 1)",
    runId,
  );
});

describe("durable provider retry", () => {
  it.effect("stores retryAt once and is due only once it passed, still pending", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, retries, scope } = yield* open(":memory:");
        const stored = yield* retries.wait(request);
        // 2s with at most 20% jitter, persisted before the wait returns.
        expect(stored.retryAt).toBeGreaterThanOrEqual(1_600);
        expect(stored.retryAt).toBeLessThanOrEqual(2_400);
        expect(yield* retries.pending(request.sessionId)).toEqual([stored]);
        const due = yield* Effect.forkChild(retries.due(request.runId));
        yield* TestClock.adjust(1_500);
        yield* letFibersRun;
        expect(due.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1_000);
        expect(yield* Fiber.join(due)).toBe(true);
        // The wait holds the retry until the retry run is there.
        expect(yield* retries.pendingRuns).toEqual([request]);
        yield* retries.spend(request.runId);
        expect((yield* storedWaits(sql)).map((wait) => wait.status)).toEqual(["interrupted"]);
        expect(yield* retries.due(request.runId)).toBe(false);
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );

  it.effect("restores a pending wait after the layer is rebuilt without recomputing it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const first = yield* open(file);
        yield* first.retries.wait(request);
        const before = yield* storedWaits(first.sql);
        yield* Scope.close(first.scope, Exit.void);

        const reopened = yield* open(file);
        expect(yield* storedWaits(reopened.sql)).toEqual(before);
        expect(yield* reopened.retries.pendingRuns).toEqual([request]);
        const resumed = yield* Effect.forkChild(reopened.retries.due(request.runId));
        yield* letFibersRun;
        expect(resumed.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(3_000);
        expect(yield* Fiber.join(resumed)).toBe(true);
        // Past its time the wait still holds the retry, across another rebuild.
        yield* Scope.close(reopened.scope, Exit.void);
        const again = yield* open(file);
        expect(yield* again.retries.pendingRuns).toEqual([request]);
        expect(yield* again.retries.due(request.runId)).toBe(true);
        yield* Scope.close(again.scope, Exit.void);
      }),
    ),
  );

  it.effect("cancellation ends the wait, and a wait it ended is not due", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, retries, scope } = yield* open(":memory:");
        yield* retries.wait(request);
        const due = yield* Effect.forkChild(retries.due(request.runId));
        yield* letFibersRun;
        yield* retries.cancelSession(request.sessionId);
        yield* TestClock.adjust(3_000);
        expect(yield* Fiber.join(due)).toBe(false);
        expect((yield* storedWaits(sql)).map((wait) => wait.status)).toEqual(["interrupted"]);
        expect(yield* retries.pending(request.sessionId)).toEqual([]);
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );

  it.effect("continues a restarted run at once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, execution, scope } = yield* open(":memory:");
        yield* Effect.gen(function* () {
          yield* runningGoal("quiet");
          yield* TestClock.adjust(9_000);
          expect(yield* execution.afterRestart("s", "quiet")).toMatchObject({
            runId: "quiet",
            retryAt: 9_000,
          });
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );

  it.effect("continues a ready execution 0.0.17 stored under kind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const executionMigration = migrations.findIndex((step) =>
          step.includes("workflow execution state names its case under _tag"),
        );
        expect(executionMigration).toBeGreaterThanOrEqual(0);
        // The session's Goal runs, so the startup check leaves its execution ready.
        const verification = {
          status: "not_run",
          summary: "",
          evidence: [],
          recoveryPhase: null,
          updatedAt: null,
        };
        const artifact = {
          outcomes: [],
          constraints: [],
          nonGoals: [],
          assumptions: [],
          openQuestions: [],
          evidence: [],
          verification,
          updatedAt: "old",
        };
        const state = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          phase: "execute",
          goal: { ...artifact, version: 2, statement: "goal", status: "active" },
          plan: {
            ...artifact,
            version: 3,
            goalVersion: 2,
            summary: "plan",
            goalTasks: [
              {
                id: "p1",
                title: "p1",
                description: "",
                dependsOn: [],
                acceptanceCriteria: [],
                ruleRefs: [],
                status: "ready",
                evidence: [],
              },
            ],
            risks: [],
            status: "executing",
          },
          ledger: [],
        });
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              // The schema as 0.0.17 wrote it: every step before the execution migration, so the
              // reopen below replays that migration and the ones after it on a database like that.
              sqlite.exec("PRAGMA foreign_keys = OFF");
              migrations.slice(0, executionMigration).forEach((step) => sqlite.exec(step));
              sqlite.exec(`PRAGMA user_version = ${executionMigration}`);
              sqlite.exec(`
                INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
                INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
              `);
              sqlite.prepare("INSERT INTO session_workflows VALUES ('s', ?, 'old')").run(state);
              // The state as 0.0.17 wrote it, with its case under kind.
              sqlite
                .prepare("INSERT INTO chat_metadata (namespace, key, value) VALUES (?, 's', ?)")
                .run(
                  "memory-agent/workflow-execution",
                  '{"kind":"ready","runId":"run-1","goalVersion":2,"planVersion":3,"noProgressRuns":1,"progress":{"completedSteps":["p1"],"evidence":["e1"],"toolResults":[]}}',
                );
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const reopened = yield* open(file);
        expect(yield* reopened.execution.readySessions()).toEqual(["s"]);
        expect(yield* reopened.execution.get("s")).toEqual(
          WorkflowExecutionState.cases.ready.make({
            runId: "run-1",
            goalVersion: 2,
            planVersion: 3,
          }),
        );
        yield* Scope.close(reopened.scope, Exit.void);
      }),
    ),
  );
});
