import { Clock, Context, Effect, HashMap, Layer, Option, Schema } from "effect";
import { sessionMessages } from "../agent/history.ts";
import { Attachments } from "../attachments/attachments.ts";
import { threadMessages } from "../chat-store/thread-messages.ts";
import { SqlClient, SqlSchema } from "effect/sql";
import { MemoryEntries } from "../memory/entries.ts";
import { serverRestartedCode, serverRestartedMessage } from "../agent/run-state.ts";
import { endDisconnectedRunLogs } from "../goals/durable-stream.ts";
import { displayMessages } from "./display-messages.ts";

const MissingThread = Schema.Struct({ id: Schema.String });

/** A conversation's last run, cut off by this start, that the server continues in a new run. */
const RestartedRun = Schema.Struct({ sessionId: Schema.String, runId: Schema.String });
export type RestartedRun = typeof RestartedRun.Type;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memoryEntries = yield* MemoryEntries;
  const attachments = yield* Attachments;
  const rows = yield* threadMessages;

  // Sessions recorded before chat state existed are migrated once from their durable evidence.
  // This keeps provider migration independent of any provider-side conversation state.
  const fallbackThread = (threadId: string) =>
    Effect.gen(function* () {
      const session = yield* memoryEntries.session(threadId);
      // Read the images first: the transcript is built in one synchronous pass.
      const images = yield* attachments.forEntries(
        session
          .filter((memoryEntry) => memoryEntry.kind === "user")
          .map((memoryEntry) => memoryEntry.id),
      );
      return sessionMessages(session, (memoryEntryId) =>
        Option.getOrElse(HashMap.get(images, memoryEntryId), () => []),
      );
    });

  const missingThreads = SqlSchema.findAll({
    Request: Schema.Void,
    Result: MissingThread,
    execute: () => sql`
      SELECT sessions.id FROM sessions
      LEFT JOIN chat_threads ON chat_threads.thread_id = sessions.id
      WHERE chat_threads.thread_id IS NULL AND sessions.parent_session_id IS NULL
      ORDER BY sessions.created_at, sessions.id`,
  });
  const missingThread = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: MissingThread,
    execute: (id) => sql`
      SELECT sessions.id FROM sessions
      LEFT JOIN chat_threads ON chat_threads.thread_id = sessions.id
      WHERE sessions.id = ${id} AND chat_threads.thread_id IS NULL`,
  });
  /** Writes the session's thread as its memory entries recorded it, unless the thread exists. */
  const materialize = (threadId: string, updatedAt: number) =>
    Effect.flatMap(fallbackThread(threadId), (messages) =>
      sql`
        INSERT OR IGNORE INTO chat_threads (thread_id, updated_at) VALUES (${threadId}, ${updatedAt})
        RETURNING thread_id`.pipe(
        Effect.flatMap((created) =>
          Effect.when(rows.insertFrom(threadId, 0, messages), Effect.succeed(created.length > 0)),
        ),
      ),
    );

  // Existing chat threads are authoritative and are never overwritten. The session id remains the
  // thread id, so titles, memory entries, attachments and URLs keep pointing at the same
  // conversation after the provider runtime migration.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const updatedAt = yield* Clock.currentTimeMillis;
      // Sessions are rebuilt one after another: each reads its own memory entries and attachments.
      yield* Effect.forEach(yield* missingThreads(), ({ id }) => materialize(id, updatedAt), {
        discard: true,
        concurrency: 1,
      });
    }),
  );
  const display = yield* displayMessages;
  yield* display.prepare();

  /**
   * The conversations whose last run the restart cuts: top-level ones the engine's model answers, not
   * archived, with a run no Goal bound. A subagent's thread is continued by its own recovery, and a
   * Goal's run by its execution. A run that went on with a disconnected run and saved no step is not
   * continued again.
   */
  const disconnectedConversations = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RestartedRun,
    execute: () => sql`
      SELECT run.thread_id AS "sessionId", run.run_id AS "runId" FROM chat_runs run
      JOIN sessions session ON session.id = run.thread_id
        AND session.parent_session_id IS NULL
        AND session.archived_at IS NULL
      WHERE run.status IN ('running', 'interrupted')
        AND run.run_id = (
          SELECT latest.run_id FROM chat_runs latest WHERE latest.thread_id = run.thread_id
          ORDER BY latest.started_at DESC, latest.run_id DESC LIMIT 1
        )
        AND NOT EXISTS (SELECT 1 FROM goal_run_bindings binding WHERE binding.run_id = run.run_id)
        AND NOT (run.resumes_disconnected = 1 AND run.saved_steps = 0)
      ORDER BY run.thread_id`,
  });

  // One process owns the database, so running and approval-interrupted runs belonged to the old
  // process after a restart. The provider continuation they depended on is gone: leaving their
  // interrupts pending makes a reloaded page offer an approval that can only fail. Retire the
  // interrupts and runs together. A conversation of its own whose last run was cut, outside a Goal,
  // is continued by the server in a new run (R10); the user decides about any other.
  // The delivery logs those runs left open end with them.
  const restartedAt = yield* Clock.currentTimeMillis;
  const [restarted] = yield* sql.withTransaction(
    Effect.all(
      [
        disconnectedConversations(),
        sql`
        UPDATE chat_interrupts
        SET status = 'cancelled', resolved_at = ${restartedAt}
        WHERE status = 'pending' AND run_id IN (
          SELECT run_id FROM chat_runs WHERE status IN ('running', 'interrupted')
        )`,
        sql`
        UPDATE chat_runs
        SET status = 'failed', finished_at = ${restartedAt},
            error = ${serverRestartedMessage},
            error_code = ${serverRestartedCode}
        WHERE status IN ('running', 'interrupted')`,
        endDisconnectedRunLogs,
      ],
      { concurrency: 1 },
    ),
  );

  /** Imports may create sessions after this service's startup migration has already run. */
  const prepare = (sessionId: string) =>
    Effect.flatMap(
      missingThread(sessionId),
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ id }) =>
          Effect.flatMap(Clock.currentTimeMillis, (updatedAt) => materialize(id, updatedAt)).pipe(
            Effect.andThen(display.prepare(id)),
          ),
      }),
    );

  return {
    /** Makes the session's thread and its pages before they are read. */
    prepare,
    /**
     * The conversations this start cut off, one per conversation: its last run, which was running
     * or waiting for approval, outside a Goal.
     */
    restartedRuns: restarted,
  };
});

/**
 * Chat state at startup, keyed by session id: threads for sessions recorded before chat state
 * existed, the history pages, and the runs the previous process left unfinished. `RunStore` reads
 * and writes the rows after that.
 */
export class ChatState extends Context.Service<ChatState, Effect.Success<typeof make>>()(
  "memory-agent/chat-state/chat-state/ChatState",
) {
  static readonly layer = Layer.effect(ChatState, make);
}
