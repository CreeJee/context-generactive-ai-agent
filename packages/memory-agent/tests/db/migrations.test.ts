import { DatabaseSync } from "node:sqlite";
import { it } from "@effect/vitest";
import { Clock, Duration, Effect, FileSystem, HashSet, Path, Schedule, Schema } from "effect";
import { describe, expect } from "vite-plus/test";
import { SubagentApprovalRequests } from "../../src/approvals/subagent-requests.ts";
import { DatabaseSchemaRejectedReason, migrateDatabase } from "../../src/db/database.ts";
import { migrations } from "../../src/db/migrations.ts";
import { GoalExecutionStates } from "../../src/goals/execution.ts";
import { ProviderRetries } from "../../src/goals/provider-retry.ts";
import { GoalStates } from "../../src/goals/goal-state.ts";
import { sqlAll, sqlGet } from "../support/sql.ts";
import { testAgent } from "../support/test-env.ts";

const release0017Fixture = new URL("../fixtures/release-0.0.17.sql", import.meta.url);

const expectedTables = [
  "projects",
  "sessions",
  "memory_entries",
  "memory_links",
  "chat_runs",
  "chat_interrupts",
  "agent_delegations",
  "agent_run_attempts",
  "durable_workflow_executions",
  "model_notices",
  "queued_messages",
  "lexical_changes",
] as const;

const droppedLegacyTables = [
  "btw_threads",
  "btw_thread_messages",
  "btw_attachments",
  "uncertain_holds",
  "uncertain_decisions",
  "workflow_uncertain_acknowledgements",
  "owner_rpc_operations",
  "owner_read_recoveries",
  "session_dispatch_claims",
  "final_answer_claims",
  "memory_candidates",
  "knowledge_decisions",
  "kanban_card_ranks",
  "turn_summary_blocks",
  "nodes",
  "edges",
  "work_tasks",
  "owner_workflow_executions",
  "orchestrator_notifications",
] as const;

const sessions = {
  waiting: "5b3d4c6f-953d-4654-a2f2-2cbfbee89c25",
  interrupted: "9983e6ce-47c3-4f53-ad7f-9a6a172d9470",
  goalCompleted: "4c0244eb-ffed-4073-98a2-8f5c55d41bb9",
  planCompleted: "fea8e2f8-9f91-4381-835f-d1f2308b3445",
} as const;
const invoking = (session: string) => `${session}:invoking`;

const connection = (file: string, defensive: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file, { defensive })),
    (sqlite) => Effect.sync(() => sqlite.close()),
  );

const seed0017 = Effect.fnUntraced(function* (storage: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(storage, "agent.db");
  const dump = yield* fs.readFileString(yield* path.fromFileUrl(release0017Fixture));
  yield* fs.makeDirectory(storage, { recursive: true });
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.scoped(
    Effect.map(connection(file, false), (sqlite) => {
      sqlite.exec(dump);
      sqlite
        .prepare(
          `UPDATE owner_workflow_clocks SET due_at = due_at + ? - (SELECT max(started_at) FROM chat_runs)
            WHERE workflow_name = 'RelayedApprovalExecution'`,
        )
        .run(now);
      sqlite
        .prepare(
          "UPDATE owner_workflow_clocks SET due_at = ? WHERE workflow_name = 'ProviderRetryWait'",
        )
        .run(now);
    }),
  );
  const [elapsed] = yield* Effect.scoped(
    Effect.flatMap(connection(file, true), (sqlite) => Effect.timed(migrateDatabase(sqlite))),
  );
  yield* Effect.logInfo(`0.0.17 fixture migrated in ${Duration.toMillis(elapsed)} ms`);
}, Effect.orDie);

const completes = (workflowName: string) =>
  Effect.flatMap(
    sqlGet("SELECT status FROM durable_workflow_executions WHERE workflow_name = ?", workflowName),
    Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String })),
  ).pipe(
    Effect.filterOrFail(
      (row) => row.status === "completed",
      (row) => row.status,
    ),
    Effect.retry(Schedule.spaced("20 millis")),
    Effect.timeout("5 seconds"),
  );

