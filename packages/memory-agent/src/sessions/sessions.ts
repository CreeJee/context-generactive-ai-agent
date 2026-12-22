import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Clock, Context, DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlError, SqlSchema } from "effect/sql";
import { Checkouts, ProjectCheckout } from "../imports/checkouts.ts";
import { firstMessageTitle } from "./title.ts";
import { Projects } from "../projects/projects.ts";
import { PermissionMode, type Project } from "../projects/contracts.ts";
import { ModelSelection } from "../providers/contracts.ts";
import { Session, type SessionSetting } from "./contracts.ts";
import { projectForRun } from "./run-project.ts";

export { Session } from "./contracts.ts";

/** The other tool's transcript a conversation was imported from. */
export interface ImportedTranscript {
  readonly source: string;
  readonly externalId: string;
}

/** Where in its repository a conversation ran, when that was a worktree or a known branch. */
export interface SessionOrigin {
  readonly worktreePath: string | null;
  readonly branch: string | null;
}

const SessionRow = Schema.Struct({
  id: Schema.String,
  project_id: Schema.String,
  title: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  agent: Schema.NullOr(Schema.String),
  archived_at: Schema.NullOr(Schema.String),
  imported_from: Schema.NullOr(Schema.String),
  worktree_path: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  model_selection: Schema.NullOr(Schema.String),
  permission_mode: Schema.NullOr(PermissionMode),
});
/** A listed session row with the text of its first message, when that names it. */
const ListedSessionRow = Schema.Struct({
  ...SessionRow.fields,
  first_message: Schema.OptionFromNullOr(Schema.String),
});
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
/** The stored model; text that no longer reads as one counts as none. */
const storedModel = (text: string | null): ModelSelection | null =>
  text === null ? null : Option.getOrNull(decodeModel(text));
function toSession(row: typeof SessionRow.Type): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    createdAt: row.created_at,
    agent: row.agent,
    archivedAt: row.archived_at,
    importedFrom: row.imported_from,
    worktreePath: row.worktree_path,
    branch: row.branch,
    model: storedModel(row.model_selection),
    permissionMode: row.permission_mode,
  };
}

export class SessionNotFound extends Schema.TaggedError<
  SessionNotFound,
  { readonly brand: unique symbol }
>()("SessionNotFound", {
  id: Schema.String,
}) {}

/**
 * The folder a new conversation asked to run in is not a checkout of its project's repository: it
 * does not exist, belongs to another repository, or is another place inside this one.
 */
export class SessionFolderRejected extends Schema.TaggedError<
  SessionFolderRejected,
  { readonly brand: unique symbol }
>()("SessionFolderRejected", {
  path: Schema.String,
}) {}

