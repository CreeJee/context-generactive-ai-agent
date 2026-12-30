import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";

/**
 * The ids that follow the names `vocabularyNamesMigration` gave three workflows, the Goal task queue
 * and the board's runs: an execution's id hashes its workflow's name and what its key holds, and a
 * queue item's id its execution's id and the queue's name. The workflows are written here as the
 * step names them, apart from the code that runs them, which may change after it.
 */

const ExecutionRow = Schema.Struct({ execution_id: Schema.String, payload_json: Schema.String });

/** The stored executions of a workflow, without the ones whose payload its id cannot be made of. */
const executionsOf = Effect.fnUntraced(function* <Payload>(
  workflowName: string,
  decode: (json: string) => Option.Option<Payload>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* SqlSchema.findAll({
    Request: Schema.String,
    Result: ExecutionRow,
    execute: (name) => sql`SELECT execution_id, payload_json FROM durable_workflow_executions
      WHERE workflow_name = ${name}`,
  })(workflowName);
  return rows.flatMap(({ execution_id: before, payload_json: json }) =>
    Option.toArray(Option.map(decode(json), (payload) => ({ before, payload }))),
  );
});

interface IdMove {
  readonly before: string;
  readonly after: string;
}
interface IdColumn {
  readonly table: string;
  readonly column: string;
}

/** Every column that holds an execution's id, whatever its workflow. */
const executionIdColumns: ReadonlyArray<IdColumn> = [
  "durable_workflow_executions",
  "durable_workflow_deferreds",
  "durable_workflow_activities",
  "durable_workflow_clocks",
  "durable_workflow_subjects",
].map((table) => ({ table, column: "execution_id" }));

const moveId = Effect.fnUntraced(function* (
  { before, after }: IdMove,
  columns: ReadonlyArray<IdColumn>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(
    columns,
    ({ table, column }) =>
      sql`UPDATE ${sql(table)} SET ${sql(column)} = ${after} WHERE ${sql(column)} = ${before}`,
    { discard: true, concurrency: 1 },
  );
});

const DeveloperDecision = Workflow.make("DeveloperDecisionExecution", {
  payload: Schema.Struct({
    sessionId: Schema.String,
    goalInstanceId: Schema.String,
    goalTaskId: Schema.String,
    key: Schema.String,
  }),
  idempotencyKey: ({ sessionId, goalInstanceId, goalTaskId, key }) =>
    [sessionId, goalInstanceId, goalTaskId, key].join("\u0000"),
});
const decisionIdColumns: ReadonlyArray<IdColumn> = [
  ...executionIdColumns,
  { table: "developer_decision_facts", column: "execution_id" },
  { table: "developer_decision_closures", column: "execution_id" },
  { table: "applied_developer_decisions", column: "request_id" },
];

/**
 * Gives each decision request the id its renamed workflow gives it, so asking the same occasion
 * again finds it, answered or not, and one a board still waits for resumes. No one can ask for a
 * request without these fields, so one keeps its id.
 */
const moveDecisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const decisions = yield* executionsOf(
    DeveloperDecision._tag,
    Schema.decodeOption(Schema.fromJsonString(DeveloperDecision.payloadSchema)),
  );
  yield* Effect.forEach(
    decisions,
    ({ before, payload }) =>
      Effect.gen(function* () {
        const after = yield* DeveloperDecision.executionId(payload);
        yield* moveId({ before, after }, decisionIdColumns);
        yield* sql`UPDATE goal_merge_settings SET merge_json = json_set(merge_json, '$.requestId', ${after})
          WHERE merge_json ->> '$.requestId' = ${before}`;
      }),
    { discard: true, concurrency: 1 },
  );
});

const attemptKey = (attempt: {
  readonly goalInstanceId: string;
  readonly goalTaskId: string;
  readonly attemptNo: number;
}) => `${attempt.goalInstanceId}:${attempt.goalTaskId}:${attempt.attemptNo}`;
const GoalTaskAttempt = Workflow.make("GoalTaskAttemptExecution", {
  payload: Schema.Struct({
    goalInstanceId: Schema.String,
    goalTaskId: Schema.String,
    attemptNo: Schema.Int,
  }),
  idempotencyKey: attemptKey,
});
const goalTaskQueue = { before: "DurableQueue/KanbanCard", after: "DurableQueue/GoalTaskAttempt" };

