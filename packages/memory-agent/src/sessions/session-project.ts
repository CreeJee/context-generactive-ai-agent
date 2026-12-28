import { Effect, Option, Schema } from "effect";
import { type SqlClient, SqlSchema } from "effect/sql";

/** Finds the project a conversation belongs to; none when the store has no such conversation. */
export const sessionProjectFinder = (sql: SqlClient.SqlClient) => {
  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ projectId: Schema.String }),
    execute: (sessionId) =>
      sql`SELECT project_id AS "projectId" FROM sessions WHERE id = ${sessionId}`,
  });
  return (sessionId: string) =>
    Effect.map(
      find(sessionId),
      Option.map(({ projectId }) => projectId),
    );
};
