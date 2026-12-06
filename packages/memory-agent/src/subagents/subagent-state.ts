/** Subagent state as the chat page sees it. Safe to import in the browser. */
import { Schema } from "effect";

export const SubagentStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type SubagentStatus = typeof SubagentStatus.Type;

/**
 * What a board agent does for its Goal: works on a card, checks a card, checks the Goal branch,
 * checks one Goal outcome, or resolves the Goal branch's conflicts with the user's branch.
 */
export const BoardAgentRole = Schema.Literals([
  "card",
  "card_verify",
  "goal_verify",
  "outcome_verify",
  "goal_merge",
]);
export type BoardAgentRole = typeof BoardAgentRole.Type;

/** A subagent the kanban board started for a Goal, rather than one a chat turn delegated to. */
export const BoardAgent = Schema.Struct({
  goalInstanceId: Schema.String,
  /** The card it works on or checks; null for the Goal's own agents. */
  cardId: Schema.NullOr(Schema.String),
  role: BoardAgentRole,
});
export type BoardAgent = typeof BoardAgent.Type;

export const SubagentView = Schema.Struct({
  id: Schema.String,
  /** null for a one-off run. */
  name: Schema.NullOr(Schema.String),
  status: SubagentStatus,
  lastTask: Schema.String,
  lastAnswer: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** The Goal and role of a board agent; null for an agent a chat turn started. */
  board: Schema.NullOr(BoardAgent),
});
export type SubagentView = typeof SubagentView.Type;
