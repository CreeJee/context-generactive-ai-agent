import { SqlClient } from "effect/sql";
import { DateTime, HashSet, Schema, Effect, Layer } from "effect";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { Database } from "../src/db/database.ts";
import { ModelNotices } from "../src/sessions/model-notices.ts";
import { LifecycleResult } from "../src/agent-delegations/contracts.ts";
import { LifecycleRequest, ResumeClaim, AgentDelegations } from "../src/agent-delegations/store.ts";
import { sqlAll, sqlGet, sqlRun } from "./support/sql.ts";

const stringifyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const testLayer = () => {
  const database = Database.layer(":memory:");
  return Layer.mergeAll(
    database,
    AgentDelegations.layer.pipe(Layer.provide(database)),
    ModelNotices.layer.pipe(Layer.provide(database)),
  );
};
const run = Effect.fnUntraced(function* <A, E>(
  program: Effect.Effect<A, E, SqlClient.SqlClient | AgentDelegations | ModelNotices>,
) {
  const services = yield* Layer.build(testLayer());
  return yield* Effect.provideContext(program, services);
}, Effect.scoped);

const seed = Effect.fnUntraced(function* () {
  const iso = DateTime.formatIso(DateTime.makeUnsafe(0));
  yield* sqlRun(
    "INSERT INTO projects (id, root, name, created_at) VALUES ('p1', '/tmp/p1', 'p1', ?)",
    iso,
  );
  yield* sqlRun(
    "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s1', 'p1', NULL, ?)",
    iso,
  );
  yield* sqlRun(`INSERT INTO subagents
    (id, session_id, name, instructions, status, parent_run_id, last_request, created_at, updated_at)
    VALUES ('agent-1', 's1', 'researcher', NULL, 'running', 'parent-1', 'delegation', 1, 1)`);
});

/** The operation a request recorded and still has to finish; null when it needs none. */
const pendingOperationId = LifecycleRequest.$match({
  recorded: ({ operationId }) => operationId,
  completed: () => null,
  blocked: () => null,
});

const start = Effect.fnUntraced(function* (trace: AgentDelegations["Service"]) {
  const handle = yield* trace.startAttempt({
    sessionId: "s1",
    parentRunId: "parent-1",
    parentToolCallId: "call-1",
    agentId: "agent-1",
    title: "Sensitive research",
    request: "Read a sensitive transcript",
    kind: "start",
    threadId: "subagent-agent-1",
  });
  yield* trace.transitionAttempt(handle, "s1", "running", "attempt_started", "Started");
  return handle;
});

/** What a conversation's Goal run leaves: Goal records, owner receipts, worker pins, board and queue. */
const goalHistory = Effect.fnUntraced(function* (sessionId: string, goalId: string, runId: string) {
  const executionId = `execution-${runId}`;
  yield* sqlRun("INSERT INTO goal_identities VALUES (?, ?, 'now')", sessionId, goalId);
  const { lastInsertRowid: revision } = yield* sqlRun(
    `INSERT INTO goal_state_revisions
       (session_id, goal_version, provenance, created_at, goal_instance_id)
     VALUES (?, 1, 'recorded', 'now', ?)`,
    sessionId,
    goalId,
  );
  yield* sqlRun(
    "INSERT INTO goal_run_bindings VALUES (?, ?, ?, 1, NULL, ?, 'now')",
    runId,
    sessionId,
    goalId,
    revision,
  );
  yield* sqlRun(
    `INSERT INTO durable_workflow_executions (execution_id, workflow_name, payload_json, status)
     VALUES (?, 'GoalExecution', json_object('identity', json_object('sessionId', ?)), 'suspended')`,
    executionId,
    sessionId,
  );
  yield* sqlRun(
    "INSERT INTO durable_workflow_subjects VALUES (?, ?, ?)",
    executionId,
    sessionId,
    runId,
  );
  yield* sqlRun(
    "INSERT INTO workflow_goal_worker_generations VALUES (?, ?, ?, 'file:///worker.mjs', 'now')",
    goalId,
    `generation-${goalId}`,
    "0".repeat(64),
  );
  yield* sqlRun(
    "INSERT INTO workflow_goal_native_artifacts VALUES (?, 'file:///native.mjs', 'hash', 'v1', 'source', 'now')",
    goalId,
  );
  yield* sqlRun(
    `INSERT INTO goal_boards (goal_instance_id, project_root, mode, goal_version, status,
       created_at, updated_at)
     VALUES (?, '/tmp/p1', 'sequential', 1, 'stopped', 1, 1)`,
    goalId,
  );
  yield* sqlRun(
    "INSERT INTO goal_tasks (goal_instance_id, goal_task_id) VALUES (?, 'goal-delegation-1')",
    goalId,
  );
  yield* sqlRun(
    `INSERT INTO persisted_queue_items
       (queue_name, id, element_json, state, visible_at, created_at, updated_at)
     VALUES ('DurableQueue/GoalTaskAttempt', ?, json_object('payload', json_object('sessionId', ?)),
       'completed', 0, 0, 0)`,
    `item-${goalId}`,
    sessionId,
  );
  yield* sqlRun(
    `INSERT INTO goal_task_attempts (goal_instance_id, goal_task_id, attempt_no, goal_version,
       plan_version, created_at, updated_at, queue_item_id)
     VALUES (?, 'goal-delegation-1', 1, 1, 1, 0, 0, ?)`,
    goalId,
    `item-${goalId}`,
  );
});

