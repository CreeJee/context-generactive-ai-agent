import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { Database } from "../../src/db/database.ts";
import {
  developerDecisionFactsMigration,
  migrations,
  uncertainCardDecisionsMigration,
} from "../../src/db/migrations.ts";
import { DeveloperDecisionExecution } from "../../src/goal-board/developer-decision.ts";
import {
  DeveloperDecisionPayload,
  developerDecisionWorkflow,
} from "../../src/goal-board/developer-decision-schema.ts";
import {
  BoardStorageFailed,
  GoalTaskAttemptResult,
} from "../../src/goal-board/goal-task-attempts.ts";
import { GoalTaskFailure } from "../../src/goal-board/goal-task-failure-reasons.ts";
import {
  OwnerWorkflowStorage,
  ownerWorkflowStorageLayer,
} from "../../src/workflow/owner-workflow-storage.ts";
import { sqlAll } from "../support/sql.ts";

const identity = (goalTaskId: string) => ({
  sessionId: "s",
  goalInstanceId: "g",
  goalTaskId,
  key: `retry_exhausted:${goalTaskId}`,
});
/** The same request as 0.0.17 named it: a Goal task was a card. */
const legacyIdentity = (cardId: string) => ({
  sessionId: "s",
  goalInstanceId: "g",
  cardId,
  key: `retry_exhausted:${cardId}`,
});
const kind = { _tag: "RetryExhausted", attempts: 3 };
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
/** The payload as the app encodes it, which asking the same occasion again compares. */
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(DeveloperDecisionPayload));
/** A request as 0.0.17 stored it: the facts and the time it asked ride in the payload. */
const legacy = (cardId: string, createdAt: number) =>
  encodeJson({ ...legacyIdentity(cardId), kind, createdAt });

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "developer-decision-" }),
    "owner.db",
  );
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

/** The attempt's result as the engine stores it: an Exit of the workflow's own codec. */
const AttemptExit = Schema.toCodecJson(
  Schema.Exit(GoalTaskAttemptResult, BoardStorageFailed, Schema.Defect()),
);
/** The execution's result: that Exit inside the storage's `Complete`. */
const StoredResult = Schema.fromJsonString(Schema.TaggedStruct("Complete", { exit: AttemptExit }));

describe("developer decision rows from 0.0.17", () => {
  it.effect("move their facts out of the payload and keep their identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const unreadable = { kind: { _tag: "Unknown" }, createdAt: 4_000 };
        const rows = [
          { id: "waiting", status: "suspended", payload: yield* legacy("a", 1_000) },
          { id: "answered", status: "completed", payload: yield* legacy("b", 2_000) },
          { id: "closed", status: "interrupted", payload: yield* legacy("c", 3_000) },
          {
            id: "unreadable",
            status: "suspended",
            payload: yield* encodeJson({ ...legacyIdentity("d"), ...unreadable }),
          },
        ];
        // The facts as the app stores them now, with the kind's case under type.
        const kindJson = yield* encodeJson({ type: "RetryExhausted", attempts: 3 });
        const factsMigration = migrations.indexOf(developerDecisionFactsMigration);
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
              "SELECT payload_json, created_at FROM owner_workflow_executions ORDER BY payload_json ->> '$.goalTaskId'",
            ),
          ).toEqual([
            { payload_json: yield* encodePayload(identity("a")), created_at: 1_000 },
            { payload_json: yield* encodePayload(identity("b")), created_at: 2_000 },
            { payload_json: yield* encodePayload(identity("c")), created_at: 3_000 },
            {
              payload_json: yield* encodeJson({ ...identity("d"), ...unreadable }),
              created_at: null,
            },
          ]);
          expect(
            yield* sqlAll(
              `SELECT e.payload_json ->> '$.goalTaskId' AS goalTask, f.seq, f.kind_json, f.observed_at
               FROM developer_decision_facts f JOIN owner_workflow_executions e USING (execution_id)
               ORDER BY goalTask`,
            ),
          ).toEqual(
            [
              ["a", 1_000],
              ["b", 2_000],
              ["c", 3_000],
            ].map(([goalTask, at]) => ({ goalTask, seq: 1, kind_json: kindJson, observed_at: at })),
          );
          // Asking the same occasion again is the same request, not a conflicting one.
          const executionId = yield* DeveloperDecisionExecution.executionId(identity("a"));
          expect(
            yield* storage.admit({
              workflowName: developerDecisionWorkflow,
              executionId,
              payload: identity("a"),
            }),
          ).toMatchObject({ executionId, status: "suspended" });
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});

