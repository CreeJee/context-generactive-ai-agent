import { Effect, flow, Option, Predicate, Record, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { fingerprint, legacyFingerprint, modelHandoffNamespace } from "../agent/handoff-state.ts";
import { JsonValue } from "../json.ts";
import { boardRunIdSql } from "./migrations.ts";
import { moveRenamedWorkflows } from "./renamed-workflows.ts";
import {
  rewriteFieldsInText,
  rewriteObjectsInText,
  rewriteStoredJson,
  type StoredColumn,
  withRevisionsOpen,
} from "./stored-json.ts";

/**
 * The part of the step that gives what is stored the vocabulary's names which SQL cannot do: the
 * names inside JSON, at any depth, and the calls of the renamed tools. The names are listed as
 * releases wrote them, apart from the schemas, which may change after this step.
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

/** The names a row to rewrite holds one of. What stands around them, a model's JSON may space. */
const holding = ({ fields, values }: StoredNames) =>
  [...Object.keys(fields), ...Object.values(values).flatMap(Object.keys)].map(
    (name) => `"${name}"`,
  );

const goalNames: StoredNames = { fields: { outcomes: "expectedResults" }, values: {} };
const authorNames: StoredNames = { fields: {}, values: { type: { Orchestrator: "Run" } } };
const cardStatusNames = { human_decision: "developer_decision" };
const cardNames: StoredNames = {
  fields: {
    ...goalNames.fields,
    humanDecision: "developerDecision",
    steps: "cards",
    step: "card",
    stepId: "cardId",
  },
  values: { status: cardStatusNames },
};
const planNames: StoredNames = {
  fields: cardNames.fields,
  values: { ...cardNames.values, ...authorNames.values },
};
const decisionNames: StoredNames = {
  fields: { check: "verification", glossaryChanges: "vocabularyChanges" },
  values: { type: { SpecCheckRejected: "SpecVerificationRejected" } },
};
/** A verifier's rejection, and what holds one: a card attempt also says where it left the card. */
const verdictNames: StoredNames = {
  fields: { specCheck: "specVerification", check: "verification" },
  values: { cardStatus: cardStatusNames },
};

/** How a card attempt's execution ended: a verdict, or the storage failure that stopped it. */
const attemptEndNames: StoredNames = {
  fields: verdictNames.fields,
  values: { ...verdictNames.values, _tag: { KanbanStorageFailed: "BoardStorageFailed" } },
};

/** A stored Plan with the names of now, for the older step that reads Plans with today's schema. */
export const planWithCurrentNames = renameInText(planNames);

interface NamedColumn extends StoredColumn {
  readonly names: StoredNames;
}

const decisions = { column: "workflow_name", value: "DeveloperDecisionExecution" };
const cardAttempts = { column: "workflow_name", value: "CardAttemptExecution" };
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
  { table: "card_attempts", column: "result_json", names: verdictNames },
  { table: "board_cards", column: "reason", names: verdictNames },
  { table: "goal_schedules", column: "merge_json", names: verdictNames },
  {
    table: "owner_workflow_executions",
    column: "result_json",
    where: cardAttempts,
    names: attemptEndNames,
  },
  {
    table: "owner_workflow_deferreds",
    column: "exit_json",
    where: cardAttempts,
    names: attemptEndNames,
  },
];

