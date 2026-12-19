import { Array as EffectArray, Effect, HashSet, Match, Schema } from "effect";
import { inScope, isChangeAuthority, type MemoryScope, scopedChain } from "./changes.ts";
import { Graph, type Provenance } from "./graph.ts";
import { Interpretations, type Interpretation } from "./interpretations.ts";
import { Nodes, textWindow, type EvidencePage, type Node, type NodeStoreFailed } from "./nodes.ts";
import { MemorySearch } from "./search.ts";

const ReadStage = Schema.Literals([
  "scope",
  "source",
  "trace",
  "pending_changes",
  "change_reasons",
]);
type ReadStage = typeof ReadStage.Type;

const StorageRead = Schema.TaggedStruct("StorageRead", { stage: ReadStage });

export class EvidenceReadFailed extends Schema.TaggedError<
  EvidenceReadFailed,
  { readonly brand: unique symbol }
>()("EvidenceReadFailed", { reason: StorageRead }) {}

/** Recorded changes describe evidence, not independently verified present-day truth. */
type EvidenceAssessment =
  | { readonly kind: "untraced" }
  | { readonly kind: "recorded_change" }
  | { readonly kind: "context_changed" }
  | { readonly kind: "unresolved" }
  | { readonly kind: "no_recorded_change" };

interface Change {
  readonly source: Node;
  readonly targetId: string;
  readonly relation: "corrects" | "retracts";
  readonly status: "applied" | "unconfirmed";
}

interface PendingChange {
  readonly source: Node | null;
  readonly targetId: string;
  readonly relation: "corrects" | "retracts";
  readonly reason: string;
}

interface UnconfirmedChange extends Change {
  readonly status: "unconfirmed";
  readonly reason: string;
}

const relatedCharacters = 600;
const traceSnippetCharacters = 300;
const changeLimit = 8;
const provenanceLimit = 4;

/**
 * Owner storage reads become a typed failure carrying only the stage: the cause can hold private
 * paths or row contents. A failed read is never returned as an absence of corrections.
 */
const storageRead = <A, E>(stage: ReadStage, read: Effect.Effect<A, E>) =>
  Effect.mapError(read, () => EvidenceReadFailed.make({ reason: StorageRead.make({ stage }) }));

/** What this read may show: the projects recall allows, and the conversations the user linked. */
const visibleScope = Effect.fnUntraced(function* (
  projectId: string,
  crossProject: boolean,
  linkedSessions: ReadonlyArray<string>,
) {
  const search = yield* MemorySearch;
  return yield* storageRead(
    "scope",
    Effect.map(search.allowedProjects(projectId, crossProject), (projects): MemoryScope => ({
      projects: HashSet.fromIterable(projects),
      sessions: HashSet.fromIterable(linkedSessions),
    })),
  );
});

/** The visible chain of a node; an unknown or out-of-scope node fails with NoSuchElementError. */
const visibleTrace = Effect.fnUntraced(function* (id: string, allowed: MemoryScope) {
  const graph = yield* Graph;
  const trace = yield* storageRead("trace", graph.trace(id));
  const chain = yield* Effect.succeed(scopedChain(trace, allowed)).pipe(
    Effect.filterOrFail(EffectArray.isReadonlyArrayNonEmpty),
  );
  return { trace, chain };
});

/** Pending corrections/retractions of the chain, with their sources loaded. */
const pendingChanges = Effect.fnUntraced(function* (chain: readonly Node[]) {
  const [nodes, interpretations] = yield* Effect.all([Nodes, Interpretations], { concurrency: 1 });
  const targeting = yield* storageRead(
    "pending_changes",
    interpretations.targeting(
      chain.map((entry) => entry.id),
      "unconfirmed",
    ),
  );
  const changes = yield* storageRead(
    "pending_changes",
    Effect.forEach(
      targeting,
      (entry): Effect.Effect<PendingChange[], NodeStoreFailed> =>
        Match.value(entry.kind).pipe(
          Match.whenOr("about", "related", () => Effect.succeed([])),
          Match.whenOr("corrects", "retracts", (relation) =>
            Effect.map(nodes.get(entry.nodeId), (source) => [
              { source, targetId: entry.targetId, relation, reason: entry.reason },
            ]),
          ),
          Match.exhaustive,
        ),
      { concurrency: 1 },
    ),
  );
  return changes.flat();
});

