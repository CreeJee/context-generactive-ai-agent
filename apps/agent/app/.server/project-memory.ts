import {
  Array as Arr,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Match,
  Number as Num,
  Option,
  Result,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { meaningfulNodeFilter, MemorySearch, NodeKind } from "memory-agent";
import type { ProjectMemoryItem, ProjectMemoryKindFilter } from "memory-agent/app-api";

/** The node kinds each filter of the memory page names. */
const filterKinds: Record<ProjectMemoryKindFilter, ReadonlyArray<NodeKind>> = {
  curated: ["note", "plan", "user", "assistant", "file_observation"],
  all: ["topic", "note", "user", "assistant", "plan", "file_observation"],
  topic: ["topic"],
  note: ["note"],
  statement: ["user", "assistant"],
  plan: ["plan"],
  observation: ["file_observation"],
};

/** Whether the filter keeps a found node. `curated` keeps notes, Plans, and corrected statements. */
const matchesKindFilter = (
  kind: NodeKind,
  filter: ProjectMemoryKindFilter,
  isChallenged: boolean,
): boolean =>
  Match.value(filter).pipe(
    Match.when("all", () => true),
    Match.when("curated", () => kind === "note" || kind === "plan" || isChallenged),
    Match.orElse((named) => filterKinds[named].includes(kind)),
  );

/** Which stored nodes the page asks for. */
interface MemoryListing {
  readonly projectId: string;
  readonly kindFilter: ProjectMemoryKindFilter;
  readonly topic: string | null;
  readonly challengedOnly: boolean;
  readonly beforeSeq: number | null;
}

const StoredMemory = Schema.Struct({
  seq: Schema.Int,
  nodeId: Schema.String,
  projectId: Schema.String,
  projectName: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  sessionTitle: Schema.NullOr(Schema.String),
  kind: NodeKind,
  text: Schema.String,
  createdAt: Schema.String,
});

const labelOf = (topic: string) => topic.slice(0, 120);

const memoryReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memorySearch = yield* MemorySearch;
  const meaningful = sql.literal(meaningfulNodeFilter);
  const challengedIds = sql`SELECT target_id FROM interpretations WHERE kind IN ('corrects', 'retracts')`;

  const kindCounts = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ kind: NodeKind, count: Schema.Int }),
    execute: (projectId) => sql`
      SELECT node.kind, count(*) AS count
      FROM nodes node
      WHERE node.project_id = ${projectId}
        AND node.kind IN ('user', 'assistant', 'tool_call', 'tool_result', 'file_observation', 'topic', 'note', 'plan')
        AND ${meaningful}
      GROUP BY node.kind`,
  });

  const challengedCount = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ count: Schema.Int }),
    execute: (projectId) => sql`
      SELECT count(*) AS count
      FROM nodes node
      WHERE node.project_id = ${projectId} AND node.id IN (${challengedIds}) AND ${meaningful}`,
  });

  const countsOf = (projectId: string) =>
    Effect.all([kindCounts(projectId), challengedCount(projectId)], { concurrency: 1 }).pipe(
      Effect.map(([kinds, challenged]) => {
        const countOf = (kind: NodeKind) => kinds.find((row) => row.kind === kind)?.count ?? 0;
        return {
          totalNodes: Num.sumAll(kinds.map((row) => row.count)),
          topicCount: countOf("topic"),
          noteCount: countOf("note"),
          planCount: countOf("plan"),
          challengedCount: challenged.count,
        };
      }),
    );

  const topTopics = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      topicId: Schema.String,
      label: Schema.String,
      linkedCount: Schema.Int,
    }),
    execute: (projectId) => sql`
      SELECT node.id AS "topicId", node.text AS label, count(e.from_id) AS "linkedCount"
      FROM nodes node
      JOIN edges e ON e.to_id = node.id AND e.kind = 'about'
      WHERE node.project_id = ${projectId} AND node.kind = 'topic' AND ${meaningful}
      GROUP BY node.id
      ORDER BY "linkedCount" DESC, node.seq DESC
      LIMIT 24`,
  });

  const challengesTo = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      nodeId: Schema.String,
      challengerId: Schema.String,
      status: Schema.Literals(["applied", "unconfirmed"]),
    }),
    execute: (nodeIds) => sql`
      SELECT target_id AS "nodeId", node_id AS "challengerId", status
      FROM interpretations
      WHERE ${sql.in("target_id", nodeIds)} AND kind IN ('corrects', 'retracts')
      ORDER BY id DESC`,
  });

  const topicsAbout = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ nodeId: Schema.String, topic: Schema.String }),
    execute: (nodeIds) => sql`
      SELECT e.from_id AS "nodeId", topic.text AS topic
      FROM edges e
      JOIN nodes topic ON topic.id = e.to_id
      WHERE e.kind = 'about' AND ${sql.in("e.from_id", nodeIds)} AND topic.kind = 'topic'`,
  });

  const correctingAmong = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ nodeId: Schema.String }),
    execute: (nodeIds) => sql`
      SELECT DISTINCT node_id AS "nodeId" FROM interpretations
      WHERE ${sql.in("node_id", nodeIds)} AND kind IN ('corrects', 'retracts')`,
  });

  const sessionTitles = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String) }),
    execute: (sessionIds) => sql`SELECT id, title FROM sessions WHERE ${sql.in("id", sessionIds)}`,
  });

  /** What later statements said about each node, and the topics it is about. */
  const annotationsOf = (nodeIds: ReadonlyArray<string>) =>
    Effect.all([challengesTo(nodeIds), topicsAbout(nodeIds)], { concurrency: 1 }).pipe(
      Effect.map(([challenges, topics]) => {
        const challengesByNode = Arr.groupBy(challenges, (row) => row.nodeId);
        const topicsByNode = Arr.groupBy(topics, (row) => row.nodeId);
        return (nodeId: string) => {
          const challengersWith = (status: "applied" | "unconfirmed") =>
            Arr.dedupe(
              (challengesByNode[nodeId] ?? [])
                .filter((row) => row.status === status)
                .map((row) => row.challengerId),
            );
          return {
            supersededBy: challengersWith("applied"),
            unconfirmedChallenges: challengersWith("unconfirmed"),
            topics: Arr.dedupe((topicsByNode[nodeId] ?? []).map((row) => labelOf(row.topic))),
          };
        };
      }),
    );

  /**
   * The newest nodes that pass the page's filters. Each filter picks node ids in a subquery: joining
   * the corrections made SQLite read every node's text before the limit.
   */
  const storedMemory = (
    { projectId, kindFilter, topic, challengedOnly, beforeSeq }: MemoryListing,
    within: {
      readonly terms: ReadonlyArray<string>;
      readonly excludeIds: ReadonlyArray<string>;
      readonly rowLimit: number;
    },
  ) => {
    const isNarrowed = topic !== null || challengedOnly;
    // The plus keeps SQLite on the picked ids: a range on `seq` would read half the project instead.
    const seq = sql.literal(isNarrowed || kindFilter === "curated" ? "+node.seq" : "node.seq");
    const conditions = [
      sql`node.project_id = ${projectId}`,
      meaningful,
      kindFilter === "curated" && !isNarrowed
        ? sql`node.id IN (
            SELECT node.id FROM nodes node
            WHERE node.project_id = ${projectId} AND node.kind IN ('note', 'plan') AND ${meaningful}
            UNION ALL ${challengedIds}
            UNION ALL SELECT node_id FROM interpretations WHERE kind IN ('corrects', 'retracts'))`
        : sql.in("node.kind", filterKinds[kindFilter]),
      ...(topic === null
        ? []
        : [
            sql`node.id IN (
              SELECT e.from_id FROM nodes topic
              JOIN edges e ON e.to_id = topic.id AND e.kind = 'about'
              WHERE topic.project_id = ${projectId} AND topic.kind = 'topic'
                AND lower(topic.text) = lower(${topic}))`,
          ]),
      ...(challengedOnly ? [sql`node.id IN (${challengedIds})`] : []),
      ...(beforeSeq === null ? [] : [sql`${seq} < ${beforeSeq}`]),
      ...within.terms.map((term) => sql`instr(lower(node.text), lower(${term})) > 0`),
      sql`node.id NOT IN ${sql.in(within.excludeIds)}`,
    ];
    return SqlSchema.findAll({
      Request: Schema.Void,
      Result: StoredMemory,
      execute: () => sql`
        SELECT node.seq, node.id AS "nodeId", node.project_id AS "projectId",
          project.name AS "projectName", node.session_id AS "sessionId",
          session.title AS "sessionTitle", node.kind, node.text, node.created_at AS "createdAt"
        FROM nodes node
        JOIN projects project ON project.id = node.project_id
        LEFT JOIN sessions session ON session.id = node.session_id
        WHERE ${sql.and(conditions)}
        ORDER BY node.seq DESC
        LIMIT ${within.rowLimit}`,
    })();
  };

  const itemsOf = Effect.fn("ProjectMemory.itemsOf")(function* (
    rows: ReadonlyArray<typeof StoredMemory.Type>,
  ) {
    const annotationsFor = yield* annotationsOf(rows.map((row) => row.nodeId));
    return rows.map(({ seq: _seq, text, ...row }): ProjectMemoryItem => {
      const annotations = annotationsFor(row.nodeId);
      return {
        ...row,
        ...annotations,
        fromOtherProject: false,
        isNote: row.kind === "note",
        snippet: text.slice(0, 300),
        matchedSpan: null,
        score: null,
        latest: annotations.supersededBy.length > 0 ? "superseded" : "unchanged",
      };
    });
  });

  const browse = Effect.fn("ProjectMemory.browse")(function* (
    listing: MemoryListing,
    limit: number,
  ) {
    const rows = yield* storedMemory(listing, { terms: [], excludeIds: [], rowLimit: limit + 1 });
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    return {
      hasMore,
      nextBeforeSeq: hasMore ? (page.at(-1)?.seq ?? null) : null,
      items: yield* itemsOf(page),
    };
  });

  /** Ranked matches first; when a filter drops too many of them, stored text that has every word. */
  const search = Effect.fn("ProjectMemory.search")(function* (
    listing: MemoryListing,
    query: string,
    crossProject: boolean,
    limit: number,
  ) {
    const { projectId, kindFilter, topic, challengedOnly } = listing;
    const isFiltered = kindFilter !== "all" || challengedOnly || topic !== null;
    const { matches } = yield* memorySearch.find({
      query,
      projectId,
      crossProject,
      limit: isFiltered ? 80 : limit,
      rerank: true,
    });
    const nodeIds = matches.map((match) => match.id);
    const annotationsFor = yield* annotationsOf(nodeIds);
    const titleRows = yield* sessionTitles(
      Arr.dedupe(matches.flatMap(({ sessionId }) => (sessionId === null ? [] : [sessionId]))),
    );
    const titles = HashMap.fromIterable(
      Iterable.map(titleRows, (row) => [row.id, row.title] as const),
    );
    const correcting = HashSet.fromIterable(
      Iterable.map(yield* correctingAmong(nodeIds), (row) => row.nodeId),
    );
    const ranked = Arr.filterMap(matches, (match) => {
      const { unconfirmedChallenges, topics, ...annotations } = annotationsFor(match.id);
      const supersededBy = Arr.dedupe([
        ...match.supersededBy.map((entry) => entry.id),
        ...annotations.supersededBy,
      ]);
      const isChallenged = supersededBy.length > 0 || unconfirmedChallenges.length > 0;
      const isKept =
        matchesKindFilter(
          match.kind,
          kindFilter,
          isChallenged || HashSet.has(correcting, match.id),
        ) &&
        (!challengedOnly || isChallenged) &&
        (topic === null || topics.some((label) => label.toLowerCase() === topic.toLowerCase()));
      if (!isKept) return Result.failVoid;
      return Result.succeed<ProjectMemoryItem>({
        supersededBy,
        unconfirmedChallenges,
        topics,
        nodeId: match.id,
        projectId: match.projectId,
        projectName: match.projectName,
        fromOtherProject: match.fromOtherProject,
        sessionId: match.sessionId,
        sessionTitle: Option.fromNullOr(match.sessionId).pipe(
          Option.flatMap((sessionId) => HashMap.get(titles, sessionId)),
          Option.getOrNull,
        ),
        kind: match.kind,
        isNote: match.kind === "note",
        createdAt: match.createdAt,
        snippet: match.snippet,
        matchedSpan:
          match.matchedSpan === undefined
            ? null
            : {
                offset: match.matchedSpan.start,
                length: Math.max(0, match.matchedSpan.end - match.matchedSpan.start),
              },
        score: match.utility,
        latest: match.latest.kind === "changed" ? "superseded" : match.latest.kind,
      });
    }).slice(0, limit);
    if (!isFiltered || ranked.length === limit) return ranked;
    const rows = yield* storedMemory(listing, {
      terms: Arr.dedupe(query.split(/\s+/u)).slice(0, 6),
      excludeIds: ranked.map((item) => item.nodeId),
      rowLimit: limit - ranked.length,
    });
    return [...ranked, ...(yield* itemsOf(rows))];
  });

  return { countsOf, topTopics, browse, search };
});

