import { isTruthy } from "../truthy.ts";
import { failureTags } from "../runtime/logged-failures.ts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Array as EffectArray,
  Number as EffectNumber,
  Option,
  DateTime,
  Cause,
  Chunk,
  Context,
  Effect,
  FileSystem,
  Layer,
  Schema,
  Sink,
  Stream,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { GlobalSettings } from "../settings/global.ts";
import { StorageFolder } from "../settings/storage-folder.ts";
import { canonicalPathEffect, relativeBySpelling } from "../files/paths.ts";
import { Projects } from "../projects/projects.ts";
import { SecretRedactor, type SecretRedactionFailed } from "../secrets/redactor.ts";
import { Sessions } from "../sessions/sessions.ts";
import { BulkMemoryEntries } from "./bulk.ts";
import {
  TranscriptItem,
  type ConversationImportSourceName,
  type TranscriptStart,
} from "./items.ts";
import { ProjectWorktrees, type Placement } from "./worktree-projects.ts";
import type { PassProgress } from "./contracts.ts";
import { readLinesFrom } from "./lines.ts";
import { findTranscripts, conversationImportSources, type Transcript } from "./sources.ts";
import { WriteSlots } from "./write-slots.ts";
import { keepWorktreeParents, readKnownRoots } from "./worktree-parents.ts";

/** How long a conversation's title may be; the session list shows one line. */
const titleLength = 60;
/** How much of a failure settings shows; the rest adds nothing to "this file could not be read". */
const failureLength = 300;
/**
 * Text written per transaction. The pass runs in a worker with its own connection, and while it
 * holds the write lock the server's own writes wait, so a long transcript is written in pieces.
 * The trigram index's cost follows the text, not the item count: 200 items of tool output held up
 * to 2.4 MB, and the write lock for seconds.
 */
const writeChunkText = 256 * 1024;

/** The text an item adds to the trigram index. */
const indexedText = (item: TranscriptItem) =>
  TranscriptItem.$match(item, {
    session: () => 0,
    ignored: () => 0,
    message: ({ text }) => text.length,
    tool_result: ({ text }) => text.length,
    tool_call: ({ text, refs }) => text.length + EffectNumber.sumAll(refs.map((ref) => ref.length)),
  });

/** Items written in one transaction, and the text they add to the index. */
interface WritePiece {
  readonly items: Chunk.Chunk<TranscriptItem>;
  readonly text: number;
}

/** Takes items into one piece until their text reaches `writeChunkText`. */
const writePiece = Sink.reduceWhile(
  (): WritePiece => ({ items: Chunk.empty(), text: 0 }),
  (piece) => piece.text < writeChunkText,
  (piece, item: TranscriptItem): WritePiece => ({
    items: Chunk.append(piece.items, item),
    text: piece.text + indexedText(item),
  }),
);

/** How many transcripts each source has on disk. */
export type TranscriptCounts = ReadonlyArray<{
  readonly source: ConversationImportSourceName;
  readonly transcripts: number;
}>;

const Cursor = Schema.Struct({
  byte_offset: Schema.Finite,
  size: Schema.Finite,
  mtime_ms: Schema.Finite,
  skipped: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
});
type Cursor = typeof Cursor.Type;

/**
 * The import records could not be read or written. The reason names the step, so a log shows where
 * a pass stopped without the SQL or a path; the cause stays with the error.
 */
const ConversationImportStoreReason = Schema.TaggedUnion({
  // Folders a repository makes worktrees in, read at the start and kept at the end.
  WorktreeParents: {},
  // Moving a worktree project's sessions and memory entries into its repository's project.
  Fold: {},
  // Which session a transcript writes into.
  Mapping: {},
  // How far a transcript was read.
  Cursor: {},
  // A conversation's title from its opening message.
  Title: {},
  // Why a transcript failed, kept for the next pass.
  FailureRecord: {},
});

export class ConversationImportStoreFailed extends Schema.TaggedError<
  ConversationImportStoreFailed,
  { readonly brand: unique symbol }
>()("ConversationImportStoreFailed", {
  reason: ConversationImportStoreReason,
  cause: Schema.Defect(),
}) {}
const mapStoreFailure = <A, E>(
  step: keyof typeof ConversationImportStoreReason.cases,
  effect: Effect.Effect<A, E>,
) =>
  Effect.mapError(effect, (cause) =>
    ConversationImportStoreFailed.make({
      reason: ConversationImportStoreReason.cases[step].make({}),
      cause,
    }),
  );

