import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/** A session the report reads evidence from, after its project was checked. */
const ProblemReportSession = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.NullOr(Schema.String),
});
export type ProblemReportSession = typeof ProblemReportSession.Type;
const SessionKey = Schema.Struct({ projectId: Schema.String, sessionId: Schema.String });

/** The project hint is not an authority. Enforce the pair before reading any report evidence. */
export const problemReportSession = Effect.fn("problemReportSession")(function* (
  projectId: string,
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* SqlSchema.findOneOption({
    Request: SessionKey,
    Result: ProblemReportSession,
    execute: (key) => sql`
      SELECT id, project_id AS "projectId", title FROM sessions
      WHERE id = ${key.sessionId} AND project_id = ${key.projectId}`,
  })({ projectId, sessionId });
});