interface RenamedTool {
  readonly before: string;
  readonly after: string;
  /** The names its arguments changed too. */
  readonly names?: StoredNames;
}
const renamedTools: ReadonlyArray<RenamedTool> = [
  {
    before: "save_project_terms",
    after: "edit_vocabulary",
    names: { fields: { terms: "entries", term: "koreanName" }, values: {} },
  },
  { before: "save_project_commands", after: "edit_project_commands" },
  { before: "update_memo", after: "edit_memo" },
  { before: "start_new_goal", after: "start_new_goal", names: goalNames },
  { before: "update_goal", after: "write_goal", names: goalNames },
  {
    before: "edit_goal",
    after: "edit_goal",
    names: {
      fields: { outcome: "expectedResult", outcomeId: "expectedResultId" },
      values: {
        action: {
          add_outcome: "add_expected_result",
          edit_outcome: "edit_expected_result",
          remove_outcome: "remove_expected_result",
        },
      },
    },
  },
  { before: "update_plan", after: "write_plan", names: cardNames },
  {
    before: "edit_plan",
    after: "edit_plan",
    names: {
      fields: cardNames.fields,
      values: { ...cardNames.values, list: goalNames.fields },
    },
  },
  { before: "read_kanban_board", after: "read_goal_board" },
  {
    before: "edit_kanban_board",
    after: "edit_goal_board",
    names: {
      fields: cardNames.fields,
      values: {
        action: { settle_change_request: "resolve_change_request", recheck: "reverify" },
        from: cardStatusNames,
        to: cardStatusNames,
      },
    },
  },
  { before: "read_goal_questions", after: "read_domain_questions" },
  {
    before: "edit_goal_questions",
    after: "edit_domain_questions",
    names: {
      fields: {},
      values: {
        action: {
          record_assumption: "record_agent_assumption",
          delete_assumption: "delete_agent_assumption",
        },
      },
    },
  },
  { before: "record_assumption", after: "record_agent_assumption" },
  {
    before: "edit_wiki_overlay",
    after: "edit_wiki_overlay",
    names: {
      fields: { term: "entry", domainTerm: "koreanName", codeTerm: "englishName" },
      values: { action: { put: "save" }, kind: { glossary_term: "vocabulary_entry" } },
    },
  },
];

/** Renames the calls a run keeps while it is at work, and their arguments. */
const renameRunningCalls = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(
    renamedTools,
    ({ before, after, names }) =>
      Effect.andThen(
        names === undefined
          ? Effect.void
          : rewriteStoredJson({
              stored: {
                table: "run_tool_calls",
                column: "arguments",
                where: { column: "name", value: before },
              },
              holding: holding(names),
              rewrite: renameInText(names),
            }),
        sql`UPDATE run_tool_calls SET name = ${after} WHERE name = ${before}`,
      ),
    { discard: true, concurrency: 1 },
  );
});

const LoggedCall = Schema.Struct({
  cursor: Schema.Int,
  run_id: Schema.String,
  call_id: Schema.String,
});
const LoggedArguments = Schema.Struct({ cursor: Schema.Int, delta: Schema.String });

/**
 * Renames the calls in the logs of runs, which a page that rejoins one reads for a few minutes
 * after it ended. A call's arguments are logged in pieces, so its first piece gets them whole; the
 * others hold no event, as an entry a later one replaced does.
 */
const renameLoggedCalls = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const callsOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: LoggedCall,
    execute: (tool) => sql`SELECT cursor, run_id, event_json ->> '$.toolCallId' AS call_id
      FROM workflow_run_log_entries
      WHERE event_json ->> '$.type' = 'TOOL_CALL_START'
        AND event_json ->> '$.toolCallName' = ${tool}`,
  });
  const argumentsOf = SqlSchema.findAll({
    Request: LoggedCall,
    Result: LoggedArguments,
    execute: (call) => sql`SELECT cursor, event_json ->> '$.delta' AS delta
      FROM workflow_run_log_entries
      WHERE run_id = ${call.run_id} AND event_json ->> '$.type' = 'TOOL_CALL_ARGS'
        AND event_json ->> '$.toolCallId' = ${call.call_id}
      ORDER BY cursor`,
  });
  const renameArguments = (rewrite: (text: string) => string) =>
    Effect.fnUntraced(function* (call: typeof LoggedCall.Type) {
      const pieces = yield* argumentsOf(call);
      const written = pieces.map(({ delta }) => delta).join("");
      const after = rewrite(written);
      if (after === written) return;
      yield* Effect.forEach(
        pieces,
        ({ cursor }, index) =>
          index === 0
            ? sql`UPDATE workflow_run_log_entries
                SET event_json = json_set(event_json, '$.delta', ${after}) WHERE cursor = ${cursor}`
            : sql`UPDATE workflow_run_log_entries SET event_json = 'null' WHERE cursor = ${cursor}`,
        { discard: true, concurrency: 1 },
      );
    });
  yield* Effect.forEach(
    renamedTools,
    ({ before, after, names }) =>
      Effect.gen(function* () {
        const calls = yield* callsOf(before);
        if (names !== undefined)
          yield* Effect.forEach(calls, renameArguments(renameInText(names)), {
            discard: true,
            concurrency: 1,
          });
        yield* Effect.forEach(
          calls,
          ({ cursor }) => sql`UPDATE workflow_run_log_entries
            SET event_json = json_set(event_json, '$.toolCallName', ${after})
            WHERE cursor = ${cursor}`,
          { discard: true, concurrency: 1 },
        );
      }),
    { discard: true, concurrency: 1 },
  );
});

