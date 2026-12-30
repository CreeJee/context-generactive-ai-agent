import { Schema, Struct } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/** Where a Goal task of a Plan stands: its column on the Goal board. */
export const GoalTaskStatus = Schema.Literals([
  "backlog",
  "ready",
  "in_progress",
  "verify",
  "developer_decision",
  "done",
  "blocked",
]).annotate({ identifier: "GoalTaskStatus" });
export type GoalTaskStatus = typeof GoalTaskStatus.Type;

/** How many Goal tasks stand in each column. */
export const GoalTaskCounts = Schema.Struct({
  backlog: Schema.Finite,
  ready: Schema.Finite,
  in_progress: Schema.Finite,
  verify: Schema.Finite,
  developer_decision: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
} satisfies Record<GoalTaskStatus, typeof Schema.Finite>);
export type GoalTaskCounts = typeof GoalTaskCounts.Type;

export const noGoalTasks: GoalTaskCounts = {
  backlog: 0,
  ready: 0,
  in_progress: 0,
  verify: 0,
  developer_decision: 0,
  done: 0,
  blocked: 0,
};

/** How far a Goal task is, as the model reads it. Plans saved before Goal boards hold these too. */
export const GoalTaskProgressStatus = Schema.Literals([
  "pending",
  "in_progress",
  "completed",
  "blocked",
]);
export type GoalTaskProgressStatus = typeof GoalTaskProgressStatus.Type;

const progressOfGoalTask = {
  backlog: "pending",
  ready: "pending",
  in_progress: "in_progress",
  verify: "in_progress",
  developer_decision: "blocked",
  blocked: "blocked",
  done: "completed",
} as const satisfies Record<GoalTaskStatus, GoalTaskProgressStatus>;

/** How a Goal task reads in the model-facing progress vocabulary, which Goal execution keeps. */
export function goalTaskProgressStatus(status: GoalTaskStatus): GoalTaskProgressStatus {
  return progressOfGoalTask[status];
}

export const GoalTaskRisk = Schema.Literals(["low", "medium", "high"]).annotate({
  identifier: "GoalTaskRisk",
});
export type GoalTaskRisk = typeof GoalTaskRisk.Type;

/**
 * Optional Goal task contract. `requiredEvidence` is the evidence the planner picks for the
 * Goal task's risk; the Goal task's `evidence` stays the evidence actually recorded.
 */
export const goalTaskContractFields = {
  boundaries: Schema.optionalKey(Schema.Array(Schema.String)),
  risk: Schema.optionalKey(GoalTaskRisk),
  requiredEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
  developerDecision: Schema.optionalKey(Schema.String),
} as const;

export const goalTaskContractKeys = [
  "boundaries",
  "risk",
  "requiredEvidence",
  "developerDecision",
] as const satisfies ReadonlyArray<keyof typeof goalTaskContractFields>;

/** The contract fields a Goal task carries, kept when the model replans the same Goal task id. */
export const goalTaskContract = <S extends Schema.Struct.Type<typeof goalTaskContractFields>>(
  goalTask: S,
) => Struct.pick(goalTask, goalTaskContractKeys);

/** Who changed the board; recorded with every board revision. */
export const BoardAuthor = JsonTaggedUnion({
  User: {},
  /**
   * A run changed it: the planner's, or one the board started. `toolCallId` is the call that saved
   * the change when a Goal tool did, so the Plan version's memory entry can cite that call's
   * memory entry.
   */
  Run: { runId: Schema.String, toolCallId: Schema.optional(Schema.String) },
});
export type BoardAuthor = typeof BoardAuthor.Type;

/**
 * A Goal task a person or the planner suspended: it stays in backlog while suspended, even once its
 * dependencies are done, so Goal orchestration never assigns it. Resuming it lets it follow them again.
 */
export const GoalTaskSuspension = Schema.Struct({ by: BoardAuthor, at: Schema.String });
export type GoalTaskSuspension = typeof GoalTaskSuspension.Type;

/** The auto permission mode's reviewer would not approve a Goal task; the user decides it. */
export const GoalTaskApprovalReview = Schema.Struct({
  decision: Schema.Literals(["ask", "block"]),
  reason: Schema.String,
});
export type GoalTaskApprovalReview = typeof GoalTaskApprovalReview.Type;

/**
 * A Goal task the planner added to a running board, waiting for approval: like a suspended Goal task it stays in
 * backlog and is never assigned until approved. The board approves it at once, through the auto
 * permission mode's reviewer, or by the user, as the board's approval policy says.
 */
export const GoalTaskApproval = Schema.Struct({
  requestedBy: BoardAuthor,
  at: Schema.String,
  review: Schema.optionalKey(GoalTaskApprovalReview),
});
export type GoalTaskApproval = typeof GoalTaskApproval.Type;

/** The fields a Goal task keeps when the model replans the same Goal task id, besides its contract. */
export const goalTaskSuspensionFields = {
  suspended: Schema.optionalKey(GoalTaskSuspension),
  approval: Schema.optionalKey(GoalTaskApproval),
} as const;

/** Whether nothing keeps a Goal task that is not started from following its dependencies. */
export const goalTaskWaitsForNobody = (goalTask: {
  readonly suspended?: GoalTaskSuspension;
  readonly approval?: GoalTaskApproval;
}) => goalTask.suspended === undefined && goalTask.approval === undefined;
