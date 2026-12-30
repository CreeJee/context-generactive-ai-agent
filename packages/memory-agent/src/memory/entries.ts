import * as Num from "effect/Number";
import { Function as EffectFunction } from "effect";
import { isTruthy } from "../truthy.ts";
import { NodeCrypto } from "@effect/platform-node";
import {
  DateTime,
  Context,
  Effect,
  Layer,
  Option,
  Schema,
  HashMap,
  HashSet,
  Iterable,
  Array as EffectArray,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import { changeAuthoritySql } from "./corrections.ts";
import { createResultPageReader } from "./result-pages.ts";
import {
  hasStatementText,
  isRemovedMemoEntry,
  isSuppressedMemoryTool,
  memoryRepairVersion,
} from "./maintenance-rules.ts";
import { createSupersededReads } from "./superseded-reads.ts";
import { firstMessageTitle } from "../sessions/title.ts";
import { MemoryLink, type MemoryLinkKind, memoryLinkWeights, type NewMemoryLink } from "./links.ts";
import { MemoryEntryKind } from "./contracts.ts";
export { MemoryEntryKind };

/** Facts about a memory entry that are not its text. Every field is optional because kinds use different ones. */
export const MemoryEntryDetail = Schema.Struct({
  toolName: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
  /** tool_result: false when the tool threw or was rejected. */
  ok: Schema.optional(Schema.Boolean),
  /** assistant: the run ended (abort/error) before this text was complete. */
  partial: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
  /** tool_result of an approval-required call: who allowed or refused it, and why. */
  approvalDecision: Schema.optional(
    Schema.Struct({ decision: Schema.String, decidedBy: Schema.String, reason: Schema.String }),
  ),
  // Older assistant memory entries keep the name of the agent that wrote them.
  externalAgent: Schema.optional(Schema.String),
  /** assistant: written by a Goal board child (Goal task agent, verifier, or conflict resolver). */
  boardRun: Schema.optional(Schema.Boolean),
  /**
   * Migrated from another coding agent's local transcript ('claude-code', 'codex'), not said here.
   * Its approvals and permissions were that tool's, and do not carry over.
   */
  importedFrom: Schema.optional(Schema.String),
  /** Project-owned topic memory entry created only after an explicit memory-promotion disposition. */
  memoryCandidateId: Schema.optional(Schema.String),
  /** User message whose run authorized the promotion disposition. */
  authorizedByUserEntryId: Schema.optional(Schema.String),
  /** plan: the Plan version this memory entry holds. */
  planVersion: Schema.optional(Schema.Int),
  /**
   * plan: the board revision that first saved this version. A new Goal numbers its Plan from 1
   * again, so the version alone does not name one Plan.
   */
  planRevisionId: Schema.optional(Schema.Int),
  /**
   * note: what the progress memo entry is. `removed` takes an earlier entry out of the memo; the
   * entry it supersedes stays as it was.
   */
  memo: Schema.optional(Schema.Literals(["found", "done", "tried", "open", "removed"])),
});
export type MemoryEntryDetail = typeof MemoryEntryDetail.Type;

export const MemoryEntry = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  projectId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  kind: MemoryEntryKind,
  text: Schema.String,
  detail: MemoryEntryDetail,
  createdAt: Schema.String,
});
export type MemoryEntry = typeof MemoryEntry.Type;

/** The `memory entries` row aliased `alias` as a JSON object of {@link Node}. Only internal aliases go here. */
export const memoryEntryJsonSql = (alias: string) =>
  `json_object('seq', ${alias}.seq, 'id', ${alias}.id, 'projectId', ${alias}.project_id,
    'sessionId', ${alias}.session_id, 'runId', ${alias}.run_id, 'kind', ${alias}.kind,
    'text', ${alias}.text, 'detail', json(${alias}.detail), 'createdAt', ${alias}.created_at)`;

export interface NewMemoryEntry {
  readonly projectId: string;
  /** Required for every kind except topic. */
  readonly sessionId: string | null;
  readonly runId?: string;
  readonly kind: MemoryEntryKind;
  /** Stored verbatim; this is the evidence. */
  readonly text: string;
  readonly detail?: MemoryEntryDetail;
  readonly links?: readonly NewMemoryLink[];
  /** Files or URLs this memory entry refers to. */
  readonly refs?: readonly string[];
  /**
   * False for a memory entry written apart from the conversation's flow, like a Plan version recorded when
   * a Goal task first needs it: it gets no `next` memory link from the session's latest memory entry.
   */
  readonly inFlow?: boolean;
}

