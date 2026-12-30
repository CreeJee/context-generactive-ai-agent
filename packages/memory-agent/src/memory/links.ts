import { Schema } from "effect";

/**
 * How strongly traversal trusts a hop along each memory link kind (0, 1].
 * A found memory entry's utility is its parent's utility times this weight.
 */
export const memoryLinkWeights = {
  // structure: derived by rule when a memory entry is written
  calls: 0.95, // assistant -> tool_call it issued
  returns: 0.95, // tool_call -> its tool_result
  reply: 0.9, // assistant -> user statement it answers
  touches: 0.7, // memory entries that refer to the same file or URL
  next: 0.6, // previous memory entry -> next memory entry in the same session
  cites: 0.9, // note -> a memory entry it rests on
  supersedes: 0.95, // later note -> earlier note of the same session it replaces
  // llm: added by llm-interpret
  corrects: 0.95, // newer statement -> statement it corrects
  retracts: 0.95, // newer statement -> statement it withdraws
  about: 0.8, // message -> topic memory entry
  related: 0.6, // semantically related, no structural link
} as const;

export const MemoryLinkKind = Schema.Literals([
  "calls",
  "returns",
  "reply",
  "touches",
  "next",
  "corrects",
  "retracts",
  "about",
  "related",
  "cites",
  "supersedes",
]);
export type MemoryLinkKind = typeof MemoryLinkKind.Type;

export const MemoryLinkOrigin = Schema.Literals(["structure", "llm"]);
export type MemoryLinkOrigin = typeof MemoryLinkOrigin.Type;

export const MemoryLink = Schema.Struct({
  fromId: Schema.String,
  toId: Schema.String,
  kind: MemoryLinkKind,
  origin: MemoryLinkOrigin,
  weight: Schema.Finite,
  createdAt: Schema.String,
});
export type MemoryLink = typeof MemoryLink.Type;

/** Structural links a writer can declare for a new memory entry; `next` and `touches` are derived. */
export interface NewMemoryLink {
  readonly kind: "calls" | "returns" | "reply" | "cites" | "supersedes";
  /**
   * The existing memory entry on the other end. The new memory entry is `to` for calls/returns, and `from` for
   * reply, cites and supersedes.
   */
  readonly memoryEntryId: string;
}