const MessageRow = Schema.Struct({
  id: Schema.Int,
  thread_id: Schema.String,
  message: Schema.String,
});
/** What the app writes around a message it sends, before this step and after it. */
const appFrames = {
  before: {
    start: "<orchestrator>\nThe app's orchestrator sent this message, not the user.",
    end: "\n</orchestrator>",
  },
  after: {
    start: "<app_message>\nThe app sent this message, not the user.",
    end: "\n</app_message>",
  },
};
/** The message with the app's frame of now; what the frame holds stays as it was sent. */
const reframed = (content: string) =>
  content.startsWith(appFrames.before.start) && content.endsWith(appFrames.before.end)
    ? `${appFrames.after.start}${content.slice(
        appFrames.before.start.length,
        -appFrames.before.end.length,
      )}${appFrames.after.end}`
    : content;
/** Only a message with the app's note is the app's; another may quote the frame. */
const renameInAppMessage = rewriteObjectsInText((object) =>
  Object.hasOwn(object, "orchestrator")
    ? Object.fromEntries(
        Object.entries(object).map(([key, value]) =>
          key === "orchestrator"
            ? ["appNote", value]
            : [key, key === "content" && Predicate.isString(value) ? reframed(value) : value],
        ),
      )
    : object,
);

const callRewrites = Object.fromEntries(
  renamedTools.map(({ before, after, names }) => [
    before,
    { after, inArguments: names === undefined ? (text: string) => text : renameInText(names) },
  ]),
);
/**
 * Gives the calls of the renamed tools their names of now, and their arguments the names the tools
 * take now: the model writes its next call as the ones it reads.
 */
const renameCalls = rewriteObjectsInText((object) =>
  Option.match(
    Option.flatMap(Option.liftPredicate(object["name"], Predicate.isString), (name) =>
      Record.get(callRewrites, name),
    ),
    {
      onNone: () => object,
      onSome: ({ after, inArguments }) =>
        Object.hasOwn(object, "arguments")
          ? Record.map(object, (value, key) =>
              key === "name"
                ? after
                : key === "arguments" && Predicate.isString(value)
                  ? inArguments(value)
                  : value,
            )
          : object,
    },
  ),
);
const renameInMessage = flow(renameInAppMessage, renameCalls);
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(JsonValue));

/**
 * Renames what the app wrote in a conversation's messages: the note and the frame of the messages
 * it sent, and the calls of the renamed tools. A model handoff finds the message it was made after
 * by a hash of the message, so a handoff made after one of these gets its new hash.
 */
const renameInMessages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: MessageRow,
    execute: () => sql`SELECT rowid AS id, thread_id, message FROM chat_thread_messages
      WHERE (instr(message, '"orchestrator":') > 0 AND message -> '$.orchestrator' IS NOT NULL)
        OR (instr(message, '"toolCalls":') > 0 AND ${sql.or(
          renamedTools.map(({ before }) => sql`instr(message, ${`"name":"${before}"`}) > 0`),
        )})`,
  })();
  yield* Effect.forEach(
    found,
    ({ id, thread_id: threadId, message }) =>
      Effect.gen(function* () {
        const after = renameInMessage(message);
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

/** Runs with `vocabularyNamesMigration`, after its SQL named the tables, columns and workflows. */
export const migrateVocabularyNames = Effect.fn("Database.migrateVocabularyNames")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const authorRunId = "(author_json ->> '$.runId')";
  yield* withRevisionsOpen(
    Effect.andThen(
      Effect.forEach(
        namedColumns,
        ({ names, ...stored }) =>
          rewriteStoredJson({ stored, holding: holding(names), rewrite: renameInText(names) }),
        { discard: true, concurrency: 1 },
      ),
      sql`UPDATE workflow_state_revisions SET author_json = json_set(author_json, '$.runId',
          ${sql.literal(boardRunIdSql(authorRunId))})
        WHERE ${sql.literal(authorRunId)} GLOB 'kanban*'`,
    ),
  );
  yield* renameRunningCalls;
  yield* renameLoggedCalls;
  yield* moveRenamedWorkflows;
  yield* renameInMessages;
});
