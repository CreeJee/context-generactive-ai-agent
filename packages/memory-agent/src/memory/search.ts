import * as Num from "effect/Number";
import * as Order from "effect/Order";
import {
  MutableHashMap,
  HashMap,
  HashSet,
  Iterable,
  Array as EffectArray,
  Function as EffectFunction,
  Option,
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Match,
  pipe,
  Result,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Embedder } from "./embedding/embedder.ts";
import { Reranker } from "./rerank/reranker.ts";
import { VectorIndex } from "./embedding/vector-index.ts";
import { changeAuthoritySql } from "./corrections.ts";
import { MemoryLinkSearch, type Hop, type Visit } from "./link-search.ts";
import { latestResolver, type LatestEvidence } from "./latest-statement.ts";
import { MemoryEntryKind, textWindow } from "./entries.ts";
import { ChunkSpan } from "./embedding/chunks.ts";
import { maxVectorK, type NativeReadInput, ReadStage } from "./native-search/read-protocol.ts";
import { NativeOwnerFailed } from "./native-search/worker-protocol.ts";
import { fuseRanks } from "./rank-fusion.ts";
import { optionalProperty } from "../optional-property.ts";

export interface FindInput {
  readonly query: string;
  /** The project the conversation belongs to. */
  readonly projectId: string;
  /** Also search projects that have not opted out of cross-project memory search. Default true. */
  readonly crossProject?: boolean;
  /** With `crossProject`, only these of the other projects, by id. Default: all of them. */
  readonly otherProjects?: readonly string[];
  readonly limit?: number;
  /**
   * Only memory entries stored before this seq are found or reached: what memory held when that memory entry was
   * stored, as interpreting a past statement needs. The matches' corrections are still today's.
   */
  readonly beforeSeq?: number;
  /**
   * Orders the top matches by the local reranker when it runs. Measured on find_memory questions
   * and on related-memory questions (recent user statements joined, as compaction's retrieval asks).
   * Interpretation keeps the fused order: its background searches would hold the worker that the
   * user's searches wait for.
   */
  readonly rerank?: boolean;
}

/** A project cross-project memory search reads, under the label the model names it by in find_memory. */
export interface MemorySearchProject {
  readonly id: string;
  readonly label: string;
}

export interface Match {
  readonly id: string;
  readonly kind: MemoryEntryKind;
  readonly projectId: string;
  readonly sessionId: string | null;
  /**
   * Set when a subagent's session holds the match: the conversation that started it. A Goal task's
   * agent and verifier are subagents of their Goal's conversation.
   */
  readonly parentSessionId: string | null;
  /**
   * The subagent's name, when it has one: `goal-task-<id>-g<n>` works on a Goal task and
   * `…-verify-<run>` verifies one.
   */
  readonly agent: string | null;
  /**
   * A progress memo entry (`note`): an agent's own note, not anything the user confirmed, with the
   * memory entries it cites and the later entry of its session that replaced it, if one did.
   */
  readonly memo?: {
    readonly label: "agent memo, not user-confirmed";
    readonly evidence: readonly string[];
    readonly replacedBy: string | null;
  };
  readonly createdAt: string;
  /** Matched chunk's start, or original text's start. Read evidence before relying on it. */
  readonly snippet: string;
  /** Exact original UTF-16 span. Pass start as read_evidence's offset. */
  readonly matchedSpan?: ChunkSpan & { readonly unit: "utf16" };
  readonly utility: number;
  /** vector/text: matched the query directly. link: reached by following memory links from a match. */
  readonly foundBy: "vector" | "text" | "link";
  readonly path: readonly Hop[];
  readonly projectName: string;
  readonly fromOtherProject: boolean;
  /** Later user statements that clearly correct or retract this one; the newest is current. */
  readonly supersededBy: readonly {
    readonly id: string;
    readonly relation: "corrects" | "retracts";
  }[];
  /** Later statements that may correct or retract this one but could not be tied to it for sure. */
  readonly unconfirmedChallenges: number;
  /** Where the recorded corrections/retractions of this statement end. */
  readonly latest: LatestEvidence;
}

/** A search's matches, without the counts of what it has not covered. */
export interface FoundMatches {
  readonly matches: readonly Match[];
  /** False when more matches exist beyond `limit` or link expansion stopped at its budget. */
  readonly complete: boolean;
  /**
   * Search paths that failed and were skipped, e.g. vector search without the model, text matching
   * that ran past its share of the time, or the other projects when reading them ran out of time.
   */
  readonly degraded: readonly ("vector" | "text" | "other-projects")[];
  /** Why the other projects were skipped, when `degraded` names them. */
  readonly otherProjectsSkipped?: SkippedRead;
}

/**
 * What a search has not covered yet, for the model to judge a miss by. Counting it walks every
 * embeddable memory entry, so only the searches that report it to the model count it, and they answer
 * without it when the count is slow (`coverageWait`).
 */
export interface SearchCoverage {
  /**
   * Statements not embedded yet; they are only reachable by text match or memory links, as tool calls
   * and results always are.
   */
  readonly unindexed: number;
  /**
   * Memory entry changes the text index has not taken in yet, over every project: text and morph matching
   * miss those memory entries until it does. After a rebuild of the index this counts every memory entry.
   */
  readonly textUnindexed: number;
  /**
   * Statements not interpreted yet (or whose interpretation failed): they have no topics and no
   * correction links, so a missing correction there proves nothing.
   */
  readonly uninterpreted: number;
}

export interface FindResult extends FoundMatches {
  /** Absent when the count failed or took longer than the search waits for it. */
  readonly coverage?: SearchCoverage;
}

