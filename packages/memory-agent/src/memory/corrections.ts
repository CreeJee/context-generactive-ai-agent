import { Array as EffectArray, Function as EffectFunction, HashSet } from "effect";
import type { Provenance } from "./link-search.ts";
import type { MemoryEntry } from "./entries.ts";

/**
 * Who may correct or retract a statement: only a later user statement in the target's own project.
 * find_memory, trace_evidence and read_evidence all judge changes by this one rule.
 */
export const isChangeAuthority: {
  (target: MemoryEntry): (source: MemoryEntry) => boolean;
} & typeof isChangeAuthorityBody = EffectFunction.dual(2, isChangeAuthorityBody);
function isChangeAuthorityBody(source: MemoryEntry, target: MemoryEntry) {
  return source.kind === "user" && source.projectId === target.projectId && source.seq > target.seq;
}

/** {@link isChangeAuthority} over two `memory entries` row aliases, for queries that filter in SQLite. */
export const changeAuthoritySql: {
  (target: string): (source: string) => string;
} & typeof changeAuthoritySqlBody = EffectFunction.dual(2, changeAuthoritySqlBody);
function changeAuthoritySqlBody(source: string, target: string) {
  return `${source}.kind = 'user' AND ${source}.project_id = ${target}.project_id AND ${source}.seq > ${target}.seq`;
}

/**
 * Stop at a scope boundary: filtering out an intermediate cause must not expose a later ancestor
 * or attach that hidden ancestor's corrections to the visible source.
 */
export const scopedChain: {
  (visible: MemoryScope): (trace: Provenance | null) => MemoryEntry[];
} & typeof scopedChainBody = EffectFunction.dual(2, scopedChainBody);
function scopedChainBody(trace: Provenance | null, visible: MemoryScope): MemoryEntry[] {
  return EffectArray.takeWhile(trace?.chain ?? [], inScope(visible));
}

/**
 * What a memory read may show: the memory entries of `projects`, and the memory entries of `sessions`, the
 * conversations the user linked from projects the read does not otherwise reach.
 */
export interface MemoryScope {
  readonly projects: HashSet.HashSet<string>;
  readonly sessions: HashSet.HashSet<string>;
}

/** Whether `node` is in the scope. */
export const inScope: {
  (scope: MemoryScope): (memoryEntry: MemoryEntry) => boolean;
} & typeof inScopeBody = EffectFunction.dual(2, inScopeBody);
function inScopeBody(memoryEntry: MemoryEntry, scope: MemoryScope) {
  return (
    HashSet.has(scope.projects, memoryEntry.projectId) ||
    (memoryEntry.sessionId !== null && HashSet.has(scope.sessions, memoryEntry.sessionId))
  );
}
