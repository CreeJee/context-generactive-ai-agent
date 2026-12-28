import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { taskStatusWrites } from "../../src/sessions/orchestrator-notifications.ts";

/**
 * Leaves the end of a task the conversation started in its notifications, waking the conversation.
 * Gives the notification's id.
 */
export const leaveTaskEnd = Effect.fnUntraced(function* (sessionId: string, summary: string) {
  const id = `${sessionId}:task-ended`;
  yield* taskStatusWrites(yield* SqlClient.SqlClient).putOnce({
    id,
    sessionId,
    delivery: "wake",
    payload: {
      _tag: "TaskStatus",
      taskId: `${sessionId}:task`,
      parentRunId: `${sessionId}:parent-run`,
      kind: "completed",
      summary,
      detail: {},
    },
  });
  return id;
});