describe("decisions about a Goal task's run whose effects are unknown", () => {
  const plan = (statuses: ReadonlyArray<readonly [string, string]>) =>
    encodeJson({
      summary: "Board",
      steps: statuses.map(([id, status]) => ({ id, title: id, status })),
    });
  const uncertain = encodeJson({ _tag: "UncertainSideEffect", runId: "run-0", toolNames: [] });
  /** A person's answer as the request's deferred stores it. */
  const answered = (id: string, answer: { readonly _tag: string; readonly choice: string }) =>
    Effect.map(
      encodeJson({ _tag: "Success", value: answer }),
      (exit) =>
        `INSERT INTO owner_workflow_deferreds VALUES ('${id}', 'HumanDecision/Answer', 'HumanDecisionExecution', '${exit}');`,
    );
  type Request = readonly [id: string, cardId: string, status: string, kindJson: string];

  /**
   * A database one step before the migration, with session `s` on Goal `g` showing `goalTasks`,
   * their requests and `fixture` SQL; then the app opens it and `check` reads what it migrated.
   */
  const migrated = <E>(input: {
    readonly goalTasks: ReadonlyArray<readonly [string, string]>;
    readonly requests: ReadonlyArray<Request>;
    readonly fixture: string;
    readonly check: Effect.Effect<void, E, SqlClient.SqlClient>;
  }) =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      const before = yield* plan(input.goalTasks);
      const payloads = yield* Effect.forEach(
        input.requests,
        ([id, cardId]) =>
          encodeJson({ sessionId: "s", goalInstanceId: "g", cardId, key: `key:${id}` }),
        { concurrency: 1 },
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
            input.requests.forEach(([id, , status, kindJson], index) => {
              execution.run(id, payloads[index], status);
              facts.run(id, kindJson);
            });
            sqlite.exec(input.fixture);
          }),
        (sqlite) => Effect.sync(() => sqlite.close()),
      );

      const scope = yield* Scope.make();
      const context = yield* Layer.build(Database.layer(file)).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      yield* input.check.pipe(
        Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
      );
      yield* Scope.close(scope, Exit.void);
    });

  const board = sqlAll(
    `SELECT c.value ->> '$.id' AS id, c.value ->> '$.status' AS status
     FROM session_workflows w JOIN workflow_state_revisions r ON r.id = w.revision_id,
       json_each(r.plan_json, '$.goalTasks') c
     WHERE w.session_id = 's' ORDER BY c.key`,
  );
  const boardChanges = sqlAll(
    `SELECT c.revision_id, c.goal_task_ids_json, r.goal_instance_id, r.author_json
     FROM workflow_board_changes c JOIN workflow_state_revisions r ON r.id = c.revision_id`,
  );
  /** The requests `table` holds rows of, by their occasion: a later step gives them new ids. */
  const requestsIn = (table: string) =>
    Effect.map(
      sqlAll(
        `SELECT DISTINCT e.payload_json ->> '$.key' AS key
         FROM ${table} t LEFT JOIN owner_workflow_executions e USING (execution_id) ORDER BY key`,
      ),
      (rows) => rows.map(({ key }) => key),
    );

  it.effect("go, and a Goal task that waited on one is ready again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const uncertainJson = yield* uncertain;
        const retryJson = yield* encodeJson(kind);
        const legacyUncertain = yield* encodeJson({
          ...legacyIdentity("d"),
          kind: { _tag: "UncertainSideEffect", runId: "run-1", toolNames: [] },
          createdAt: 1,
        });
        yield* migrated({
          goalTasks: [
            ["a", "human_decision"],
            ["b", "human_decision"],
            ["c", "human_decision"],
            ["d", "in_progress"],
          ],
          requests: [
            ["waiting", "a", "suspended", uncertainJson],
            ["answered", "a", "completed", uncertainJson],
            ["retry", "b", "suspended", retryJson],
            ["other-wait", "c", "suspended", uncertainJson],
            ["other-retry", "c", "suspended", retryJson],
          ],
          fixture: `
            INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status)
              VALUES ('legacy', 'HumanDecisionExecution', '${legacyUncertain}', 'interrupted');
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
          `,
          check: Effect.gen(function* () {
            const left = ["key:other-retry", "key:retry"];
            expect(yield* requestsIn("owner_workflow_executions")).toEqual(left);
            expect(yield* requestsIn("developer_decision_facts")).toEqual(left);
            expect(yield* requestsIn("owner_workflow_deferreds")).toEqual([]);
            expect(yield* requestsIn("owner_workflow_activities")).toEqual([]);
            expect(yield* sqlAll("SELECT request_id FROM developer_decision_followups")).toEqual(
              [],
            );
            expect(yield* requestsIn("workflow_execution_subjects")).toEqual(["key:retry"]);
            // a waited only on the request that went; c still waits on another one.
            expect(yield* board).toEqual([
              { id: "a", status: "ready" },
              { id: "b", status: "developer_decision" },
              { id: "c", status: "developer_decision" },
              { id: "d", status: "in_progress" },
            ]);
            expect(yield* boardChanges).toEqual([
              {
                revision_id: 2,
                goal_task_ids_json: '["a"]',
                goal_instance_id: "g",
                author_json: null,
              },
            ]);
            expect(
              yield* sqlAll("SELECT goal_task_id, reason FROM goal_tasks ORDER BY goal_task_id"),
            ).toEqual([
              { goal_task_id: "a", reason: null },
              { goal_task_id: "b", reason: '{"type":"DeadLettered"}' },
            ]);
            expect(
              yield* sqlAll(
                "SELECT goal_task_id, result_json FROM goal_task_attempts ORDER BY goal_task_id",
              ),
            ).toEqual([
              {
                goal_task_id: "a",
                result_json: '{"type":"Failed","failure":{"type":"Agent","code":"not_started"}}',
              },
              { goal_task_id: "b", result_json: '{"type":"Superseded"}' },
            ]);
          }),
        });
      }),
    ),
  );

  it.effect("answered before the Goal task moved, move it as the answer said", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const uncertainJson = yield* uncertain;
        const retryJson = yield* encodeJson(kind);
        const answers = yield* Effect.all(
          [
            answered("go-on", { _tag: "UncertainSideEffect", choice: "continue" }),
            answered("halt", { _tag: "UncertainSideEffect", choice: "stop" }),
            answered("g-retry", { _tag: "RetryExhausted", choice: "stop" }),
          ],
          { concurrency: 1 },
        );
        yield* migrated({
          goalTasks: [
            ["e", "human_decision"],
            ["f", "human_decision"],
            ["g", "human_decision"],
          ],
          requests: [
            ["go-on", "e", "suspended", uncertainJson],
            ["halt", "f", "suspended", uncertainJson],
            ["g-wait", "g", "suspended", uncertainJson],
            ["g-retry", "g", "suspended", retryJson],
          ],
          fixture: answers.join("\n"),
          check: Effect.gen(function* () {
            // g's other request was answered too, but its move has not run: it still moves g.
            expect(yield* board).toEqual([
              { id: "e", status: "ready" },
              { id: "f", status: "blocked" },
              { id: "g", status: "developer_decision" },
            ]);
            expect(yield* boardChanges).toEqual([
              {
                revision_id: 2,
                goal_task_ids_json: '["e","f"]',
                goal_instance_id: "g",
                author_json: null,
              },
            ]);
            expect(yield* requestsIn("owner_workflow_executions")).toEqual(["key:g-retry"]);
            expect(yield* requestsIn("owner_workflow_deferreds")).toEqual(["key:g-retry"]);
          }),
        });
      }),
    ),
  );
});

