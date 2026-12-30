/**
 * `memory checkpoints list|restore`: the points a conversation's runs took of the project's work
 * folder, and putting the folder back to one (`../checkpoints/work-checkpoints.ts`).
 *
 * Both read the storage folder read-only, so they answer while the engine is running, which is when a
 * user wants a folder back. The points themselves are in the project's git repository.
 */
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { WorkspaceCheckpoints } from "../checkpoints/work-checkpoints.ts";
import { runFolder } from "../sessions/run-project.ts";
import { CliFailure } from "./project-reference.ts";

/**
 * The folder a conversation's runs work in, which is the one its points were taken of: its own
 * folder when it runs in a worktree of the project's repository, otherwise its project's.
 */
const projectRootOf = Effect.fnUntraced(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const found = yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      root: Schema.String,
      worktreePath: Schema.NullOr(Schema.String),
      importedFrom: Schema.NullOr(Schema.String),
    }),
    execute: (id) => sql`
      SELECT p.root, s.worktree_path AS "worktreePath",
        (SELECT i.source FROM imported_sessions i WHERE i.session_id = s.id) AS "importedFrom"
      FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ${id}`,
  })(sessionId).pipe(Effect.orDie);
  return yield* Option.match(found, {
    onNone: () =>
      Effect.fail(CliFailure.make({ code: "session_not_found", detail: { sessionId } })),
    onSome: ({ root, ...session }) => runFolder(root, session),
  });
});

/**
 * Whether a run of the conversation is going, as the engine's database has it. The engine that runs it is
 * another process, so its record is all this one can see; a run cut by a crash stays `running`
 * there until the engine starts again.
 */
const runGoing = Effect.fnUntraced(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const going = yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ run_id: Schema.String }),
    execute: (id) => sql`
      SELECT run_id FROM chat_runs WHERE thread_id = ${id} AND status = 'running' LIMIT 1`,
  })(sessionId).pipe(Effect.orDie);
  return Option.isSome(going);
});

/** The conversation's points, newest first. */
export const listCheckpoints = Effect.fn("cli.listCheckpoints")(function* (sessionId: string) {
  const root = yield* projectRootOf(sessionId);
  const listed = yield* (yield* WorkspaceCheckpoints).list({ root, sessionId });
  return {
    sessionId,
    root,
    checkpoints: listed.map(({ key, takenAt, head }) => ({ key, takenAt, head })),
  };
});

/** Puts the conversation's project folder back as the point `key` has it. */
export const restoreCheckpoint = Effect.fn("cli.restoreCheckpoint")(function* (
  sessionId: string,
  key: string,
) {
  const root = yield* projectRootOf(sessionId);
  const context = yield* Effect.context<SqlClient.SqlClient>();
  const restored = yield* (yield* WorkspaceCheckpoints)
    .restore({
      root,
      sessionId,
      key,
      running: Effect.provideContext(runGoing(sessionId), context),
    })
    .pipe(
      Effect.mapError(({ reason }) =>
        CliFailure.make({ code: reason, detail: { sessionId, key } }),
      ),
    );
  return { sessionId, root, key, ...restored };
});
