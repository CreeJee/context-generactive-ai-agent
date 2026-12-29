import { Effect, Option, Predicate, Record, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Workflow } from "effect/workflow";
import { fingerprint, legacyFingerprint, modelHandoffNamespace } from "../agent/handoff-state.ts";
import { JsonValue } from "../json.ts";
import {
  rewriteFieldsInText,
  rewriteStoredJson,
  type StoredColumn,
  withRevisionsOpen,
} from "./stored-json.ts";

/**
 * The part of the step that gives what is stored the vocabulary's names which SQL cannot do: the
 * names inside JSON, at any depth, and the execution ids that hash a workflow's name. The names are
 * listed as releases wrote them, apart from the schemas, which may change after this step.
 */

type Renames = Readonly<Record<string, string>>;

/** The names one column's JSON changes: field names, and values by the field that holds them. */
interface StoredNames {
  readonly fields: Renames;
  readonly values: Readonly<Record<string, Renames>>;
}

const renamed = (renames: Renames, name: string) =>
  Option.getOrElse(Record.get(renames, name), () => name);

const renameInText = ({ fields, values }: StoredNames) =>
  rewriteFieldsInText(([key, value]) => [
    [
      renamed(fields, key),
      Predicate.isString(value)
        ? renamed(
            Option.getOrElse(Record.get(values, key), () => ({})),
            value,
          )
        : value,
    ],
  ]);

/** The texts that a row holding one of these names has; the stores write JSON without spaces. */
const holding = ({ fields, values }: StoredNames) => [
  ...Object.keys(fields).map((field) => `"${field}":`),
  ...Object.entries(values).flatMap(([field, renames]) =>
    Object.keys(renames).map((value) => `"${field}":"${value}"`),
  ),
];

const goalNames: StoredNames = { fields: { outcomes: "expectedResults" }, values: {} };
const authorNames: StoredNames = { fields: {}, values: { type: { Orchestrator: "Run" } } };
const planNames: StoredNames = {
  fields: { ...goalNames.fields, humanDecision: "developerDecision" },
  values: { ...authorNames.values, status: { human_decision: "developer_decision" } },
};
const decisionNames: StoredNames = {
  fields: { check: "verification", glossaryChanges: "vocabularyChanges" },
  values: { type: { SpecCheckRejected: "SpecVerificationRejected" } },
};
/** A verifier's rejection, and what holds one. */
const verdictNames: StoredNames = {
  fields: { specCheck: "specVerification", check: "verification" },
  values: {},
};

/** A stored Plan with the names of now, for the older step that reads Plans with today's schema. */
export const planWithCurrentNames = renameInText(planNames);

interface NamedColumn extends StoredColumn {
  readonly names: StoredNames;
}

const decisions = { column: "workflow_name", value: "DeveloperDecisionExecution" };
const cardAttempts = { column: "workflow_name", value: "KanbanCardAttempt" };
const namedColumns: ReadonlyArray<NamedColumn> = [
  { table: "workflow_state_revisions", column: "goal_json", names: goalNames },
  { table: "workflow_state_revisions", column: "plan_json", names: planNames },
  { table: "workflow_state_revisions", column: "author_json", names: authorNames },
  { table: "workflow_new_goal_requests", column: "payload_json", names: goalNames },
  { table: "board_change_requests", column: "change_json", names: planNames },
  { table: "developer_decision_facts", column: "kind_json", names: decisionNames },
  {
    table: "owner_workflow_executions",
    column: "result_json",
    where: decisions,
    names: decisionNames,
  },
  {
    table: "owner_workflow_deferreds",
    column: "exit_json",
    where: decisions,
    names: decisionNames,
  },
  { table: "kanban_card_attempts", column: "result_json", names: verdictNames },
  { table: "kanban_cards", column: "reason", names: verdictNames },
  { table: "kanban_goal_schedules", column: "merge_json", names: verdictNames },
  {
    table: "owner_workflow_executions",
    column: "result_json",
    where: cardAttempts,
    names: verdictNames,
  },
  {
    table: "owner_workflow_deferreds",
    column: "exit_json",
    where: cardAttempts,
    names: verdictNames,
  },
];

