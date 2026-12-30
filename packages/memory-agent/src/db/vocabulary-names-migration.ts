import { Effect, flow, Option, Predicate, Record, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  fingerprint,
  legacyFingerprint,
  modelHandoffNamespace,
} from "../agent/model-handoff-state.ts";
import { JsonValue } from "../json.ts";
import { boardRunIdSql } from "./migrations.ts";
import { renameIndexesAndTriggers } from "./renamed-indexes.ts";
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

/** The field's value under its name of now; a list's texts are each the field's value. */
const renamedValue = (renames: Renames, value: JsonValue): JsonValue =>
  Predicate.isString(value)
    ? renamed(renames, value)
    : Array.isArray(value)
      ? value.map((item: JsonValue) => (Predicate.isString(item) ? renamed(renames, item) : item))
      : value;

const renameInText = ({ fields, values }: StoredNames) =>
  rewriteFieldsInText(([key, value]) => [
    [
      renamed(fields, key),
      renamedValue(
        Option.getOrElse(Record.get(values, key), () => ({})),
        value,
      ),
    ],
  ]);

/** The names a row to rewrite holds one of. What stands around them, a model's JSON may space. */
const holding = ({ fields, values }: StoredNames) =>
  [...Object.keys(fields), ...Object.values(values).flatMap(Object.keys)].map(
    (name) => `"${name}"`,
  );

const goalNames: StoredNames = { fields: { outcomes: "expectedResults" }, values: {} };
const authorNames: StoredNames = { fields: {}, values: { type: { Orchestrator: "Run" } } };
const goalTaskStatusNames = { human_decision: "developer_decision" };
/** The fields that name Goal tasks, which releases called cards, and steps inside a Plan. */
const goalTaskIdNames: StoredNames = {
  fields: {
    cardId: "goalTaskId",
    cardIds: "goalTaskIds",
    cards: "goalTasks",
    affectedCardIds: "affectedGoalTaskIds",
    reconciledCardIds: "reconciledGoalTaskIds",
  },
  values: {},
};
/** The engine's built-in rules, which a Goal task names by id, or by id and version. */
const builtInRuleNames = Object.fromEntries(
  [
    "goal.definition",
    "plan.readonly",
    "plan.actionable",
    "plan.blockers",
    "plan.migration",
    "plan.testing",
    "plan.documentation",
    "execute.approved",
    "verify.evidence",
  ].flatMap((rule) =>
    ["", "@1", "@2", "@3"].map((version) => [
      `workflow.${rule}${version}`,
      `built-in.${rule}${version}`,
    ]),
  ),
);
const goalTaskNames: StoredNames = {
  fields: {
    ...goalNames.fields,
    ...goalTaskIdNames.fields,
    humanDecision: "developerDecision",
    hold: "suspended",
    card: "goalTask",
    steps: "goalTasks",
    step: "goalTask",
    stepId: "goalTaskId",
  },
  values: { status: goalTaskStatusNames, ruleRefs: builtInRuleNames },
};
const planNames: StoredNames = {
  fields: goalTaskNames.fields,
  values: { ...goalTaskNames.values, ...authorNames.values },
};
/** The verifications of a Goal branch against the spec. */
const specVerificationNames = { interface: "wiki_rule", behavioral_spec: "behavioral_test" };
const decisionNames: StoredNames = {
  fields: {
    check: "verification",
    glossaryChanges: "vocabularyChanges",
    otherCardId: "otherGoalTaskId",
  },
  values: {
    type: { SpecCheckRejected: "SpecVerificationRejected", PreReleaseReview: "GoalMergeReview" },
    check: specVerificationNames,
  },
};
/** What a Goal task attempt or the board says of a Goal task: a verdict, or why it stopped. */
const attemptNames: StoredNames = {
  fields: {
    specCheck: "specVerification",
    check: "verification",
    cardStatus: "goalTaskStatus",
  },
  values: {
    cardStatus: goalTaskStatusNames,
    check: specVerificationNames,
    type: { Yielded: "DecisionRequested", CutOff: "Disconnected" },
  },
};

/** How a Goal task attempt's execution ended: a result, or the storage failure that stopped it. */
const attemptEndNames: StoredNames = {
  fields: attemptNames.fields,
  values: {
    ...attemptNames.values,
    _tag: { KanbanStorageFailed: "BoardStorageFailed" },
    operation: { card: "goal_task", checkout: "goal_worktree" },
  },
};