/** The id a queue gives the item an execution offers it. */
const queueItemId = (queueName: string, executionId: string, key: string) =>
  Activity.idempotencyKey(`${queueName}/${key}`).pipe(
    Effect.provideService(
      WorkflowEngine.WorkflowInstance,
      WorkflowEngine.WorkflowInstance.initial(GoalTaskAttempt, executionId),
    ),
  );

/**
 * Gives each Goal task attempt, and the queue item it waits for, the ids their renamed workflow and
 * queue give them. The board looks an attempt up by them: one it does not find it starts again,
 * though its agent may be done or still at work.
 */
const moveGoalTaskAttempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const attempts = yield* executionsOf(
    GoalTaskAttempt._tag,
    Schema.decodeOption(Schema.fromJsonString(GoalTaskAttempt.payloadSchema)),
  );
  yield* Effect.forEach(
    attempts,
    ({ before, payload }) =>
      Effect.gen(function* () {
        const key = attemptKey(payload);
        const after = yield* GoalTaskAttempt.executionId(payload);
        const item = {
          before: yield* queueItemId(goalTaskQueue.before, before, key),
          after: yield* queueItemId(goalTaskQueue.after, after, key),
        };
        const answer = DurableDeferred.make(`${goalTaskQueue.after}/${item.after}`);
        yield* moveId({ before, after }, executionIdColumns);
        yield* moveId(item, [{ table: "goal_task_attempts", column: "queue_item_id" }]);
        yield* sql`UPDATE durable_workflow_deferreds SET deferred_name = ${answer.name}
          WHERE execution_id = ${after} AND deferred_name = ${`${goalTaskQueue.before}/${item.before}`}`;
        // The worker answers the execution through the token.
        yield* sql`UPDATE persisted_queue_items SET id = ${item.after}, element_json = json_set(
            element_json, '$.token', ${DurableDeferred.tokenFromExecutionId(answer, {
              workflow: GoalTaskAttempt,
              executionId: after,
            })})
          WHERE queue_name = ${goalTaskQueue.before} AND id = ${item.before}`;
      }),
    { discard: true, concurrency: 1 },
  );
  yield* sql`UPDATE persisted_queue_items SET queue_name = ${goalTaskQueue.after}
    WHERE queue_name = ${goalTaskQueue.before}`;
});

const SubagentApprovalRequest = Workflow.make("SubagentApprovalRequestExecution", {
  payload: Schema.Struct({
    sessionId: Schema.String,
    runId: Schema.String,
    approvalId: Schema.String,
  }),
  idempotencyKey: ({ sessionId, runId, approvalId }) =>
    [sessionId, runId, approvalId].join("\u0000"),
});

/**
 * Gives each approval a subagent asked for the id its renamed workflow, and a board run's new id,
 * give it: an answer finds the request by it, and would otherwise start a second request and leave
 * the first one waiting.
 */
const moveApprovals = Effect.gen(function* () {
  const approvals = yield* executionsOf(
    SubagentApprovalRequest._tag,
    Schema.decodeOption(Schema.fromJsonString(SubagentApprovalRequest.payloadSchema)),
  );
  yield* Effect.forEach(
    approvals,
    ({ before, payload }) =>
      Effect.flatMap(SubagentApprovalRequest.executionId(payload), (after) =>
        moveId({ before, after }, executionIdColumns),
      ),
    { discard: true, concurrency: 1 },
  );
});

/** Runs after the SQL of `vocabularyNamesMigration` named the workflows, the tables and the runs. */
export const moveRenamedWorkflows = Effect.all(
  [moveDecisions, moveGoalTaskAttempts, moveApprovals],
  {
    discard: true,
    concurrency: 1,
  },
);
