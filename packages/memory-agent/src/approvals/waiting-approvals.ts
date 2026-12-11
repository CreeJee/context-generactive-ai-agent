/** The approvals of a project that wait for the user, as the page sees them. Safe to import in the browser. */
import { Schema } from "effect";
import { RelayedApprovalView } from "./relayed-state.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

export const WaitingApproval = JsonTaggedUnion({
  /** A conversation's own run stopped on approvals: one entry per run, whatever it asks. */
  Conversation: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    runId: Schema.String,
    /** When the run's earliest waiting request was asked, in milliseconds. */
    requestedAt: Schema.Finite,
    /** The tools the run's waiting requests would call, in the order they were asked. */
    toolNames: Schema.Array(Schema.String),
  },
  /** Delegated work relayed one request to the conversation that started it. */
  Relayed: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    approval: RelayedApprovalView,
  },
  /** A conversation's Plan waits for the user to approve it before its board runs it. */
  Plan: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    /** When the conversation's workflow state was last saved, in milliseconds. */
    requestedAt: Schema.Finite,
    planVersion: Schema.Int,
    summary: Schema.String,
    /** How many cards the Plan has. */
    cardCount: Schema.Finite,
  },
});
export type WaitingApproval = typeof WaitingApproval.Type;
