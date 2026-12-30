import { HashMap, HashSet, Iterable } from "effect";
import { Array as Arr, Option, Context, Effect, Layer, Schema, Stream } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { MemoryLinkKind } from "./links.ts";
import { hasStatementText } from "./maintenance-rules.ts";
import { MemoryEntry, memoryEntryJsonSql } from "./entries.ts";

export interface Hop {
  readonly memoryEntryId: string;
  readonly kind: MemoryLinkKind;
  /** `out`: followed from→to. `in`: followed to→from. */
  readonly direction: "out" | "in";
}

export interface Visit {
  readonly memoryEntry: MemoryEntry;
  readonly utility: number;
  readonly seedId: string;
  /** Hops from the seed to this memory entry; empty for the seed itself. */
  readonly path: readonly Hop[];
}

export interface TraverseOptions {
  /** Stop after this many memory entries are expanded, including empty structural bridge memory entries. */
  readonly budget: number;
  /** Do not expand memory entries below this utility. */
  readonly minUtility: number;
  /** Only visit memory entries owned by these projects. */
  readonly projectIds: readonly string[];
  /** Only visit memory entries stored before this seq. */
  readonly beforeSeq?: number;
  /** Keep empty memory entries as traversal bridges without returning them as search matches. */
  readonly includeEmpty?: boolean;
}

export interface TraverseResult {
  readonly visits: readonly Visit[];
  /** False when the budget ran out while candidates above minUtility remained. */
  readonly complete: boolean;
}

export interface Provenance {
  /** From the memory entry itself back to the user statement that caused it. */
  readonly chain: readonly MemoryEntry[];
  /** Later statements that correct or retract any memory entry in the chain. */
  readonly challengedBy: readonly {
    readonly memoryEntry: MemoryEntry;
    readonly kind: "corrects" | "retracts";
    readonly target: string;
  }[];
}

interface Candidate {
  readonly memoryEntryId: string;
  readonly utility: number;
  readonly seedId: string;
  readonly path: readonly Hop[];
}

/** A traversal so far. `complete` is set once it ends. */
interface Walk {
  readonly frontier: ReadonlyArray<Candidate>;
  /** The best utility queued for each `memoryEntryId`. */
  readonly best: HashMap.HashMap<string, number>;
  readonly visited: HashSet.HashSet<string>;
  readonly visits: ReadonlyArray<Visit>;
  readonly complete: Option.Option<boolean>;
}

const isToolStructureLink = (kind: MemoryLinkKind) => kind === "calls" || kind === "returns";
const hasClimbedTool = (path: ReadonlyArray<Hop>) =>
  path.some((hop) => isToolStructureLink(hop.kind) && hop.direction === "in");

/** Whether a candidate at `utility` beats every one queued for that memory entry so far. */
const improves = (best: HashMap.HashMap<string, number>, memoryEntryId: string, utility: number) =>
  utility > Option.getOrElse(HashMap.get(best, memoryEntryId), () => 0);

/**
 * The candidates, in order, that improve on the best utility known for their memory entry (an earlier one
 * of them included), and the best utilities after them.
 */
const improving = (best: HashMap.HashMap<string, number>, candidates: ReadonlyArray<Candidate>) => {
  const [after, kept] = Arr.mapAccum(
    candidates,
    best,
    (best, candidate): readonly [HashMap.HashMap<string, number>, Option.Option<Candidate>] =>
      improves(best, candidate.memoryEntryId, candidate.utility)
        ? [HashMap.set(best, candidate.memoryEntryId, candidate.utility), Option.some(candidate)]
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
  readonly next: { readonly kind: MemoryLinkKind; readonly direction: Hop["direction"] };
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
  memoryEntryId: Schema.String,
  kind: MemoryLinkKind,
  direction: Schema.Literals(["out", "in"]),
  weight: Schema.Finite,
});

const VisitRow = Schema.Struct({
  memoryEntry: Schema.fromJsonString(MemoryEntry),
  neighbors: Schema.fromJsonString(Schema.Array(Neighbor)),
});

const ChangeKind = Schema.Literals(["corrects", "retracts"]);

const ProvenanceRow = Schema.Struct({
  chain: Schema.fromJsonString(Schema.Array(MemoryEntry)),
  challengedBy: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ memoryEntry: MemoryEntry, kind: ChangeKind, target: Schema.String }),
    ),
  ),
});

/** The memory links could not be read; the cause stays with the error. */
export class MemoryLinkReadFailed extends Schema.TaggedError<
  MemoryLinkReadFailed,
  { readonly brand: unique symbol }
