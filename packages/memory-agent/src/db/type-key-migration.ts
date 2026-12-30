import { Effect, HashSet, Iterable, Predicate } from "effect";
import {
  rewriteFieldsInText,
  rewriteStoredJson,
  type StoredColumn,
  withRevisionsOpen,
} from "./stored-json.ts";

/**
 * The step that moves the JSON the app stored from `_tag` to `type`.
 * Earlier releases stored the cases of
 * these unions under `_tag`; the app reads and writes them under `type` now, and leaves the tag of
 * a struct that is no union's case out. Effect's own encodings in the same JSON keep `_tag`: an
 * Exit, its Cause, a tagged error's name and the stored workflow result. The case names are listed
 * as releases wrote them, apart from the schemas, which may change after this step.
 */
const storedCases = {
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
const storedLabels = {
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

/**
 * The JSON text with its tags moved, or the text as it is when it is not JSON. Steps before this
 * one that read stored JSON with the app's schemas read it through this too.
 */
export const moveTagsInText = (moves: TagMoves) =>
  rewriteFieldsInText(([key, value]) =>
    key !== "_tag" || !Predicate.isString(value)
      ? [[key, value]]
      : HashSet.has(moves.rename, value)
        ? [["type", value]]
        : HashSet.has(moves.drop, value)
          ? []
          : [[key, value]],
  );

interface TaggedColumn extends StoredColumn {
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

const taggedColumns: ReadonlyArray<TaggedColumn> = [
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
  ...Object.entries(workflowMoves).flatMap(([workflow, moves]): ReadonlyArray<TaggedColumn> => [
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

/** Rewrites every stored row whose JSON holds one of these tags. */
export const migrateTypeKeys = Effect.fn("Database.migrateTypeKeys")(() =>
  Effect.forEach(
    taggedColumns,
    ({ moves, ...stored }) =>
      rewriteStoredJson({ stored, holding: ['"_tag"'], rewrite: moveTagsInText(moves) }),
    { discard: true, concurrency: 1 },
  ).pipe(withRevisionsOpen("workflow_state_revisions")),
);
