/**
 * What the models read of a person's message to a card's agent that had ended (decisions.md
 * "t3code 보드 패널(4단계)의 동작을 정한다" 1): the reopened card's agent gets it as a note of its
 * next attempt, and when the card cannot reopen, the Goal's planner gets it as the user's statement.
 */

/** The note a reopened card's next attempt starts from, in that agent's own conversation. */
export const reopenedCardNote = (text: string) =>
  `The user read your work on this card and wrote to you:\n${text}`;

/**
 * The user's statement that hands the message to the Goal's planner: the card it was written to cannot
 * reopen, because its work already joined the Goal or its board no longer runs it.
 */
export const plannerMessage = (message: {
  readonly cardId: string;
  readonly cardTitle: string | null;
  readonly text: string;
}) =>
  [
    `I wrote this to the agent that worked on card ${message.cardId}${message.cardTitle === null ? "" : ` ("${message.cardTitle}")`}. That card is done or no longer runs, so it was not reopened; decide whether the board needs a card for it.`,
    message.text,
  ].join("\n\n");
