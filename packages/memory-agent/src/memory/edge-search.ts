import { HashMap, HashSet, Iterable } from "effect";
import { Array as Arr, Option, Context, Effect, Layer, Schema, Stream } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { MemoryEdgeKind } from "./edges.ts";
import { hasStatementText } from "./maintenance-rules.ts";
import { MemoryNode, memoryNodeJsonSql } from "./nodes.ts";

export interface Hop {
  readonly memoryNodeId: string;
  readonly kind: MemoryEdgeKind;
  /** `out`: followed from→to. `in`: followed to→from. */
  readonly direction: "out" | "in";
}

export interface Visit {
  readonly memoryNode: MemoryNode;
  readonly utility: number;
  readonly seedId: string;
  /** Hops from the seed to this memory node; empty for the seed itself. */
  readonly path: readonly Hop[];
}

export interface TraverseOptions {
  /** Stop after this many memory nodes are expanded, including empty structural bridge memory nodes. */
  readonly budget: number;
  /** Do not expand memory nodes below this utility. */
  readonly minUtility: number;
  /** Only visit memory nodes owned by these projects. */
  readonly projectIds: readonly string[];
  /** Only visit memory nodes stored before this seq. */
  readonly beforeSeq?: number;
  /** Keep empty memory nodes as traversal bridges without returning them as search matches. */
  readonly includeEmpty?: boolean;
}

export interface TraverseResult {
  readonly visits: readonly Visit[];
  /** False when the budget ran out while candidates above minUtility remained. */
  readonly complete: boolean;
}

export interface Provenance {
  /** From the memory node itself back to the user statement that caused it. */
  readonly chain: readonly MemoryNode[];
  /** Later statements that correct or retract any memory node in the chain. */
  readonly challengedBy: readonly {
    readonly memoryNode: MemoryNode;
    readonly kind: "corrects" | "retracts";
    readonly target: string;
  }[];
}

interface Candidate {
  readonly memoryNodeId: string;
  readonly utility: number;
  readonly seedId: string;
  readonly path: readonly Hop[];
}

/** A traversal so far. `complete` is set once it ends. */
interface Walk {
  readonly frontier: ReadonlyArray<Candidate>;
  /** The best utility queued for each `memoryNodeId`. */
  readonly best: HashMap.HashMap<string, number>;
  readonly visited: HashSet.HashSet<string>;
  readonly visits: ReadonlyArray<Visit>;
  readonly complete: Option.Option<boolean>;
}

const isToolStructureLink = (kind: MemoryEdgeKind) => kind === "calls" || kind === "returns";
const hasClimbedTool = (path: ReadonlyArray<Hop>) =>
  path.some((hop) => isToolStructureLink(hop.kind) && hop.direction === "in");

/** Whether a candidate at `utility` beats every one queued for that memory node so far. */
const improves = (best: HashMap.HashMap<string, number>, memoryNodeId: string, utility: number) =>
  utility > Option.getOrElse(HashMap.get(best, memoryNodeId), () => 0);

/**
 * The candidates, in order, that improve on the best utility known for their memory node (an earlier one
 * of them included), and the best utilities after them.
 */
const improving = (best: HashMap.HashMap<string, number>, candidates: ReadonlyArray<Candidate>) => {
  const [after, kept] = Arr.mapAccum(
    candidates,
    best,
    (best, candidate): readonly [HashMap.HashMap<string, number>, Option.Option<Candidate>] =>
      improves(best, candidate.memoryNodeId, candidate.utility)
        ? [HashMap.set(best, candidate.memoryNodeId, candidate.utility), Option.some(candidate)]
        : [best, Option.none()],
  );
  return { best: after, added: Arr.getSomes(kept) };
};

/**
 * Whether a traversal along `path` may follow `next`. Once a walk climbs out of a tool call or
 * result (`calls` or `returns` incoming), descending into `calls` outgoing would fan out across
 * unrelated sibling tool calls of the answer, whereas 1:1 `returns` outgoing remains allowed after
 * `touches` or `cites`.
 */
const allowsTraversalHop = ({
  path,
  next,
}: {
  readonly path: ReadonlyArray<Hop>;
  readonly next: { readonly kind: MemoryEdgeKind; readonly direction: Hop["direction"] };
}): boolean => {
  if (next.direction !== "out") return true;
  if (next.kind === "calls") return !hasClimbedTool(path);
  if (next.kind === "returns") {
    const previous = path.at(-1);
    return !(previous?.kind === "returns" && previous.direction === "in");
  }
  return true;
};

const Neighbor = Schema.Struct({
  memoryNodeId: Schema.String,
  kind: MemoryEdgeKind,
  direction: Schema.Literals(["out", "in"]),
  weight: Schema.Finite,
});