/** Lists or searches one project's stored memory for its page (`/api/projects/:project/memory`). */
export const viewProjectMemory = Effect.fn("ProjectMemory.view")(
  function* (
    projectId: string,
    query: {
      readonly q?: string | undefined;
      readonly kind?: ProjectMemoryKindFilter | undefined;
      readonly topic?: string | undefined;
      readonly beforeSeq?: number | undefined;
      readonly crossProject?: "0" | "1" | undefined;
      readonly challengedOnly?: "0" | "1" | undefined;
      readonly limit?: number | undefined;
    },
  ) {
    const { countsOf, topTopics, browse, search } = yield* memoryReads;
    const text = (query.q ?? "").trim();
    const topic = labelOf((query.topic ?? "").trim());
    const limit = Num.clamp(Math.trunc(query.limit ?? 30), { minimum: 1, maximum: 80 });
    const listing: MemoryListing = {
      projectId,
      kindFilter: query.kind ?? "curated",
      topic: topic === "" ? null : topic,
      challengedOnly: query.challengedOnly === "1",
      beforeSeq: query.beforeSeq === undefined ? null : Math.trunc(query.beforeSeq),
    };
    const [counts, topics] = yield* Effect.all([countsOf(projectId), topTopics(projectId)], {
      concurrency: 1,
    });
    const isSearch = text !== "";
    const page = isSearch
      ? {
          hasMore: false,
          nextBeforeSeq: null,
          items: yield* search(listing, text, query.crossProject === "1", limit),
        }
      : yield* browse(listing, limit);
    return {
      projectId,
      query: text,
      mode: isSearch ? ("search" as const) : ("browse" as const),
      counts,
      topTopics: topics.map((topic) => ({ ...topic, label: labelOf(topic.label) })),
      activeTopic: listing.topic,
      ...page,
    };
  },
  Effect.mapError(() => ({ error: "storage_failed" }) as const),
);
