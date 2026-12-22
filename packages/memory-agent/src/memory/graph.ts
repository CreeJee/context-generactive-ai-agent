import { HashMap, HashSet, Iterable } from "effect";
import { Array as Arr, Option, Context, Effect, Layer, Schema, Stream } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { EdgeKind } from "./edges.ts";
import { hasStatementText } from "./quality.ts";
import { Node, nodeJsonSql } from "./nodes.ts";

export interface Hop {
  readonly nodeId: string;
  readonly kind: EdgeKind;
  /** `out`: followed from→to. `in`: followed to→from. */
  readonly direction: "out" | "in";
}

export interface Visit {
  readonly node: Node;
  readonly utility: number;
  readonly seedId: string;
  /** Hops from the seed to this node; empty for the seed itself. */
  readonly path: readonly Hop[];
}

export interface TraverseOptions {
  /** Stop after this many nodes are expanded, including empty structural bridge nodes. */
  readonly budget: number;
  /** Do not expand nodes below this utility. */
  readonly minUtility: number;
  /** Only visit nodes owned by these projects. */
  readonly projectIds: readonly string[];
  /** Only visit nodes stored before this seq. */
  readonly beforeSeq?: number;
  /** Keep empty nodes as traversal bridges without returning them as search matches. */
  readonly includeEmpty?: boolean;
}

export interface TraverseResult {
  readonly visits: readonly Visit[];
  /** False when the budget ran out while candidates above minUtility remained. */
  readonly complete: boolean;
}

export interface Provenance {
  /** From the node itself back to the user turn that caused it. */
  readonly chain: readonly Node[];
  /** Later statements that correct or retract any node in the chain. */
  readonly challengedBy: readonly {
    readonly node: Node;
    readonly kind: "corrects" | "retracts";
    readonly target: string;
  }[];
}

interface Candidate {
  readonly nodeId: string;
  readonly utility: number;
  readonly seedId: string;
  readonly path: readonly Hop[];
}

/** A traversal so far. `complete` is set once it ends. */
interface Walk {
  readonly frontier: ReadonlyArray<Candidate>;
  /** The best utility queued for each `nodeId`. */
  readonly best: HashMap.HashMap<string, number>;
  readonly visited: HashSet.HashSet<string>;
  readonly visits: ReadonlyArray<Visit>;
  readonly complete: Option.Option<boolean>;
}

const isToolStructureEdge = (kind: EdgeKind) => kind === "calls" || kind === "returns";
const hasClimbedTool = (path: ReadonlyArray<Hop>) =>
  path.some((hop) => isToolStructureEdge(hop.kind) && hop.direction === "in");

/** Whether a candidate at `utility` beats every one queued for that node so far. */
const improves = (best: HashMap.HashMap<string, number>, nodeId: string, utility: number) =>
  utility > Option.getOrElse(HashMap.get(best, nodeId), () => 0);

/**
 * The candidates, in order, that improve on the best utility known for their node (an earlier one
 * of them included), and the best utilities after them.
 */
const improving = (best: HashMap.HashMap<string, number>, candidates: ReadonlyArray<Candidate>) => {
  const [after, kept] = Arr.mapAccum(
    candidates,
    best,
    (best, candidate): readonly [HashMap.HashMap<string, number>, Option.Option<Candidate>] =>
      improves(best, candidate.nodeId, candidate.utility)
        ? [HashMap.set(best, candidate.nodeId, candidate.utility), Option.some(candidate)]
        : [best, Option.none()],
  );
  return { best: after, added: Arr.getSomes(kept) };
};

/**
 * Whether a traversal along `path` may follow `next`. Once a walk climbs out of a tool call or
 * result (`calls` or `returns` incoming), descending into `calls` outgoing would fan out across
 * unrelated sibling tool calls of the turn, whereas 1:1 `returns` outgoing remains allowed after
 * `touches` or `cites`.
 */
export const allowsTraversalHop = ({
  path,
  next,
}: {
  readonly path: ReadonlyArray<Hop>;
  readonly next: { readonly kind: EdgeKind; readonly direction: Hop["direction"] };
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
  nodeId: Schema.String,
  kind: EdgeKind,
  direction: Schema.Literals(["out", "in"]),
  weight: Schema.Finite,
});

const VisitRow = Schema.Struct({
  node: Schema.fromJsonString(Node),
  neighbors: Schema.fromJsonString(Schema.Array(Neighbor)),
});

const ChangeKind = Schema.Literals(["corrects", "retracts"]);

const ProvenanceRow = Schema.Struct({
  chain: Schema.fromJsonString(Schema.Array(Node)),
  challengedBy: Schema.fromJsonString(
    Schema.Array(Schema.Struct({ node: Node, kind: ChangeKind, target: Schema.String })),
  ),
});

/** The memory graph could not be read; the cause stays with the error. */
export class GraphReadFailed extends Schema.TaggedError<
  GraphReadFailed,
  { readonly brand: unique symbol }
