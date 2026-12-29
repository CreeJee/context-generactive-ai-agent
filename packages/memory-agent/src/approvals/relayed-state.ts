/** Approval requests that cannot pause the run, as the page sees them. Safe to import in the browser. */
import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

// Stored workflows and 0.11.4 approval lists can still contain retired requesters.
export const StoredApprovalRequester = JsonTaggedUnion({
  subagent: { subagentId: Schema.String, name: Schema.NullOr(Schema.String) },
  external_agent: { agent: Schema.String },
});
export const ApprovalRequester = StoredApprovalRequester.cases.subagent;
export type ApprovalRequester = typeof ApprovalRequester.Type;

export const RelayedApprovalView = Schema.Struct({
  id: Schema.String,
  requester: ApprovalRequester,
  toolName: Schema.String,
  /** What the call would do, as JSON. */
  argumentsJson: Schema.String,
  reason: Schema.String,
  askedBy: Schema.Literals(["review", "every_call"]),
  createdAt: Schema.Finite,
});
export type RelayedApprovalView = typeof RelayedApprovalView.Type;
