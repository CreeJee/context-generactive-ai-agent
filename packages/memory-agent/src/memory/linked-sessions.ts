import { Array as Arr, Context, Data, Effect, Layer, Match, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { RunHook } from "../run-loop/run.ts";

/**
 * Conversations the user linked in their own messages.
 * A link names its conversation as `?project=<id>&session=<id>`.
 * A link the user pasted is consent to read that one conversation: the linking conversation's runs
 * are told what it holds, and read_evidence and trace_evidence read its messages even when memory search
 * across projects is off. find_memory does not search it. A project excluded from memory search across
 * projects stays closed.
 */

/** Links one conversation follows, the first ones the user pasted. */
const maxLinkedSessions = 4;
/** Messages of a linked conversation listed for the model: its latest ones. */
const linkedMessageLimit = 24;
const snippetCharacters = 200;

/** A conversation of the engine, as its link names it. */
export interface SessionLink {
  readonly projectId: string;
  readonly sessionId: string;
}

/** A message of a linked conversation, listed so the model can read it by its memory entry id. */
export interface LinkedMessage {
  readonly id: string;
  readonly kind: "user" | "assistant";
  readonly snippet: string;
}

export type LinkedSession = Data.TaggedEnum<{
  /** Readable: its latest messages, oldest first, and how many it holds in all. */
  Open: {
    readonly link: SessionLink;
    readonly projectName: string;
    readonly title: string | null;
    readonly messages: ReadonlyArray<LinkedMessage>;
    readonly total: number;
  };
  /** Its project is excluded from memory search across projects, so it stays closed. */
  Closed: { readonly link: SessionLink; readonly projectName: string };
  /** No such conversation in the project the link names. */
  Unknown: { readonly link: SessionLink };
}>;
export const LinkedSession = Data.taggedEnum<LinkedSession>();

const urlPattern = /https?:\/\/[^\s<>"'`()[\]]+/g;
const urlOf = Option.liftThrowable((value: string) => new URL(value));
const paramOf = (url: URL, name: string) =>
  Option.filter(Option.fromNullishOr(url.searchParams.get(name)), (value) => value.length > 0);

/** The engine conversation links in `texts`, in order, each conversation once. */
const sessionLinksIn = (texts: ReadonlyArray<string>): ReadonlyArray<SessionLink> =>
  Arr.dedupeWith(
    texts.flatMap((text) =>
      (text.match(urlPattern) ?? []).flatMap((raw) =>
        Option.toArray(
          // A sentence's last mark is not part of the link.
          Option.flatMap(urlOf(raw.replace(/[.,;:!?]+$/, "")), (url) =>
            Option.all({ projectId: paramOf(url, "project"), sessionId: paramOf(url, "session") }),
          ),
        ),
      ),
    ),
    (left, right) => left.sessionId === right.sessionId,
  );

/** The ids of the linked conversations the memory tools may read. */
export const readableSessions = (linked: ReadonlyArray<LinkedSession>) =>
  linked.flatMap((session) => (LinkedSession.$is("Open")(session) ? [session.link.sessionId] : []));

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, snippetCharacters);

/** What the model is told of the linked conversations. */
const linkedSessionsText = (linked: ReadonlyArray<LinkedSession>) =>
  [
    "Conversations the user linked in this conversation. A link with ?project=…&session=… opens a conversation of this engine: it is not a file, a design or a web page. Read a listed message with read_evidence by its id; trace_evidence follows it back to its cause. find_memory does not search these conversations.",
    ...linked.map(
      LinkedSession.$match({
        Open: ({ link, projectName, title, messages, total }) =>
          [
            `- Conversation ${link.sessionId}${title === null ? "" : ` "${oneLine(title)}"`} in project ${projectName} (${link.projectId}): ${total} messages${messages.length < total ? `, the latest ${messages.length} listed` : ""}, oldest first:`,
            ...messages.map((message) => `  - ${message.kind} ${message.id}: ${message.snippet}`),
          ].join("\n"),
        Closed: ({ link, projectName }) =>
          `- Conversation ${link.sessionId} in project ${projectName}: the user excluded that project from memory shared across projects, so it cannot be read. Tell the user.`,
        Unknown: ({ link }) =>
          `- Conversation ${link.sessionId}: no such conversation in project ${link.projectId}. Ask the user for the right link.`,
      }),
    ),
  ].join("\n");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const linkingTexts = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ text: Schema.String }),
    execute: (sessionId) => sql`SELECT text FROM memory_entries
      WHERE session_id = ${sessionId} AND kind = 'user' AND instr(text, 'session=') > 0
      ORDER BY seq`,
  });
  const sessionOf = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      projectId: Schema.String,
      title: Schema.NullOr(Schema.String),
      projectName: Schema.String,
      crossProjectMemorySearchExcluded: Schema.BooleanFromBit,
    }),
    execute: (sessionId) => sql`
      SELECT session.project_id AS "projectId", session.title, project.name AS "projectName",
        project.cross_project_memory_search_excluded AS "crossProjectMemorySearchExcluded"
      FROM sessions session JOIN projects project ON project.id = session.project_id
      WHERE session.id = ${sessionId}`,
  });
  // The latest messages, oldest first; the total counts every message, not only those listed.
  const latestMessages = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({
      messages: Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            kind: Schema.Literals(["user", "assistant"]),
            text: Schema.String,
          }),
        ),
      ),
      total: Schema.Finite,
    }),
    execute: (sessionId) => sql`
      SELECT
        (SELECT json_group_array(json_object('id', latest.id, 'kind', latest.kind, 'text', latest.text)
            ORDER BY latest.seq)
          FROM (SELECT message.seq, message.id, message.kind, message.text FROM memory_entries message
            WHERE message.session_id = ${sessionId} AND message.kind IN ('user', 'assistant')
              AND message.text <> ''
            ORDER BY message.seq DESC LIMIT ${linkedMessageLimit}) latest) AS messages,
        (SELECT count(*) FROM memory_entries message
          WHERE message.session_id = ${sessionId} AND message.kind IN ('user', 'assistant')
            AND message.text <> '') AS total`,
  });

  const resolve = (projectId: string, link: SessionLink) =>
    Effect.flatMap(
      sessionOf(link.sessionId),
      Option.match({
        onNone: () => Effect.succeed(LinkedSession.Unknown({ link })),
        onSome: (session) =>
          Match.value(session).pipe(
            Match.when({ projectId: (id) => id !== link.projectId }, () =>
              Effect.succeed(LinkedSession.Unknown({ link })),
            ),
            Match.when(
              { projectId: (id) => id !== projectId, crossProjectMemorySearchExcluded: true },
              () =>
                Effect.succeed(LinkedSession.Closed({ link, projectName: session.projectName })),
            ),
            Match.orElse(() =>
              Effect.map(latestMessages(link.sessionId), ({ messages, total }) =>
                LinkedSession.Open({
                  link,
                  projectName: session.projectName,
                  title: session.title,
                  messages: messages.map(({ id, kind, text }) => ({
                    id,
                    kind,
                    snippet: oneLine(text),
                  })),
                  total,
                }),
              ),
            ),
          ),
      }),
    );

  return {
    /** The conversations the user linked in `sessionId`'s messages, other than itself. */
    linked: Effect.fn("LinkedSessions.linked")(function* (projectId: string, sessionId: string) {
      const links = sessionLinksIn((yield* linkingTexts(sessionId)).map((message) => message.text))
        .filter((link) => link.sessionId !== sessionId)
        .slice(0, maxLinkedSessions);
      return yield* Effect.forEach(links, (link) => resolve(projectId, link), { concurrency: 1 });
    }),

    /**
     * Tells each request of a run the linked conversations, after the system prompts the hooks
     * before this one chose. `linked` is read once for the run, so its prompt stays the same.
     */
    hookFor: (linked: Effect.Effect<ReadonlyArray<LinkedSession>>): RunHook => ({
      request: (_scope, request) =>
        Effect.map(linked, (sessions) =>
          sessions.length === 0
            ? request
            : { ...request, system: [...request.system, linkedSessionsText(sessions)] },
        ),
    }),
  };
});

export class LinkedSessions extends Context.Service<LinkedSessions, Effect.Success<typeof make>>()(
  "memory-agent/memory/linked-sessions/LinkedSessions",
) {
  static readonly layer = Layer.effect(LinkedSessions, make);
}
