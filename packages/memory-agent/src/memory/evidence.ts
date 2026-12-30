import { Array as EffectArray, Effect, HashSet, Schema } from "effect";
import { inScope, isChangeAuthority, type MemoryScope, scopedChain } from "./corrections.ts";
import { MemoryLinkSearch, type Provenance } from "./link-search.ts";
import { Interpretations, type Interpretation, type PendingChange } from "./interpretations.ts";
import { MemoryEntries, textWindow, type EvidencePage, type MemoryEntry } from "./entries.ts";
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
  readonly source: MemoryEntry;
  readonly targetId: string;
  readonly relation: "corrects" | "retracts";
  readonly status: "applied" | "unconfirmed";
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

/** What this read may show: the projects the memory search allows, and the conversations the user linked. */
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

/** The visible chain of a memory entry; an unknown or out-of-scope memory entry fails with NoSuchElementError. */
const visibleTrace = Effect.fnUntraced(function* (id: string, allowed: MemoryScope) {
  const linkSearch = yield* MemoryLinkSearch;
  const trace = yield* storageRead("trace", linkSearch.trace(id));
  const chain = yield* Effect.succeed(scopedChain(trace, allowed)).pipe(
    Effect.filterOrFail(EffectArray.isReadonlyArrayNonEmpty),
  );
  return { trace, chain };
});

/** Pending corrections/retractions of the chain by authorized sources, with those sources. */
const pendingChanges = Effect.fnUntraced(function* (chain: readonly MemoryEntry[]) {
  const interpretations = yield* Interpretations;
  return yield* storageRead(
    "pending_changes",
    interpretations.pendingChanges(chain.map((entry) => entry.id)),
  );
});

/**
 * Applied and still-open changes to the visible chain whose source has authority over its target,
 * in trace order. A question later resolved into an applied relation is no longer unconfirmed.
 */
function collectChanges(
  chain: readonly MemoryEntry[],
  trace: Provenance | null,
  pending: readonly PendingChange[],
) {
  const hasAuthority = (source: MemoryEntry, targetId: string) => {
    const target = chain.find((entry) => entry.id === targetId);
    return target !== undefined && isChangeAuthority(source, target);
  };
  const applied: Change[] = (trace?.challengedBy ?? [])
    .filter((change) => hasAuthority(change.memoryEntry, change.target))
    .map((change) => ({
      source: change.memoryEntry,
      targetId: change.target,
      relation: change.kind,
      status: "applied",
    }));
  const resolved = (source: MemoryEntry, entry: PendingChange) =>
    applied.some(
      (change) =>
        change.source.id === source.id &&
        change.targetId === entry.targetId &&
        change.relation === entry.relation,
    );
  const unconfirmed = pending.flatMap((entry): UnconfirmedChange[] =>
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
function excerpt(memoryEntry: MemoryEntry) {
  const window = textWindow(memoryEntry.text, 0, relatedCharacters);
  return {
    id: memoryEntry.id,
    kind: memoryEntry.kind,
    projectId: memoryEntry.projectId,
    sessionId: memoryEntry.sessionId,
    recordedAt: memoryEntry.createdAt,
    detail: memoryEntry.detail,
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
  memoryEntry: MemoryEntry,
  page: EvidencePage,
  trace: Provenance | null,
  chain: readonly MemoryEntry[],
  found: readonly Change[],
) {
  // Keep direct applied changes ahead of contextual/pending ones; assess the complete set.
  const priority = (change: Change) =>
    (change.status === "applied" ? 2 : 0) + (change.targetId === memoryEntry.id ? 1 : 0);
  const changes = [...found].toSorted(
    (a, b) => priority(b) - priority(a) || b.source.seq - a.source.seq,
  );
  const causes = chain.slice(1);
  return {
    ...page,
    projectId: memoryEntry.projectId,
    sessionId: memoryEntry.sessionId,
    createdAt: memoryEntry.createdAt,
    detail: memoryEntry.detail,
    evidenceContext: {
      assessment: assess(memoryEntry.id, trace !== null, changes),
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

function summary(memoryEntry: MemoryEntry) {
  return {
    id: memoryEntry.id,
    kind: memoryEntry.kind,
    projectId: memoryEntry.projectId,
    createdAt: memoryEntry.createdAt,
    snippet: memoryEntry.text.slice(0, traceSnippetCharacters),
    detail: memoryEntry.detail,
  };
}

function summarizeTrace(
  chain: readonly MemoryEntry[],
  changes: ReturnType<typeof collectChanges>,
  reasons: readonly Interpretation[],
) {
  const reasonFor = (change: Change) =>
    reasons.find(
      (entry) =>
        entry.memoryEntryId === change.source.id &&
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
    const memoryEntries = yield* MemoryEntries;
    const allowed = yield* visibleScope(projectId, crossProject, linkedSessions);
    const memoryEntry = yield* storageRead("source", memoryEntries.get(id)).pipe(
      Effect.flatMap(Effect.fromNullishOr),
      Effect.filterOrFail(inScope(allowed)),
    );
    const page = yield* memoryEntries.page(memoryEntry, offset);
    // A visible source whose provenance cannot be traced is still evidence, reported as untraced.
    const { trace, chain } = yield* visibleTrace(id, allowed).pipe(
      Effect.catchTag("NoSuchElementError", () =>
        Effect.succeed({ trace: null, chain: EffectArray.empty<MemoryEntry>() }),
      ),
    );
    const changes = collectChanges(chain, trace, yield* pendingChanges(chain));
    return assemble(memoryEntry, page, trace, chain, [...changes.applied, ...changes.unconfirmed]);
  },
  Effect.catchTag("NoSuchElementError", () => Effect.succeed(null)),
);

/**
 * Provenance and changes of a memory entry under the same scope and authority rules as read_evidence.
 * A missing or out-of-scope memory entry succeeds with null.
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