/** The run of a Goal: the Goal state it started from, and why it could not start or go on. */
const goalExecutionNames: StoredNames = {
  fields: { workflowRevisionId: "goalStateRevisionId" },
  values: { reason: { workflow_changed: "goal_state_changed" } },
};

/** A stored Plan with the names of now, for the older step that reads Plans with today's schema. */
export const planWithCurrentNames = renameInText(planNames);
/** The same for what a developer decision asked about, and the older step that reads it. */
export const decisionWithCurrentNames = renameInText(decisionNames);

interface NamedColumn extends StoredColumn {
  readonly names: StoredNames;
}

const decisions = { column: "workflow_name", value: "DeveloperDecisionExecution" };
const goalTaskAttempts = { column: "workflow_name", value: "GoalTaskAttemptExecution" };
const goalExecutions = { column: "workflow_name", value: "GoalExecution" };
const namedColumns: ReadonlyArray<NamedColumn> = [
  { table: "goal_state_revisions", column: "goal_json", names: goalNames },
  { table: "goal_state_revisions", column: "plan_json", names: planNames },
  { table: "goal_state_revisions", column: "author_json", names: authorNames },
  { table: "expected_result_verdicts", column: "goal_tasks_json", names: goalTaskNames },
  { table: "domain_questions", column: "question_json", names: goalTaskIdNames },
  { table: "domain_questions", column: "answer_json", names: goalTaskIdNames },
  { table: "new_goal_requests", column: "payload_json", names: goalNames },
  { table: "board_change_requests", column: "change_json", names: planNames },
  { table: "goal_boards", column: "goal_change_json", names: goalTaskIdNames },
  { table: "developer_decision_facts", column: "kind_json", names: decisionNames },
  {
    table: "durable_workflow_executions",
    column: "payload_json",
    where: decisions,
    names: goalTaskIdNames,
  },
  {
    table: "durable_workflow_executions",
    column: "result_json",
    where: decisions,
    names: decisionNames,
  },
  {
    table: "durable_workflow_deferreds",
    column: "exit_json",
    where: decisions,
    names: decisionNames,
  },
  { table: "goal_task_attempts", column: "result_json", names: attemptNames },
  { table: "goal_tasks", column: "reason", names: attemptNames },
  { table: "goal_merge_settings", column: "merge_json", names: attemptNames },
  {
    table: "durable_workflow_executions",
    column: "payload_json",
    where: goalTaskAttempts,
    names: goalTaskIdNames,
  },
  {
    table: "durable_workflow_executions",
    column: "result_json",
    where: goalTaskAttempts,
    names: attemptEndNames,
  },
  {
    table: "durable_workflow_deferreds",
    column: "exit_json",
    where: goalTaskAttempts,
    names: attemptEndNames,
  },
  {
    table: "durable_workflow_executions",
    column: "payload_json",
    where: goalExecutions,
    names: goalExecutionNames,
  },
  {
    table: "durable_workflow_executions",
    column: "result_json",
    where: goalExecutions,
    names: goalExecutionNames,
  },
  {
    table: "durable_workflow_deferreds",
    column: "exit_json",
    where: goalExecutions,
    names: goalExecutionNames,
  },
  {
    table: "persisted_queue_items",
    column: "element_json",
    where: { column: "queue_name", value: "DurableQueue/KanbanCard" },
    names: goalTaskIdNames,
  },
];

/**
 * The file of the last improvement scan with the names of now; it is no table, so each read moves
 * one a release wrote.
 */
export const improvementScanWithCurrentNames = renameInText({
  fields: {},
  values: { source: { card_failure: "goal_task_failure" } },
});

