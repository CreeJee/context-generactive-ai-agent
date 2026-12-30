import { Schema } from "effect";

export const MemoryEntryKind = Schema.Literals([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "file_observation",
  "topic",
  /** An entry of an agent session's progress note; it cites its evidence and may supersede an earlier one. */
  "note",
  /** A version of a session's Plan: where a Goal task session's instructions come from. */
  "plan",
]);
export type MemoryEntryKind = typeof MemoryEntryKind.Type;