>()("GraphReadFailed", {
  cause: Schema.Defect(),
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const selectVisit = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: VisitRow,
    execute: (id) => sql`
      SELECT ${sql.literal(nodeJsonSql("node"))} AS node,
        (SELECT json_group_array(json_object('nodeId', neighbor.node_id, 'kind', neighbor.kind,
            'direction', neighbor.direction, 'weight', neighbor.weight))
          FROM (
            SELECT edge.to_id AS node_id, edge.kind, 'out' AS direction, edge.weight
            FROM edges edge JOIN nodes target ON target.id = edge.to_id
            WHERE edge.from_id = node.id
              AND NOT (edge.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
            UNION ALL
            SELECT edge.from_id AS node_id, edge.kind, 'in' AS direction, edge.weight
            FROM edges edge JOIN nodes target ON target.id = edge.from_id
            WHERE edge.to_id = node.id
              AND NOT (edge.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
          ) neighbor) AS neighbors
      FROM nodes node
      WHERE node.id = ${id}
        AND NOT EXISTS (SELECT 1 FROM memory_graph_suppressed_nodes suppressed
          WHERE suppressed.node_seq = node.seq)`,
  });
  // The chain stops where a node has no cause, or where its cause is already in it. A read
  // superseded by a later one leaves graph walks, but its own provenance still exists: only the
  // start may be suppressed.
  const selectProvenance = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ProvenanceRow,
    execute: (id) => sql`
      WITH RECURSIVE chain(step, id, kind, path) AS (
        SELECT 0, start.id, start.kind, json_array(start.id) FROM nodes start WHERE start.id = ${id}
        UNION ALL
        SELECT chain.step + 1, cause.id, cause.kind, json_insert(chain.path, '$[#]', cause.id)
        FROM chain JOIN nodes cause ON cause.id = CASE chain.kind
          WHEN 'tool_result' THEN (SELECT edge.from_id FROM edges edge
            WHERE edge.to_id = chain.id AND edge.kind = 'returns' LIMIT 1)
          WHEN 'tool_call' THEN (SELECT edge.from_id FROM edges edge
            WHERE edge.to_id = chain.id AND edge.kind = 'calls' LIMIT 1)
          WHEN 'assistant' THEN (SELECT edge.to_id FROM edges edge
            WHERE edge.from_id = chain.id AND edge.kind = 'reply' LIMIT 1)
        END
        WHERE NOT EXISTS (SELECT 1 FROM memory_graph_suppressed_nodes suppressed
            WHERE suppressed.node_seq = cause.seq)
          AND NOT EXISTS (SELECT 1 FROM json_each(chain.path) visited
            WHERE visited.value = cause.id))
      SELECT
        json_group_array(json(${sql.literal(nodeJsonSql("node"))}) ORDER BY chain.step) AS chain,
        (SELECT json_group_array(json_object(
            'node', json(${sql.literal(nodeJsonSql("source_node"))}),
            'kind', edge.kind,
            'target', edge.to_id) ORDER BY target.step, edge.kind, edge.rowid)
          FROM chain target
          JOIN edges edge ON edge.to_id = target.id AND edge.kind IN ('corrects', 'retracts')
          JOIN nodes source_node ON source_node.id = edge.from_id
          WHERE NOT EXISTS (SELECT 1 FROM memory_graph_suppressed_nodes suppressed
            WHERE suppressed.node_seq = source_node.seq)) AS "challengedBy"
      FROM chain JOIN nodes node ON node.id = chain.id
      HAVING count(*) > 0`,
  });
  const traverse = (seeds: Iterable<readonly [string, number]>, options: TraverseOptions) =>
    Effect.gen(function* () {
      const allowed = HashSet.fromIterable(options.projectIds);
      const seeded = improving(
        HashMap.empty(),
        Array.from(seeds, ([nodeId, utility]) => ({ nodeId, utility, seedId: nodeId, path: [] })),
      );
      const seedIds = HashSet.fromIterable(
        Iterable.map(seeded.added, (candidate) => candidate.nodeId),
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
          if (HashSet.has(walk.visited, candidate.nodeId) || candidate.utility < options.minUtility)
            return rest;
          if (HashSet.size(walk.visited) >= options.budget)
            return { ...rest, complete: Option.some(false) };

          const found = yield* selectVisit(candidate.nodeId);
          if (
            Option.isNone(found) ||
            !HashSet.has(allowed, found.value.node.projectId) ||
            found.value.node.seq >= (options.beforeSeq ?? Number.POSITIVE_INFINITY)
          )
            return rest;
          const { node, neighbors } = found.value;
          const visited = HashSet.add(walk.visited, node.id);
          const reached = improving(
            rest.best,
            neighbors.flatMap((next) => {
              const utility = candidate.utility * next.weight;
              return !HashSet.has(visited, next.nodeId) &&
                utility >= options.minUtility &&
                allowsTraversalHop({ path: candidate.path, next })
                ? [
                    {
                      nodeId: next.nodeId,
                      utility,
                      seedId: candidate.seedId,
                      path: [
                        ...candidate.path,
                        { nodeId: next.nodeId, kind: next.kind, direction: next.direction },
                      ],
                    },
                  ]
                : [];
            }),
          );
          const expanded = { frontier: [...rest.frontier, ...reached.added], best: reached.best };
          const preservesSeedIdentity = HashSet.has(seedIds, node.id) && candidate.path.length > 0;
          return {
            ...expanded,
            visited,
            visits:
              options.includeEmpty !== false || hasStatementText(node.text)
                ? Arr.append(walk.visits, {
                    node,
                    utility: candidate.utility,
                    seedId: preservesSeedIdentity ? node.id : candidate.seedId,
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
    }).pipe(Effect.mapError((cause) => GraphReadFailed.make({ cause })));

  const trace = (id: string) =>
    selectProvenance(id).pipe(
      Effect.mapBoth({
        onSuccess: (found): Provenance | null => Option.getOrNull(found),
        onFailure: (cause) => GraphReadFailed.make({ cause }),
      }),
    );

  return { traverse, trace };
});

/** Walks the memory graph: outward to explore around a match, backward to prove where it came from. */
export class Graph extends Context.Service<Graph, Effect.Success<typeof make>>()(
  "memory-agent/memory/graph",
) {
  static readonly layer = Layer.effect(Graph, make);
}
