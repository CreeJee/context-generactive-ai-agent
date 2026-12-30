import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { memoryRepairVersion } from "./maintenance-rules.ts";

/** The engine's own reads; their results are JSON carrying the file's sha256. */
const readTools = "'read_file', 'read_outside_file'";

/** Only internal column names are passed here. A result that is not JSON has no sha256. */
const shaOf = (column: string) =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.sha256') END`;

/**
 * Search leaves out a read result once a later read of the same file in the project saw other
 * content: it shows a file that is no longer there. The memory entry itself stays, as evidence of what was
 * read then, and `read_evidence` and the transcript still show it.
 */
// The file is the one the calls named: `returns` runs from a call to its result.
// Keep the indexed path from this result to its file before visiting older calls. SQLite can
// otherwise start at memory_entries_project and scan the entire project for every read during repairs.
export const supersededReadSql = `
    INSERT INTO suppressed_memory_entries (memory_entry_seq, version, reason)
    SELECT DISTINCT old.seq, ?, 'superseded_read' FROM memory_entries cur
    CROSS JOIN memory_links ce ON ce.to_id = cur.id AND ce.kind = 'returns'
    CROSS JOIN memory_entry_refs cr ON cr.memory_entry_id = ce.from_id
    CROSS JOIN memory_entry_refs pr ON pr.ref = cr.ref AND pr.memory_entry_id <> cr.memory_entry_id
    CROSS JOIN memory_entries pc ON pc.id = pr.memory_entry_id AND pc.kind = 'tool_call' AND pc.project_id = cur.project_id
    CROSS JOIN memory_links pe ON pe.from_id = pc.id AND pe.kind = 'returns'
    CROSS JOIN memory_entries old ON old.id = pe.to_id AND old.kind = 'tool_result' AND old.seq < cur.seq
    WHERE cur.id = ? AND cur.kind = 'tool_result'
      AND json_extract(cur.detail, '$.toolName') IN (${readTools})
      AND json_extract(old.detail, '$.toolName') = json_extract(cur.detail, '$.toolName')
      AND NOT EXISTS (SELECT 1 FROM suppressed_memory_entries s WHERE s.memory_entry_seq = old.seq)
      AND ${shaOf("old.text")} <> ${shaOf("cur.text")}
    ON CONFLICT DO NOTHING`;

export const createSupersededReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /** Applies the rule for one newly recorded result. Call inside the transaction that wrote it. */
  return (resultId: string) =>
    Effect.asVoid(sql.unsafe(supersededReadSql, [memoryRepairVersion, resultId]));
});