/** The decision workflow as this step names it: its execution id hashes the name and these fields. */
const DeveloperDecision = Workflow.make("DeveloperDecisionExecution", {
  payload: Schema.Struct({
    sessionId: Schema.String,
    goalInstanceId: Schema.String,
    cardId: Schema.String,
    key: Schema.String,
  }),
  idempotencyKey: ({ sessionId, goalInstanceId, cardId, key }) =>
    [sessionId, goalInstanceId, cardId, key].join("\u0000"),
});
const DecisionRow = Schema.Struct({ execution_id: Schema.String, payload_json: Schema.String });
const decodeDecision = Schema.decodeOption(Schema.fromJsonString(DeveloperDecision.payloadSchema));

/** Every column that holds a decision request's id. */
const decisionIdColumns = [
  { table: "owner_workflow_executions", column: "execution_id" },
  { table: "owner_workflow_deferreds", column: "execution_id" },
  { table: "owner_workflow_activities", column: "execution_id" },
  { table: "owner_workflow_clocks", column: "execution_id" },
  { table: "workflow_execution_subjects", column: "execution_id" },
  { table: "developer_decision_facts", column: "execution_id" },
  { table: "developer_decision_closures", column: "execution_id" },
  { table: "kanban_decision_followups", column: "request_id" },
] as const;

/**
 * Gives each decision request the id its renamed workflow gives it, so asking the same occasion
 * again finds it, and one a board still waits for resumes. No one can ask for a request without
 * these fields, so one keeps its id.
 */
const moveDecisionIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: DecisionRow,
    execute: () => sql`SELECT execution_id, payload_json FROM owner_workflow_executions
      WHERE workflow_name = ${decisions.value}`,
  })();
  yield* Effect.forEach(
    rows.flatMap(({ execution_id: before, payload_json: json }) =>
      Option.toArray(Option.map(decodeDecision(json), (payload) => ({ before, payload }))),
    ),
    ({ before, payload }) =>
      Effect.gen(function* () {
        const after = yield* DeveloperDecision.executionId(payload);
        yield* Effect.forEach(
          decisionIdColumns,
          ({ table, column }) =>
            sql`UPDATE ${sql(table)} SET ${sql(column)} = ${after} WHERE ${sql(column)} = ${before}`,
          { discard: true, concurrency: 1 },
        );
        yield* sql`UPDATE kanban_goal_schedules
          SET merge_json = json_set(merge_json, '$.requestId', ${after})
          WHERE merge_json ->> '$.requestId' = ${before}`;
      }),
    { discard: true, concurrency: 1 },
  );
});

const MessageRow = Schema.Struct({
  id: Schema.Int,
  thread_id: Schema.String,
  message: Schema.String,
});
const appNoteInText = renameInText({ fields: { orchestrator: "appNote" }, values: {} });
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(JsonValue));

/**
 * Renames the note on the messages the app itself sent. A model handoff finds the message it was
 * made after by a hash of the message, so a handoff made after one of these gets its new hash.
 */
const renameAppNotes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sent = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: MessageRow,
    execute: () => sql`SELECT rowid AS id, thread_id, message FROM chat_thread_messages
      WHERE instr(message, '"orchestrator":') > 0 AND message -> '$.orchestrator' IS NOT NULL`,
  })();
  yield* Effect.forEach(
    sent,
    ({ id, thread_id: threadId, message }) =>
      Effect.gen(function* () {
        const after = appNoteInText(message);
        const old = yield* decodeMessage(message);
        const current = yield* decodeMessage(after);
        yield* sql`UPDATE chat_thread_messages SET message = ${after} WHERE rowid = ${id}`;
        yield* Effect.forEach(
          [fingerprint, legacyFingerprint],
          (
            hash,
          ) => sql`UPDATE chat_metadata SET value = json_set(value, '$.anchor', ${hash(current)})
            WHERE namespace = ${modelHandoffNamespace} AND key = ${threadId}
              AND value ->> '$.anchor' = ${hash(old)}`,
          { discard: true, concurrency: 1 },
        );
      }),
    { discard: true, concurrency: 1 },
  );
});

/** Runs with `vocabularyNamesMigration`, after its SQL named the tables, columns and workflow. */
export const migrateVocabularyNames = Effect.fn("Database.migrateVocabularyNames")(function* () {
  yield* withRevisionsOpen(
    Effect.forEach(
      namedColumns,
      ({ names, ...stored }) =>
        rewriteStoredJson({ stored, holding: holding(names), rewrite: renameInText(names) }),
      { discard: true, concurrency: 1 },
    ),
  );
  yield* moveDecisionIds;
  yield* renameAppNotes;
});