export class NativeMemorySearchFailed extends Schema.TaggedError<
  NativeMemorySearchFailed,
  { readonly brand: unique symbol }
>()("NativeMemorySearchFailed", {
  reason: Schema.Literals(["budget-exceeded", "invalid-input", "read-failed", "index-failed"]),
  /** The stage the native read stopped in, when it got that far. */
  stage: Schema.optional(ReadStage),
  /** How long the native read ran before it stopped. */
  elapsedMs: Schema.optional(Schema.Finite),
}) {
  // The model and logs read the reason; without it a failed search looks like an empty one.
  override get message() {
    const where = this.stage === undefined ? "" : ` in the ${this.stage} stage`;
    const after = this.elapsedMs === undefined ? "" : ` after ${Math.round(this.elapsedMs)} ms`;
    return `Memory search stopped (${this.reason})${where}${after}.`;
  }
}

/** A read the search went on without: its failure's reason, and where and when it stopped. */
export interface SkippedRead {
  readonly reason: NativeMemorySearchFailed["reason"] | NativeOwnerFailed["reason"];
  readonly stage?: NativeMemorySearchFailed["stage"];
  readonly elapsedMs?: number;
}

const snippetLength = 300;
const defaultLimit = 12;
/**
 * How long a search waits for its coverage counts: the time its native read gets, as the
 * reranker's. Past it the count runs to its end in the worker and the search answers without it.
 * A count once took 2.9 s on a busy machine and, made inside the read, failed the whole search
 * (2026-11-23).
 */
const coverageWait = Duration.seconds(2);
/**
 * How long a search waits for its question's embedding, again the time its native read gets.
 * Past it the search reads without the vector channel and says so (`degraded: ["vector"]`); the
 * batch ends on its own in the embedding worker. A one-line question takes 0.05–0.5 s, but took
 * 13.6 s on a busy machine, and the read's own 2 s budget only started after it (2026-11-23).
 */
const queryEmbedWait = Duration.seconds(2);
/**
 * The seeds with the fused scores of `ranked` handed out again in its order: the reranker decides
 * the order among its candidates, and the fusion keeps the scale the link walk's utility floor
 * reads.
 */
function reorderSeeds(
  seeds: MutableHashMap.MutableHashMap<string, number>,
  ranked: readonly string[],
): MutableHashMap.MutableHashMap<string, number> {
  const scores = ranked
    .map((id) => Option.getOrElse(MutableHashMap.get(seeds, id), () => 0))
    .toSorted(Order.flip(Num.Order));
  const reordered = MutableHashMap.fromIterable(seeds);
  ranked.forEach((id, index) => MutableHashMap.set(reordered, id, scores[index]));
  return reordered;
}

/**
 * Ids the reranker may score from the top of each channel's list, and how many of them it does:
 * the ones the channels together rank best. Its time grows with every text it reads, and reading
 * the rest too ranked the first results little better. Taking the best of all fused ids instead of
 * the channels' tops ranked them worse.
 */
export const rerankDepth = 10;
export const rerankedCandidates = 20;

/** The lists' ids in turns: every list's first, then every list's second, and so on. */
const alternate = (lists: readonly (readonly string[])[]) =>
  Array.from({ length: Math.max(0, ...lists.map((list) => list.length)) }, (_, rank) =>
    lists.flatMap((list) => list.slice(rank, rank + 1)),
  ).flat();

/** The ids the reranker scores of the channels' `lists`, which `seeds` gives the fused score of. */
export const rerankCandidates = ({
  lists,
  seeds,
}: {
  readonly lists: ReadonlyArray<ReadonlyArray<string>>;
  readonly seeds: MutableHashMap.MutableHashMap<string, number>;
}): ReadonlyArray<string> =>
  pipe(
    lists,
    EffectArray.map(EffectArray.take(rerankDepth)),
    alternate,
    EffectArray.dedupe,
    EffectArray.sortWith(
      (id) => Option.getOrElse(MutableHashMap.get(seeds, id), () => 0),
      Order.flip(Num.Order),
    ),
    EffectArray.take(rerankedCandidates),
  );

/** How per-project rank lists join into one: alternating, own first, or appended per project. */
const mergeRanks = (
  lists: readonly (readonly string[])[],
  merge: SearchTuning["otherProjectMerge"],
) => (merge === "append" ? lists.flat() : alternate(lists));