/**
 * Applied and still-open changes to the visible chain whose source has authority over its target,
 * in trace order. A question later resolved into an applied relation is no longer unconfirmed.
 */
function collectChanges(
  chain: readonly Node[],
  trace: Provenance | null,
  pending: readonly PendingChange[],
) {
  const hasAuthority = (source: Node, targetId: string) => {
    const target = chain.find((entry) => entry.id === targetId);
    return target !== undefined && isChangeAuthority(source, target);
  };
  const applied: Change[] = (trace?.challengedBy ?? [])
    .filter((change) => hasAuthority(change.node, change.target))
    .map((change) => ({
      source: change.node,
      targetId: change.target,
      relation: change.kind,
      status: "applied",
    }));
  const resolved = (source: Node, entry: PendingChange) =>
    applied.some(
      (change) =>
        change.source.id === source.id &&
        change.targetId === entry.targetId &&
        change.relation === entry.relation,
    );
  const unconfirmed = pending.flatMap((entry): UnconfirmedChange[] =>
    entry.source === null ||
    !hasAuthority(entry.source, entry.targetId) ||
    resolved(entry.source, entry)
      ? []
      : [
          {
            source: entry.source,
            targetId: entry.targetId,
            relation: entry.relation,
            status: "unconfirmed",
            reason: entry.reason,
          },
        ],
  );
  return { applied, unconfirmed };
}

/** Exact excerpts retain UTF-16 source coordinates and a continuation, never a generated summary. */
function excerpt(node: Node) {
  const window = textWindow(node.text, 0, relatedCharacters);
  return {
    id: node.id,
    kind: node.kind,
    projectId: node.projectId,
    sessionId: node.sessionId,
    recordedAt: node.createdAt,
    detail: node.detail,
    text: window.text,
    span: { start: 0, end: window.text.length, unit: "utf16" as const },
    nextOffset: window.nextOffset,
    length: window.length,
  };
}

function assess(id: string, traced: boolean, changes: readonly Change[]): EvidenceAssessment {
  const applied = changes.filter((change) => change.status === "applied");
  return !traced
    ? { kind: "untraced" }
    : applied.some((change) => change.targetId === id)
      ? { kind: "recorded_change" }
      : applied.length > 0
        ? { kind: "context_changed" }
        : changes.length > 0
          ? { kind: "unresolved" }
          : { kind: "no_recorded_change" };
}

function assemble(
  node: Node,
  page: EvidencePage,
  trace: Provenance | null,
  chain: readonly Node[],
  found: readonly Change[],
) {
  // Keep direct applied changes ahead of contextual/pending ones; assess the complete set.
  const priority = (change: Change) =>
    (change.status === "applied" ? 2 : 0) + (change.targetId === node.id ? 1 : 0);
  const changes = [...found].toSorted(
    (a, b) => priority(b) - priority(a) || b.source.seq - a.source.seq,
  );
  const causes = chain.slice(1);
  return {
    ...page,
    projectId: node.projectId,
    sessionId: node.sessionId,
    createdAt: node.createdAt,
    detail: node.detail,
    evidenceContext: {
      assessment: assess(node.id, trace !== null, changes),
      hasUnconfirmedChanges: changes.some((change) => change.status === "unconfirmed"),
      provenanceScopeLimited: trace !== null && chain.length < trace.chain.length,
      sourceSpan: {
        start: page.offset,
        end: page.offset + page.text.length,
        unit: "utf16" as const,
      },
      provenance: causes.slice(0, provenanceLimit).map(excerpt),
      changes: changes.slice(0, changeLimit).map((change) => ({
        source: excerpt(change.source),
        targetId: change.targetId,
        relation: change.relation,
        status: change.status,
      })),
      omittedChanges: Math.max(0, changes.length - changeLimit),
      omittedProvenance: Math.max(0, causes.length - provenanceLimit),
    },
  };
}

