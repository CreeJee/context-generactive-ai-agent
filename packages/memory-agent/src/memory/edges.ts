import { Schema } from "effect";

/**
 * How strongly traversal trusts a hop along each memory edge kind (0, 1].
 * A found memory node's utility is its parent's utility times this weight.
 */
export const memoryEdgeWeights = {
  // structure: derived by rule when a memory node is written
  calls: 0.95, // assistant -> tool_call it issued
  returns: 0.95, // tool_call -> its tool_result
  reply: 0.9, // assistant -> user statement it answers
  touches: 0.7, // memory nodes that refer to the same file or URL
  next: 0.6, // previous memory node -> next memory node in the same session
  cites: 0.9, // note -> a memory node it rests on
  supersedes: 0.95, // later note -> earlier note of the same session it replaces
  // llm: added by llm-interpret
  corrects: 0.95, // newer statement -> statement it corrects
  retracts: 0.95, // newer statement -> statement it withdraws
  about: 0.8, // message -> topic memory node
  related: 0.6, // semantically related, no structural link
} as const;

export const MemoryEdgeKind = Schema.Literals([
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
export type MemoryEdgeKind = typeof MemoryEdgeKind.Type;

export const MemoryEdgeOrigin = Schema.Literals(["structure", "llm"]);
export type MemoryEdgeOrigin = typeof MemoryEdgeOrigin.Type;

export const MemoryEdge = Schema.Struct({
  fromId: Schema.String,
  toId: Schema.String,
  kind: MemoryEdgeKind,
  origin: MemoryEdgeOrigin,
  weight: Schema.Finite,
  createdAt: Schema.String,
});
export type MemoryEdge = typeof MemoryEdge.Type;

/** Structural links a writer can declare for a new memory node; `next` and `touches` are derived. */
export interface NewMemoryEdge {
  readonly kind: "calls" | "returns" | "reply" | "cites" | "supersedes";
  /**
   * The existing memory node on the other end. The new memory node is `to` for calls/returns, and `from` for
   * reply, cites and supersedes.
   */
  readonly memoryNodeId: string;
}