interface RenamedTool {
  readonly before: string;
  readonly after: string;
  /** The names its arguments changed too. */
  readonly names?: StoredNames;
}
const delegationIdNames: StoredNames = { fields: { taskId: "delegationId" }, values: {} };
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
  { before: "update_plan", after: "write_plan", names: goalTaskNames },
  {
    before: "edit_plan",
    after: "edit_plan",
    names: {
      fields: goalTaskNames.fields,
      values: { ...goalTaskNames.values, list: goalNames.fields },
    },
  },
  {
    before: "resolve_plan_graph",
    after: "read_plan_code_dependency_analysis",
    names: goalTaskIdNames,
  },
  { before: "web_fetch", after: "read_web_page" },
  { before: "__lazy__tool__discovery__", after: "read_deferred_tools" },
  {
    before: "run_subagent",
    after: "run_subagent",
    names: { fields: { task: "request" }, values: {} },
  },
  { before: "resume_subagent", after: "resume_subagent", names: delegationIdNames },
  { before: "get_subagent_reports", after: "read_subagent_reports", names: delegationIdNames },
  { before: "read_kanban_board", after: "read_goal_board" },
  {
    before: "edit_kanban_board",
    after: "edit_goal_board",
    names: {
      fields: goalTaskNames.fields,
      values: {
        action: { settle_change_request: "resolve_change_request", recheck: "reverify" },
        from: goalTaskStatusNames,
        to: goalTaskStatusNames,
      },
    },
  },
  { before: "yield_card", after: "request_goal_task_decision" },
  { before: "record_card_verdict", after: "record_verification_result" },
  { before: "read_goal_questions", after: "read_domain_questions" },
  { before: "read_pre_release_briefing", after: "read_goal_merge_briefing" },
  {
    before: "edit_goal_questions",
    after: "edit_domain_questions",
    names: {
      fields: goalTaskIdNames.fields,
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
      fields: {
        term: "entry",
        domainTerm: "koreanName",
        codeTerm: "englishName",
        nodeId: "memoryNodeId",
      },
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

const MessageRow = Schema.Struct({
  id: Schema.Int,
  thread_id: Schema.String,
  message: Schema.String,
});
/** What the engine writes around a model notice, before this step and after it. */
const noticeFrames = {
  before: {
    start: "<orchestrator>\nThe app's orchestrator sent this message, not the user.",
    end: "\n</orchestrator>",
  },
  after: {
    start: "<model_notice>\nThe engine sent this message, not the user.",
    end: "\n</model_notice>",
  },
};
/** The message with the frame of now; what the frame holds stays as it was sent. */
const reframed = (content: string) =>
  content.startsWith(noticeFrames.before.start) && content.endsWith(noticeFrames.before.end)
    ? `${noticeFrames.after.start}${content.slice(
        noticeFrames.before.start.length,
        -noticeFrames.before.end.length,
      )}${noticeFrames.after.end}`
    : content;
const noticeFields: Renames = {
  orchestrator: "modelNotice",
  toldNotifications: "toldNotices",
};
/** The note of a model notice; the message that has it is the engine's, another may quote the frame. */
const renameInNotice = rewriteObjectsInText((object) =>
  Object.hasOwn(object, "cutCalls") && Object.hasOwn(object, "ended")
    ? Record.mapKeys(object, (key) => (key === "cutCalls" ? "disconnectedCalls" : key))
    : Object.hasOwn(object, "orchestrator")
      ? Object.fromEntries(
          Object.entries(object).map(([key, value]) => [
            renamed(noticeFields, key),
            key === "content" && Predicate.isString(value) ? reframed(value) : value,
          ]),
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
const renameInMessage = flow(renameInNotice, renameCalls);
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(JsonValue));

/**
 * Renames what the engine wrote in a conversation's messages: the note and the frame of the messages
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

/**
 * Runs with `vocabularyNamesMigration`, after its SQL named the tables, columns and workflows. The
 * delivery logs of runs keep the old names for the minutes they last: a page may have read half of
 * a call, and the other half has to fit it.
 */
export const migrateVocabularyNames = Effect.fn("Database.migrateVocabularyNames")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const authorRunId = "(author_json ->> '$.runId')";
  yield* renameIndexesAndTriggers;
  yield* Effect.forEach(
    namedColumns,
    ({ names, ...stored }) =>
      rewriteStoredJson({ stored, holding: holding(names), rewrite: renameInText(names) }),
    { discard: true, concurrency: 1 },
  ).pipe(
    Effect.andThen(
      sql`UPDATE goal_state_revisions SET author_json = json_set(author_json, '$.runId',
          ${sql.literal(boardRunIdSql(authorRunId))})
        WHERE ${sql.literal(authorRunId)} GLOB 'kanban*'`,
    ),
    withRevisionsOpen("goal_state_revisions"),
  );
  yield* renameRunningCalls;
  yield* moveRenamedWorkflows;
  yield* renameInMessages;
});