describe("database migrations", () => {
  it.effect("migrates an empty DB to the latest schema cleanly and idempotently", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sqlite = yield* connection(":memory:", true);
        yield* migrateDatabase(sqlite);
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({
          user_version: migrations.length,
        });
        expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const tables = HashSet.fromIterable(
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .flatMap((row) =>
              Schema.is(Schema.Struct({ name: Schema.String }))(row) ? [row.name] : [],
            ),
        );
        for (const table of expectedTables) expect(HashSet.has(tables, table)).toBe(true);
        for (const table of droppedLegacyTables) expect(HashSet.has(tables, table)).toBe(false);
        yield* migrateDatabase(sqlite);
        expect(sqlite.prepare("PRAGMA user_version").get()).toEqual({
          user_version: migrations.length,
        });
        expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      }),
    ),
  );

  it.effect("rejects migrateDatabase inside an active transaction", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sqlite = yield* connection(":memory:", true);
        sqlite.exec("BEGIN");
        const failure = yield* Effect.flip(migrateDatabase(sqlite));
        expect(failure).toMatchObject({
          reason: DatabaseSchemaRejectedReason.cases.InsideTransaction.make({}),
        });
        sqlite.exec("ROLLBACK");
      }),
    ),
  );
});

testAgent({ beforeOpen: seed0017 })("upgrade from 0.0.17", (it) => {
  it.effect("keeps pending approvals, provider retry waits, and repairs older sessions", () =>
    Effect.gen(function* () {
      const approvalRequests = yield* SubagentApprovalRequests;
      const pending = yield* approvalRequests.pending(sessions.waiting);
      expect(pending.map((approval) => approval.toolName)).toEqual(["write_file"]);
      const retries = yield* ProviderRetries;
      expect(yield* retries.pending(sessions.waiting)).toEqual([
        { runId: invoking(sessions.waiting), retryAt: expect.any(Number) },
      ]);
      expect(yield* retries.due(invoking(sessions.waiting))).toBe(true);
      expect(yield* approvalRequests.answer(sessions.waiting, pending[0]?.id ?? "", true)).toBe(
        true,
      );
      yield* completes("SubagentApprovalRequestExecution");

      expect(
        yield* sqlAll(
          "SELECT run_id, status, error_code FROM chat_runs WHERE run_id IN (?, ?) ORDER BY run_id",
          invoking(sessions.waiting),
          invoking(sessions.interrupted),
        ),
      ).toEqual(
        [sessions.waiting, sessions.interrupted].map((session) => ({
          run_id: invoking(session),
          status: "failed",
          error_code: "server_restarted",
        })),
      );
      expect(yield* sqlAll("SELECT created_at FROM durable_workflow_executions")).toEqual([
        { created_at: null },
        { created_at: null },
      ]);
      expect(
        yield* sqlAll("SELECT run_id, status, reason FROM new_goal_requests ORDER BY run_id"),
      ).toEqual(
        [sessions.waiting, sessions.interrupted].map((session) => ({
          run_id: invoking(session),
          status: "rejected",
          reason: "run_end_uncertain",
        })),
      );

      const goalStates = yield* GoalStates;
      const execution = yield* GoalExecutionStates;
      const completed = yield* goalStates.get(sessions.goalCompleted);
      const running = yield* goalStates.get(sessions.planCompleted);
      expect([completed.phase, completed.goal?.status]).toEqual(["completed", "completed"]);
      expect([running.phase, running.goal?.status, running.plan?.status]).toEqual([
        "running",
        "active",
        "executing",
      ]);
      expect(
        yield* Effect.forEach([sessions.goalCompleted, sessions.planCompleted], execution.get, {
          concurrency: 1,
        }),
      ).toEqual(Array.from({ length: 2 }, () => ({ _tag: "stopped", reason: "state_reconciled" })));
      const afterNextRun = (hasUserStatement: boolean) =>
        Effect.andThen(
          execution.start(sessions.goalCompleted, "next", completed, hasUserStatement),
          execution.get(sessions.goalCompleted),
        );
      expect(yield* afterNextRun(false)).toEqual({ _tag: "stopped", reason: "state_reconciled" });
      expect(yield* afterNextRun(true)).toEqual({ _tag: "idle" });
    }),
  );
});