describe("agent delegation lifecycle", () => {
  it.effect(
    "serializes active archive, waits for cancellation, and restores execution status",
    () =>
      run(
        Effect.gen(function* () {
          const trace = yield* AgentDelegations;
          yield* seed();
          const handle = yield* start(trace);
          const requested = yield* trace.requestDelegationLifecycle({
            sessionId: "s1",
            delegationId: handle.delegationId,
            intent: "archive",
            idempotencyKey: "archive-1",
          });
          expect(LifecycleRequest.$is("recorded")(requested)).toBe(true);
          if (!LifecycleRequest.$is("recorded")(requested)) return;
          expect(
            LifecycleResult.guards.waiting_for_stop(
              yield* trace.finalizeDelegationLifecycle(requested.operationId),
            ),
          ).toBe(true);
          yield* trace.transitionAttempt(
            handle,
            "s1",
            "cancelled",
            "attempt_cancelled",
            "Cancelled",
          );
          const archived = yield* trace.finalizeDelegationLifecycle(requested.operationId);
          expect(LifecycleResult.guards.completed(archived) && archived.intent).toBe("archive");
          expect((yield* trace.delegations("s1"))[0]?.status).toBe("archived");
          expect(
            yield* sqlGet(
              `SELECT json_extract(payload, '$.kind') AS kind FROM model_notices
               WHERE sender = 'delegation' AND json_extract(payload, '$.type') = 'DelegationStatus'
                 AND json_extract(payload, '$.delegationId') = ?
               ORDER BY rowid DESC LIMIT 1`,
              handle.delegationId,
            ),
          ).toEqual({ kind: "archived" });
          const restored = yield* trace.requestDelegationLifecycle({
            sessionId: "s1",
            delegationId: handle.delegationId,
            intent: "restore",
            idempotencyKey: "restore-1",
          });
          const restoredId = pendingOperationId(restored);
          if (restoredId === null) return;
          const finished = yield* trace.finalizeDelegationLifecycle(restoredId);
          expect(LifecycleResult.guards.completed(finished) && finished.intent).toBe("restore");
          expect((yield* trace.delegations("s1"))[0]?.status).toBe("cancelled");
        }),
      ),
  );

  it.effect("only the end of a delegation a chat run started wakes its session", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const startFrom = (parentRunId: string) =>
          trace.startAttempt({
            sessionId: "s1",
            parentRunId,
            parentToolCallId: `${parentRunId}:call`,
            agentId: "agent-1",
            title: "Research",
            request: "Research the code",
            kind: "start",
            threadId: "subagent-agent-1",
          });
        const finish = (handle: Effect.Success<ReturnType<typeof startFrom>>) =>
          trace
            .transitionAttempt(handle, "s1", "running", "attempt_started", "Started")
            .pipe(
              Effect.andThen(
                trace.transitionAttempt(
                  handle,
                  "s1",
                  "completed",
                  "attempt_completed",
                  "Done",
                  null,
                  false,
                ),
              ),
            );
        const told = yield* ModelNotices;
        yield* finish(yield* startFrom("board:g:S1:1"));
        expect(yield* told.wakes("s1")).toBe(false);
        yield* finish(yield* startFrom("parent-1"));
        expect(yield* told.wakes("s1")).toBe(true);
        // A run that starts anyway is given both.
        expect(
          (yield* told.untoldDelegationNotices("s1", HashSet.empty()))
            .map(({ payload }) => payload.parentRunId)
            .toSorted(),
        ).toEqual(["board:g:S1:1", "parent-1"]);
      }),
    ),
  );

  it.effect("a change the caller's tool result tells leaves no notice", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* start(trace);
        yield* trace.transitionAttempt(handle, "s1", "completed", "attempt_completed", "Done");
        expect(yield* sqlGet("SELECT count(*) AS count FROM model_notices")).toEqual({
          count: 0,
        });
      }),
    ),
  );

  it.effect(
    "purges delegation payload once while retaining tombstone, lineage, and immutable receipt",
    () =>
      run(
        Effect.gen(function* () {
          const trace = yield* AgentDelegations;
          yield* seed();
          const handle = yield* start(trace);
          // Releases up to 0.11.4 recorded the files a subagent wrote.
          yield* sqlRun(
            `INSERT INTO agent_delegation_artifacts
               (id, delegation_id, attempt_id, kind, locator, media_type, verification, created_at, updated_at)
             VALUES ('artifact-1', ?, ?, 'file', '{"path":"secret.txt"}', 'text/plain', 'verified', 1, 1)`,
            handle.delegationId,
            handle.id,
          );
          yield* trace.transitionAttempt(
            handle,
            "s1",
            "completed",
            "attempt_completed",
            "Completed",
          );
          const requested = yield* trace.requestDelegationLifecycle({
            sessionId: "s1",
            delegationId: handle.delegationId,
            intent: "delete",
            idempotencyKey: "delete-1",
          });
          const retried = yield* trace.requestDelegationLifecycle({
            sessionId: "s1",
            delegationId: handle.delegationId,
            intent: "delete",
            idempotencyKey: "delete-1",
          });
          const operationId = pendingOperationId(requested);
          if (operationId === null) return;
          expect(retried).toMatchObject({ operationId });
          const deleted = yield* trace.finalizeDelegationLifecycle(operationId);
          expect(LifecycleResult.guards.completed(deleted)).toBe(true);
          expect(deleted).toMatchObject({ intent: "delete", receiptId: expect.any(String) });
          expect((yield* trace.delegations("s1"))[0]?.status).toBe("deleted");
          expect(
            yield* sqlGet(
              `SELECT title, request, active_attempt_id, deleted_at, purge_receipt_id
               FROM agent_delegations WHERE id = ?`,
              handle.delegationId,
            ),
          ).toEqual({
            title: "Deleted delegation",
            request: "",
            active_attempt_id: null,
            deleted_at: expect.any(Number),
            purge_receipt_id: expect.any(String),
          });
          expect(
            yield* sqlGet(
              `SELECT locator, media_type, verification, source_deleted_at FROM agent_delegation_artifacts
               WHERE delegation_id = ?`,
              handle.delegationId,
            ),
          ).toEqual({
            locator: null,
            media_type: null,
            verification: "source_deleted",
            source_deleted_at: expect.any(Number),
          });
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM run_events WHERE delegation_id = ?",
              handle.delegationId,
            ),
          ).toEqual({ count: 0 });
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM agent_run_attempts WHERE delegation_id = ?",
              handle.delegationId,
            ),
          ).toEqual({ count: 1 });
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM purge_receipts WHERE operation_id = ?",
              operationId,
            ),
          ).toEqual({ count: 1 });
          const receipt = yield* stringifyJson(
            yield* sqlGet("SELECT * FROM purge_receipts WHERE operation_id = ?", operationId),
          );
          expect(receipt).not.toContain("Sensitive research");
          expect(receipt).not.toContain("secret.txt");
          expect(
            yield* sqlGet(
              `SELECT json_extract(payload, '$.kind') AS kind FROM model_notices
               WHERE sender = 'delegation' AND json_extract(payload, '$.type') = 'DelegationStatus'
                 AND json_extract(payload, '$.delegationId') = ?
               ORDER BY rowid DESC LIMIT 1`,
              handle.delegationId,
            ),
          ).toEqual({ kind: "deleted" });
          expect(
            yield* trace.claimResume({
              sessionId: "s1",
              delegationId: handle.delegationId,
              expectedAttemptId: handle.id,
              parentRunId: "parent-2",
              parentToolCallId: "resume-call",
            }),
          ).toEqual(ResumeClaim.blocked({ reason: "delegation_deleted" }));
        }),
      ),
  );

  it.effect("recovers an unfinished delete idempotently after restart reconciliation", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        const handle = yield* start(trace);
        yield* trace.transitionAttempt(handle, "s1", "completed", "attempt_completed", "Completed");
        const requested = yield* trace.requestDelegationLifecycle({
          sessionId: "s1",
          delegationId: handle.delegationId,
          intent: "delete",
          idempotencyKey: "crash-delete-1",
        });
        expect(LifecycleRequest.$is("recorded")(requested)).toBe(true);
        yield* trace.recoverLifecycleOperations();
        expect((yield* trace.delegations("s1"))[0]?.status).toBe("deleted");
        yield* trace.recoverLifecycleOperations();
        expect(yield* sqlGet("SELECT count(*) AS count FROM purge_receipts")).toEqual({
          count: 1,
        });
        expect(
          yield* sqlGet(
            `SELECT count(*) AS count FROM model_notices
             WHERE sender = 'delegation' AND json_extract(payload, '$.type') = 'DelegationStatus'
               AND json_extract(payload, '$.kind') = 'deleted'`,
          ),
        ).toEqual({ count: 1 });
      }),
    ),
  );

  it.effect(
    "deletes conversation-owned transcript state and its agent delegation after delegation tombstones",
    () =>
      run(
        Effect.gen(function* () {
          const trace = yield* AgentDelegations;
          yield* seed();
          const handle = yield* start(trace);
          yield* trace.transitionAttempt(
            handle,
            "s1",
            "completed",
            "attempt_completed",
            "Completed",
          );
          const { lastInsertRowid: deletedSeq } = yield* sqlRun(
            `INSERT INTO memory_entries (id, project_id, session_id, run_id, kind, text, detail, created_at)
         VALUES ('user-1', 'p1', 's1', 'parent-1', 'user', 'private lifecycle phrase', '{}', ?)`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          // The subagent's own session and what it recorded go with the conversation.
          yield* sqlRun(
            `INSERT INTO sessions (id, project_id, title, created_at, parent_session_id)
             VALUES ('subagent-agent-1', 'p1', NULL, ?, 's1')`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          yield* sqlRun(
            `INSERT INTO memory_entries (id, project_id, session_id, run_id, kind, text, detail, created_at)
         VALUES ('child-1', 'p1', 'subagent-agent-1', 'child-run', 'assistant', 'child answer', '{}', ?)`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          yield* sqlRun(
            `INSERT INTO memory_links (from_id, to_id, kind, origin, weight, created_at)
         VALUES ('child-1', 'user-1', 'reply', 'structure', 1, ?)`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          // Another conversation's memory entry, linked to this one and imported like it, stays.
          yield* sqlRun(
            "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s2', 'p1', NULL, ?)",
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          yield* sqlRun(
            `INSERT INTO memory_entries (id, project_id, session_id, run_id, kind, text, detail, created_at)
         VALUES ('other-1', 'p1', 's2', 'parent-2', 'user', 'other conversation', '{}', ?)`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          yield* sqlRun(
            `INSERT INTO memory_links (from_id, to_id, kind, origin, weight, created_at)
         VALUES ('other-1', 'user-1', 'related', 'llm', 1, ?)`,
            DateTime.formatIso(DateTime.makeUnsafe(0)),
          );
          yield* sqlRun(
            `INSERT INTO imported_memory_entries (source, external_id, memory_entry_id)
         VALUES ('codex', 'line-1', 'user-1'), ('codex', 'line-2', 'other-1')`,
          );
          yield* sqlRun("INSERT INTO chat_threads (thread_id, updated_at) VALUES ('s1', 1)");
          yield* sqlRun(
            `INSERT INTO chat_thread_messages (thread_id, seq, message)
         VALUES ('s1', 0, '{"role":"user","content":"private thread text"}')`,
          );
          yield* sqlRun(
            `INSERT INTO queued_messages
         (id, session_id, seq, text, state, created_at, updated_at)
         VALUES ('queued-1', 's1', 1, 'private queued text', 'waiting', 1, 1)`,
          );

          const sessionRequest = yield* trace.requestSessionLifecycle({
            sessionId: "s1",
            intent: "delete",
            idempotencyKey: "delete-session-1",
          });
          const sessionOperationId = pendingOperationId(sessionRequest);
          if (sessionOperationId === null) return;
          expect(yield* trace.finalizeSessionLifecycle(sessionOperationId)).toEqual(
            LifecycleResult.cases.blocked.make({ blocker: "delegation_purge_required" }),
          );
          const lifecycleRequest = yield* trace.requestDelegationLifecycle({
            sessionId: "s1",
            delegationId: handle.delegationId,
            intent: "delete",
            idempotencyKey: "delete-session-delegation-1",
          });
          const delegationOperationId = pendingOperationId(lifecycleRequest);
          if (delegationOperationId === null) return;
          yield* trace.finalizeDelegationLifecycle(delegationOperationId);
          const sessionDeleted = yield* trace.finalizeSessionLifecycle(sessionOperationId);
          expect(LifecycleResult.guards.completed(sessionDeleted) && sessionDeleted.intent).toBe(
            "delete",
          );

          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM sessions WHERE id IN ('s1', 'subagent-agent-1')",
            ),
          ).toEqual({ count: 0 });
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM memory_entries WHERE session_id IN ('s1', 'subagent-agent-1')",
            ),
          ).toEqual({ count: 0 });
          expect(
            yield* sqlGet("SELECT count(*) AS count FROM queued_messages WHERE session_id = 's1'"),
          ).toEqual({ count: 0 });
          expect(
            yield* sqlGet("SELECT count(*) AS count FROM chat_threads WHERE thread_id = 's1'"),
          ).toEqual({ count: 0 });
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM chat_thread_messages WHERE thread_id = 's1'",
            ),
          ).toEqual({ count: 0 });
          // No delegation, attempt, event or delegation lifecycle record of the conversation stays.
          expect(
            yield* sqlGet(
              `SELECT (SELECT count(*) FROM agent_delegations) + (SELECT count(*) FROM agent_run_attempts)
                 + (SELECT count(*) FROM agent_invocations) + (SELECT count(*) FROM run_events)
                 + (SELECT count(*) FROM model_notices) AS count`,
            ),
          ).toEqual({ count: 0 });
          // Only the conversation's own count-only receipt stays.
          expect(
            yield* sqlAll(
              `SELECT o.target_kind, json_extract(r.purged_counts, '$.delegations') AS delegations
               FROM purge_receipts r JOIN lifecycle_operations o ON o.id = r.operation_id`,
            ),
          ).toEqual([{ target_kind: "session", delegations: 1 }]);
          expect(yield* sqlGet("SELECT count(*) AS count FROM lifecycle_operations")).toEqual({
            count: 1,
          });
          // The memory entry's insert and its delete are journaled, so the lexical index drops it too.
          expect(
            yield* sqlGet(
              "SELECT count(*) AS count FROM lexical_changes WHERE memory_entry_seq = ?",
              deletedSeq,
            ),
          ).toEqual({ count: 2 });
          expect(yield* sqlGet("SELECT count(*) AS count FROM memory_links")).toEqual({ count: 0 });
          expect(
            yield* sqlGet(
              "SELECT group_concat(memory_entry_id) AS ids FROM imported_memory_entries",
            ),
          ).toEqual({
            ids: "other-1",
          });
        }),
      ),
  );

  it.effect("deletes a conversation's Goal history with it and keeps another's immutable", () =>
    run(
      Effect.gen(function* () {
        const trace = yield* AgentDelegations;
        yield* seed();
        yield* sqlRun(
          "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s2', 'p1', NULL, 'now')",
        );
        yield* Effect.forEach(["1", "2"], (n) => goalHistory(`s${n}`, `goal-${n}`, `run-${n}`), {
          discard: true,
          concurrency: 1,
        });
        // s1's Goal waits for s2's; the wait goes with s1.
        yield* sqlRun(`INSERT INTO goal_dependencies (goal_instance_id, depends_on, created_at)
          VALUES ('goal-1', 'goal-2', 1)`);

        const requested = yield* trace.requestSessionLifecycle({
          sessionId: "s1",
          intent: "delete",
          idempotencyKey: "delete-session-1",
        });
        const operationId = pendingOperationId(requested);
        if (operationId === null) return;
        expect(
          LifecycleResult.guards.completed(yield* trace.finalizeSessionLifecycle(operationId)),
        ).toBe(true);

        // Only s2's rows are left.
        expect(
          yield* sqlGet(`SELECT
            (SELECT count(*) FROM goal_instances) AS goals,
            (SELECT count(*) FROM goal_run_bindings) AS bindings,
            (SELECT count(*) FROM workflow_goal_worker_generations) AS generations,
            (SELECT count(*) FROM workflow_goal_native_artifacts) AS natives,
            (SELECT count(*) FROM durable_workflow_executions) AS executions,
            (SELECT count(*) FROM durable_workflow_subjects) AS subjects,
            (SELECT count(*) FROM goal_boards) AS boards,
            (SELECT count(*) FROM goal_task_attempts) AS attempts,
            (SELECT count(*) FROM goal_tasks) AS goalTasks,
            (SELECT count(*) FROM goal_dependencies) AS dependencies,
            (SELECT count(*) FROM persisted_queue_items) AS items,
            (SELECT count(*) FROM goal_history_purges) AS permits`),
        ).toEqual({
          goals: 1,
          bindings: 1,
          generations: 1,
          natives: 1,
          executions: 1,
          subjects: 1,
          boards: 1,
          attempts: 1,
          goalTasks: 1,
          dependencies: 0,
          items: 1,
          permits: 0,
        });
        expect(
          yield* sqlGet("SELECT group_concat(goal_instance_id) AS ids FROM goal_boards"),
        ).toEqual({ ids: "goal-2" });
        expect(
          yield* sqlGet(
            "SELECT json_extract(purged_counts, '$.goals') AS goals FROM purge_receipts WHERE target_id = 's1'",
          ),
        ).toEqual({ goals: 1 });
        const refused = yield* Effect.flip(
          sqlRun("DELETE FROM goal_instances WHERE goal_instance_id = 'goal-2'"),
        );
        expect(String(refused.reason.cause)).toContain("goal instance is immutable");
      }),
    ),
  );

  it.effect(
    "keeps a conversation another running board waits for, and blocks an earlier delete",
    () =>
      run(
        Effect.gen(function* () {
          const trace = yield* AgentDelegations;
          yield* seed();
          const handle = yield* start(trace);
          yield* trace.transitionAttempt(
            handle,
            "s1",
            "completed",
            "attempt_completed",
            "Completed",
          );
          // Recorded before s2's board came to wait for s1's Goal.
          const earlier = yield* trace.requestSessionLifecycle({
            sessionId: "s1",
            intent: "delete",
            idempotencyKey: "delete-session-1",
          });
          const operationId = pendingOperationId(earlier);
          if (operationId === null) return;
          expect(yield* trace.pendingSessionDeletes).toEqual(["s1"]);
          yield* sqlRun(
            "INSERT INTO sessions (id, project_id, title, created_at) VALUES ('s2', 'p1', NULL, 'now')",
          );
          yield* sqlRun("INSERT INTO goal_identities VALUES ('s1', 'goal-1', 'now')");
          yield* sqlRun("INSERT INTO goal_identities VALUES ('s2', 'goal-2', 'now')");
          yield* sqlRun(`INSERT INTO goal_boards (goal_instance_id, project_root, mode,
            goal_version, status, created_at, updated_at)
          VALUES ('goal-2', '/tmp/p1', 'sequential', 1, 'active', 1, 1)`);
          yield* sqlRun(`INSERT INTO goal_dependencies (goal_instance_id, depends_on, created_at)
          VALUES ('goal-2', 'goal-1', 1)`);

          yield* trace.recoverLifecycleOperations();
          expect(
            yield* sqlGet(
              "SELECT status, blocker FROM lifecycle_operations WHERE id = ?",
              operationId,
            ),
          ).toEqual({ status: "blocked", blocker: "goal_dependents" });
          // Startup leaves its board running while the delete stays blocked.
          expect(yield* trace.pendingSessionDeletes).toEqual([]);
          expect(yield* sqlGet("SELECT count(*) AS count FROM sessions WHERE id = 's1'")).toEqual({
            count: 1,
          });
          expect(
            yield* sqlGet(
              "SELECT deleted_at FROM agent_delegations WHERE id = ?",
              handle.delegationId,
            ),
          ).toEqual({ deleted_at: null });
          expect(
            yield* trace.requestSessionLifecycle({
              sessionId: "s1",
              intent: "delete",
              idempotencyKey: "delete-session-2",
            }),
          ).toEqual(LifecycleRequest.blocked({ blocker: "goal_dependents" }));
        }),
      ),
  );
});
