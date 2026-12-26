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
import { changeAuthoritySql } from "./changes.ts";
import { createResultPageReader } from "./result-pages.ts";
import {
  hasStatementText,
  isRemovedMemoNode,
  isSuppressedMemoryTool,
  memoryGraphRepairVersion,
} from "./quality.ts";
import { createSupersededReads } from "./superseded-reads.ts";
import { firstMessageTitle } from "../sessions/title.ts";
import { EdgeKind, EdgeOrigin, edgeWeights, type Edge, type NodeLink } from "./edges.ts";
import { NodeKind } from "./contracts.ts";
export { NodeKind };

/** Facts about a node that are not its text. Every field is optional because kinds use different ones. */
export const NodeDetail = Schema.Struct({
  toolName: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
  /** tool_result: false when the tool threw or was rejected. */
  ok: Schema.optional(Schema.Boolean),
  /** assistant: the run ended (abort/error) before this text was complete. */
  partial: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
  /** tool_result of an approval-required call: who allowed or refused it, and why. */
  permission: Schema.optional(
    Schema.Struct({ decision: Schema.String, decidedBy: Schema.String, reason: Schema.String }),
  ),
  /** assistant: said by an external ACP agent in a direct conversation, not the app's model. */
  externalAgent: Schema.optional(Schema.String),
  /** assistant: written by a kanban board child (card agent, verifier, or conflict resolver). */
  boardRun: Schema.optional(Schema.Boolean),
  /**
   * Migrated from another coding agent's local transcript ('claude-code', 'codex'), not said here.
   * Its approvals and permissions were that tool's, and do not carry over.
   */
  importedFrom: Schema.optional(Schema.String),
  /** Project-owned topic node created only after an explicit memory-promotion disposition. */
  memoryCandidateId: Schema.optional(Schema.String),
  /** User message whose turn authorized the promotion disposition. */
  authorizedByUserNodeId: Schema.optional(Schema.String),
  /** plan: the Plan version this node holds. */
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
export type NodeDetail = typeof NodeDetail.Type;

export const Node = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  projectId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  kind: NodeKind,
  text: Schema.String,
  detail: NodeDetail,
  createdAt: Schema.String,
});
export type Node = typeof Node.Type;

/** The `nodes` row aliased `alias` as a JSON object of {@link Node}. Only internal aliases go here. */
export const nodeJsonSql = (alias: string) =>
  `json_object('seq', ${alias}.seq, 'id', ${alias}.id, 'projectId', ${alias}.project_id,
    'sessionId', ${alias}.session_id, 'runId', ${alias}.run_id, 'kind', ${alias}.kind,
    'text', ${alias}.text, 'detail', json(${alias}.detail), 'createdAt', ${alias}.created_at)`;

export interface NewNode {
  readonly projectId: string;
  /** Required for every kind except topic. */
  readonly sessionId: string | null;
  readonly runId?: string;
  readonly kind: NodeKind;
  /** Stored verbatim; this is the evidence. */
  readonly text: string;
  readonly detail?: NodeDetail;
  readonly links?: readonly NodeLink[];
  /** Files or URLs this node refers to. */
  readonly refs?: readonly string[];
  /**
   * False for a node written apart from the conversation's flow, like a Plan version recorded when
   * a card first needs it: it gets no `next` edge from the session's latest node.
   */
  readonly inFlow?: boolean;
}

/** A window of a node's original text. Offsets are UTF-16 code units, like JavaScript strings. */
export interface EvidencePage {
  readonly id: string;
  readonly kind: NodeKind;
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

export const NodeRow = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  project_id: Schema.String,
  session_id: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  kind: NodeKind,
  text: Schema.String,
  detail: Schema.fromJsonString(NodeDetail),
  created_at: Schema.String,
});