>()("MemoryLinkReadFailed", {
  cause: Schema.Defect(),
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const selectVisit = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: VisitRow,
    execute: (id) => sql`
      SELECT ${sql.literal(memoryEntryJsonSql("memory_entry"))} AS "memoryEntry",
        (SELECT json_group_array(json_object('memoryEntryId', neighbor.memory_entry_id, 'kind', neighbor.kind,
            'direction', neighbor.direction, 'weight', neighbor.weight))
          FROM (
            SELECT memory_link.to_id AS memory_entry_id, memory_link.kind, 'out' AS direction, memory_link.weight
            FROM memory_links memory_link JOIN memory_entries target ON target.id = memory_link.to_id
            WHERE memory_link.from_id = memory_entry.id
              AND NOT (memory_link.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
            UNION ALL
            SELECT memory_link.from_id AS memory_entry_id, memory_link.kind, 'in' AS direction, memory_link.weight
            FROM memory_links memory_link JOIN memory_entries target ON target.id = memory_link.from_id
            WHERE memory_link.to_id = memory_entry.id
              AND NOT (memory_link.kind = 'next' AND target.kind IN ('tool_call', 'tool_result'))
          ) neighbor) AS neighbors
      FROM memory_entries memory_entry
      WHERE memory_entry.id = ${id}
        AND NOT EXISTS (SELECT 1 FROM suppressed_memory_entries suppressed
          WHERE suppressed.memory_entry_seq = memory_entry.seq)`,
  });
  // The chain stops where a memory entry has no cause, or where its cause is already in it. A read
  // superseded by a later one leaves link walks, but its own provenance still exists: only the
  // start may be suppressed.
  const selectProvenance = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ProvenanceRow,
    execute: (id) => sql`
      WITH RECURSIVE chain(step, id, kind, path) AS (
        SELECT 0, start.id, start.kind, json_array(start.id) FROM memory_entries start WHERE start.id = ${id}
UNION ALL
SELECT chain.step + 1, cause.id, cause.kind, json_insert(chain.path, '$[#]', cause.id)
FROM chain JOIN memory_entries cause ON cause.id = CASE chain.kind
  WHEN 'tool_result' THEN (SELECT memory_link.from_id FROM memory_links memory_link
    WHERE memory_link.to_id = chain.id AND memory_link.kind = 'returns' LIMIT 1)
  WHEN 'tool_call' THEN (SELECT memory_link.from_id FROM memory_links memory_link
    WHERE memory_link.to_id = chain.id AND memory_link.kind = 'calls' LIMIT 1)
  WHEN 'assistant' THEN (SELECT memory_link.to_id FROM memory_links memory_link
    WHERE memory_link.from_id = chain.id AND memory_link.kind = 'reply' LIMIT 1)
END
WHERE NOT EXISTS (SELECT 1 FROM suppressed_memory_entries suppressed
    WHERE suppressed.memory_entry_seq = cause.seq)
  AND NOT EXISTS (SELECT 1 FROM json_each(chain.path) visited
    WHERE visited.value = cause.id))
      SELECT
json_group_array(json(${sql.literal(memoryEntryJsonSql("memory_entry"))}) ORDER BY chain.step) AS chain,
        (SELECT json_group_array(json_object(
            'memoryEntry', json(${sql.literal(memoryEntryJsonSql("source_entry"))}),
'kind', memory_link.kind,
'target', memory_link.to_id) ORDER BY target.step, memory_link.kind, memory_link.rowid)
          FROM chain target
          JOIN memory_links memory_link ON memory_link.to_id = target.id AND memory_link.kind IN ('corrects', 'retracts')
          JOIN memory_entries source_entry ON source_entry.id = memory_link.from_id
          WHERE NOT EXISTS (SELECT 1 FROM suppressed_memory_entries suppressed
WHERE suppressed.memory_entry_seq = source_entry.seq)) AS "challengedBy"
      FROM chain JOIN memory_entries memory_entry ON memory_entry.id = chain.id
      HAVING count(*) > 0`,
  });
  const traverse = (seeds: Iterable<readonly [string, number]>, options: TraverseOptions) =>
    Effect.gen(function* () {
      const allowed = HashSet.fromIterable(options.projectIds);
      const seeded = improving(
        HashMap.empty(),
        Array.from(seeds, ([memoryEntryId, utility]) => ({
          memoryEntryId,
          utility,
          seedId: memoryEntryId,
          path: [],
        })),
      );
      const seedIds = HashSet.fromIterable(
        Iterable.map(seeded.added, (candidate) => candidate.memoryEntryId),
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
            HashSet.has(walk.visited, candidate.memoryEntryId) ||
            candidate.utility < options.minUtility
          )
            return rest;
          if (HashSet.size(walk.visited) >= options.budget)
            return { ...rest, complete: Option.some(false) };

          const found = yield* selectVisit(candidate.memoryEntryId);
          if (
            Option.isNone(found) ||
            !HashSet.has(allowed, found.value.memoryEntry.projectId) ||
            found.value.memoryEntry.seq >= (options.beforeSeq ?? Number.POSITIVE_INFINITY)
          )
            return rest;
          const { memoryEntry, neighbors } = found.value;
          const visited = HashSet.add(walk.visited, memoryEntry.id);
          const reached = improving(
            rest.best,
            neighbors.flatMap((next) => {
              const utility = candidate.utility * next.weight;
              return !HashSet.has(visited, next.memoryEntryId) &&
                utility >= options.minUtility &&
                allowsTraversalHop({ path: candidate.path, next })
                ? [
                    {
                      memoryEntryId: next.memoryEntryId,
                      utility,
                      seedId: candidate.seedId,
                      path: [
                        ...candidate.path,
                        {
                          memoryEntryId: next.memoryEntryId,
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
            HashSet.has(seedIds, memoryEntry.id) && candidate.path.length > 0;
          return {
            ...expanded,
            visited,
            visits:
              options.includeEmpty !== false || hasStatementText(memoryEntry.text)
                ? Arr.append(walk.visits, {
                    memoryEntry,
                    utility: candidate.utility,
                    seedId: preservesSeedIdentity ? memoryEntry.id : candidate.seedId,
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
    }).pipe(Effect.mapError((cause) => MemoryLinkReadFailed.make({ cause })));

  const trace = (id: string) =>
    selectProvenance(id).pipe(
      Effect.mapBoth({
        onSuccess: (found): Provenance | null => Option.getOrNull(found),
        onFailure: (cause) => MemoryLinkReadFailed.make({ cause }),
      }),
    );

  return { traverse, trace };
});

/** Walks the memory links: outward to explore around a match, backward to prove where it came from. */
export class MemoryLinkSearch extends Context.Service<
  MemoryLinkSearch,
  Effect.Success<typeof make>
>()("memory-agent/memory/link-search/MemoryLinkSearch") {
  static readonly layer = Layer.effect(MemoryLinkSearch, make);
}
