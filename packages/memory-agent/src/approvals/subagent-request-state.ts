/** Approval requests that cannot pause the run, as the page sees them. Safe to import in the browser. */
import { Schema } from "effect";
import { jsonTagged } from "../json-tagged-union.ts";

/** Who is asking: a subagent, when it is not the conversation's own agent. */
export const ApprovalRequester = jsonTagged(
  Schema.TaggedStruct("subagent", {
    subagentId: Schema.String,
    name: Schema.NullOr(Schema.String),
  }),
);
export type ApprovalRequester = typeof ApprovalRequester.Type;

export const SubagentApprovalRequestView = Schema.Struct({
  id: Schema.String,
  requester: ApprovalRequester,
  toolName: Schema.String,
  /** What the call would do, as JSON. */
  argumentsJson: Schema.String,
  reason: Schema.String,
  askedBy: Schema.Literals(["review", "every_call"]),
  createdAt: Schema.Finite,
});
export type SubagentApprovalRequestView = typeof SubagentApprovalRequestView.Type;
