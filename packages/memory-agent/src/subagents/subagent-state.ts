/** Subagent state as the engine API and the editor bridge send it. */
import { Schema } from "effect";
import { QueuedMessage } from "../queued-messages/queue-state.ts";
import { GoalTaskStatus } from "../goals/goal-task.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

export const SubagentStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type SubagentStatus = typeof SubagentStatus.Type;

/**
 * What a board agent does for its Goal: works on a Goal task, verifies a Goal task, verifies the Goal branch,
 * verifies one expected result, or resolves the Goal branch's conflicts with the user's branch.
 */
export const BoardAgentRole = Schema.Literals([
  "goal_task",
  "goal_task_verify",
  "goal_verify",
  "expected_result_verify",
  "goal_merge",
]);
export type BoardAgentRole = typeof BoardAgentRole.Type;

/** A subagent the Goal board started for a Goal, rather than one a chat run delegated to. */
export const BoardAgent = Schema.Struct({
  goalInstanceId: Schema.String,
  /** The Goal task it works on or checks; null for the Goal's own agents. */
  goalTaskId: Schema.NullOr(Schema.String),
  role: BoardAgentRole,
});
export type BoardAgent = typeof BoardAgent.Type;

export const SubagentView = Schema.Struct({
  id: Schema.String,
  /** null for a one-off run. */
  name: Schema.NullOr(Schema.String),
  status: SubagentStatus,
  lastRequest: Schema.String,
  lastAnswer: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** The Goal and role of a board agent; null for an agent a chat run started. */
  board: Schema.NullOr(BoardAgent),
});
export type SubagentView = typeof SubagentView.Type;

/** A board agent with the title of its Goal task, so a screen names the Goal task without reading the Plan. */
const TitledBoardAgent = Schema.Struct({
  ...BoardAgent.fields,
  /**
   * The Goal task's title in the conversation's Plan. Null for the Goal's own agents, and for a Goal task the
   * Plan no longer has or that belongs to an earlier Goal of the conversation.
   */
  goalTaskTitle: Schema.NullOr(Schema.String),
});
type TitledBoardAgent = typeof TitledBoardAgent.Type;

/**
 * Where one subagent stands, without its request or answer.
 * Its conversation is read on its own.
 */
export const SubagentStatusView = Schema.Struct({
  id: Schema.String,
  /** null for a one-off run. */
  name: Schema.NullOr(Schema.String),
  status: SubagentStatus,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** The Goal, Goal task and role of a board agent; null for an agent a chat run started. */
  board: Schema.NullOr(TitledBoardAgent),
});
export type SubagentStatusView = typeof SubagentStatusView.Type;

/** What became of a person's message to a subagent, so a page can say it. */
export const SubagentMessageSent = JsonTaggedUnion({
  /** The agent runs: the message waits in its queue and joins when one of its tool calls returns. */
  Queued: { message: QueuedMessage },
  /**
   * The Goal task's agent had ended: the Goal task reopened, and its next attempt goes on in that agent's
   * conversation from the message. `goalTaskStatus` is where the Goal task is now.
   */
  GoalTaskReopened: { goalTaskId: Schema.String, goalTaskStatus: GoalTaskStatus },
  /**
   * The Goal task cannot reopen, because its work already joined the Goal or its board no longer runs
   * it: the message waits in the Goal's conversation for its planner.
   */
  SentToPlanner: { goalTaskId: Schema.String, message: QueuedMessage },
});
export type SubagentMessageSent = typeof SubagentMessageSent.Type;