function summary(node: Node) {
  return {
    id: node.id,
    kind: node.kind,
    projectId: node.projectId,
    createdAt: node.createdAt,
    snippet: node.text.slice(0, traceSnippetCharacters),
    detail: node.detail,
  };
}

function summarizeTrace(
  chain: readonly Node[],
  changes: ReturnType<typeof collectChanges>,
  reasons: readonly Interpretation[],
) {
  const reasonFor = (change: Change) =>
    reasons.find(
      (entry) =>
        entry.nodeId === change.source.id &&
        entry.targetId === change.targetId &&
        entry.kind === change.relation,
    )?.reason ?? null;
  return {
    chain: chain.map(summary),
    challengedBy: changes.applied.map((change) => ({
      ...summary(change.source),
      relation: change.relation,
      target: change.targetId,
      reason: reasonFor(change),
    })),
    unconfirmed: changes.unconfirmed.map((change) => ({
      ...summary(change.source),
      possibleRelation: change.relation,
      target: change.targetId,
      reason: change.reason,
    })),
  };
}

/**
 * Read-time evidence assembly over the owner's existing services. No new retrieval, model call,
 * interpretation or persisted fact. The same scope applies to the root, causes and changes.
 * A missing or out-of-scope source succeeds with null.
 */
export const readStructuredEvidence = Effect.fn("Memory.readStructuredEvidence")(
  function* (
    id: string,
    offset: number,
    projectId: string,
    crossProject: boolean,
    linkedSessions: ReadonlyArray<string> = [],
  ) {
    const nodes = yield* Nodes;
    const allowed = yield* visibleScope(projectId, crossProject, linkedSessions);
    const node = yield* storageRead("source", nodes.get(id)).pipe(
      Effect.flatMap(Effect.fromNullishOr),
      Effect.filterOrFail(inScope(allowed)),
    );
    const page = yield* nodes.page(node, offset);
    // A visible source whose provenance cannot be traced is still evidence, reported as untraced.
    const { trace, chain } = yield* visibleTrace(id, allowed).pipe(
      Effect.catchTag("NoSuchElementError", () =>
        Effect.succeed({ trace: null, chain: EffectArray.empty<Node>() }),
      ),
    );
    const changes = collectChanges(chain, trace, yield* pendingChanges(chain));
    return assemble(node, page, trace, chain, [...changes.applied, ...changes.unconfirmed]);
  },
  Effect.catchTag("NoSuchElementError", () => Effect.succeed(null)),
);

/**
 * Provenance and changes of a node under the same scope and authority rules as read_evidence.
 * A missing or out-of-scope node succeeds with null.
 */
export const traceStructuredEvidence = Effect.fn("Memory.traceStructuredEvidence")(
  function* (
    id: string,
    projectId: string,
    crossProject: boolean,
    linkedSessions: ReadonlyArray<string> = [],
  ) {
    const interpretations = yield* Interpretations;
    const allowed = yield* visibleScope(projectId, crossProject, linkedSessions);
    const { trace, chain } = yield* visibleTrace(id, allowed);
    const [pending, reasons] = yield* Effect.all(
      [
        pendingChanges(chain),
        storageRead(
          "change_reasons",
          interpretations.targeting(
            chain.map((entry) => entry.id),
            "applied",
          ),
        ),
      ],
      { concurrency: 1 },
    );
    return summarizeTrace(chain, collectChanges(chain, trace, pending), reasons);
  },
  Effect.catchTag("NoSuchElementError", () => Effect.succeed(null)),
);
