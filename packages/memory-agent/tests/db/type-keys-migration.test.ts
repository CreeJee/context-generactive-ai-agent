import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { Database } from "../../src/db/database.ts";
import { migrations, typeKeysMigration } from "../../src/db/migrations.ts";
import type { JsonValue } from "../../src/json.ts";
import { sqlAll } from "../support/sql.ts";

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "type-keys-" }), "owner.db");
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

const json = (value: JsonValue) => JSON.stringify(value);

/** Rows as 0.2.0 stored them: every case of the app's unions under `_tag`. */
const seed = `
  INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/tmp/p', 'p', 'old');
  INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
  INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status, result_json)
  VALUES
    ('approval', 'RelayedApprovalExecution', '${json({
      approvalId: "a",
      requester: { _tag: "subagent", subagentId: "sub", name: null },
      toolName: "shell",
    })}', 'completed', '${json({
      _tag: "Complete",
      exit: { _tag: "Success", value: { _tag: "TimedOut" } },
    })}'),
    ('goal', 'GoalExecution', '${json({
      _tag: "GoalExecutionPayload",
      identity: { sessionId: "s" },
    })}', 'suspended', NULL),
    ('decision', 'HumanDecisionExecution', '${json({ sessionId: "s", key: "k" })}', 'suspended', NULL);
  INSERT INTO owner_workflow_deferreds (execution_id, deferred_name, workflow_name, exit_json)
  VALUES ('decision', 'HumanDecision/Answer', 'HumanDecisionExecution', '${json({
    _tag: "Success",
    value: { _tag: "RetryExhausted", choice: "requeue" },
  })}');
  INSERT INTO human_decision_facts (execution_id, seq, kind_json, observed_at)
  VALUES ('decision', 1, '${json({ _tag: "RetryExhausted", attempts: 3 })}', 1);
  INSERT INTO workflow_state_revisions (session_id, provenance, created_at, author_json, plan_json)
  VALUES ('s', 'recorded', 'old', '${json({ _tag: "User" })}', '${json({
    steps: [{ id: "S1", hold: { by: { _tag: "Orchestrator", runId: "r" }, at: "old" } }],
  })}');
  INSERT INTO orchestrator_notifications
    (id, session_id, sender, delivery, payload, state, created_at)
  VALUES ('n', 's', 'task', 'wake', '${json({
    _tag: "TaskStatus",
    taskId: "t",
    detail: { failure: { reason: { _tag: "ServerRestarted" }, stage: "restart" } },
  })}', 'waiting', 'old');
`;

describe("stored JSON from 0.2.0", () => {
  it.effect("names every case of the app's unions under type and keeps Effect's own tags", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const step = migrations.indexOf(typeKeysMigration);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              migrations.slice(0, step).forEach((sql) => sqlite.exec(sql));
              sqlite.exec(`PRAGMA user_version = ${step}`);
              sqlite.exec(seed);
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.build(Database.layer(file)).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        yield* Effect.gen(function* () {
          expect(
            yield* sqlAll(
              "SELECT execution_id, payload_json, result_json FROM owner_workflow_executions ORDER BY execution_id",
            ),
          ).toEqual([
            {
              execution_id: "approval",
              payload_json: json({
                approvalId: "a",
                requester: { type: "subagent", subagentId: "sub", name: null },
                toolName: "shell",
              }),
              result_json: json({
                _tag: "Complete",
                exit: { _tag: "Success", value: { type: "TimedOut" } },
              }),
            },
            {
              execution_id: "decision",
              payload_json: json({ sessionId: "s", key: "k" }),
              result_json: null,
            },
            {
              execution_id: "goal",
              payload_json: json({ identity: { sessionId: "s" } }),
              result_json: null,
            },
          ]);
          expect(yield* sqlAll("SELECT exit_json FROM owner_workflow_deferreds")).toEqual([
            {
              exit_json: json({
                _tag: "Success",
                value: { type: "RetryExhausted", choice: "requeue" },
              }),
            },
          ]);
          expect(yield* sqlAll("SELECT kind_json FROM human_decision_facts")).toEqual([
            { kind_json: json({ type: "RetryExhausted", attempts: 3 }) },
          ]);
          expect(
            yield* sqlAll("SELECT author_json, plan_json FROM workflow_state_revisions"),
          ).toEqual([
            {
              author_json: json({ type: "User" }),
              plan_json: json({
                steps: [
                  { id: "S1", hold: { by: { type: "Orchestrator", runId: "r" }, at: "old" } },
                ],
              }),
            },
          ]);
          expect(yield* sqlAll("SELECT payload FROM orchestrator_notifications")).toEqual([
            {
              payload: json({
                type: "TaskStatus",
                taskId: "t",
                detail: { failure: { reason: { type: "ServerRestarted" }, stage: "restart" } },
              }),
            },
          ]);
          // Revisions are immutable again once the step is done.
          expect(
            Exit.isFailure(
              yield* Effect.exit(sqlAll("UPDATE workflow_state_revisions SET author_json = '{}'")),
            ),
          ).toBe(true);
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
        );
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});