const stripTermPunctuation = (term: string) =>
  term
    .replace(/^[,;:!?()[\]{}"'`]+|[,.;:!?()[\]{}"'`]+$/gu, "")
    .replace(/^\.(?![A-Za-z0-9_/-])/u, "");

const isExactTerm = (term: string) =>
  /[A-Za-z0-9][_\-./:@][A-Za-z0-9]/u.test(term) ||
  /^[._][A-Za-z0-9_-]{2,}$/u.test(term) ||
  /[a-z][A-Z]/u.test(term) ||
  (/[A-Za-z]/u.test(term) && /\d/u.test(term)) ||
  /^[A-Z]{5,}[가-힣]*$/u.test(term) ||
  /^\d{3,}$/u.test(term);

/**
 * Whether a query names something exactly: an error code, a path or file name, an identifier, a
 * version, a hash, a port. Multi-word natural-language questions that happen to mention one
 * symbol stay in semantic mode so the vector channel is not demoted.
 */
export function namesSomethingExactly(query: string) {
  const terms = EffectArray.filterMap(query.trim().split(/\s+/u), (raw) => {
    const term = stripTermPunctuation(raw);
    return term.length > 0 ? Result.succeed(term) : Result.failVoid;
  });
  const exactCount = EffectArray.countBy(terms, isExactTerm);
  return exactCount > 0 && terms.length - exactCount <= 3;
}

const isToolArtifactKind = (kind: MemoryEntryKind) =>
  kind === "tool_call" || kind === "tool_result" || kind === "file_observation";

const toolRerankPenalty = 1;

const effectiveRerankScore = ({
  kind,
  score,
  exact,
}: {
  readonly kind: MemoryEntryKind;
  readonly score: number;
  readonly exact: boolean;
}) => {
  if (!Number.isFinite(score)) return { positive: 0, effective: Number.NEGATIVE_INFINITY } as const;
  if (score <= 0) return { positive: 0, effective: score } as const;
  return {
    positive: 1,
    effective: !exact && isToolArtifactKind(kind) ? score - toolRerankPenalty : score,
  } as const;
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const termSpecificity = (term: string) =>
  isExactTerm(stripTermPunctuation(term)) ? 3 : term.length >= 3 ? 2 : 1;

/**
 * Finds the UTF-16 span to read or rerank inside a memory entry: the vector chunk span if available, or a
 * window around the most discriminating query term whose first match extends past the opening
 * snippet.
 */
export function locateMatchWindow({
  text,
  recordedSpan,
  terms,
}: {
  readonly text: string;
  readonly recordedSpan: ChunkSpan | undefined;
  readonly terms: ReadonlyArray<string>;
}): ChunkSpan | undefined {
  if (recordedSpan !== undefined) return recordedSpan;
  if (text.length <= snippetLength || terms.length === 0) return undefined;
  const bestMatch = terms.reduce<
    { readonly at: number; readonly specificity: number; readonly length: number } | undefined
  >((best, term) => {
    if (term.length === 0) return best;
    const match = new RegExp(escapeRegExp(term), "iu").exec(text);
    if (match === null) return best;
    const matched = match[0];
    const at = match.index;
    if (at + matched.length <= snippetLength) return best;
    const candidate = { at, specificity: termSpecificity(term), length: matched.length };
    if (best === undefined) return candidate;
    if (candidate.specificity !== best.specificity) {
      return candidate.specificity > best.specificity ? candidate : best;
    }
    if (candidate.length !== best.length) {
      return candidate.length > best.length ? candidate : best;
    }
    return candidate.at < best.at ? candidate : best;
  }, undefined);
  if (bestMatch === undefined) return undefined;
  const rawStart = Math.max(0, bestMatch.at - 80);
  const code = text.charCodeAt(rawStart);
  const start = rawStart > 0 && code >= 0xdc00 && code <= 0xdfff ? rawStart - 1 : rawStart;
  const page = textWindow(text, start, 1024);
  return page.text.length > 0
    ? { start: page.offset, end: page.offset + page.text.length }
    : undefined;
}

const Challenge = Schema.Struct({
  from_id: Schema.String,
  kind: Schema.Literals(["corrects", "retracts"]),
});
const MatchFacts = Schema.Struct({
  id: Schema.String,
  projectName: Schema.String,
  parentSessionId: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  supersededBy: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ id: Schema.String, relation: Schema.Literals(["corrects", "retracts"]) }),
    ),
  ),
  unconfirmedChallenges: Schema.Finite,
  memo: Schema.NullOr(
    Schema.fromJsonString(
      Schema.Struct({
        evidence: Schema.Array(Schema.String),
        replacedBy: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
const ChainSource = Schema.Struct({
  id: Schema.String,
  seq: Schema.Finite,
  text: Schema.String,
  created_at: Schema.String,
});

/**
 * How many text terms of each kind one search sends. A related-memory question joins recent statements (up to
 * 6000 characters) into hundreds of terms, and each one widened the text query, so long questions
 * ran out of the 2 s budget. Real find_memory questions have
 * at most 8 of each. Morph terms are not capped: the lexical index splits the question itself and
 * scores them in one pass.
 */
const maxSearchTerms = { trigram: 24, short: 8 } as const;

/** Looks like a name: code, a path, a version, an issue number, or a Latin-script acronym. */
const nameLike = /[0-9_./#@:-]|[a-z][A-Z]|^[A-Z]{2,}$/u;

/**
 * The terms worth searching first: names before words, then longer before shorter (rarer, so
 * they discriminate more), then in question order.
 */
const keepTerms: {
  (max: number): (terms: readonly string[]) => string[];
} & typeof keepTermsBody = EffectFunction.dual(2, keepTermsBody);
function keepTermsBody(terms: readonly string[], max: number): string[] {
  return terms.length <= max
    ? [...terms]
    : terms
        .map((term, index) => ({ term, index, name: nameLike.test(term) }))
        .toSorted(
          (a, b) =>
            Number(b.name) - Number(a.name) || b.term.length - a.term.length || a.index - b.index,
        )
        .slice(0, max)
        .toSorted((a, b) => a.index - b.index)
        .map(({ term }) => term);
}

/**
 * Splits a question into text search terms: 3+ characters are searched as trigram phrases, two
 * characters by the grams that start or end with them.
 */
export function searchTerms(query: string) {
  const terms = EffectArray.dedupe(
    query.split(/[\s,.;:!?()[\]{}"'`]+/u).filter((term) => term.length >= 2),
  );
  return {
    trigram: keepTerms(
      terms.filter((term) => term.length >= 3),
      maxSearchTerms.trigram,
    ),
    short: keepTerms(
      terms.filter((term) => term.length === 2),
      maxSearchTerms.short,
    ),
  };
}

/** What the memory search evaluation varies; the engine searches with {@link searchTuning}. */
export interface SearchTuning {
  /** Rank by trigram and short substring matches too. */
  readonly text: boolean;
  /** Rank by the question's morph terms too. */
  readonly morph: boolean;
  /**
   * Whether a query that names something exactly ({@link namesSomethingExactly}) puts the text
   * ranking first, so it wins ties, weighted by `exactTextWeight` against 1 for the others.
   */
  readonly exactFirst: boolean;
  readonly exactTextWeight: number;
  /**
   * Drop vector hits scoring more than this below the best vector hit (cosine gap). The vector
   * list is always full, related or not; a cut trims the tail the other channels must outvote.
   * 0 keeps every hit.
   */
  readonly vectorCut: number;
  /** RRF weights of the channels in the ordinary (not exact-first) fusion. */
  readonly vectorWeight: number;
  readonly textWeight: number;
  readonly morphWeight: number;
  /** How the other projects' text and morph ranks join the own project's: alternating, own first. */
  readonly otherProjectMerge: "alternate" | "append";
  /**
   * How long a search waits for its question's embedding before reading without the vector
   * channel (`degraded: ["vector"]`). Defaults to 2 s for a warm server; one-shot CLI reads
   * give a cold CPU model load time to finish.
   */
  readonly queryEmbedWait?: Duration.Duration;
}

/**
 * The engine's tuning, measured against the real-use relevance set and eval:memory-search:
 * a heavier vector channel revived
 * related memory entries the other channels pushed out of the top ranks; the appended merge of the
 * other projects' ranks passed alone but lost MRR when combined with the heavier vector
 * channel, so it stays alternating.
 */
export const searchTuning: SearchTuning = {
  text: true,
  morph: true,
  exactFirst: true,
  exactTextWeight: 2,
  vectorCut: 0,
  vectorWeight: 2,
  textWeight: 1,
  morphWeight: 1,
  otherProjectMerge: "alternate",
  queryEmbedWait,
};

const make = (tuning: SearchTuning) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const embedder = yield* Embedder;
    const reranker = yield* Reranker;
    const vectors = yield* VectorIndex;
    const link = yield* MemoryLinkSearch;
    const scope = yield* Effect.scope;
    /**
     * `work`'s result if it comes within `wait`, else none. ONNX inference cannot be interrupted
     * in place, so `work` runs in the service's scope: neither the timeout nor an interrupted
     * caller waits for it. It is interrupted in the background and ends on its own.
     */
    const withinWait = <A, E>(work: Effect.Effect<A, E>, wait: Duration.Duration) =>
      Effect.flatMap(Effect.forkIn(work, scope), (fiber) => {
        const leave = Effect.forkIn(Fiber.interrupt(fiber), scope);
        return Fiber.join(fiber).pipe(
          Effect.timeoutOption(wait),
          Effect.tap((done) => Effect.when(leave, Effect.succeed(Option.isNone(done)))),
          Effect.onInterrupt(() => leave),
        );
      });
    const authority = sql.literal(changeAuthoritySql("n", "t"));
    const supersededBy = SqlSchema.findAll({
      Request: Schema.String,
      Result: Challenge,
      execute: (id) => sql`
        SELECT e.from_id, e.kind FROM memory_links e
        JOIN memory_entries n ON n.id = e.from_id JOIN memory_entries t ON t.id = e.to_id
        WHERE e.to_id = ${id} AND e.kind IN ('corrects', 'retracts') AND ${authority}
        ORDER BY n.seq`,
    });
    // A question later resolved into an applied relation is no longer unconfirmed.
    const unconfirmedOf = SqlSchema.findOne({
      Request: Schema.String,
      Result: Schema.Struct({ count: Schema.Finite }),
      execute: (id) => sql`
        SELECT count(*) AS count FROM interpretations i
        JOIN memory_entries n ON n.id = i.memory_entry_id JOIN memory_entries t ON t.id = i.target_id
        WHERE i.target_id = ${id} AND i.status = 'unconfirmed'
          AND i.kind IN ('corrects', 'retracts') AND ${authority}
          AND NOT EXISTS (SELECT 1 FROM memory_links e
            WHERE e.from_id = i.memory_entry_id AND e.to_id = i.target_id AND e.kind = i.kind)`,
    });
    const sourceRow = SqlSchema.findOne({
      Request: Schema.String,
      Result: ChainSource,
      execute: (id) => sql`SELECT id, seq, text, created_at FROM memory_entries WHERE id = ${id}`,
    });
    // A failed read stops the search instead of hiding later changes.
    const storageRead = <A, E>(read: Effect.Effect<A, E>) =>
      Effect.mapError(read, () => NativeMemorySearchFailed.make({ reason: "read-failed" }));
    const appliedChanges = (id: string) => storageRead(supersededBy(id));
    const unconfirmedCount = (id: string) =>
      storageRead(Effect.map(unconfirmedOf(id), (row) => row.count));
    const latest = latestResolver({
      appliedChanges: (id) =>
        Effect.map(appliedChanges(id), (rows) =>
          rows.map((change) => ({ sourceId: change.from_id, relation: change.kind })),
        ),
      hasUnconfirmed: (id) => Effect.map(unconfirmedCount(id), (count) => count > 0),
      source: (id) =>
        storageRead(sourceRow(id)).pipe(
          Effect.map((row) => ({
            id: row.id,
            seq: row.seq,
            text: row.text,
            createdAt: row.created_at,
          })),
        ),
    });

    const matchAuthority = sql.literal(changeAuthoritySql("source", "memory_entry"));
    /**
     * What a match shows besides its memory entry, for every match in one read: its project's name, the
     * conversation a subagent's session runs under, its applied and unconfirmed changes, and for a
     * memo entry what it cites and the later entry that replaced it.
     */
    const matchFacts = SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: MatchFacts,
      execute: (ids) => sql`
        SELECT memory_entry.id AS "id",
          coalesce(project.name, memory_entry.project_id) AS "projectName",
          session.parent_session_id AS "parentSessionId",
          subagent.name AS "agent",
          (SELECT json_group_array(
              json_object('id', memory_link.from_id, 'relation', memory_link.kind) ORDER BY source.seq)
            FROM memory_links memory_link JOIN memory_entries source ON source.id = memory_link.from_id
            WHERE memory_link.to_id = memory_entry.id AND memory_link.kind IN ('corrects', 'retracts')
              AND ${matchAuthority}) AS "supersededBy",
          (SELECT count(*) FROM interpretations interpretation
            JOIN memory_entries source ON source.id = interpretation.memory_entry_id
            WHERE interpretation.target_id = memory_entry.id AND interpretation.status = 'unconfirmed'
AND interpretation.kind IN ('corrects', 'retracts') AND ${matchAuthority}
AND NOT EXISTS (SELECT 1 FROM memory_links applied
  WHERE applied.from_id = interpretation.memory_entry_id
    AND applied.to_id = interpretation.target_id
    AND applied.kind = interpretation.kind)) AS "unconfirmedChallenges",
          CASE WHEN memory_entry.kind = 'note' THEN json_object(
            'evidence', json((SELECT json_group_array(cite.to_id ORDER BY cite.created_at, cite.rowid)
FROM memory_links cite WHERE cite.from_id = memory_entry.id AND cite.kind = 'cites')),
            'replacedBy', (SELECT later.id FROM memory_links replacement
JOIN memory_entries later ON later.id = replacement.from_id
WHERE replacement.to_id = memory_entry.id AND replacement.kind = 'supersedes'
  AND later.session_id = memory_entry.session_id AND later.seq > memory_entry.seq
ORDER BY later.seq DESC LIMIT 1)) END AS "memo"
        FROM memory_entries memory_entry
        LEFT JOIN projects project ON project.id = memory_entry.project_id
        LEFT JOIN sessions session ON session.id = memory_entry.session_id
        LEFT JOIN subagents subagent
          ON session.parent_session_id IS NOT NULL AND session.id = 'subagent-' || subagent.id
        WHERE memory_entry.id IN ${sql.in(ids)}`,
    });
    /**
     * The projects cross-project memory search reads besides `projectId`, the one with the newest conversation
     * first, each under a label the model can name it by: its name, or its name and folder when
     * another of them has the same name.
     */
    const otherProjectRows = SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ id: Schema.String, label: Schema.String }),
      execute: (projectId) =>
        sql`SELECT project.id AS "id",
            CASE WHEN count(*) OVER (PARTITION BY project.name) > 1
              THEN project.name || ' (' || project.root || ')' ELSE project.name END AS "label"
          FROM projects project
          WHERE project.cross_project_memory_search_excluded = 0 AND project.id != ${projectId}
          ORDER BY (SELECT max(session.created_at) FROM sessions session
              WHERE session.project_id = project.id) DESC NULLS LAST,
            (SELECT max(session.rowid) FROM sessions session
              WHERE session.project_id = project.id) DESC NULLS LAST,
            project.created_at DESC, project.rowid DESC`,
    });
    const otherProjects = (projectId: string) => storageRead(otherProjectRows(projectId));
    const ChunkSpans = Schema.Array(
      Schema.Struct({ vector_id: Schema.Finite, ...ChunkSpan.fields }),
    );
    /** Spans of the matched chunk ids, in one read; one-vector memory entries have none. */
    const chunkSpans = (vectorIds: readonly number[]) =>
      vectorIds.length === 0
        ? Effect.succeed([])
        : sql`SELECT vector_id, start_offset AS start, end_offset AS end FROM memory_entry_vector_chunks
            WHERE embedder = ${embedder.identity} AND vector_id IN ${sql.in(vectorIds)}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ChunkSpans)),
          );
    const MemoryEntryText = Schema.Struct({
      id: Schema.String,
      kind: MemoryEntryKind,
      text: Schema.String,
    });
    const memoryEntryTexts = SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: MemoryEntryText,
      execute: (ids) => sql`SELECT id, kind, text FROM memory_entries WHERE id IN ${sql.in(ids)}`,
    });
    /**
     * The seeds reordered by the reranker over the best of each channel's first ids; the fused order
     * when the reranker does not answer.
     */
    const rerankSeeds = Effect.fn("MemorySearch.rerank")(function* (input: {
      readonly query: string;
      readonly exact: boolean;
      readonly seeds: MutableHashMap.MutableHashMap<string, number>;
      readonly lists: readonly (readonly string[])[];
      readonly spans: MutableHashMap.MutableHashMap<string, ChunkSpan>;
      readonly terms: readonly string[];
    }) {
      const candidates = rerankCandidates(input);
      if (candidates.length === 0) return input.seeds;
      const byId = HashMap.fromIterable(
        Iterable.map(
          yield* storageRead(memoryEntryTexts(candidates)),
          (row) => [row.id, row] as const,
        ),
      );
      const present = candidates.flatMap((id) =>
        byId.pipe(
          HashMap.get(id),
          Option.map((row) => {
            const cachedSpan = MutableHashMap.get(input.spans, id);
            const span = locateMatchWindow({
              text: row.text,
              recordedSpan: Option.getOrUndefined(cachedSpan),
              terms: input.terms,
            });
            if (Option.isNone(cachedSpan) && span !== undefined) {
              MutableHashMap.set(input.spans, id, span);
            }
            const passage = span === undefined ? row.text : row.text.slice(span.start, span.end);
            return { id, kind: row.kind, passage };
          }),
          Option.toArray,
        ),
      );
      const scores = yield* reranker.score(
        input.query,
        present.map((candidate) => candidate.passage),
      );
      yield* Effect.annotateCurrentSpan({
        candidates: present.length,
        reranked: Option.isSome(scores),
      });
      return Option.match(scores, {
        onNone: () => input.seeds,
        onSome: (scores) =>
          reorderSeeds(
            input.seeds,
            present
              .map(({ id, kind }, index) => {
                const score = scores[index] ?? Number.NEGATIVE_INFINITY;
                return {
                  id,
                  kind,
                  ...effectiveRerankScore({ kind, score, exact: input.exact }),
                };
              })
              .toSorted((left, right) => {
                if (right.positive !== left.positive) return right.positive - left.positive;
                if (right.effective !== left.effective) {
                  return right.effective > left.effective ? 1 : -1;
                }
                return (
                  Number(isToolArtifactKind(left.kind)) - Number(isToolArtifactKind(right.kind))
                );
              })
              .map(({ id }) => id),
          ),
      });
    });

    /**
     * The projects a search reads: `projectId` first, then, with `crossProject`, the others cross
     * memory search allows, or only those of them in `only`.
     */
    const allowedProjects = (projectId: string, crossProject: boolean, only?: readonly string[]) =>
      crossProject
        ? Effect.map(otherProjects(projectId), (others) => [
            projectId,
            ...others
              .filter((other) => only === undefined || only.includes(other.id))
              .map((other) => other.id),
          ])
        : Effect.succeed([projectId]);

    /** One native read of seeds over some of the allowed projects. */
    const readSeeds = Effect.fn("MemorySearch.readSeeds")(function* (input: NativeReadInput) {
      const { result } = yield* vectors.backend.read(input);
      // Where the read's time went, kept on a failed read too: the stage it stopped in is timed
      // up to the failure.
      // A failed read's result and the stage it stopped in, as one flag such as
      // `failure.budget-exceeded.morph`: span attributes keep only numbers and flags. First, so a
      // capped attribute list keeps it.
      const failure =
        result.kind === "success"
          ? {}
          : { [`failure.${result.kind}.${result.failedStage ?? "before-read"}`]: true };
      yield* Effect.annotateCurrentSpan({
        ...failure,
        kind: result.kind,
        allowedProjects: input.allowedProjects.length,
        shortTerms: input.shortTerms.length,
        candidateCount: result.candidateCount,
        sqliteExecutions: result.sqliteExecutions,
        candidateMs: result.candidateMs,
        vectorMs: result.vectorMs,
        mappingMs: result.mappingMs,
        textMs: result.textMs,
        morphMs: result.morphMs,
        // Inside the text stage: the trigram query, then the short terms that finished. A text
        // failure spent the rest of textMs on the short term it stopped in.
        ...optionalProperty("trigramMs", result.trigramMs ?? undefined),
        shortTermMs: result.shortTermMs,
        shortTermMaxMs: result.shortTermMaxMs,
        shortTermsDone: result.shortTermsDone,
        // Waiting before the worker claimed the read; it already counts against the budget.
        queueMs: result.queueMs,
        textUnavailable: result.textUnavailable,
      });
      return yield* Match.value(result.kind).pipe(
        Match.when("cancelled", () => Effect.interrupt),
        Match.when("success", () =>
          chunkSpans(result.vectorSeqs.map(Number)).pipe(
            Effect.mapBoth({
              onFailure: () => NativeMemorySearchFailed.make({ reason: "read-failed" }),
              onSuccess: (rows) => {
                const spanOf = HashMap.fromIterable(
                  Iterable.map(
                    rows,
                    ({ vector_id, start, end }) => [vector_id, { start, end }] as const,
                  ),
                );
                const spans = result.vectorSeqs.reduce((spans, seq, index) => {
                  const id = result.vectorIds[index];
                  const span = HashMap.get(spanOf, Number(seq));
                  if (Option.isSome(span) && !MutableHashMap.has(spans, id))
                    MutableHashMap.set(spans, id, span.value);
                  return spans;
                }, MutableHashMap.empty<string, ChunkSpan>());
                return {
                  vector: result.vectorIds.map((id, index) => ({
                    id,
                    score: result.vectorScores[index],
                  })),
                  text: result.textIds,
                  morph: result.morphIds,
                  vectorUnavailable: result.vectorUnavailable,
                  textUnavailable: result.textUnavailable,
                  spans,
                };
              },
            }),
          ),
        ),
        Match.orElse((reason) =>
          Effect.fail(
            NativeMemorySearchFailed.make({
              reason,
              ...optionalProperty("stage", result.failedStage ?? undefined),
              elapsedMs:
                result.candidateMs +
                result.vectorMs +
                result.mappingMs +
                result.textMs +
                result.morphMs,
            }),
          ),
        ),
      );
    });

    /**
     * What the search has not covered in `projects`, or none when the count failed or did not come
     * within {@link coverageWait}: the counts are hints, so they never hold up or fail the search.
     */
    const countCoverage = (projects: readonly string[]) =>
      vectors.backend.coverage({ embedder: embedder.identity, allowedProjects: projects }).pipe(
        Effect.timeoutOption(coverageWait),
        Effect.withSpan("MemorySearch.countCoverage"),
        Effect.option,
        Effect.map((counted) =>
          Option.map(Option.flatten(counted), (coverage): SearchCoverage => ({
            unindexed: coverage.unindexed,
            textUnindexed: coverage.lexicalPending,
            uninterpreted: coverage.uninterpreted,
          })),
        ),
      );

    const collectSeeds = Effect.fn("MemorySearch.collectSeeds")(function* (
      input: FindInput,
      allowed: readonly string[],
      limit: number,
    ) {
      // Model/network stays in the host, before the native read.
      const embedded = yield* withinWait(
        embedder.embed([input.query], "query"),
        tuning.queryEmbedWait ?? queryEmbedWait,
      ).pipe(
        Effect.option,
        Effect.map((found) =>
          Option.flatMap(Option.flatten(found), (values) => Option.fromNullishOr(values[0])),
        ),
      );
      const query = Option.getOrUndefined(embedded);
      const grouped = searchTerms(input.query);
      const readOver = (projects: readonly string[]) =>
        readSeeds({
          allowedProjects: projects,
          embedder: embedder.identity,
          // Each read transfers its vector's buffer to the worker, so each gets its own copy.
          query: limit > 0 && query !== undefined ? new Float32Array(query) : undefined,
          trigramTerms: grouped.trigram,
          shortTerms: grouped.short,
          // The lexical index splits the question into morph terms itself.
          morphQuery: input.query,
          ...optionalProperty("beforeSeq", input.beforeSeq),
          vectorK: Math.min(limit * 4, maxVectorK),
          textK: limit * 2,
          morphK: limit * 2,
          textEnabled: tuning.text && limit > 0,
          morphEnabled: tuning.morph && limit > 0 && input.query.trim().length > 0,
          remainingMs: 2000,
          inputBudgetBytes: 1048576,
          outputBudgetBytes: 1048576,
        });
      // The conversation's own project is read on its own budget, beside the other projects' read
      // on another reader worker. The other projects hold most of the memory; a failed read of
      // them leaves the project's matches standing and says why, so the model can judge whether
      // to search again. The own read's failure fails the search.
      const [own, ...others] = allowed;
      const skip = (skipped: SkippedRead) => Effect.succeed(Result.fail(skipped));
      const readOthers =
        others.length === 0
          ? Effect.succeed(Result.succeed(Option.none()))
          : readOver(others).pipe(
              Effect.map((seeds) => Result.succeed(Option.some(seeds))),
              Effect.catchTags({
                NativeMemorySearchFailed: ({ reason, stage, elapsedMs }) =>
                  skip({
                    reason,
                    ...optionalProperty("stage", stage),
                    ...optionalProperty("elapsedMs", elapsedMs),
                  }),
                VectorIndexError: ({ cause }) =>
                  skip({
                    reason: Schema.is(NativeOwnerFailed)(cause) ? cause.reason : "index-failed",
                  }),
              }),
            );
      const [ownSeeds, otherSeeds] = yield* Effect.all([readOver([own]), readOthers], {
        concurrency: "unbounded",
      });
      const scopes = [
        ownSeeds,
        ...otherSeeds.pipe(Result.getSuccess, Option.flatten, Option.toArray),
      ];
      const degraded: FindResult["degraded"] = [
        ...(Option.isNone(embedded) || scopes.some((scope) => scope.vectorUnavailable)
          ? ["vector" as const]
          : []),
        ...(scopes.some((scope) => scope.textUnavailable) ? ["text" as const] : []),
        ...(Result.isFailure(otherSeeds) ? ["other-projects" as const] : []),
      ];
      // The projects' matches are disjoint. Cosine scores compare across reads, so vectors merge
      // by score; text and morph lists carry only ranks, so their ranks alternate, own first
      // (S8: append passed alone but lost MRR combined with the heavier vector channel).
      const vectorHits = scopes
        .flatMap((scope) => scope.vector)
        .toSorted((left, right) => right.score - left.score);
      const bestVector = vectorHits[0]?.score ?? 0;
      return {
        byVector: vectorHits
          .filter((hit) => tuning.vectorCut <= 0 || hit.score >= bestVector - tuning.vectorCut)
          .map((hit) => hit.id),
        byText: mergeRanks(
          scopes.map((scope) => scope.text),
          tuning.otherProjectMerge,
        ),
        byMorph: mergeRanks(
          scopes.map((scope) => scope.morph),
          tuning.otherProjectMerge,
        ),
        spans: MutableHashMap.fromIterable(scopes.flatMap((scope) => [...scope.spans])),
        terms: EffectArray.dedupe([...grouped.trigram, ...grouped.short]),
        otherProjectsSkipped: Option.getOrUndefined(Result.getFailure(otherSeeds)),
        degraded,
      };
    });

    /** One search; `counted` says whether it also counts what it has not covered. */
    const search = (input: FindInput, counted: boolean) =>
      Effect.gen(function* () {
        const limit = input.limit ?? defaultLimit;
        const allowed = yield* allowedProjects(
          input.projectId,
          input.crossProject ?? true,
          input.otherProjects,
        );
        const { byVector, byText, byMorph, spans, terms, otherProjectsSkipped, degraded } =
          yield* collectSeeds(input, allowed, limit);
        // The count runs in the worker while the host ranks and walks the matches.
        const counting = yield* Effect.forkChild(
          counted ? countCoverage(allowed) : Effect.succeedNone,
        );
        // The vector list is always full, related or not. For a query that names something
        // exactly it would outvote the text match, so the text ranking goes first and counts more.
        const morph = byMorph.length > 0 ? [byMorph] : [];
        const exact = tuning.text && tuning.exactFirst && namesSomethingExactly(input.query);
        const fused = exact
          ? fuseRanks({
              lists: [byText, ...morph, byVector],
              weights: [tuning.exactTextWeight, ...morph.map(() => 1), 1],
            })
          : fuseRanks({
              lists: [byVector, byText, ...morph],
              weights: [
                tuning.vectorWeight,
                tuning.textWeight,
                ...morph.map(() => tuning.morphWeight),
              ],
            });
        const seeds =
          input.rerank === true
            ? yield* rerankSeeds({
                query: input.query,
                exact,
                seeds: fused,
                lists: [byVector, byMorph, byText],
                spans,
                terms,
              })
            : fused;
        const vectorIds = HashSet.fromIterable(byVector);

        const walk = yield* link.traverse(seeds, {
          budget: limit * 4,
          minUtility: 0.2,
          projectIds: allowed,
          includeEmpty: false,
          ...optionalProperty("beforeSeq", input.beforeSeq),
        });
        const maxLinkedToolsPerSeed = 2;
        const linkedToolRankFactor = 0.85;
        const isLinkedToolVisit = (visit: Visit) =>
          visit.path.length > 0 && isToolArtifactKind(visit.memoryEntry.kind);
        const [, rankedVisits] = EffectArray.mapAccum(
          walk.visits,
          HashMap.empty<string, number>(),
          (toolCounts, visit) => {
            if (!isLinkedToolVisit(visit)) {
              return [toolCounts, { visit, overflow: false, rankScore: visit.utility }] as const;
            }
            const count = Option.getOrElse(HashMap.get(toolCounts, visit.seedId), () => 0);
            return [
              HashMap.set(toolCounts, visit.seedId, count + 1),
              {
                visit,
                overflow: count >= maxLinkedToolsPerSeed,
                rankScore: visit.utility * linkedToolRankFactor,
              },
            ] as const;
          },
        );
        const orderedVisits = rankedVisits
          .toSorted(
            (left, right) =>
              Number(left.overflow) - Number(right.overflow) || right.rankScore - left.rankScore,
          )
          .map(({ visit }) => visit);
        const shownVisits = orderedVisits.slice(0, limit);
        const factsById = HashMap.fromIterable(
          Iterable.map(
            yield* storageRead(
              EffectArray.isReadonlyArrayNonEmpty(shownVisits)
                ? matchFacts(shownVisits.map((visit) => visit.memoryEntry.id))
                : Effect.succeed([]),
            ),
            (facts) => [facts.id, facts] as const,
          ),
        );
        const matches = yield* Effect.forEach(
          shownVisits,
          (visit) =>
            Effect.gen(function* () {
              const facts = yield* Effect.fromOption(
                HashMap.get(factsById, visit.memoryEntry.id),
                () => NativeMemorySearchFailed.make({ reason: "read-failed" }),
              );
              const latestEvidence: LatestEvidence = EffectArray.isReadonlyArrayNonEmpty(
                facts.supersededBy,
              )
                ? yield* latest(visit.memoryEntry.id)
                : { kind: "unchanged" };
              const matched = locateMatchWindow({
                text: visit.memoryEntry.text,
                recordedSpan: Option.getOrUndefined(
                  MutableHashMap.get(spans, visit.memoryEntry.id),
                ),
                terms,
              });
              const start = matched?.start ?? 0;
              const match: Match = {
                id: visit.memoryEntry.id,
                kind: visit.memoryEntry.kind,
                projectId: visit.memoryEntry.projectId,
                sessionId: visit.memoryEntry.sessionId,
                parentSessionId: facts.parentSessionId,
                agent: facts.agent,
                ...optionalProperty(
                  "memo",
                  facts.memo === null
                    ? undefined
                    : { label: "agent memo, not user-confirmed" as const, ...facts.memo },
                ),
                createdAt: visit.memoryEntry.createdAt,
                snippet: textWindow(visit.memoryEntry.text, start, snippetLength).text,
                ...optionalProperty(
                  "matchedSpan",
                  matched === undefined ? undefined : { ...matched, unit: "utf16" as const },
                ),
                utility: Num.round(visit.utility, 3),
                foundBy:
                  visit.path.length > 0
                    ? "link"
                    : HashSet.has(vectorIds, visit.memoryEntry.id)
                      ? "vector"
                      : "text",
                path: visit.path,
                projectName: facts.projectName,
                fromOtherProject: visit.memoryEntry.projectId !== input.projectId,
                supersededBy: facts.supersededBy,
                unconfirmedChallenges: facts.unconfirmedChallenges,
                latest: latestEvidence,
              };
              return match;
            }),
          { concurrency: 1 },
        );
        return {
          found: {
            matches,
            complete: walk.complete && walk.visits.length <= limit,
            degraded,
            ...optionalProperty("otherProjectsSkipped", otherProjectsSkipped),
          } satisfies FoundMatches,
          coverage: yield* Fiber.join(counting),
        };
      });

    /** Finds prior messages, with the counts of what the search has not covered for the model. */
    const find = (input: FindInput) =>
      Effect.map(search(input, true), ({ found, coverage }): FindResult => ({
        ...found,
        ...optionalProperty("coverage", Option.getOrUndefined(coverage)),
      }));

    /**
     * The matches alone, for a caller that shows the model no coverage, such as a run's own
     * retrieval: counting it walked every embeddable memory entry on each search.
     */
    const findMatches = (input: FindInput) =>
      Effect.map(search(input, false), ({ found }) => found);

    return { find, findMatches, allowedProjects, otherProjects, latest };
  });

/** Finds prior messages: vector and text matches seed a link walk over the memory. */
export class MemorySearch extends Context.Service<
  MemorySearch,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/memory/search/MemorySearch") {
  static readonly layer = Layer.effect(MemorySearch, make(searchTuning));
  /** The search with some settings changed, for the memory search evaluation. */
  static readonly tuned = (tuning: Partial<SearchTuning>) =>
    Layer.effect(MemorySearch, make({ ...searchTuning, ...tuning }));
}
