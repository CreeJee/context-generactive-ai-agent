import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema, Scope } from "effect";
import { DatabaseSync } from "node:sqlite";
import { SqlClient } from "effect/sql";
import { describe, expect } from "vite-plus/test";
import { Database } from "../../src/db/database.ts";
import {
  developerDecisionValuesMigration,
  developerDecisionFactsMigration,
  migrations,
  uncertainCardDecisionsMigration,
} from "../../src/db/migrations.ts";
import { CardAttemptOutcome, KanbanStorageFailed } from "../../src/kanban/card-attempts.ts";
import { CardFailure, VerdictFailure } from "../../src/kanban/failures.ts";
import { DeveloperDecisionPayload } from "../../src/kanban/developer-decision-schema.ts";
import {
  OwnerWorkflowStorage,
  ownerWorkflowStorageLayer,
} from "../../src/workflow/owner-workflow-storage.ts";
import { UserChange } from "../../src/workflow/contracts.ts";
import { sqlAll } from "../support/sql.ts";

const identity = (cardId: string) => ({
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
  encodeJson({ ...identity(cardId), kind, createdAt });

const tempFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "developer-decision-" }),
    "owner.db",
  );
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

/** The attempt's outcome as the engine stores it: an Exit of the workflow's own codec. */
const AttemptExit = Schema.toCodecJson(
  Schema.Exit(CardAttemptOutcome, KanbanStorageFailed, Schema.Defect()),
);
/** The execution's result: that Exit inside the storage's `Complete`. */
const StoredResult = Schema.fromJsonString(Schema.TaggedStruct("Complete", { exit: AttemptExit }));

describe("developer decision rows from 0.0.17", () => {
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
   * A database one step before the migration, with session `s` on Goal `g` showing `cards`, the
   * card requests and `fixture` SQL; then the app opens it and `check` reads what it migrated.
   */
  const migrated = <E>(input: {
    readonly cards: ReadonlyArray<readonly [string, string]>;
    readonly requests: ReadonlyArray<Request>;
    readonly fixture: string;
    readonly check: Effect.Effect<void, E, SqlClient.SqlClient>;
  }) =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      const before = yield* plan(input.cards);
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
    `SELECT s.value ->> '$.id' AS id, s.value ->> '$.status' AS status
     FROM session_workflows w JOIN workflow_state_revisions r ON r.id = w.revision_id,
       json_each(r.plan_json, '$.steps') s
     WHERE w.session_id = 's' ORDER BY s.key`,
  );
  const boardChanges = sqlAll(
    `SELECT c.revision_id, c.card_ids_json, r.goal_instance_id, r.author_json
     FROM workflow_board_changes c JOIN workflow_state_revisions r ON r.id = c.revision_id`,
  );

  it.effect("go, and a card that waited on one is ready again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const uncertainJson = yield* uncertain;
        const retryJson = yield* encodeJson(kind);
        const legacyUncertain = yield* encodeJson({
          ...identity("d"),
          kind: { _tag: "UncertainSideEffect", runId: "run-1", toolNames: [] },
          createdAt: 1,
        });
        yield* migrated({
          cards: [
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
              expect(
                yield* sqlAll(`SELECT DISTINCT execution_id FROM ${table} ORDER BY 1`),
              ).toEqual(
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
            expect(yield* board).toEqual([
              { id: "a", status: "ready" },
              { id: "b", status: "human_decision" },
              { id: "c", status: "human_decision" },
              { id: "d", status: "in_progress" },
            ]);
            expect(yield* boardChanges).toEqual([
              { revision_id: 2, card_ids_json: '["a"]', goal_instance_id: "g", author_json: null },
            ]);
            expect(
              yield* sqlAll("SELECT card_id, reason FROM kanban_cards ORDER BY card_id"),
            ).toEqual([
              { card_id: "a", reason: null },
              { card_id: "b", reason: '{"type":"DeadLettered"}' },
            ]);
            expect(
              yield* sqlAll(
                "SELECT card_id, outcome_json FROM kanban_card_attempts ORDER BY card_id",
              ),
            ).toEqual([
              {
                card_id: "a",
                outcome_json: '{"type":"Failed","failure":{"type":"Agent","code":"not_started"}}',
              },
              { card_id: "b", outcome_json: '{"type":"Superseded"}' },
            ]);
          }),
        });
      }),
    ),
  );

  it.effect("answered before the card moved, move the card as the answer said", () =>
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
          cards: [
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
              { id: "g", status: "human_decision" },
            ]);
            expect(yield* boardChanges).toEqual([
              {
                revision_id: 2,
                card_ids_json: '["e","f"]',
                goal_instance_id: "g",
                author_json: null,
              },
            ]);
            expect(
              yield* sqlAll(
                "SELECT execution_id FROM owner_workflow_executions ORDER BY execution_id",
              ),
            ).toEqual([{ execution_id: "g-retry" }]);
            expect(yield* sqlAll("SELECT execution_id FROM owner_workflow_deferreds")).toEqual([
              { execution_id: "g-retry" },
            ]);
          }),
        });
      }),
    ),
  );
});