/** A window of a memory entry's original text. Offsets are UTF-16 code units, like JavaScript strings. */
export interface EvidencePage {
  readonly id: string;
  readonly kind: MemoryEntryKind;
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
  readonly length: number;
}

/** A user message as memory recorded it. */
export interface RecordedUserMessage {
  readonly id: string;
  readonly text: string;
  /** A later message of the user corrected or retracted it, by {@link changeAuthoritySql}. */
  readonly changedLater: boolean;
}

/** A UTF-16 window of `text` that never ends inside a surrogate pair. */
export const textWindow: {
  (offset: number, length: number): (text: string) => ReturnType<typeof textWindowBody>;
} & typeof textWindowBody = EffectFunction.dual(3, textWindowBody);
function textWindowBody(text: string, offset: number, length: number) {
  const start = Num.clamp(Math.trunc(offset), { minimum: 0, maximum: text.length });
  const cut = Math.min(start + length, text.length);
  const last = text.charCodeAt(cut - 1);
  // A window that would end between the halves of a pair stops before it, unless that leaves it empty.
  const end =
    cut < text.length && cut - start > 1 && last >= 0xd800 && last <= 0xdbff ? cut - 1 : cut;
  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
    length: text.length,
  };
}

/** A {@link Node} as its `memory entries` row holds it. */
export const MemoryEntryRow = Schema.Struct({
  ...MemoryEntry.fields,
  detail: Schema.fromJsonString(MemoryEntryDetail),
}).pipe(
  Schema.encodeKeys({
    projectId: "project_id",
    sessionId: "session_id",
    runId: "run_id",
    createdAt: "created_at",
  }),
);

/** The memory entry store could not be read or written; the cause stays with the error. */
export class MemoryEntryStoreFailed extends Schema.TaggedError<
  MemoryEntryStoreFailed,
  { readonly brand: unique symbol }
>()("MemoryEntryStoreFailed", {
  cause: Schema.Defect(),
}) {}
const mapStoreFailure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, (cause) => MemoryEntryStoreFailed.make({ cause }));

/** Characters of original text returned per read_evidence page. */
export const evidencePageLength = 4000;

/**
 * Statements worth interpreting for topics and corrections. Only the user's words can correct or
 * retract a decision, so assistant answers and tool output stay evidence and candidates, not jobs.
 */
const interpretedKinds = HashSet.fromIterable<MemoryEntryKind>(["user"]);