/** A node from its decoded `nodes` row. */
export const nodeOfRow = (row: typeof NodeRow.Type): Node => ({
  seq: row.seq,
  id: row.id,
  projectId: row.project_id,
  sessionId: row.session_id,
  runId: row.run_id,
  kind: row.kind,
  text: row.text,
  detail: row.detail,
  createdAt: row.created_at,
});

export const EdgeRow = Schema.Struct({
  from_id: Schema.String,
  to_id: Schema.String,
  kind: EdgeKind,
  origin: EdgeOrigin,
  weight: Schema.Finite,
  created_at: Schema.String,
});

/** An edge from its decoded `edges` row. */
export const edgeOfRow = (row: typeof EdgeRow.Type): Edge => ({
  fromId: row.from_id,
  toId: row.to_id,
  kind: row.kind,
  origin: row.origin,
  weight: row.weight,
  createdAt: row.created_at,
});

/** The node store could not be read or written; the cause stays with the error. */
export class NodeStoreFailed extends Schema.TaggedError<
  NodeStoreFailed,
  { readonly brand: unique symbol }
>()("NodeStoreFailed", {
  cause: Schema.Defect(),
}) {}
const stored = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.mapError(effect, (cause) => NodeStoreFailed.make({ cause }));

/** Characters of original text returned per read_evidence page. */
export const evidencePageLength = 4000;

/**
 * Statements worth interpreting for topics and corrections. Only the user's words can correct or
 * retract a decision, so assistant answers and tool output stay evidence and candidates, not jobs.
 */
const interpretedKinds = HashSet.fromIterable<NodeKind>(["user"]);

