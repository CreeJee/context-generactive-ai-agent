import { Schema } from "effect";
import { JsonValue } from "../json.ts";
import { jsonTagged } from "../json-tagged-union.ts";

/** What an agent delegation's status change reports. */
export const DelegationStatusKind = Schema.Literals([
  "stopped",
  "interrupted",
  "archived",
  "deleted",
  "resume_blocked",
  "resumed",
  "completed",
  "failed",
]);
export type DelegationStatusKind = typeof DelegationStatusKind.Type;

/**
 * An agent delegation's status change, as the engine's notices keep it until the model
 * answers the message that tells it.
 */
export const DelegationStatusChange = Schema.TaggedStruct("DelegationStatus", {
  delegationId: Schema.String,
  /** The run that started the delegation: a chat run, or one of the Goal board's (`isBoardRun`). */
  parentRunId: Schema.String,
  kind: DelegationStatusKind,
  summary: Schema.String,
  /** What the change carries besides its words, such as the attempt and why it failed. */
  detail: Schema.Record(Schema.String, JsonValue),
}).pipe(jsonTagged);
export type DelegationStatusChange = typeof DelegationStatusChange.Type;

/** A status change with the id of the notice that carries it. */
export type DelegationStatusNotice = DelegationStatusChange & { readonly id: string };