const VisitRow = Schema.Struct({
  memoryNode: Schema.fromJsonString(MemoryNode),
  neighbors: Schema.fromJsonString(Schema.Array(Neighbor)),
});

const ChangeKind = Schema.Literals(["corrects", "retracts"]);

const ProvenanceRow = Schema.Struct({
  chain: Schema.fromJsonString(Schema.Array(MemoryNode)),
  challengedBy: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ memoryNode: MemoryNode, kind: ChangeKind, target: Schema.String }),
    ),
  ),
});

/** The memory edges could not be read; the cause stays with the error. */
export class MemoryEdgeReadFailed extends Schema.TaggedError<
  MemoryEdgeReadFailed,
  { readonly brand: unique symbol }
>()("MemoryEdgeReadFailed", {
  cause: Schema.Defect(),
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const selectVisit = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: VisitRow,
    execute: (id) => sql`
      SELECT ${sql.literal(memoryNodeJsonSql("memory_node"))} AS "memoryNode",
        (SELECT json_group_array(json_object('memoryNodeId', neighbor.memory_node_id, 'kind', neighbor.kind,
            'direction', neighbor.direction, 'weight', neighbor.weight))
          FROM (
            SELECT memory_edge.to_id AS memory_node_id, memory_edge.kind, 'out' AS direction, memory_edge.weight
            FROM memory_edges memory_edge JOIN memory_nodes target ON target.id = memory_edge.to_id
            WHERE memory_edge.from_id = memory_node.id
              AND NOT (memory_edge.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
            UNION ALL
            SELECT memory_edge.from_id AS memory_node_id, memory_edge.kind, 'in' AS direction, memory_edge.weight
            FROM memory_edges memory_edge JOIN memory_nodes target ON target.id = memory_edge.from_id
            WHERE memory_edge.to_id = memory_node.id
              AND NOT (memory_edge.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
          ) neighbor) AS neighbors
      FROM memory_nodes memory_node
      WHERE memory_node.id = ${id}
        AND NOT EXISTS (SELECT 1 FROM suppressed_memory_nodes suppressed
          WHERE suppressed.memory_node_seq = memory_node.seq)`,
  });
  // The chain stops where a memory node has no cause, or where its cause is already in it. A read
  // superseded by a later one leaves link walks, but its own provenance still exists: only the
  // start may be suppressed.
  const selectProvenance = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ProvenanceRow,
    execute: (id) => sql`
      WITH RECURSIVE chain(step, id, kind, path) AS (
        SELECT 0, start.id, start.kind, json_array(start.id) FROM memory_nodes start WHERE start.id = ${id}
UNION ALL
SELECT chain.step + 1, cause.id, cause.kind, json_insert(chain.path, '$[#]', cause.id)
FROM chain JOIN memory_nodes cause ON cause.id = CASE chain.kind
  WHEN 'tool_result' THEN (SELECT memory_edge.from_id FROM memory_edges memory_edge
    WHERE memory_edge.to_id = chain.id AND memory_edge.kind = 'returns' LIMIT 1)
  WHEN 'tool_call' THEN (SELECT memory_edge.from_id FROM memory_edges memory_edge
    WHERE memory_edge.to_id = chain.id AND memory_edge.kind = 'calls' LIMIT 1)
  WHEN 'assistant' THEN (SELECT memory_edge.to_id FROM memory_edges memory_edge
    WHERE memory_edge.from_id = chain.id AND memory_edge.kind = 'reply' LIMIT 1)
END
WHERE NOT EXISTS (SELECT 1 FROM suppressed_memory_nodes suppressed
    WHERE suppressed.memory_node_seq = cause.seq)
  AND NOT EXISTS (SELECT 1 FROM json_each(chain.path) visited
    WHERE visited.value = cause.id))
      SELECT
json_group_array(json(${sql.literal(memoryNodeJsonSql("memory_node"))}) ORDER BY chain.step) AS chain,
        (SELECT json_group_array(json_object(
            'memoryNode', json(${sql.literal(memoryNodeJsonSql("source_entry"))}),
'kind', memory_edge.kind,
'target', memory_edge.to_id) ORDER BY target.step, memory_edge.kind, memory_edge.rowid)
          FROM chain target
          JOIN memory_edges memory_edge ON memory_edge.to_id = target.id AND memory_edge.kind IN ('corrects', 'retracts')
          JOIN memory_nodes source_entry ON source_entry.id = memory_edge.from_id
          WHERE NOT EXISTS (SELECT 1 FROM suppressed_memory_nodes suppressed
WHERE suppressed.memory_node_seq = source_entry.seq)) AS "challengedBy"
      FROM chain JOIN memory_nodes memory_node ON memory_node.id = chain.id
      HAVING count(*) > 0`,
  });
  const traverse = (seeds: Iterable<readonly [string, number]>, options: TraverseOptions) =>
    Effect.gen(function* () {
      const allowed = HashSet.fromIterable(options.projectIds);
      const seeded = improving(
        HashMap.empty(),
        Array.from(seeds, ([memoryNodeId, utility]) => ({
          memoryNodeId,
          utility,
          seedId: memoryNodeId,
          path: [],
        })),
      );
      const seedIds = HashSet.fromIterable(
        Iterable.map(seeded.added, (candidate) => candidate.memoryNodeId),
      );
      const queued = { frontier: seeded.added, best: seeded.best };

      /** Takes the best candidate left: it is visited and expanded, or dropped. */
      const step = (walk: Walk) =>
        Effect.gen(function* () {
          // Frontiers stay small under the budget, so a linear scan keeps this obvious.
          const top = Arr.reduce(walk.frontier, 0, (top, candidate, index) =>
            candidate.utility > walk.frontier[top].utility ? index : top,
          );
          const candidate = walk.frontier[top];
          if (candidate === undefined) return { ...walk, complete: Option.some(true) };
          const rest = { ...walk, frontier: Arr.remove(walk.frontier, top) };
          if (
            HashSet.has(walk.visited, candidate.memoryNodeId) ||
            candidate.utility < options.minUtility
          )
            return rest;
          if (HashSet.size(walk.visited) >= options.budget)
            return { ...rest, complete: Option.some(false) };

          const found = yield* selectVisit(candidate.memoryNodeId);
          if (
            Option.isNone(found) ||
            !HashSet.has(allowed, found.value.memoryNode.projectId) ||
            found.value.memoryNode.seq >= (options.beforeSeq ?? Number.POSITIVE_INFINITY)
          )
            return rest;
          const { memoryNode, neighbors } = found.value;
          const visited = HashSet.add(walk.visited, memoryNode.id);
          const reached = improving(
            rest.best,
            neighbors.flatMap((next) => {
              const utility = candidate.utility * next.weight;
              return !HashSet.has(visited, next.memoryNodeId) &&
                utility >= options.minUtility &&
                allowsTraversalHop({ path: candidate.path, next })
                ? [
                    {
                      memoryNodeId: next.memoryNodeId,
                      utility,
                      seedId: candidate.seedId,
                      path: [
                        ...candidate.path,
                        {
                          memoryNodeId: next.memoryNodeId,
                          kind: next.kind,
                          direction: next.direction,
                        },
                      ],
                    },
                  ]
                : [];
            }),
          );
          const expanded = { frontier: [...rest.frontier, ...reached.added], best: reached.best };
          const preservesSeedIdentity =
            HashSet.has(seedIds, memoryNode.id) && candidate.path.length > 0;
          return {
            ...expanded,
            visited,
            visits:
              options.includeEmpty !== false || hasStatementText(memoryNode.text)
                ? Arr.append(walk.visits, {
                    memoryNode,
                    utility: candidate.utility,
                    seedId: preservesSeedIdentity ? memoryNode.id : candidate.seedId,
                    path: preservesSeedIdentity ? [] : candidate.path,
                  })
                : walk.visits,
            complete: Option.none<boolean>(),
          } satisfies Walk;
        });

      const initial: Walk = {
        ...queued,
        visited: HashSet.empty(),
        visits: [],
        complete: Option.none(),
      };
      const walked = yield* Stream.paginate(initial, (walk) =>
        Effect.map(
          step(walk),
          (next) =>
            [
              Arr.of(next),
              Option.isNone(next.complete) ? Option.some(next) : Option.none(),
            ] as const,
        ),
      ).pipe(Stream.runLast);
      return Option.match(walked, {
        onNone: () => ({ visits: [], complete: true }),
        onSome: ({ visits, complete }) => ({
          visits,
          complete: Option.getOrElse(complete, () => true),
        }),
      }) satisfies TraverseResult;
    }).pipe(Effect.mapError((cause) => MemoryEdgeReadFailed.make({ cause })));

  const trace = (id: string) =>
    selectProvenance(id).pipe(
      Effect.mapBoth({
        onSuccess: (found): Provenance | null => Option.getOrNull(found),
        onFailure: (cause) => MemoryEdgeReadFailed.make({ cause }),
      }),
    );

  return { traverse, trace };
});

/** Walks the memory edges: outward to explore around a match, backward to prove where it came from. */
export class MemoryEdgeSearch extends Context.Service<
  MemoryEdgeSearch,
  Effect.Success<typeof make>
>()("memory-agent/memory/edge-search/MemoryEdgeSearch") {
  static readonly layer = Layer.effect(MemoryEdgeSearch, make);
}
