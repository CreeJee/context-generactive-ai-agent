import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { delegationStatusWrites } from "../../src/sessions/model-notices.ts";

/**
 * Leaves the end of a task the conversation started in its notices, waking the conversation.
 * Gives the notice's id.
 */
export const leaveDelegationEnd = Effect.fnUntraced(function* (sessionId: string, summary: string) {
  const id = `${sessionId}:task-ended`;
  yield* delegationStatusWrites(yield* SqlClient.SqlClient).putOnce({
    id,
    sessionId,
    delivery: "wake",
    payload: {
      _tag: "DelegationStatus",
      delegationId: `${sessionId}:task`,
      parentRunId: `${sessionId}:parent-run`,
      kind: "completed",
      summary,
      detail: {},
    },
  });
  return id;
});
