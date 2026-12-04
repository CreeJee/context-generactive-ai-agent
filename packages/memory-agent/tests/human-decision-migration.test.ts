import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { Database } from "../src/db/database.ts";
import {
  humanDecisionFactsMigration,
  migrations,
  uncertainCardDecisionsMigration,
} from "../src/db/migrations.ts";
import { HumanDecisionPayload } from "../src/kanban/human-decision-schema.ts";
import {
  OwnerWorkflowStorage,
  ownerWorkflowStorageLayer,
} from "../src/workflow/owner-workflow-storage.ts";
import { sqlAll } from "./support/sql.ts";

const identity = (cardId: string) => ({
  sessionId: "s",
  goalInstanceId: "g",
  cardId,
  key: `retry_exhausted:${cardId}`,
});
const kind = { _tag: "RetryExhausted", attempts: 3 };
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
/** The payload as the app encodes it, which asking the same occasion again compares. */
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(HumanDecisionPayload));
/** A request as 0.0.17 stored it: the facts and the time it asked ride in the payload. */
const legacy = (cardId: string, createdAt: number) =>
  encodeJson({ ...identity(cardId), kind, createdAt });

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "human-decision-" }), "owner.db");
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

describe("human decision rows from 0.0.17", () => {
  it.effect("move their facts out of the payload and keep their identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const rows = [
          { id: "waiting", status: "suspended", payload: yield* legacy("a", 1_000) },
          { id: "answered", status: "completed", payload: yield* legacy("b", 2_000) },
          { id: "closed", status: "interrupted", payload: yield* legacy("c", 3_000) },
          {
            id: "unreadable",
            status: "suspended",
            payload: yield* encodeJson({
              ...identity("d"),
              kind: { _tag: "Unknown" },
              createdAt: 4_000,
            }),
          },
        ];
        const kindJson = yield* encodeJson(kind);
        const factsMigration = migrations.indexOf(humanDecisionFactsMigration);
        expect(factsMigration).toBeGreaterThanOrEqual(0);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              sqlite.exec("PRAGMA foreign_keys = OFF");
              migrations.slice(0, factsMigration).forEach((step) => sqlite.exec(step));
              sqlite.exec(`PRAGMA user_version = ${factsMigration}`);
              const insert = sqlite.prepare(
                "INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status) VALUES (?, 'HumanDecisionExecution', ?, ?)",
              );
              rows.forEach((row) => insert.run(row.id, row.payload, row.status));
              sqlite.exec(
                "INSERT INTO human_decision_closures VALUES ('closed', 'card_stopped', 'old')",
              );
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.build(
          ownerWorkflowStorageLayer.pipe(Layer.provideMerge(Database.layer(file))),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const sql = Context.get(context, SqlClient.SqlClient);
        const storage = Context.get(context, OwnerWorkflowStorage);
        yield* Effect.gen(function* () {
          expect(
            yield* sqlAll(
              "SELECT execution_id, payload_json, created_at FROM owner_workflow_executions ORDER BY execution_id",
            ),
          ).toEqual([
            {
              execution_id: "answered",
              payload_json: yield* encodePayload(identity("b")),
              created_at: 2_000,
            },
            {
              execution_id: "closed",
              payload_json: yield* encodePayload(identity("c")),
              created_at: 3_000,
            },
            { execution_id: "unreadable", payload_json: rows[3]?.payload, created_at: null },
            {
              execution_id: "waiting",
              payload_json: yield* encodePayload(identity("a")),
              created_at: 1_000,
            },
          ]);
          expect(
            yield* sqlAll(
              "SELECT execution_id, seq, kind_json, observed_at FROM human_decision_facts ORDER BY execution_id",
            ),
          ).toEqual(
            [
              ["answered", 2_000],
              ["closed", 3_000],
              ["waiting", 1_000],
            ].map(([id, at]) => ({
              execution_id: id,
              seq: 1,
              kind_json: kindJson,
              observed_at: at,
            })),
          );
          // Asking the same occasion again is the same request, not a conflicting one.
          expect(
            yield* storage.admit({
              workflowName: "HumanDecisionExecution",
              executionId: "waiting",
              payload: identity("a"),
            }),
          ).toMatchObject({ executionId: "waiting", status: "suspended" });
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});

describe("card decisions about a run whose effects are unknown", () => {
  it.effect("go, and a card that waited on one is ready again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const step = (id: string, status: string) => ({ id, title: id, status });
        const plan = (statuses: ReadonlyArray<readonly [string, string]>) =>
          encodeJson({ summary: "Board", steps: statuses.map(([id, status]) => step(id, status)) });
        const payload = (cardId: string, key: string) =>
          encodeJson({ sessionId: "s", goalInstanceId: "g", cardId, key });
        const uncertain = yield* encodeJson({
          _tag: "UncertainSideEffect",
          runId: "run-0",
          toolNames: [],
        });
        const requests = [
          ["waiting", "a", "suspended", uncertain],
          ["answered", "a", "completed", uncertain],
          ["retry", "b", "suspended", yield* encodeJson(kind)],
          ["other-wait", "c", "suspended", uncertain],
          ["other-retry", "c", "suspended", yield* encodeJson(kind)],
        ] as const;
        const legacyUncertain = yield* encodeJson({
          ...identity("d"),
          kind: { _tag: "UncertainSideEffect", runId: "run-1", toolNames: [] },
          createdAt: 1,
        });
        const before = yield* plan([
          ["a", "human_decision"],
          ["b", "human_decision"],
          ["c", "human_decision"],
          ["d", "in_progress"],
        ]);
        const payloads = yield* Effect.forEach(requests, ([id, cardId]) =>
          payload(cardId, `key:${id}`),
        );
        const step0 = migrations.indexOf(uncertainCardDecisionsMigration);
        expect(step0).toBeGreaterThanOrEqual(0);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              sqlite.exec("PRAGMA foreign_keys = OFF");
              migrations.slice(0, step0).forEach((step) => sqlite.exec(step));
              sqlite.exec(`PRAGMA user_version = ${step0}`);
              sqlite.exec(`
                INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
                INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');
              `);
              sqlite
                .prepare(
                  `INSERT INTO workflow_state_revisions (session_id, phase, plan_json, provenance,
                    created_at, goal_instance_id) VALUES ('s', 'execute', ?, 'recorded', 'old', 'g')`,
                )
                .run(before);
              sqlite.exec(
                "INSERT INTO session_workflows (session_id, revision_id, updated_at) VALUES ('s', 1, 'old')",
              );
              const execution = sqlite.prepare(
                "INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status) VALUES (?, 'HumanDecisionExecution', ?, ?)",
              );
              const facts = sqlite.prepare(
                "INSERT INTO human_decision_facts (execution_id, seq, kind_json, observed_at) VALUES (?, 1, ?, 0)",
              );
              requests.forEach(([id, , status, kindJson], index) => {
                execution.run(id, payloads[index]!, status);
                facts.run(id, kindJson);
              });
              execution.run("legacy", legacyUncertain, "interrupted");
              sqlite.exec(`
                INSERT INTO owner_workflow_deferreds VALUES ('answered', 'HumanDecision/Answer',
                  'HumanDecisionExecution', '{}');
                INSERT INTO owner_workflow_activities VALUES ('answered', 'HumanDecision/ApplyAnswer', 0, 'true');
                INSERT INTO kanban_decision_followups VALUES ('answered', 'g', 'a', 0);
                INSERT INTO workflow_execution_subjects (execution_id, session_id) VALUES
                  ('waiting', 's'), ('retry', 's');
                INSERT INTO kanban_cards (goal_instance_id, card_id, reason) VALUES
                  ('g', 'a', '{"_tag":"UncertainEffect","runId":"run-0"}'),
                  ('g', 'b', '{"_tag":"DeadLettered"}');
                INSERT INTO kanban_card_attempts (goal_instance_id, card_id, attempt_no,
                  goal_version, plan_version, outcome_json, handled, created_at, updated_at) VALUES
                  ('g', 'a', 1, 1, 1, '{"_tag":"Fenced","runId":"run-0"}', 0, 0, 0),
                  ('g', 'b', 1, 1, 1, '{"_tag":"Superseded"}', 1, 0, 0);
              `);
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
              "SELECT execution_id FROM owner_workflow_executions ORDER BY execution_id",
            ),
          ).toEqual([{ execution_id: "other-retry" }, { execution_id: "retry" }]);
          for (const table of [
            "human_decision_facts",
            "owner_workflow_deferreds",
            "owner_workflow_activities",
          ]) {
            expect(yield* sqlAll(`SELECT DISTINCT execution_id FROM ${table} ORDER BY 1`)).toEqual(
              table === "human_decision_facts"
                ? [{ execution_id: "other-retry" }, { execution_id: "retry" }]
                : [],
            );
          }
          expect(yield* sqlAll("SELECT request_id FROM kanban_decision_followups")).toEqual([]);
          expect(yield* sqlAll("SELECT execution_id FROM workflow_execution_subjects")).toEqual([
            { execution_id: "retry" },
          ]);
          // a waited only on the request that went; c still waits on another one.
          expect(
            yield* sqlAll(
              `SELECT s.value ->> '$.id' AS id, s.value ->> '$.status' AS status
               FROM session_workflows w JOIN workflow_state_revisions r ON r.id = w.revision_id,
                 json_each(r.plan_json, '$.steps') s
               WHERE w.session_id = 's' ORDER BY s.key`,
            ),
          ).toEqual([
            { id: "a", status: "ready" },
            { id: "b", status: "human_decision" },
            { id: "c", status: "human_decision" },
            { id: "d", status: "in_progress" },
          ]);
          expect(
            yield* sqlAll(
              `SELECT c.revision_id, c.card_ids_json, r.goal_instance_id, r.author_json
               FROM workflow_board_changes c JOIN workflow_state_revisions r ON r.id = c.revision_id`,
            ),
          ).toEqual([
            { revision_id: 2, card_ids_json: '["a"]', goal_instance_id: "g", author_json: null },
          ]);
          expect(
            yield* sqlAll("SELECT card_id, reason FROM kanban_cards ORDER BY card_id"),
          ).toEqual([
            { card_id: "a", reason: null },
            { card_id: "b", reason: '{"_tag":"DeadLettered"}' },
          ]);
          expect(
            yield* sqlAll(
              "SELECT card_id, outcome_json FROM kanban_card_attempts ORDER BY card_id",
            ),
          ).toEqual([
            {
              card_id: "a",
              outcome_json: '{"_tag":"Failed","failure":{"_tag":"Agent","code":"not_started"}}',
            },
            { card_id: "b", outcome_json: '{"_tag":"Superseded"}' },
          ]);
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
        );
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});