describe("Goal task attempt workflows that ended Fenced", () => {
  const notStarted = Exit.succeed(
    GoalTaskAttemptResult.cases.Failed.make({
      failure: GoalTaskFailure.cases.Agent.make({ code: "not_started" }),
    }),
  );

  it.effect("read as an agent that never started", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const fenced = { _tag: "Success", value: { _tag: "Fenced", runId: "run-0" } };
        const exitJson = yield* encodeJson(fenced);
        const resultJson = yield* encodeJson({ _tag: "Complete", exit: fenced });
        const step0 = migrations.indexOf(uncertainCardDecisionsMigration);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              sqlite.exec("PRAGMA foreign_keys = OFF");
              migrations.slice(0, step0).forEach((step) => sqlite.exec(step));
              sqlite.exec(`PRAGMA user_version = ${step0}`);
              sqlite
                .prepare(
                  "INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status, result_json) VALUES (?, 'KanbanCardAttempt', '{}', ?, ?)",
                )
                .run("ended", "completed", resultJson);
              sqlite
                .prepare(
                  "INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json, status) VALUES ('cut', 'KanbanCardAttempt', '{}', 'running')",
                )
                .run();
              sqlite
                .prepare(
                  "INSERT INTO owner_workflow_deferreds VALUES (?, 'DurableQueue/KanbanCard/item', 'KanbanCardAttempt', ?)",
                )
                .run("cut", exitJson);
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const scope = yield* Scope.make();
        const context = yield* Layer.build(Database.layer(file)).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        yield* Effect.gen(function* () {
          const [deferred] = yield* sqlAll("SELECT exit_json FROM owner_workflow_deferreds");
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AttemptExit))(
              deferred?.exit_json,
            ),
          ).toEqual(notStarted);
          const [execution] = yield* sqlAll(
            "SELECT result_json FROM owner_workflow_executions WHERE execution_id = 'ended'",
          );
          expect(
            (yield* Schema.decodeUnknownEffect(StoredResult)(execution?.result_json)).exit,
          ).toEqual(notStarted);
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
        );
        yield* Scope.close(scope, Exit.void);
      }),
    ),
  );
});
