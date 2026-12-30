import { Effect, Array as EffectArray, Option, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

/**
 * Evidence from real use that a project could work better: what the user had to correct, tool
 * calls that kept failing there, and Goal tasks that failed or were replanned.
 */
export const Signal = Schema.TaggedUnion({
  correction: {
    projectId: Schema.String,
    /** The user message that made the correction. */
    memoryEntryId: Schema.String,
    text: Schema.String,
    /** The latest message it corrected. */
    corrected: Schema.String,
    createdAt: Schema.String,
  },
  tool_failure: {
    projectId: Schema.String,
    memoryEntryId: Schema.String,
    toolName: Schema.String,
    /** What failures of the same cause share; see {@link failureSignature}. */
    signature: Schema.String,
    excerpt: Schema.String,
    createdAt: Schema.String,
  },
  goal_task_failure: {
    projectId: Schema.String,
    goalInstanceId: Schema.String,
    goalTaskId: Schema.String,
    failureStreak: Schema.Int,
    replans: Schema.Int,
    reason: Schema.NullOr(Schema.String),
    /** When the Goal task's latest attempt last changed. */
    createdAt: Schema.String,
  },
});
export type Signal = typeof Signal.Type;

export class SignalsFailed extends Schema.TaggedError<
  SignalsFailed,
  { readonly brand: unique symbol }
>()("SignalsFailed", {
  /** The database read or a stored row failed; `cause` has the SQL or decode error. */
  reason: Schema.Literals(["storage"]),
  cause: Schema.Defect(),
}) {}

const excerptLength = 400;
const claudeCodeDeclined = "The user doesn't want to proceed with this tool use.";
const deniedCommand = /^Permission to use (\S+) with command /u;
const exitLine = /^Exit code \d+$/u;

/**
 * The first meaningful line of a failed tool result with paths, quoted text and numbers made
 * generic, so failures of one cause group together. Denied permissions group by tool: the commands
 * differ (`sed`, `head`, `grep`) but the fix is one rule about which tool to use, and the excerpts
 * keep the commands.
 */
export const failureSignature = (text: string) => {
  const first = Option.getOrElse(
    EffectArray.findFirst(text.split("\n"), (line) =>
      Option.liftPredicate(line.trim(), (trimmed) => trimmed !== "" && !exitLine.test(trimmed)),
    ),
    () => "",
  );
  const denied = deniedCommand.exec(first);
  return denied !== null
    ? `permission denied: ${denied[1]}`
    : first
        // A quote opens only away from a word, so the apostrophe in "can't" is not one.
        .replace(/(?<![\p{L}\p{N}])(["'`]).*?\1(?![\p{L}\p{N}])/gu, "<text>")
        .replace(/(?:~|\.{0,2})?(?:\/[\w.@+-]+)+/gu, "<path>")
        .replace(/\d+/gu, "<n>")
        .slice(0, 120);
};

const CorrectionRow = Schema.Struct({
  project_id: Schema.String,
  id: Schema.String,
  text: Schema.String,
  corrected: Schema.String,
  created_at: Schema.String,
});
const FailureRow = Schema.Struct({
  project_id: Schema.String,
  id: Schema.String,
  tool_name: Schema.NullOr(Schema.String),
  text: Schema.String,
  created_at: Schema.String,
});
const GoalTaskRow = Schema.Struct({
  project_id: Schema.String,
  goal_instance_id: Schema.String,
  goal_task_id: Schema.String,
  failure_streak: Schema.Int,
  replans: Schema.Int,
  reason: Schema.NullOr(Schema.String),
  latest_at: Schema.String,
});

/** The signals recorded in `projectIds` since `since` (ISO time); a Goal task by its latest attempt. */
export const collectSignals = Effect.fn("Improve.collectSignals")(function* (
  projectIds: EffectArray.NonEmptyReadonlyArray<string>,
  since: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const failed = (cause: SqlError.SqlError | Schema.SchemaError) =>
    SignalsFailed.make({ reason: "storage", cause });
  const rows =
    <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
    <A>(query: Effect.Effect<ReadonlyArray<A>, SqlError.SqlError>) =>
      query.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema))),
        Effect.mapError(failed),
      );
  const [corrections, failures, goalTasks] = yield* Effect.all(
    [
      // A message that corrects several memory entries is one correction, paired with the latest of them.
      rows(CorrectionRow)(sql`SELECT project_id, id, text, corrected, created_at FROM (
          SELECT u.project_id, u.id, u.text, u.created_at, u.seq, t.text AS corrected,
            row_number() OVER (PARTITION BY u.id ORDER BY t.seq DESC) AS latest
          FROM memory_links e JOIN memory_entries u ON u.id = e.from_id JOIN memory_entries t ON t.id = e.to_id
          WHERE e.kind = 'corrects' AND u.kind = 'user'
            AND u.project_id IN ${sql.in(projectIds)} AND u.created_at >= ${since})
        WHERE latest = 1 ORDER BY seq`),
      // Only calls from imported conversations. A failure of this engine's own tools is a recovery
      // hint to the agent (read again, start the page over) and says nothing about the project.
      // A call the user declined in Claude Code did not fail; Claude Code reports it with this
      // fixed text and no other mark.
      rows(FailureRow)(sql`SELECT project_id, id, json_extract(detail, '$.toolName') AS tool_name,
          substr(text, 1, 2000) AS text, created_at
        FROM memory_entries
        WHERE kind = 'tool_result' AND json_extract(detail, '$.ok') = 0
          AND json_extract(detail, '$.importedFrom') IS NOT NULL
          AND NOT (json_extract(detail, '$.importedFrom') = 'claude-code'
            AND text LIKE ${`${claudeCodeDeclined}%`})
          AND project_id IN ${sql.in(projectIds)} AND created_at >= ${since}
        ORDER BY seq`),
      // Attempt times are epoch milliseconds.
      rows(
        GoalTaskRow,
      )(sql`SELECT s.project_id, c.goal_instance_id, c.goal_task_id, c.failure_streak,
          c.replans, c.reason,
          strftime('%Y-%m-%dT%H:%M:%fZ', MAX(a.updated_at) / 1000.0, 'unixepoch') AS latest_at
        FROM goal_tasks c
        JOIN goal_boards k ON k.goal_instance_id = c.goal_instance_id
        JOIN goal_instances g ON g.goal_instance_id = c.goal_instance_id
        JOIN sessions s ON s.id = g.session_id
        JOIN goal_task_attempts a
          ON a.goal_instance_id = c.goal_instance_id AND a.goal_task_id = c.goal_task_id
        WHERE (c.failure_streak > 0 OR c.replans > 0) AND s.project_id IN ${sql.in(projectIds)}
        GROUP BY c.goal_instance_id, c.goal_task_id
        HAVING MAX(a.updated_at) >= ${Date.parse(since)}`),
    ],
    { concurrency: 3 },
  );
  return [
    ...corrections.map((row) =>
      Signal.cases.correction.make({
        projectId: row.project_id,
        memoryEntryId: row.id,
        text: row.text.slice(0, excerptLength),
        corrected: row.corrected.slice(0, excerptLength),
        createdAt: row.created_at,
      }),
    ),
    ...failures.map((row) =>
      Signal.cases.tool_failure.make({
        projectId: row.project_id,
        memoryEntryId: row.id,
        toolName: row.tool_name ?? "unknown",
        signature: failureSignature(row.text),
        excerpt: row.text.slice(0, excerptLength),
        createdAt: row.created_at,
      }),
    ),
    ...goalTasks.map((row) =>
      Signal.cases.goal_task_failure.make({
        projectId: row.project_id,
        goalInstanceId: row.goal_instance_id,
        goalTaskId: row.goal_task_id,
        failureStreak: row.failure_streak,
        replans: row.replans,
        reason: row.reason,
        createdAt: row.latest_at,
      }),
    ),
  ];
});
