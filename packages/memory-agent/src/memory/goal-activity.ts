import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { fallbackLogged } from "../runtime/logged-failures.ts";

const RunningBoardRow = Schema.Struct({ running: Schema.Literals([0, 1]) });

/**
 * Whether any session's current Goal is actively executing on a kanban board (not stopped and not
 * paused). Background vector embedding and skill vector preparation wait while a board executes so
 * ONNX model work does not contend with card builds and tests.
 */
export const hasRunningGoalBoard = (sql: SqlClient.SqlClient): Effect.Effect<boolean> =>
  SqlSchema.findOne({
    Request: Schema.Void,
    Result: RunningBoardRow,
    execute: () => sql`
      SELECT EXISTS (
        SELECT 1
        FROM kanban_goals k
        JOIN workflow_goal_identities g ON g.goal_instance_id = k.goal_instance_id
        JOIN session_workflows w ON w.session_id = g.session_id
        JOIN workflow_state_revisions r ON r.id = w.revision_id
        WHERE k.status = 'active'
          AND r.phase = 'running'
          AND json_extract(r.plan_json, '$.status') = 'executing'
          AND coalesce(json_extract(r.goal_json, '$.status'), '') != 'paused'
      ) AS running`,
  })().pipe(
    Effect.map(({ running }) => running === 1),
    fallbackLogged("Running Goal board check failed", () => false),
  );
