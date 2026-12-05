import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { assertDatabaseSchema, migrateDatabase } from "../src/db/database.ts";
import { migrations, uncertainLedgersDropMigration } from "../src/db/migrations.ts";

const dropped = [
  "owner_rpc_operations",
  "owner_read_recoveries",
  "owner_read_recovery_revocations",
  "workflow_uncertain_acknowledgements",
  "attempt_pending_tool_calls",
];

const columns = (db: DatabaseSync, table: string) =>
  db
    .prepare(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .map((column) => column["name"]);

it.effect(
  "a database with rows in the old ledgers opens and keeps the rows of every other table",
  () =>
    Effect.gen(function* () {
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(":memory:")),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec("PRAGMA foreign_keys = ON");
      // An app from before the step applied every step before it.
      const index = migrations.indexOf(uncertainLedgersDropMigration);
      migrations.slice(0, index).forEach((step) => db.exec(step));
      db.exec(`PRAGMA user_version = ${index}`);
      db.exec(`
      INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
      INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
      INSERT INTO workflow_goal_identities VALUES ('s', 'g', 'old');
      INSERT INTO workflow_state_revisions
        (id, session_id, goal_version, plan_version, provenance, created_at, goal_instance_id)
        VALUES (1, 's', 1, NULL, 'recorded', 'old', 'g');
      INSERT INTO workflow_run_bindings VALUES ('run', 's', 'g', 1, NULL, 1, 'old');
      INSERT INTO owner_rpc_operations
        (run_id, operation_id, side_effect, status, operation, tool_name, tool_call_id, outcome)
        VALUES ('run', 1, 1, 'uncertain', 'tool', 'write_file', 'call-1', NULL);
      INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status)
        VALUES ('execution', 'GoalExecution', '{}', 'completed');
      INSERT INTO owner_read_recoveries VALUES ('receipt', 'run', 's', 'g', 1, 1, '{}', '{}',
        'key', 1, 'execution', '{}', '{}', '${"a".repeat(64)}', 'background-result-read-v1',
        'confirm_read_only_and_continue_without_replay', 'backup', 1);
      INSERT INTO owner_read_recovery_revocations VALUES ('receipt', 'old');
      INSERT INTO workflow_uncertain_acknowledgements VALUES ('run', 's', 'old');
      INSERT INTO work_tasks
        (id, project_id, origin_session_id, parent_run_id, parent_tool_call_id, agent_name, status,
         title, request, created_at, updated_at, retry_requested_at, retry_confirm_uncertain)
        VALUES ('task', 'p', 's', 'parent', 'call', 'helper', 'interrupted', 'Task', 'Do it', 1, 1,
          5, 1);
      INSERT INTO agent_invocations
        (id, task_id, parent_run_id, parent_tool_call_id, kind, status, message,
         idempotency_key, created_at)
        VALUES ('start', 'task', 'parent', 'call', 'start', 'running', 'Do it', 'start:call', 1);
      INSERT INTO agent_run_attempts
        (id, task_id, invocation_id, attempt_number, chat_run_id, thread_id, status,
         created_at, updated_at)
        VALUES ('attempt', 'task', 'start', 1, 'child-run', 'thread', 'interrupted', 1, 1);
      INSERT INTO attempt_pending_tool_calls VALUES ('attempt', 'write');
      INSERT INTO kanban_card_runs
        (run_id, goal_instance_id, card_id, attempt_no, trace_attempt_id, acknowledged_at,
         created_at)
        VALUES ('card-run', 'g', 'c1', 1, 'attempt', 3, 2);
    `);

      yield* migrateDatabase(db);

      expect(assertDatabaseSchema(db)).toBe(migrations.length);
      expect(
        db
          .prepare(
            `SELECT name FROM sqlite_schema
           WHERE name IN (${dropped.map((name) => `'${name}'`).join(", ")})
             OR tbl_name IN (${dropped.map((name) => `'${name}'`).join(", ")})`,
          )
          .all(),
      ).toEqual([]);
      expect(columns(db, "kanban_card_runs")).not.toContain("acknowledged_at");
      expect(columns(db, "work_tasks")).not.toContain("retry_requested_at");
      expect(columns(db, "work_tasks")).not.toContain("retry_confirm_uncertain");
      expect(db.prepare("SELECT run_id, session_id FROM workflow_run_bindings").all()).toEqual([
        { run_id: "run", session_id: "s" },
      ]);
      expect(db.prepare("SELECT execution_id FROM owner_workflow_executions").all()).toEqual([
        { execution_id: "execution" },
      ]);
      expect(db.prepare("SELECT id, status FROM work_tasks").all()).toEqual([
        { id: "task", status: "interrupted" },
      ]);
      expect(db.prepare("SELECT id, status FROM agent_run_attempts").all()).toEqual([
        { id: "attempt", status: "interrupted" },
      ]);
      expect(db.prepare("SELECT * FROM kanban_card_runs").all()).toEqual([
        {
          run_id: "card-run",
          goal_instance_id: "g",
          card_id: "c1",
          attempt_no: 1,
          generation: null,
          trace_attempt_id: "attempt",
          created_at: 2,
        },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    }),
);