describe("card attempt workflows that ended Fenced", () => {
  const notStarted = Exit.succeed(
    CardAttemptOutcome.cases.Failed.make({
      failure: CardFailure.cases.Agent.make({ code: "not_started" }),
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

describe("values 0.11.4 stored under human_decision that no reader converts", () => {
  it.effect("read under their developer decision names, and prose keeps its words", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* tempFile;
        const note = `the note says "human_decision"`;
        const stopped = { type: "Stopped", cardStatus: "human_decision" };
        const outcomes = [
          yield* encodeJson(stopped),
          yield* encodeJson({
            type: "Failed",
            failure: { type: "Verification", verdict: { type: "Rejected", note } },
          }),
        ];
        const exitJson = yield* encodeJson({ _tag: "Success", value: stopped });
        const resultJson = yield* encodeJson({
          _tag: "Complete",
          exit: { _tag: "Success", value: stopped },
        });
        const change = yield* encodeJson({
          type: "Edit",
          patch: { title: note, humanDecision: "pick a store" },
        });
        const step = migrations.indexOf(developerDecisionValuesMigration);
        expect(step).toBeGreaterThanOrEqual(0);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (sqlite) =>
            Effect.sync(() => {
              sqlite.exec("PRAGMA foreign_keys = OFF");
              migrations.slice(0, step).forEach((each) => sqlite.exec(each));
              sqlite.exec(`PRAGMA user_version = ${step};
                INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/test', 'test', 'old');
                INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', 'old');`);
              const attempt = sqlite.prepare(`INSERT INTO kanban_card_attempts (goal_instance_id,
                card_id, attempt_no, goal_version, plan_version, outcome_json, handled, created_at,
                updated_at) VALUES ('g', 'a', ?, 1, 1, ?, 1, 0, 0)`);
              outcomes.forEach((outcome, index) => attempt.run(index + 1, outcome));
              sqlite
                .prepare(
                  `INSERT INTO owner_workflow_executions (execution_id, workflow_name, payload_json,
                    status, result_json) VALUES ('ended', 'KanbanCardAttempt', '{}', 'completed', ?)`,
                )
                .run(resultJson);
              sqlite
                .prepare(
                  `INSERT INTO owner_workflow_deferreds
                    VALUES ('ended', 'DurableQueue/KanbanCard/item', 'KanbanCardAttempt', ?)`,
                )
                .run(exitJson);
              sqlite
                .prepare(
                  `INSERT INTO board_change_requests (session_id, card_id, plan_version,
                    change_json, created_at) VALUES ('s', 'a', 1, ?, 'old')`,
                )
                .run(change);
            }),
          (sqlite) => Effect.sync(() => sqlite.close()),
        );

        const context = yield* Layer.build(Database.layer(file));
        yield* Effect.gen(function* () {
          const waiting = CardAttemptOutcome.cases.Stopped.make({
            cardStatus: "developer_decision",
          });
          const Outcome = Schema.fromJsonString(CardAttemptOutcome);
          const attempts = yield* sqlAll(
            "SELECT outcome_json FROM kanban_card_attempts ORDER BY attempt_no",
          );
          expect(
            yield* Effect.forEach(
              attempts,
              ({ outcome_json }) => Schema.decodeUnknownEffect(Outcome)(outcome_json),
              { concurrency: 1 },
            ),
          ).toEqual([
            waiting,
            CardAttemptOutcome.cases.Failed.make({
              failure: CardFailure.cases.Verification.make({
                verdict: VerdictFailure.cases.Rejected.make({ note }),
              }),
            }),
          ]);
          const [execution] = yield* sqlAll("SELECT result_json FROM owner_workflow_executions");
          expect(
            (yield* Schema.decodeUnknownEffect(StoredResult)(execution?.result_json)).exit,
          ).toEqual(Exit.succeed(waiting));
          const [deferred] = yield* sqlAll("SELECT exit_json FROM owner_workflow_deferreds");
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AttemptExit))(
              deferred?.exit_json,
            ),
          ).toEqual(Exit.succeed(waiting));
          const [request] = yield* sqlAll("SELECT change_json FROM board_change_requests");
          expect(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(UserChange))(
              request?.change_json,
            ),
          ).toEqual(
            UserChange.cases.Edit.make({
              patch: { title: note, developerDecision: "pick a store" },
            }),
          );
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient)),
        );
      }),
    ),
  );
});
