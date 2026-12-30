import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { migrateDatabase } from "../../src/db/database.ts";
import { externalAgentsDropMigration, migrations } from "../../src/db/migrations.ts";

it.effect("ends what an external agent's conversation left open and nothing else", () =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(":memory:")),
      (db) => Effect.sync(() => db.close()),
    );
    const index = migrations.indexOf(externalAgentsDropMigration);
    expect(index).toBeGreaterThanOrEqual(0);
    migrations.slice(0, index).forEach((step) => db.exec(step));
    db.exec(`PRAGMA user_version = ${index}`);
    db.exec(`
      INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
      INSERT INTO sessions (id, project_id, created_at, agent)
        VALUES ('external', 'p', 'old', 'codex'), ('own', 'p', 'old', NULL);
      INSERT INTO chat_runs (run_id, thread_id, status, started_at)
        SELECT id || '-run', id, 'running', 1 FROM sessions;
      INSERT INTO chat_interrupts
        (interrupt_id, run_id, thread_id, status, requested_at, payload)
        SELECT id || '-interrupt', id || '-run', id, 'pending', 1, '{}' FROM sessions;
      INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status)
        SELECT id || '-retry', 'ProviderRetryWait', json_object('sessionId', id), 'suspended'
          FROM sessions
        UNION ALL
        SELECT id || '-approval', 'RelayedApprovalExecution', json_object('sessionId', id,
          'requester', json_object('type', iif(agent IS NULL, 'subagent', 'external_agent'))),
          'suspended' FROM sessions;
      INSERT INTO owner_workflow_clocks
        (execution_id, clock_name, workflow_name, deferred_name, due_at, status)
        SELECT id || '-approval', 'timeout', 'RelayedApprovalExecution', 'timeout', 1, 'scheduled'
          FROM sessions;
    `);

    yield* migrateDatabase(db);

    expect(
      db.prepare("SELECT run_id, status, error_code FROM chat_runs ORDER BY run_id").all(),
    ).toEqual([
      { run_id: "external-run", status: "failed", error_code: "server_restarted" },
      { run_id: "own-run", status: "running", error_code: null },
    ]);
    expect(
      db.prepare("SELECT interrupt_id FROM chat_interrupts WHERE status = 'pending'").all(),
    ).toEqual([{ interrupt_id: "own-interrupt" }]);
    expect(
      db
        .prepare(
          `SELECT execution_id, status FROM durable_workflow_executions ORDER BY execution_id`,
        )
        .all(),
    ).toEqual([
      { execution_id: "external-approval", status: "interrupted" },
      { execution_id: "external-retry", status: "interrupted" },
      { execution_id: "own-approval", status: "suspended" },
      { execution_id: "own-retry", status: "suspended" },
    ]);
    expect(db.prepare("SELECT execution_id FROM durable_workflow_clocks").all()).toEqual([
      { execution_id: "own-approval" },
    ]);
  }),
);