/** What settings says went wrong: the failures' tags, never the transcript's content. */
const failureOf = <E>(cause: Cause.Cause<E>) => failureTags(cause).slice(0, failureLength);

const firstLine = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, titleLength);

const make = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filesystemContext = yield* Effect.context<FileSystem.FileSystem>();
    const sql = yield* SqlClient.SqlClient;
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const storage = yield* StorageFolder;
    const projects = yield* Projects;
    const sessions = yield* Sessions;
    const bulk = yield* BulkMemoryEntries;
    const slots = yield* WriteSlots;
    const config = yield* GlobalSettings;
    const redactor = yield* SecretRedactor;
    const canonicalPath = (path: string) =>
      canonicalPathEffect(path).pipe(Effect.provideContext(filesystemContext));
    const storageFolder = yield* canonicalPath(storage.path);
    const projectWorktrees = yield* ProjectWorktrees;

    const hideText = (text: string) =>
      Effect.map(redactor.redactText(text), (redaction) => redaction.text);

    /** An item as memory may keep it: its text and the files or URLs it names, secrets hidden. */
    const hideSecrets = (
      item: TranscriptItem,
    ): Effect.Effect<TranscriptItem, SecretRedactionFailed> =>
      TranscriptItem.$match(item, {
        session: (item) => Effect.succeed(item),
        ignored: (item) => Effect.succeed(item),
        message: (item) =>
          Effect.map(hideText(item.text), (text) => TranscriptItem.message({ ...item, text })),
        tool_result: (item) =>
          Effect.map(hideText(item.text), (text) => TranscriptItem.tool_result({ ...item, text })),
        tool_call: (item) =>
          Effect.map(
            Effect.all(
              [hideText(item.text), Effect.forEach(item.refs, hideText, { concurrency: 1 })],
              { concurrency: 1 },
            ),
            ([text, refs]) => TranscriptItem.tool_call({ ...item, text, refs }),
          ),
      });

    const readCursor = SqlSchema.findOneOption({
      Request: Schema.Struct({ source: Schema.String, path: Schema.String }),
      Result: Cursor,
      execute: ({ source, path }) => sql`SELECT byte_offset, size, mtime_ms, skipped, cwd
        FROM import_cursors WHERE source = ${source} AND path = ${path}`,
    });
    const saveCursor = (
      transcript: Transcript,
      cursor: {
        readonly cwd: string | null;
        readonly offset: number;
        readonly size: number;
        readonly mtimeMs: number;
        readonly imported: number;
        readonly skipped: string | null;
        readonly now: string;
      },
    ) => sql`
      INSERT INTO import_cursors ${sql.insert({
        source: transcript.source,
        path: transcript.path,
        external_id: transcript.externalId,
        cwd: cursor.cwd,
        byte_offset: cursor.offset,
        size: cursor.size,
        mtime_ms: cursor.mtimeMs,
        imported: cursor.imported,
        skipped: cursor.skipped,
        failure: null,
        updated_at: cursor.now,
      })}
      ON CONFLICT (source, path) DO UPDATE SET external_id = excluded.external_id,
        cwd = coalesce(excluded.cwd, import_cursors.cwd), byte_offset = excluded.byte_offset,
        size = excluded.size, mtime_ms = excluded.mtime_ms,
        imported = import_cursors.imported + excluded.imported, skipped = excluded.skipped,
        failure = NULL, updated_at = excluded.updated_at`;
    const readMapping = SqlSchema.findOneOption({
      Request: Schema.Struct({ source: Schema.String, externalId: Schema.String }),
      Result: Schema.Struct({ session_id: Schema.String }),
      execute: ({ source, externalId }) => sql`SELECT session_id FROM imported_sessions
        WHERE source = ${source} AND external_id = ${externalId}`,
    });

    /**
     * Records why a transcript failed, so the pass can go on with the rest. Keeps how far the
     * transcript was read and what it wrote; size -1 makes the next pass retry it.
     */
    const recordFailure = <E>(transcript: Transcript, cause: Cause.Cause<E>) =>
      Effect.flatMap(
        nowIso,
        (now) => sql`
          INSERT INTO import_cursors (source, path, external_id, size, mtime_ms, failure, updated_at)
          VALUES (${transcript.source}, ${transcript.path}, ${transcript.externalId}, -1, 0,
            ${failureOf(cause)}, ${now})
          ON CONFLICT (source, path) DO UPDATE SET size = -1, skipped = NULL,
            failure = excluded.failure, updated_at = excluded.updated_at`,
      );

    /**
     * The project a recorded working directory belongs to, registering the folder when none does.
     * The deepest registered root wins, and hidden projects count: they still own their memory, so
     * a transcript from that folder belongs to them rather than to a second registration.
     *
     * Registering widens what the file tools and commands may touch. The user asked for this, because
     * these are their own working folders and naming them one by one is the tedious part; the
     * project list can be tidied afterwards (`Projects.setHidden`).
     */
    const findOrAddProject = (cwd: string) =>
      Effect.gen(function* () {
        const canonical = yield* canonicalPath(cwd);
        const owner = yield* projects.deepestContaining(canonical);
        return yield* Option.match(owner, {
          onSome: (project) => Effect.succeed({ project, rejected: null }),
          // A folder that has been deleted, or one inside this engine's own storage, is left alone.
          onNone: () =>
            projects.add(canonical).pipe(
              Effect.map((project) => ({ project, rejected: null })),
              Effect.catchTag("ProjectRootRejected", (rejection) =>
                Effect.succeed({ project: null, rejected: rejection.reason }),
              ),
            ),
        });
      });

    /**
     * A transcript left out for its folder is read again once that folder can be placed: a worktree
     * resolved to its repository, or a folder registered since. Its file need not have changed.
     */
    const placeableNow = (cursor: Cursor, placement: Placement) =>
      cursor.skipped === null || cursor.skipped === "no_session_line" || cursor.cwd === null
        ? Effect.succeed(false)
        : placement.resolve(cursor.cwd, null).pipe(
            Effect.flatMap((placed) => findOrAddProject(placed.path)),
            Effect.map(({ project }) => project !== null),
          );

    const knownRoots = readKnownRoots(sql);
    const keepParents = keepWorktreeParents(sql);
    /**
     * Every registered project, hidden ones included, and whether it is someone's own: a
     * conversation held here or memory outside a session.
     */
    const foldCandidates = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({
        id: Schema.String,
        root: Schema.String,
        hidden: Schema.BooleanFromBit,
        owned: Schema.BooleanFromBit,
      }),
      execute: () => sql`
        SELECT project.id, project.root, project.hidden_at IS NOT NULL AS hidden,
          EXISTS (SELECT 1 FROM sessions session WHERE session.project_id = project.id
              AND session.parent_session_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM imported_sessions imported
                WHERE imported.session_id = session.id))
            OR EXISTS (SELECT 1 FROM memory_entries memory_entry
              WHERE memory_entry.project_id = project.id AND memory_entry.session_id IS NULL) AS owned
        FROM projects project ORDER BY project.created_at, project.id`,
    });

    /**
     * Folds a project that only migration made for a worktree into its repository's project. Its
     * sessions and their memory entries move over; it is hidden, not removed, so the folder keeps resolving
     * to the same owner. A project with a conversation held here, or memory outside a session, is
     * someone's own and stays as it is.
     */
    const foldWorktreeProjects = (placement: Placement) =>
      Effect.gen(function* () {
        yield* Effect.forEach(
          yield* mapStoreFailure("Fold", foldCandidates()),
          (project) =>
            Effect.gen(function* () {
              const resolved = (yield* placement.resolve(project.root, null)).path;
              if (resolved === project.root || project.owned) return;
              const { project: owner } = yield* findOrAddProject(resolved);
              if (!isTruthy(owner) || owner.id === project.id) return;
              yield* mapStoreFailure(
                "Fold",
                Effect.gen(function* () {
                  yield* sql`UPDATE sessions SET worktree_path = coalesce(worktree_path, ${project.root})
                  WHERE project_id = ${project.id}`;
                  yield* sql`UPDATE sessions SET project_id = ${owner.id} WHERE project_id = ${project.id}`;
                  yield* sql`INSERT INTO memory_entry_project_moves (from_project, to_project)
                  VALUES (${project.id}, ${owner.id})`;
                  yield* sql`UPDATE memory_entries SET project_id = ${owner.id} WHERE project_id = ${project.id}`;
                  yield* sql`DELETE FROM memory_entry_project_moves WHERE from_project = ${project.id}`;
                }).pipe(sql.withTransaction),
              );
              yield* Effect.when(
                projects.setHidden(project.id, true),
                Effect.succeed(!project.hidden),
              );
            }),
          { concurrency: 1 },
        );
      });

    /**
     * The session a transcript writes into, creating it the first time the transcript is read.
     * `null` with a reason means the transcript cannot be placed, and the reason is what the
     * settings screen shows for that folder.
     */
    const findOrCreateImportedSession = (
      transcript: Transcript,
      start: TranscriptStart | undefined,
      placement: Placement,
    ) =>
      Effect.gen(function* () {
        const existing = yield* mapStoreFailure(
          "Mapping",
          readMapping({ source: transcript.source, externalId: transcript.externalId }),
        );
        const placed =
          start === undefined ? null : yield* placement.resolve(start.cwd, start.repository);
        const origin = {
          worktreePath: placed?.worktree ?? null,
          branch: start?.branch ?? null,
        };
        if (Option.isSome(existing)) {
          const sessionId = existing.value.session_id;
          yield* Effect.when(
            sessions.recordOrigin(sessionId, origin),
            Effect.succeed(placed !== null),
          );
          return { sessionId, skipped: null };
        }
        if (!(start !== undefined && placed !== null))
          return { sessionId: null, skipped: "no_session_line" };
        const { project, rejected } = yield* findOrAddProject(placed.path);
        if (!isTruthy(project)) return { sessionId: null, skipped: rejected ?? "no_project" };
        const session = yield* sessions.createImported(
          project.id,
          null,
          start.startedAt,
          { source: transcript.source, externalId: transcript.externalId },
          origin,
        );
        return { sessionId: session.id, skipped: null };
      });

    /** Reads what is new in one transcript. Returns how many memory entries it wrote. */
    const migrate = (transcript: Transcript, interpret: boolean, placement: Placement) =>
      Effect.gen(function* () {
        const stats = yield* fs.stat(transcript.path).pipe(
          Effect.map((info) => ({
            size: Number(info.size),
            mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
          })),
          // A transcript removed since the walk has nothing new.
          Effect.catchTag("PlatformError", () => Effect.succeed(null)),
        );
        if (!isTruthy(stats)) return 0;
        const cursor = Option.getOrNull(
          yield* mapStoreFailure(
            "Cursor",
            readCursor({ source: transcript.source, path: transcript.path }),
          ),
        );
        const unchanged =
          cursor !== null && cursor.size === stats.size && cursor.mtime_ms === stats.mtimeMs;
        if (unchanged && !(yield* placeableNow(cursor, placement))) return 0;
        // A file shorter than the cursor was rewritten or truncated; reading it again is safe
        // because `imported_memory_entries` drops every line that already became a memory entry.
        const from = cursor !== null && stats.size >= cursor.size ? cursor.byte_offset : 0;

        const source = conversationImportSources.find((entry) => entry.name === transcript.source);
        if (!isTruthy(source)) return 0;
        const read = source.reader(transcript.externalId);
        const lines: TranscriptItem[] = [];
        const { offset } = yield* readLinesFrom(transcript.path, from, (line) => {
          lines.push(...read(line));
        }).pipe(Effect.provideContext(filesystemContext));
        // Another agent's transcript holds whatever its shell printed; memory keeps none of it.
        const items = yield* Effect.forEach(lines, hideSecrets, { concurrency: 1 });

        const start = items.find(TranscriptItem.$is("session"));
        const { sessionId, skipped } = yield* findOrCreateImportedSession(
          transcript,
          start,
          placement,
        );
        const now = yield* nowIso;
        if (!isTruthy(sessionId)) {
          // Leave the offset at 0: if the folder comes back, the whole transcript is read.
          yield* mapStoreFailure(
            "Cursor",
            saveCursor(transcript, {
              cwd: start?.cwd ?? null,
              offset: 0,
              size: stats.size,
              mtimeMs: stats.mtimeMs,
              imported: 0,
              skipped,
              now,
            }),
          );
          return 0;
        }

        const session = yield* sessions.get(sessionId);
        // The other tool archived it: archive the session when that file is first placed, so a
        // restore here sticks on later passes.
        const firstPlaced = cursor === null || cursor.skipped !== null;
        yield* Effect.when(
          sessions.setArchived(sessionId, true),
          Effect.succeed(transcript.archived && firstPlaced && session.archivedAt === null),
        );
        const written = yield* Stream.fromIterable(items).pipe(
          Stream.transduce(writePiece),
          // The sink also ends once more on the stream's end, with nothing taken.
          Stream.filter((piece) => Chunk.isNonEmpty(piece.items)),
          Stream.mapEffect((piece) =>
            slots
              .writing(
                bulk.write({
                  source: transcript.source,
                  projectId: session.projectId,
                  sessionId,
                  items: Chunk.toReadonlyArray(piece.items),
                  interpret,
                }),
              )
              .pipe(
                // Lets other work in the worker (a count for settings) in between pieces.
                Effect.tap(() => Effect.yieldNow),
              ),
          ),
          Stream.runFold(
            () => 0,
            (total, memoryEntries) => total + memoryEntries,
          ),
        );
        // A conversation is named by what the person opened it with.
        const opening = EffectArray.findFirst(
          items.filter(TranscriptItem.$is("message")),
          (item) => item.role === "user",
        );
        yield* Option.match(
          Option.filter(opening, () => session.title === null),
          {
            onNone: () => Effect.void,
            onSome: (message) =>
              mapStoreFailure(
                "Title",
                sql`UPDATE sessions SET title = ${firstLine(message.text)}
                  WHERE id = ${sessionId} AND title IS NULL`,
              ),
          },
        );
        yield* mapStoreFailure(
          "Cursor",
          saveCursor(transcript, {
            cwd: start?.cwd ?? null,
            offset,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            imported: written,
            skipped: null,
            now,
          }),
        );
        return written;
      });

    /** Transcripts of every source, minus anything inside this engine's own storage. */
    const transcripts = () =>
      findTranscripts(home).pipe(
        Effect.provideContext(filesystemContext),
        Effect.flatMap(
          Effect.filter(
            (transcript) =>
              canonicalPath(transcript.path).pipe(
                Effect.map((canonical) =>
                  Option.isNone(
                    relativeBySpelling({ directory: storageFolder, candidate: canonical }),
                  ),
                ),
              ),
            { concurrency: 16 },
          ),
        ),
      );

    const countsOf = (found: readonly Transcript[]): TranscriptCounts =>
      conversationImportSources.map((source) => ({
        source: source.name,
        transcripts: EffectArray.countBy(found, (transcript) => transcript.source === source.name),
      }));

    return {
      counts: transcripts().pipe(Effect.map(countsOf)),

      /**
       * Reads what is new in every transcript. A file that cannot be read, or a line that cannot be
       * written, fails that transcript alone: it is recorded and tried again on the next pass. A
       * defect stops the pass.
       */
      run: <E, R>(onProgress: (progress: PassProgress) => Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const settings = yield* config.read;
          const interpret = settings.interpretImportedConversations ?? true;
          const found = yield* transcripts();
          const started: PassProgress = { checked: 0, total: found.length, written: 0, failed: 0 };
          yield* onProgress(started);
          const placement = yield* projectWorktrees.forRoots(
            yield* mapStoreFailure("WorktreeParents", knownRoots()),
          );
          yield* foldWorktreeProjects(placement);
          const progress = yield* Effect.reduce(
            found,
            () => started,
            (before, transcript) =>
              migrate(transcript, interpret, placement).pipe(
                Effect.map((written) => ({ written, failed: 0 })),
                // A defect is not the transcript's: it stops the pass, and the watcher reports it.
                Effect.catch((error) =>
                  Effect.as(
                    mapStoreFailure("FailureRecord", recordFailure(transcript, Cause.fail(error))),
                    {
                      written: 0,
                      failed: 1,
                    },
                  ),
                ),
                Effect.map((result): PassProgress => ({
                  checked: before.checked + 1,
                  total: before.total,
                  written: before.written + result.written,
                  failed: before.failed + result.failed,
                })),
                Effect.tap(onProgress),
              ),
          );
          // What git showed this pass outlives the worktrees it was seen through.
          yield* mapStoreFailure("WorktreeParents", keepParents(yield* placement.seen));
          return { progress, counts: countsOf(found) };
        }),
    };
  });

/**
 * One pass over other coding agents' transcripts: what the import worker runs. It needs only the
 * database and the services that write to it, so the worker opens its own connection.
 */
export class TranscriptPass extends Context.Service<
  TranscriptPass,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/conversation-imports/pass/TranscriptPass") {
  static readonly layer = (home: string) =>
    Layer.effect(TranscriptPass, make(home)).pipe(Layer.provide(NodeFileSystem.layer));
}
