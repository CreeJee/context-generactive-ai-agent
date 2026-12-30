import type { MemoryEntryKind } from "./entries.ts";

/**
 * Version of the rules that repair memory links and leave memory entries out of search. 2 stopped demoting
 * cross-session `corrects`/`retracts` and restores those version 1 demoted. 3 leaves out read
 * results a later read of the same file superseded. 4 leaves out self-referential memory lookup
 * calls and results (`find_memory`, `read_evidence`, `trace_evidence`, `read_tool_result`). 5 also
 * leaves out deleted progress-memo tombstones and drains queued lexical removals during repair.
 */
export const memoryRepairVersion = 5;

const suppressedMemoryTools = [
  "find_memory",
  "read_evidence",
  "trace_evidence",
  "read_tool_result",
] as const;

export const isSuppressedMemoryTool = (toolName: string | null | undefined): boolean =>
  toolName !== undefined &&
  toolName !== null &&
  suppressedMemoryTools.some((name) => toolName === name || toolName.endsWith(`__${name}`));

/**
 * Only internal column names are passed here; user input must never become SQL. Matches
 * memory-reading tool calls and results (direct or MCP-prefixed) from their JSON detail column.
 */
export const suppressedMemoryToolSql = (detailColumn: string) => {
  const extracted = `json_extract(${detailColumn}, '$.toolName')`;
  const exact = `${extracted} IN (${suppressedMemoryTools.map((name) => `'${name}'`).join(", ")})`;
  const prefixed = suppressedMemoryTools
    .map((name) => `${extracted} GLOB '*__${name}'`)
    .join(" OR ");
  return `(${exact} OR ${prefixed})`;
};

export const isRemovedMemoEntry = ({
  kind,
  memo,
}: {
  readonly kind: MemoryEntryKind;
  readonly memo: string | null | undefined;
}): boolean => kind === "note" && memo === "removed";

export const removedMemoSql = (detailColumn: string) =>
  `json_extract(${detailColumn}, '$.memo') = 'removed'`;

/** Empty tool-phase assistant memory entries remain evidence, but are not semantic statements. */
export const hasStatementText = (text: string) => text.trim().length > 0;

/**
 * Only internal column names are passed here; user input must never become SQL. The
 * `memory_entries_embeddable` and `memory_entries_meaningful_kind` indexes repeat this expression; change both or
 * searches and project counts scan every memory entry.
 */
export const nonBlankTextSql = (column: string) =>
  `length(trim(${column}, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) > 0`;

/** SQL counterpart used with the memory entries table aliased as n. */
export const meaningfulEntryFilter = `${nonBlankTextSql("memory_entry.text")}
  AND NOT EXISTS (SELECT 1 FROM suppressed_memory_entries suppressed_entry WHERE suppressed_entry.memory_entry_seq = memory_entry.seq)`;

/**
 * Kinds whose text is embedded: what people and the model said, and topics. Tool calls and results
 * are found by text match and reached from the statements around them; embedding them took most of
 * the indexing time and crowded statements out of the vector ranking.
 */
const embeddedKinds = ["user", "assistant", "topic"] as const satisfies readonly MemoryEntryKind[];

/**
 * Only internal column names are passed here; user input must never become SQL. Matches statements
 * not written by a Goal board child (`goalTask`, `verifier`, or `conflict resolver`), which stay
 * searchable by words and readable as evidence without entering vector memory.
 */
const notBoardRunSql = (detailColumn: string) =>
  `json_extract(${detailColumn}, '$.boardRun') IS NOT 1`;

/** `node.kind` limited to {@link embeddedKinds} excluding board child steps, for memory entries aliased `node`. */
export const embeddedKindFilter = `memory_entry.kind IN (${embeddedKinds.map((kind) => `'${kind}'`).join(", ")})
  AND ${notBoardRunSql("memory_entry.detail")}`;
