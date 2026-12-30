/**
 * What the models read of a person's message to a Goal task's agent that had ended:
 * the reopened Goal task's agent gets it as a note of its
 * next attempt, and when the Goal task cannot reopen, the Goal's planner gets it as the user's statement.
 */

/** The note a reopened Goal task's next attempt starts from, in that agent's own conversation. */
export const reopenedGoalTaskNote = (text: string) =>
  `The user read your work on this Goal task and wrote to you:\n${text}`;

/**
 * The user's statement that hands the message to the Goal's planner: the Goal task it was written to cannot
 * reopen, because its work already joined the Goal or its board no longer runs it.
 */
export const plannerMessage = (message: {
  readonly goalTaskId: string;
  readonly goalTaskTitle: string | null;
  readonly text: string;
}) =>
  [
    `I wrote this to the agent that worked on Goal task ${message.goalTaskId}${message.goalTaskTitle === null ? "" : ` ("${message.goalTaskTitle}")`}. That Goal task is done or no longer runs, so it was not reopened; decide whether the board needs a Goal task for it.`,
    message.text,
  ].join("\n\n");
