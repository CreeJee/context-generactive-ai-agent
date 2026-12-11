/** Subagent state as the chat page sees it. Safe to import in the browser. */
import { Schema } from "effect";
import { QueuedMessage } from "../queue/queue-state.ts";
import { CardStatus } from "../workflow/card.ts";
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

/** A board agent with the title of its card, so a screen names the card without reading the Plan. */
export const TitledBoardAgent = Schema.Struct({
  ...BoardAgent.fields,
  /**
   * The card's title in the conversation's Plan. Null for the Goal's own agents, and for a card the
   * Plan no longer has or that belongs to an earlier Goal of the conversation.
   */
  cardTitle: Schema.NullOr(Schema.String),
});
export type TitledBoardAgent = typeof TitledBoardAgent.Type;

/**
 * Where one subagent stands, without its task or answer (decisions.md "서브에이전트의 상태를 본문
 * 없이 따로 읽는다"). Its conversation is read on its own.
 */
export const SubagentStatusView = Schema.Struct({
  id: Schema.String,
  /** null for a one-off run. */
  name: Schema.NullOr(Schema.String),
  status: SubagentStatus,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  /** The Goal, card and role of a board agent; null for an agent a chat turn started. */
  board: Schema.NullOr(TitledBoardAgent),
});
export type SubagentStatusView = typeof SubagentStatusView.Type;

/** What became of a person's message to a subagent, so a page can say it. */
export const SubagentMessageSent = JsonTaggedUnion({
  /** The agent runs: the message waits in its queue and joins when one of its tool calls returns. */
  Queued: { message: QueuedMessage },
  /**
   * The card's agent had ended: the card reopened, and its next attempt goes on in that agent's
   * conversation from the message. `cardStatus` is where the card is now.
   */
  CardReopened: { cardId: Schema.String, cardStatus: CardStatus },
  /**
   * The card cannot reopen, because its work already joined the Goal or its board no longer runs
   * it: the message waits in the Goal's conversation for its planner.
   */
  SentToPlanner: { cardId: Schema.String, message: QueuedMessage },
});
export type SubagentMessageSent = typeof SubagentMessageSent.Type;
