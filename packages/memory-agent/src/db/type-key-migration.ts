import { Effect, HashSet, Iterable, Option, Predicate, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { JsonValue } from "../json.ts";

/**
 * The step that moves the JSON the app stored from `_tag` to `type` (docs/decisions.md, "저장하고
 * 주고받는 JSON은 케이스를 `type`으로 부른다 (2026-12-10)"). Earlier releases stored the cases of
 * these unions under `_tag`; the app reads and writes them under `type` now, and leaves the tag of
 * a struct that is no union's case out. Effect's own encodings in the same JSON keep `_tag`: an
 * Exit, its Cause, a tagged error's name and the stored workflow result. The case names are listed
 * as releases wrote them, apart from the schemas, which may change after this step.
 */
export const storedCases = {
  VerdictFailure: [
    "Rejected",
    "NoVerdict",
    "NotFinished",
    "ModelSelectionRequired",
    "Unavailable",
    "ChangedWork",
  ],
  CardFailure: ["Agent", "CutOff", "Worktree", "Verification", "GoalBranchKeptMoving", "Defect"],
  CardHoldReason: [
    "RetryBackoff",
    "ReplanRequested",
    "RepeatedFailure",
    "MergeConflict",
    "DeadLettered",
    "GoalChanged",
    "UpstreamRegressed",
  ],
  CardAttemptOutcome: ["Completed", "Failed", "Superseded", "Stopped"],
  KanbanStorageReason: ["Storage", "Encode", "Missing"],
  GoalMergeState: [
    "ResolvingConflict",
    "Verifying",
    "VerifyFailed",
    "WaitingWorktree",
    "TargetMoving",
    "AwaitingDecision",
    "Merged",
    "ManualMerge",
    "PullRequestPending",
    "PullRequestCreated",
    "PullRequestUncertain",
    "PullRequestFailed",
    "Stopped",
  ],
  /** `DecisionAnswer` has the same cases. */
  DecisionKind: [
    "IntegrationConflict",
    "ImpactUnclear",
    "RetryExhausted",
    "ProtectedBranchMerge",
    "MergeConflict",
    "FileOverlap",
  ],
  UserChange: ["Edit", "Cancel"],
  BoardAuthor: ["User", "Orchestrator"],
  ApprovalRequester: ["subagent", "external_agent"],
  RelayedApprovalOutcome: ["Answered", "TimedOut"],
  ArtifactLocator: ["file", "generated", "external"],
  AttemptFailureReason: [
    "ModelRunError",
    "ModelStreamFailed",
    "ProviderUnavailable",
    "RepeatedToolCall",
    "ContextLimitExceeded",
    "AgentCrashed",
    "HeartbeatLost",
    "ServerRestarted",
  ],
  /** A `task` notification: `BackgroundTaskEnd` or `TaskStatusChange`. */
  TaskNotification: ["BackgroundEnd", "TaskStatus"],
  HandoffState: ["baseline", "handoff"],
  /** `SideEffectUncertain` was a case until 2026-12-05; failed executions still keep it. */
  GoalExecutionErrorReason: ["AdmissionRejected", "ExecutionFailed", "SideEffectUncertain"],
  /** In `<storage>/improvements/index.json`, which the improvement scan reads through this. */
  ItemInterpretation: ["interpreted", "failed"],
} as const;

/** The tags of the structs that are no union's case, which the JSON leaves out now. */
export const storedLabels = {
  AssignmentHold: "GoalChanged",
  BoardCall: "BoardCall",
  GoalExecutionPayload: "GoalExecutionPayload",
  GoalExecutionSuccess: "GoalExecutionSuccess",
} as const;

/** What happens to the tags found in one column, at any depth. */
export interface TagMoves {
  /** These tags are named `type`. */
  readonly rename: HashSet.HashSet<string>;
  /** These tags are left out. */
  readonly drop: HashSet.HashSet<string>;
}

type Union = keyof typeof storedCases;
type Label = keyof typeof storedLabels;

const tagMoves = (unions: ReadonlyArray<Union>, labels: ReadonlyArray<Label> = []): TagMoves => ({
  rename: HashSet.fromIterable(Iterable.flatMap(unions, (union) => storedCases[union])),
  drop: HashSet.fromIterable(Iterable.map(labels, (label) => storedLabels[label])),
});

type JsonObject = { readonly [key: string]: JsonValue };
const isArray = (value: JsonValue): value is ReadonlyArray<JsonValue> => Array.isArray(value);
const isObject = (value: JsonValue): value is JsonObject =>
  Predicate.isObject(value) && !isArray(value);

/** The JSON with its tags moved. A renamed tag keeps its place among the fields. */
export const moveTags = (moves: TagMoves) => {
  const field = ([key, value]: readonly [string, JsonValue]): ReadonlyArray<
    readonly [string, JsonValue]
  > =>
    key !== "_tag" || !Predicate.isString(value)
      ? [[key, walk(value)]]
      : HashSet.has(moves.rename, value)
        ? [["type", value]]
        : HashSet.has(moves.drop, value)
          ? []
          : [[key, value]];
  const walk = (value: JsonValue): JsonValue =>
    isArray(value)
      ? value.map(walk)
      : isObject(value)
        ? Object.fromEntries(Object.entries(value).flatMap(field))
        : value;
  return walk;
};

const decodeJson = Schema.decodeOption(Schema.fromJsonString(JsonValue));

/**
 * The JSON text with its tags moved, or the text as it is when it is not JSON. Steps before this
 * one that read stored JSON with the app's schemas read it through this too.
 */
export const moveTagsInText =
  (moves: TagMoves) =>
  (text: string): string =>
    Option.match(decodeJson(text), {
      onNone: () => text,
      onSome: (json) => JSON.stringify(moveTags(moves)(json)),
    });

/** One stored JSON column, or only its rows whose `where.column` is `where.value`. */
interface StoredColumn {
  readonly table: string;
  readonly column: string;
  readonly where?: { readonly column: string; readonly value: string };
  readonly moves: TagMoves;
}

const cardAttempt = tagMoves([
  "CardAttemptOutcome",
  "CardFailure",
  "VerdictFailure",
  "KanbanStorageReason",
]);
/** The tags of each workflow's payload, result and deferreds, by its name. */
const workflowMoves = {
  KanbanCardAttempt: cardAttempt,
  HumanDecisionExecution: tagMoves(["DecisionKind"]),
  RelayedApprovalExecution: tagMoves(["ApprovalRequester", "RelayedApprovalOutcome"]),
  GoalExecution: tagMoves(
    ["GoalExecutionErrorReason"],
    ["GoalExecutionPayload", "GoalExecutionSuccess"],
  ),
};
const boardAuthor = tagMoves(["BoardAuthor"]);
const handoffState = tagMoves(["HandoffState"]);

/** What older steps' decoders, and readers of files in the older form, read through `moveTagsInText`. */
export const legacyMoves = {
  decisionKind: workflowMoves.HumanDecisionExecution,
  boardAuthor,
  handoffState,
  itemInterpretation: tagMoves(["ItemInterpretation"]),
};

const storedColumns: ReadonlyArray<StoredColumn> = [
  { table: "kanban_card_attempts", column: "outcome_json", moves: cardAttempt },
  {
    table: "kanban_cards",
    column: "reason",
    moves: tagMoves(["CardHoldReason", "CardFailure", "VerdictFailure"]),
  },
  {
    table: "kanban_goal_schedules",
    column: "merge_json",
    moves: tagMoves(["GoalMergeState", "VerdictFailure"]),
  },
  { table: "kanban_goals", column: "hold_json", moves: tagMoves([], ["AssignmentHold"]) },
  { table: "human_decision_facts", column: "kind_json", moves: legacyMoves.decisionKind },
  { table: "board_change_requests", column: "change_json", moves: tagMoves(["UserChange"]) },
  { table: "workflow_state_revisions", column: "author_json", moves: boardAuthor },
  { table: "workflow_state_revisions", column: "plan_json", moves: boardAuthor },
  ...Object.entries(workflowMoves).flatMap(([workflow, moves]): ReadonlyArray<StoredColumn> => [
    {
      table: "owner_workflow_executions",
      column: "payload_json",
      where: { column: "workflow_name", value: workflow },
      moves,
    },
    {
      table: "owner_workflow_executions",
      column: "result_json",
      where: { column: "workflow_name", value: workflow },
      moves,
    },
    {
      table: "owner_workflow_deferreds",
      column: "exit_json",
      where: { column: "workflow_name", value: workflow },
      moves,
    },
  ]),
  { table: "work_artifacts", column: "locator", moves: tagMoves(["ArtifactLocator"]) },
  { table: "agent_run_attempts", column: "failure", moves: tagMoves(["AttemptFailureReason"]) },
  { table: "run_events", column: "payload", moves: tagMoves(["AttemptFailureReason"]) },
  {
    table: "orchestrator_notifications",
    column: "payload",
    where: { column: "sender", value: "task" },
    moves: tagMoves(["TaskNotification", "AttemptFailureReason"]),
  },
  {
    table: "orchestrator_notifications",
    column: "payload",
    where: { column: "sender", value: "board" },
    moves: tagMoves([], ["BoardCall"]),
  },
  {
    table: "chat_metadata",
    column: "value",
    where: { column: "namespace", value: "memory-agent/model-handoff" },
    moves: handoffState,
  },
];

const StoredRow = Schema.Struct({ id: Schema.Int, json: Schema.String });

/**
 * Rewrites every stored row whose JSON holds one of these tags. Workflow revisions never change
 * otherwise; their trigger is lifted for this step only, as an earlier format change did.
 */
export const migrateTypeKeys = Effect.fn("Database.migrateTypeKeys")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tagged = ({ table, column, where }: StoredColumn) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: StoredRow,
      execute: () =>
        where === undefined
          ? sql`SELECT rowid AS id, ${sql(column)} AS json FROM ${sql(table)}
              WHERE instr(${sql(column)}, '"_tag"') > 0`
          : sql`SELECT rowid AS id, ${sql(column)} AS json FROM ${sql(table)}
              WHERE ${sql(where.column)} = ${where.value} AND instr(${sql(column)}, '"_tag"') > 0`,
    })();
  const rewrite = (stored: StoredColumn) =>
    Effect.flatMap(tagged(stored), (found) =>
      Effect.forEach(
        found,
        ({ id, json }) => {
          const moved = moveTagsInText(stored.moves)(json);
          return moved === json
            ? Effect.void
            : Effect.asVoid(
                sql`UPDATE ${sql(stored.table)} SET ${sql(stored.column)} = ${moved}
                  WHERE rowid = ${id}`,
              );
        },
        { discard: true, concurrency: 1 },
      ),
    );
  yield* sql`DROP TRIGGER workflow_state_revisions_no_update`;
  yield* Effect.forEach(storedColumns, rewrite, { discard: true, concurrency: 1 });
  yield* sql`CREATE TRIGGER workflow_state_revisions_no_update BEFORE UPDATE ON workflow_state_revisions
    BEGIN SELECT RAISE(ABORT, 'workflow revisions are immutable'); END`;
});