const NewSession = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  agent: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(Schema.String),
  permissionMode: Schema.NullOr(PermissionMode),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const projects = yield* Projects;
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  /** What a run's folder is read with: this service's own git and file system. */
  const withRunServices = <A>(effect: Effect.Effect<A, never, FileSystem.FileSystem | Checkouts>) =>
    effect.pipe(
      Effect.provideService(Checkouts, checkouts),
      Effect.provideService(FileSystem.FileSystem, fs),
    );
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );
  const firstMessage = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ text: Schema.String }),
    execute: (sessionId) => sql`
      SELECT text FROM nodes WHERE session_id = ${sessionId} AND kind = 'user'
      ORDER BY seq LIMIT 1`,
  });
  // Older local conversations predate automatic title persistence.
  const withTitle = (
    row: typeof SessionRow.Type,
  ): Effect.Effect<Session, SqlError.SqlError | Schema.SchemaError> => {
    const session = toSession(row);
    if (session.title !== null || session.importedFrom !== null) return Effect.succeed(session);
    return Effect.map(firstMessage(session.id), (message) =>
      Option.match(message, {
        onNone: () => session,
        onSome: ({ text }) => ({ ...session, title: firstMessageTitle(text) }),
      }),
    );
  };
  const found =
    (id: string) =>
    (
      row: Option.Option<typeof SessionRow.Type>,
    ): Effect.Effect<Session, SessionNotFound | SqlError.SqlError | Schema.SchemaError> =>
      Option.match(row, {
        onNone: () => Effect.fail(SessionNotFound.make({ id })),
        onSome: withTitle,
      });
  /** A session row with the source its transcript mapping names, if it was imported. */
  const columns = sql`sessions.id, sessions.project_id, sessions.title, sessions.created_at,
    sessions.agent, sessions.archived_at,
    (SELECT i.source FROM imported_sessions i WHERE i.session_id = sessions.id) AS imported_from,
    sessions.worktree_path, sessions.branch, sessions.model_selection, sessions.permission_mode`;
  const byId = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SessionRow,
    execute: (id) => sql`SELECT ${columns} FROM sessions WHERE id = ${id}`,
  });
  const insert = SqlSchema.findOne({
    Request: NewSession,
    Result: SessionRow,
    execute: (row) => sql`
      INSERT INTO sessions (id, project_id, title, created_at, agent, worktree_path, branch,
        model_selection, permission_mode)
      VALUES (${row.id}, ${row.projectId}, ${row.title}, ${row.createdAt}, ${row.agent},
        ${row.worktreePath}, ${row.branch}, ${row.modelSelection}, ${row.permissionMode})
      RETURNING ${columns}`,
  });
  const list = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.String, archived: Schema.Boolean }),
    Result: ListedSessionRow,
    execute: ({ projectId, archived }) => sql`
      SELECT ${columns},
        CASE WHEN sessions.title IS NULL AND NOT EXISTS
            (SELECT 1 FROM imported_sessions imported WHERE imported.session_id = sessions.id)
          THEN (SELECT message.text FROM nodes message
            WHERE message.session_id = sessions.id AND message.kind = 'user'
            ORDER BY message.seq LIMIT 1)
        END AS first_message
      FROM sessions
      WHERE project_id = ${projectId} AND parent_session_id IS NULL
        AND archived_at IS ${sql.literal(archived ? "NOT NULL" : "NULL")}
      ORDER BY created_at DESC, id`,
  });
  const archive = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, archivedAt: Schema.NullOr(Schema.String) }),
    Result: SessionRow,
    execute: ({ id, archivedAt }) =>
      sql`UPDATE sessions SET archived_at = ${archivedAt} WHERE id = ${id} RETURNING ${columns}`,
  });
  const storeModel = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, modelSelection: Schema.NullOr(Schema.String) }),
    Result: SessionRow,
    execute: ({ id, modelSelection }) =>
      sql`UPDATE sessions SET model_selection = ${modelSelection} WHERE id = ${id} RETURNING ${columns}`,
  });
  const storePermissionMode = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, permissionMode: Schema.NullOr(PermissionMode) }),
    Result: SessionRow,
    execute: ({ id, permissionMode }) =>
      sql`UPDATE sessions SET permission_mode = ${permissionMode} WHERE id = ${id} RETURNING ${columns}`,
  });
  const storeTitle = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) }),
    Result: SessionRow,
    execute: ({ id, title }) =>
      sql`UPDATE sessions SET title = ${title} WHERE id = ${id} RETURNING ${columns}`,
  });
  const encodeModel = (model: ModelSelection | null) =>
    model === null
      ? Effect.succeed(null)
      : Schema.encodeEffect(Schema.fromJsonString(ModelSelection))(model);

  return {
    get: (id: string) => Effect.flatMap(byId(id), found(id)),

    /** The project a run of the conversation works in now (`run-project.ts`). */
    projectForRun: <P extends Pick<Project, "permissionMode" | "root">>(
      project: P,
      session: SessionSetting,
    ) => withRunServices(projectForRun(project, session)),

    /**
     * Fails with ProjectNotFound when the project is not registered. `worktreePath` is the folder
     * the conversation's runs work in: another checkout of the project's repository, as git says
     * (`Checkouts.projectCheckout`), stored as a real path with the branch checked out there. The
     * project's own folder is stored as none; any other folder fails with SessionFolderRejected.
     */
    create: (
      projectId: string,
      title: string | null = null,
      agent: string | null = null,
      model: ModelSelection | null = null,
      permissionMode: PermissionMode | null = null,
      worktreePath: string | null = null,
    ) =>
      Effect.gen(function* () {
        const project = yield* projects.get(projectId);
        const origin: SessionOrigin =
          worktreePath === null
            ? { worktreePath: null, branch: null }
            : yield* Effect.flatMap(
                checkouts.projectCheckout(project.root, worktreePath),
                ProjectCheckout.$match({
                  ProjectRoot: () => Effect.succeed({ worktreePath: null, branch: null }),
                  OtherCheckout: ({ path, branch }) =>
                    Effect.succeed({ worktreePath: path, branch }),
                  Unrelated: () => Effect.fail(SessionFolderRejected.make({ path: worktreePath })),
                }),
              );
        const row = yield* insert({
          id: yield* crypto.uuidV4(),
          projectId,
          title,
          createdAt: yield* isoNow,
          agent,
          worktreePath: origin.worktreePath,
          branch: origin.branch,
          modelSelection: yield* encodeModel(model),
          permissionMode,
        });
        return toSession(row);
      }),

    /**
     * A conversation migrated from another tool's transcript. It keeps the time that tool started
     * it, so the session list (newest first) puts it where it actually happened. The transcript's
     * mapping is written with it, so a rescan finds this session instead of starting another.
     */
    createImported: (
      projectId: string,
      title: string | null,
      createdAt: string,
      transcript: ImportedTranscript,
      origin: SessionOrigin,
    ) =>
      Effect.gen(function* () {
        const row = yield* insert({
          id: yield* crypto.uuidV4(),
          projectId,
          title,
          createdAt,
          agent: null,
          worktreePath: origin.worktreePath,
          branch: origin.branch,
          modelSelection: null,
          permissionMode: null,
        });
        yield* sql`INSERT INTO imported_sessions (source, external_id, session_id)
          VALUES (${transcript.source}, ${transcript.externalId}, ${row.id})`;
        return toSession({ ...row, imported_from: transcript.source });
      }).pipe(sql.withTransaction),

    /** Fills in where a conversation ran once that is known; what is recorded already stays. */
    recordOrigin: (id: string, origin: SessionOrigin) =>
      Effect.asVoid(sql`
        UPDATE sessions SET worktree_path = coalesce(worktree_path, ${origin.worktreePath}),
          branch = coalesce(branch, ${origin.branch})
        WHERE id = ${id}`),

    /**
     * Newest first. Archived conversations are listed only when asked for, and then only they are.
     * A subagent's session is shown with the session that started it, not here.
     */
    list: (projectId: string, archived = false) =>
      Effect.map(list({ projectId, archived }), (rows) =>
        rows.map((row): Session =>
          Option.match(row.first_message, {
            onNone: () => toSession(row),
            onSome: (text) => ({ ...toSession(row), title: firstMessageTitle(text) }),
          }),
        ),
      ),

    /** Moves a conversation out of the list or back. Messages, memory and search are untouched. */
    setArchived: (id: string, archived: boolean) =>
      Effect.gen(function* () {
        const row = yield* archive({ id, archivedAt: archived ? yield* isoNow : null });
        return yield* found(id)(row);
      }),

    /** Gives the conversation a model of its own, or with null lets it follow the app's again. */
    setModel: (id: string, model: ModelSelection | null) =>
      Effect.gen(function* () {
        const row = yield* storeModel({ id, modelSelection: yield* encodeModel(model) });
        return yield* found(id)(row);
      }),

    /** Gives the conversation a permission mode of its own, or with null its project's again. */
    setPermissionMode: (id: string, mode: PermissionMode | null) =>
      Effect.flatMap(storePermissionMode({ id, permissionMode: mode }), found(id)),

    /** Names a conversation; `null` puts the automatic title back. */
    rename: (id: string, title: string | null) =>
      Effect.gen(function* () {
        const row = yield* storeTitle({ id, title });
        return yield* found(id)(row);
      }),
  };
});

/** Conversations inside a project. Ownership and resume rules arrive with the session phase. */
export class Sessions extends Context.Service<Sessions, Effect.Success<typeof make>>()(
  "memory-agent/sessions/sessions",
) {
  static readonly layer = Layer.effect(Sessions, make).pipe(
    Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeFileSystem.layer, Checkouts.layer)),
  );
}