const make = Effect.gen(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const resultPages = yield* createResultPageReader;
  const supersedeEarlierReads = yield* createSupersededReads;
  const one = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: NodeRow,
    execute: (id) => sql`SELECT * FROM nodes WHERE id = ${id}`,
  });
  // A session forked from another carries the source's nodes up to where it was forked
  // (`session_forks`), and those of the source's own source up to there, and so on. Every node a
  // fork records comes after the nodes it carries, so its lineage is newest first, part by part.
  const lineage = (sessionId: string) => sql`lineage(session_id, through_seq, depth) AS (
      SELECT ${sessionId}, ${Number.MAX_SAFE_INTEGER}, 0
      UNION ALL
      SELECT fork.source_session_id, min(lineage.through_seq, fork.through_seq), lineage.depth + 1
      FROM session_forks fork JOIN lineage ON fork.session_id = lineage.session_id)`;
  // Each part is read newest first on its own session index, so a long conversation is not scanned.
  const latestInLineage = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, kind: NodeKind }),
    Result: NodeRow,
    execute: ({ sessionId, kind }) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT node.* FROM lineage JOIN nodes node ON node.id = (
        SELECT latest.id FROM nodes latest
        WHERE latest.session_id = lineage.session_id AND latest.kind = ${kind}
          AND latest.seq <= lineage.through_seq
        ORDER BY latest.seq DESC LIMIT 1)
      ORDER BY lineage.depth LIMIT 1`,
  });
  const recentInLineage = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, kind: NodeKind, limit: Schema.Finite }),
    Result: NodeRow,
    execute: ({ sessionId, kind, limit }) => sql`
      WITH RECURSIVE ${lineage(sessionId)},
      recent AS (
        SELECT node.*, lineage.depth AS lineage_depth FROM lineage JOIN nodes node ON node.id IN (
          SELECT part_node.id FROM nodes part_node
          WHERE part_node.session_id = lineage.session_id AND part_node.kind = ${kind}
            AND part_node.seq <= lineage.through_seq
          ORDER BY part_node.seq DESC LIMIT ${limit})
        ORDER BY lineage.depth, node.seq DESC LIMIT ${limit})
      SELECT seq, id, project_id, session_id, run_id, kind, text, detail, created_at FROM recent
      ORDER BY lineage_depth DESC, seq`,
  });
  const toolNodeOf = SqlSchema.findOneOption({
    Request: Schema.Struct({
      sessionId: Schema.String,
      kind: Schema.Literals(["tool_call", "tool_result"]),
      toolCallId: Schema.String,
    }),
    Result: NodeRow,
    execute: ({ sessionId, kind, toolCallId }) => sql`SELECT * FROM nodes
      WHERE session_id = ${sessionId} AND kind = ${kind}
        AND json_extract(detail, '$.toolCallId') = ${toolCallId} ORDER BY seq LIMIT 1`,
  });
  const sessionNodes = SqlSchema.findAll({
    Request: Schema.String,
    Result: NodeRow,
    execute: (sessionId) => sql`SELECT * FROM nodes WHERE session_id = ${sessionId} ORDER BY seq`,
  });
  const sessionNodesOfKinds = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, kinds: Schema.Array(NodeKind) }),
    Result: NodeRow,
    execute: ({ sessionId, kinds }) => sql`SELECT * FROM nodes
      WHERE session_id = ${sessionId} AND kind IN ${sql.in(kinds)} ORDER BY seq`,
  });
  const sessionNodesBetween = SqlSchema.findAll({
    Request: Schema.Struct({
      sessionId: Schema.String,
      from: Schema.Finite,
      before: Schema.Finite,
    }),
    Result: NodeRow,
    execute: ({ sessionId, from, before }) => sql`SELECT * FROM nodes
      WHERE session_id = ${sessionId} AND seq >= ${from} AND seq < ${before} ORDER BY seq`,
  });
  const edgesOf = SqlSchema.findAll({
    Request: Schema.String,
    Result: EdgeRow,
    execute: (id) => sql`SELECT * FROM edges WHERE from_id = ${id} OR to_id = ${id}
      ORDER BY created_at, kind`,
  });
  const IdRow = Schema.Struct({ id: Schema.String });
  const lastInSession = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: IdRow,
    execute: (sessionId) =>
      sql`SELECT id FROM nodes WHERE session_id = ${sessionId} ORDER BY seq DESC LIMIT 1`,
  });
  const latestWithRef = SqlSchema.findOneOption({
    Request: Schema.Struct({ ref: Schema.String, projectId: Schema.String }),
    Result: IdRow,
    execute: ({ ref, projectId }) => sql`
      SELECT r.node_id AS id FROM node_refs r JOIN nodes n ON n.id = r.node_id
      WHERE r.ref = ${ref} AND n.project_id = ${projectId} ORDER BY n.seq DESC LIMIT 1`,
  });
  const encodeDetail = Schema.encodeEffect(Schema.fromJsonString(NodeDetail));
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
        FROM lineage JOIN nodes tool_result ON tool_result.session_id = lineage.session_id
          AND tool_result.seq <= lineage.through_seq
        WHERE tool_result.kind = 'tool_result'
          AND json_extract(tool_result.detail, '$.toolCallId')
            IN (SELECT value FROM json_each(${toolCallIds})))
      WHERE recorded_order = 1`,
  });
  const textsOf = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ id: Schema.String, text: Schema.String }),
    execute: (ids) => sql`SELECT id, text FROM nodes WHERE id IN ${sql.in(ids)}`,
  });
  const lineageTextsOf = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: Schema.String, ids: Schema.Array(Schema.String) }),
    Result: Schema.Struct({ id: Schema.String, text: Schema.String }),
    execute: ({ sessionId, ids }) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT node.id, node.text FROM nodes node
      JOIN lineage ON lineage.session_id = node.session_id AND node.seq <= lineage.through_seq
      WHERE node.id IN ${sql.in(ids)}`,
  });
  const changeAuthority = sql.literal(changeAuthoritySql("source", "node"));
  const userMessagesInLineage = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      changedLater: Schema.BooleanFromBit,
    }),
    execute: (sessionId) => sql`
      WITH RECURSIVE ${lineage(sessionId)}
      SELECT node.id, node.text, EXISTS (SELECT 1 FROM edges edge
        JOIN nodes source ON source.id = edge.from_id
        WHERE edge.to_id = node.id AND edge.kind IN ('corrects', 'retracts') AND ${changeAuthority}
      ) AS "changedLater"
      FROM lineage JOIN nodes node
        ON node.session_id = lineage.session_id AND node.seq <= lineage.through_seq
      WHERE node.kind = 'user'
      ORDER BY lineage.depth DESC, node.seq`,
  });
  const idOf = Option.map((row: typeof IdRow.Type) => row.id);
  /** Rows keyed by `key`; a later row replaces an earlier one with the same key. */
  const keyed = <A>(rows: readonly A[], key: (row: A) => string, value: (row: A) => string) =>
    HashMap.fromIterable(Iterable.map(rows, (row) => [key(row), value(row)] as const));

  const link = (fromId: string, toId: string, kind: EdgeKind, createdAt: string) =>
    sql`INSERT INTO edges VALUES (${fromId}, ${toId}, ${kind}, 'structure', ${edgeWeights[kind]},
      ${createdAt}) ON CONFLICT DO NOTHING`;

  const append = (input: NewNode) =>
    stored(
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
        const [inserted] = yield* sql`INSERT INTO nodes ${sql.insert(row)} RETURNING seq`;
        const node = nodeOfRow(
          yield* Schema.decodeUnknownEffect(NodeRow)({ ...row, seq: inserted?.seq }),
        );
        if (node.kind === "tool_result") yield* resultPages.remember(node.id, node.text);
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
              AND NOT EXISTS (SELECT 1 FROM nodes
                WHERE session_id = ${input.sessionId} AND kind = 'user' AND seq < ${node.seq})`;
        }

        yield* Effect.transposeOption(
          Option.map(previous, (id) => link(id, node.id, "next", createdAt)),
        );
        yield* Effect.forEach(
          input.links ?? [],
          (declared) =>
            declared.kind === "calls" || declared.kind === "returns"
              ? link(declared.nodeId, node.id, declared.kind, createdAt)
              : link(node.id, declared.nodeId, declared.kind, createdAt),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.forEach(
          EffectArray.dedupe(input.refs ?? []),
          Effect.fnUntraced(function* (ref) {
            const earlier = idOf(yield* latestWithRef({ ref, projectId: input.projectId }));
            yield* sql`INSERT INTO node_refs VALUES (${node.id}, ${ref}) ON CONFLICT DO NOTHING`;
            yield* Effect.transposeOption(
              Option.map(earlier, (id) => link(node.id, id, "touches", createdAt)),
            );
          }),
          { discard: true, concurrency: 1 },
        );
        yield* Effect.when(
          supersedeEarlierReads(node.id),
          Effect.succeed(node.kind === "tool_result"),
        );
        yield* Effect.when(
          sql`INSERT INTO memory_graph_suppressed_nodes (node_seq, version, reason)
            VALUES (${node.seq}, ${memoryGraphRepairVersion}, 'memory_tool_echo')
            ON CONFLICT DO NOTHING`,
          Effect.succeed(
            (node.kind === "tool_call" || node.kind === "tool_result") &&
              isSuppressedMemoryTool(input.detail?.toolName),
          ),
        );
        yield* Effect.when(
          sql`INSERT INTO memory_graph_suppressed_nodes (node_seq, version, reason)
            VALUES (${node.seq}, ${memoryGraphRepairVersion}, 'removed_memo')
            ON CONFLICT DO NOTHING`,
          Effect.succeed(isRemovedMemoNode({ kind: node.kind, memo: input.detail?.memo })),
        );
        if (HashSet.has(interpretedKinds, node.kind) && hasStatementText(node.text))
          yield* sql`INSERT INTO interpret_jobs (node_id, status, updated_at)
            VALUES (${node.id}, 'pending', ${createdAt})`;
        return node;
      }).pipe(sql.withTransaction),
    );

  const page = (node: Node, offset = 0): Effect.Effect<EvidencePage> =>
    Effect.as(
      Effect.when(
        resultPages.remember(node.id, node.text),
        Effect.succeed(node.kind === "tool_result"),
      ),
      { id: node.id, kind: node.kind, ...textWindow(node.text, offset, evidencePageLength) },
    );
  const found = Effect.map(Option.match({ onNone: () => null, onSome: nodeOfRow }));

  return {
    append,
    readToolResultPage: resultPages.read,
    searchToolResult: resultPages.search,
    invalidateResultPages: resultPages.invalidate,

    get: (id: string) => one(id).pipe(found, stored),

    /**
     * The most recent node of a kind in a session, e.g. the user turn a continued run answers. A
     * forked session's lineage counts as its own: these read what its copied messages recorded.
     */
    latestOfKind: (sessionId: string, kind: NodeKind) =>
      latestInLineage({ sessionId, kind }).pipe(found, stored),

    /** The latest `limit` nodes of a kind in a session and its lineage, oldest first. */
    recentOfKind: (sessionId: string, kind: NodeKind, limit: number) =>
      stored(Effect.map(recentInLineage({ sessionId, kind, limit }), EffectArray.map(nodeOfRow))),

    /**
     * The tool_call or tool_result node for a tool call id in a session. A run resumed after an
     * approval sees the same call again, and must attach to the node recorded the first time.
     */
    toolNode: (sessionId: string, kind: "tool_call" | "tool_result", toolCallId: string) =>
      toolNodeOf({ sessionId, kind, toolCallId }).pipe(found, stored),

    /**
     * The first recorded result for each call, without loading every result in the session; calls
     * without a result are absent.
     */
    toolResultIds: (sessionId: string, toolCallIds: readonly string[]) =>
      toolCallIds.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : stored(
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

    /** The text of each of these nodes that exists. */
    texts: (ids: readonly string[]) =>
      ids.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : stored(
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
     * The text of each of these nodes that the session carries: its own, and those its lineage
     * recorded up to where it was forked.
     */
    carriedTexts: (sessionId: string, ids: readonly string[]) =>
      ids.length === 0
        ? Effect.succeed(HashMap.empty<string, string>())
        : stored(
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

    session: (sessionId: string) =>
      stored(sessionNodes(sessionId).pipe(Effect.map((rows) => rows.map(nodeOfRow)))),

    /** The session's nodes of these kinds, oldest first. */
    ofKinds: (sessionId: string, kinds: EffectArray.NonEmptyReadonlyArray<NodeKind>) =>
      stored(
        sessionNodesOfKinds({ sessionId, kinds }).pipe(Effect.map((rows) => rows.map(nodeOfRow))),
      ),

    /** The session's nodes from seq `from` up to, but not including, seq `before`, oldest first. */
    between: (sessionId: string, from: number, before: number) =>
      stored(
        sessionNodesBetween({ sessionId, from, before }).pipe(
          Effect.map((rows) => rows.map(nodeOfRow)),
        ),
      ),

    /** The user messages of the session and its lineage, oldest first. */
    userMessages: (sessionId: string) =>
      stored(
        Effect.map(
          userMessagesInLineage(sessionId),
          (messages): readonly RecordedUserMessage[] => messages,
        ),
      ),

    edgesOf: (id: string) => stored(edgesOf(id).pipe(Effect.map((rows) => rows.map(edgeOfRow)))),

    /** Reads original text of a loaded node in pages without splitting a surrogate pair. */
    page,
  };
});

/** Append-only store of every message, with the structural edges derived at write time. */
export class Nodes extends Context.Service<Nodes, Effect.Success<typeof make>>()(
  "memory-agent/memory/nodes",
) {
  static readonly layer = Layer.effect(Nodes, make).pipe(Layer.provide(NodeCrypto.layer));
}