const make = Effect.gen(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const resultPages = yield* createResultPageReader;
  const supersedeEarlierReads = yield* createSupersededReads;
  const one = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: MemoryEntryRow,
    execute: (id) => sql`SELECT * FROM memory_entries WHERE id = ${id}`,
  });
  // A session forked from another carries the source's memory entries up to where it was forked
  // (`session_forks`), and those of the source's own source up to there, and so on. Every memory entry a
  // fork records comes after the memory entries it carries, so its lineage is newest first, part by part.
  const lineage = (sessionId: string) => sql`lineage(session_id, through_seq, depth) AS (
      SELECT ${sessionId}, ${Number.MAX_SAFE_INTEGER}, 0
      UNION ALL
      SELECT fork.source_session_id, min(lineage.through_seq, fork.through_seq), lineage.depth + 1
      FROM session_forks fork JOIN lineage ON fork.session_id = lineage.session_id)`;
  // Each part is read newest first on its own session index, so a long conversation is not scanned.
  const latestInLineage = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, kind: MemoryEntryKind }),
    Result: MemoryEntryRow,
    execute: ({ sessionId, kind }) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT memory_entry.* FROM lineage JOIN memory_entries memory_entry ON memory_entry.id = (
        SELECT latest.id FROM memory_entries latest
        WHERE latest.session_id = lineage.session_id AND latest.kind = ${kind}
          AND latest.seq <= lineage.through_seq
        ORDER BY latest.seq DESC LIMIT 1)
      ORDER BY lineage.depth LIMIT 1`,
  });
  const recentInLineage = SqlSchema.findAll({
    Request: Schema.Struct({
      sessionId: Schema.String,
      kind: MemoryEntryKind,
      limit: Schema.Finite,
    }),
    Result: MemoryEntryRow,
    execute: ({ sessionId, kind, limit }) => sql`
      WITH RECURSIVE ${lineage(sessionId)},
      recent AS (
        SELECT memory_entry.*, lineage.depth AS lineage_depth FROM lineage JOIN memory_entries memory_entry ON memory_entry.id IN (
          SELECT part_entry.id FROM memory_entries part_entry
          WHERE part_entry.session_id = lineage.session_id AND part_entry.kind = ${kind}
            AND part_entry.seq <= lineage.through_seq
          ORDER BY part_entry.seq DESC LIMIT ${limit})
        ORDER BY lineage.depth, memory_entry.seq DESC LIMIT ${limit})
      SELECT seq, id, project_id, session_id, run_id, kind, text, detail, created_at FROM recent
      ORDER BY lineage_depth DESC, seq`,
  });
  const toolEntryOf = SqlSchema.findOneOption({
    Request: Schema.Struct({
      sessionId: Schema.String,
      kind: Schema.Literals(["tool_call", "tool_result"]),
      toolCallId: Schema.String,
    }),
    Result: MemoryEntryRow,
    execute: ({ sessionId, kind, toolCallId }) => sql`SELECT * FROM memory_entries
      WHERE session_id = ${sessionId} AND kind = ${kind}
        AND json_extract(detail, '$.toolCallId') = ${toolCallId} ORDER BY seq LIMIT 1`,
  });
  const sessionEntries = SqlSchema.findAll({
    Request: Schema.String,
    Result: MemoryEntryRow,
    execute: (sessionId) =>
      sql`SELECT * FROM memory_entries WHERE session_id = ${sessionId} ORDER BY seq`,
  });
  const linksOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: MemoryLink,
    execute: (id) => sql`
      SELECT from_id AS "fromId", to_id AS "toId", kind, origin, weight, created_at AS "createdAt"
      FROM memory_links WHERE from_id = ${id} OR to_id = ${id} ORDER BY created_at, kind`,
  });
  const IdRow = Schema.Struct({ id: Schema.String });
  const lastInSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (sessionId) =>
      sql`SELECT id FROM memory_entries WHERE session_id = ${sessionId} ORDER BY seq DESC LIMIT 1`,
  });
  const latestWithRef = SqlSchema.findOneOption({
    Request: Schema.Struct({ ref: Schema.String, projectId: Schema.String }),
    Result: IdRow,
    execute: ({ ref, projectId }) => sql`
      SELECT r.memory_entry_id AS id FROM memory_entry_refs r JOIN memory_entries n ON n.id = r.memory_entry_id
      WHERE r.ref = ${ref} AND n.project_id = ${projectId} ORDER BY n.seq DESC LIMIT 1`,
  });
  const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(MemoryEntryDetail));
  // The asked calls go in as one JSON array, not one bound value each: a long conversation asks
  // for thousands. The first recorded result is the oldest one of the deepest part.
  const firstResultsInLineage = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, toolCallIds: Schema.String }),
    Result: Schema.Struct({ toolCallId: Schema.String, resultId: Schema.String }),
    execute: ({ sessionId, toolCallIds }) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT "toolCallId", "resultId" FROM (
        SELECT json_extract(tool_result.detail, '$.toolCallId') AS "toolCallId",
          tool_result.id AS "resultId",
          row_number() OVER (PARTITION BY json_extract(tool_result.detail, '$.toolCallId')
            ORDER BY lineage.depth DESC, tool_result.seq) AS recorded_order
        FROM lineage JOIN memory_entries tool_result ON tool_result.session_id = lineage.session_id
          AND tool_result.seq <= lineage.through_seq
        WHERE tool_result.kind = 'tool_result'
          AND json_extract(tool_result.detail, '$.toolCallId')
            IN (SELECT value FROM json_each(${toolCallIds})))
      WHERE recorded_order = 1`,
  });
  const textsOf = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ id: Schema.String, text: Schema.String }),
    execute: (ids) => sql`SELECT id, text FROM memory_entries WHERE id IN ${sql.in(ids)}`,
  });
  const lineageTextsOf = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, ids: Schema.Array(Schema.String) }),
    Result: Schema.Struct({ id: Schema.String, text: Schema.String }),
    execute: ({ sessionId, ids }) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT memory_entry.id, memory_entry.text FROM memory_entries memory_entry
      JOIN lineage ON lineage.session_id = memory_entry.session_id AND memory_entry.seq <= lineage.through_seq
      WHERE memory_entry.id IN ${sql.in(ids)}`,
  });
  const changeAuthority = sql.literal(changeAuthoritySql("source", "memory_entry"));
  const userMessagesInLineage = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      changedLater: Schema.BooleanFromBit,
    }),
    execute: (sessionId) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT memory_entry.id, memory_entry.text, EXISTS (SELECT 1 FROM memory_links memory_link
        JOIN memory_entries source ON source.id = memory_link.from_id
        WHERE memory_link.to_id = memory_entry.id AND memory_link.kind IN ('corrects', 'retracts') AND ${changeAuthority}
      ) AS "changedLater"
      FROM lineage JOIN memory_entries memory_entry
ON memory_entry.session_id = lineage.session_id AND memory_entry.seq <= lineage.through_seq
      WHERE memory_entry.kind = 'user'
      ORDER BY lineage.depth DESC, memory_entry.seq`,
  });
  const idOf = Option.map((row: typeof IdRow.Type) => row.id);
  /** Rows keyed by `key`; a later row replaces an earlier one with the same key. */
  const keyed = <A>(rows: readonly A[], key: (row: A) => string, value: (row: A) => string) =>
    HashMap.fromIterable(Iterable.map(rows, (row) => [key(row), value(row)] as const));

  const link = (fromId: string, toId: string, kind: MemoryLinkKind, createdAt: string) =>
    sql`INSERT INTO memory_links VALUES (${fromId}, ${toId}, ${kind}, 'structure', ${memoryLinkWeights[kind]},
      ${createdAt}) ON CONFLICT DO NOTHING`;

  const append = (input: NewMemoryEntry) =>
    mapStoreFailure(
      Effect.gen(function* () {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const previous =
          isTruthy(input.sessionId) && input.inFlow !== false
            ? idOf(yield* lastInSession(input.sessionId))
            : Option.none();
        const row = {
          id: yield* crypto.uuidV4(),
          project_id: input.projectId,
          session_id: input.sessionId,
          run_id: input.runId ?? null,
          kind: input.kind,
          text: input.text,
          detail: yield* encodeDetail(input.detail ?? {}),
          created_at: createdAt,
        };
        // Only the seq comes back: returning the row would copy the text out of SQLite again.
        const [inserted] = yield* sql`INSERT INTO memory_entries ${sql.insert(row)} RETURNING seq`;
        const memoryEntry = yield* Schema.decodeUnknownEffect(MemoryEntryRow)({
          ...row,
          seq: inserted?.seq,
        });
        if (memoryEntry.kind === "tool_result")
          yield* resultPages.remember(memoryEntry.id, memoryEntry.text);
        // Only the first accepted, redacted user message names a local conversation.
        if (
          input.kind === "user" &&
          isTruthy(input.sessionId) &&
          !isTruthy(input.detail?.importedFrom)
        ) {
          const label = firstMessageTitle(input.text);
          yield* sql`
            UPDATE sessions SET title = ${label}
            WHERE id = ${input.sessionId} AND title IS NULL
              AND NOT EXISTS (SELECT 1 FROM imported_sessions WHERE session_id = ${input.sessionId})
              AND NOT EXISTS (SELECT 1 FROM memory_entries
                WHERE session_id = ${input.sessionId} AND kind = 'user' AND seq < ${memoryEntry.seq})`;
        }

        yield* Effect.transposeOption(
          Option.map(previous, (id) => link(id, memoryEntry.id, "next", createdAt)),
        );
        yield* Effect.forEach(
          input.links ?? [],
          (declared) =>
            declared.kind === "calls" || declared.kind === "returns"
              ? link(declared.memoryEntryId, memoryEntry.id, declared.kind, createdAt)
              : link(memoryEntry.id, declared.memoryEntryId, declared.kind, createdAt),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          EffectArray.dedupe(input.refs ?? []),
          Effect.fnUntraced(function* (ref) {
            const earlier = idOf(yield* latestWithRef({ ref, projectId: input.projectId }));
            yield* sql`INSERT INTO memory_entry_refs VALUES (${memoryEntry.id}, ${ref}) ON CONFLICT DO NOTHING`;
            yield* Effect.transposeOption(
              Option.map(earlier, (id) => link(memoryEntry.id, id, "touches", createdAt)),
            );
          }),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.when(
          supersedeEarlierReads(memoryEntry.id),
          Effect.succeed(memoryEntry.kind === "tool_result"),
        );
        yield* Effect.when(
          sql`INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
            VALUES (${memoryEntry.seq}, ${memoryRepairVersion}, 'memory_tool_echo')
            ON CONFLICT DO NOTHING`,
          Effect.succeed(
            (memoryEntry.kind === "tool_call" || memoryEntry.kind === "tool_result") &&
              isSuppressedMemoryTool(input.detail?.toolName),
          ),
        );
        yield* Effect.when(
          sql`INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
            VALUES (${memoryEntry.seq}, ${memoryRepairVersion}, 'removed_memo')
            ON CONFLICT DO NOTHING`,
          Effect.succeed(isRemovedMemoEntry({ kind: memoryEntry.kind, memo: input.detail?.memo })),
        );
        if (HashSet.has(interpretedKinds, memoryEntry.kind) && hasStatementText(memoryEntry.text))
          yield* sql`INSERT INTO interpret_jobs (memory_entry_id, status, updated_at)
            VALUES (${memoryEntry.id}, 'pending', ${createdAt})`;
        return memoryEntry;
      }).pipe(sql.withTransaction),
    );

  const page = (memoryEntry: MemoryEntry, offset = 0): Effect.Effect<EvidencePage> =>
    Effect.as(
      Effect.when(
        resultPages.remember(memoryEntry.id, memoryEntry.text),
        Effect.succeed(memoryEntry.kind === "tool_result"),
      ),
      {
        id: memoryEntry.id,
        kind: memoryEntry.kind,
        ...textWindow(memoryEntry.text, offset, evidencePageLength),
      },
    );
  const found = Effect.map(Option.getOrNull<MemoryEntry>);

  return {
    append,
    readToolResultPage: resultPages.read,
    searchToolResult: resultPages.search,
    invalidateResultPages: resultPages.invalidate,

    get: (id: string) => one(id).pipe(found, mapStoreFailure),

    /**
     * The most recent memory entry of a kind in a session, e.g. the user statement a continued run answers. A
     * forked session's lineage counts as its own: these read what its copied messages recorded.
     */
    latestOfKind: (sessionId: string, kind: MemoryEntryKind) =>
      latestInLineage({ sessionId, kind }).pipe(found, mapStoreFailure),

    /** The latest `limit` memory entries of a kind in a session and its lineage, oldest first. */
    recentOfKind: (sessionId: string, kind: MemoryEntryKind, limit: number) =>
      mapStoreFailure(recentInLineage({ sessionId, kind, limit })),

    /**
     * The tool_call or tool_result memory entry for a tool call id in a session. A run resumed after an
     * approval sees the same call again, and must attach to the memory entry recorded the first time.
     */
    toolEntry: (sessionId: string, kind: "tool_call" | "tool_result", toolCallId: string) =>
      toolEntryOf({ sessionId, kind, toolCallId }).pipe(found, mapStoreFailure),

    /**
     * The first recorded result for each call, without loading every result in the session; calls
     * without a result are absent.
     */
    toolResultIds: (sessionId: string, toolCallIds: readonly string[]) =>
      toolCallIds.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : mapStoreFailure(
            firstResultsInLineage({ sessionId, toolCallIds: JSON.stringify(toolCallIds) }).pipe(
              Effect.map((results) =>
                keyed(
                  results,
                  (result) => result.toolCallId,
                  (result) => result.resultId,
                ),
              ),
            ),
          ),

    /** The text of each of these memory entries that exists. */
    texts: (ids: readonly string[]) =>
      ids.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : mapStoreFailure(
            textsOf(ids).pipe(
              Effect.map((rows) =>
                keyed(
                  rows,
                  (row) => row.id,
                  (row) => row.text,
                ),
              ),
            ),
          ),

    /**
     * The text of each of these memory entries that the session carries: its own, and those its lineage
     * recorded up to where it was forked.
     */
    carriedTexts: (sessionId: string, ids: readonly string[]) =>
      ids.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : mapStoreFailure(
            lineageTextsOf({ sessionId, ids }).pipe(
              Effect.map((rows) =>
                keyed(
                  rows,
                  (row) => row.id,
                  (row) => row.text,
                ),
              ),
            ),
          ),

    session: (sessionId: string) => mapStoreFailure(sessionEntries(sessionId)),

    /** The user messages of the session and its lineage, oldest first. */
    userMessages: (sessionId: string) =>
      mapStoreFailure(
        Effect.map(
          userMessagesInLineage(sessionId),
          (messages): readonly RecordedUserMessage[] => messages,
        ),
      ),

    linksOf: (id: string) => mapStoreFailure(linksOf(id)),

    /** Reads original text of a loaded memory entry in pages without splitting a surrogate pair. */
    page,
  };
});

/** Append-only store of every message, with the structural memory links derived at write time. */
export class MemoryEntries extends Context.Service<MemoryEntries, Effect.Success<typeof make>>()(
  "memory-agent/memory/entries/MemoryEntries",
) {
  static readonly layer = Layer.effect(MemoryEntries, make).pipe(Layer.provide(NodeCrypto.layer));
}
