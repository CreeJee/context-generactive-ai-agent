import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { ConversationImportWorkerFailureReason, PassProgress } from "./contracts.ts";
import { ConversationImportSourceName } from "./items.ts";

/** Effect RPC between the server and the import worker (`worker.ts`). */

/** What the import worker is started with; the server owns every field. */
export const ConversationImportWorkerSetup = Schema.Struct({
  storageFolder: Schema.String,
  /** Where the other agents keep their transcripts (`.claude`, `.codex`). */
  home: Schema.String,
});
export type ConversationImportWorkerSetup = typeof ConversationImportWorkerSetup.Type;

/** The import worker could not run a pass or a count at all. */
export class ConversationImportWorkerFailed extends Schema.TaggedError<
  ConversationImportWorkerFailed,
  { readonly brand: unique symbol }
>()("ConversationImportWorkerFailed", { reason: ConversationImportWorkerFailureReason }) {}

const TranscriptCounts = Schema.Array(
  Schema.Struct({ source: ConversationImportSourceName, transcripts: Schema.Finite }),
);

/** What a pass streams: any number of `Progress` events, then one `Finished`. */
export const PassEvent = Schema.TaggedUnion({
  Progress: PassProgress.fields,
  Finished: { ...PassProgress.fields, counts: TranscriptCounts },
});
export type PassEvent = typeof PassEvent.Type;

/** Transcripts on disk per source. */
const Count = Rpc.make("Count", {
  success: TranscriptCounts,
  error: ConversationImportWorkerFailed,
});
/** One pass over every transcript. */
const Run = Rpc.make("Run", {
  success: PassEvent,
  error: ConversationImportWorkerFailed,
  stream: true,
});
/** One event per piece of a pass that asks for its write slot (`write-slots.ts`). */
const WriteSlots = Rpc.make("WriteSlots", { stream: true });
/** Lets the oldest asking piece write; it returns once that piece is written. */
const WriteSlot = Rpc.make("WriteSlot");

export const ConversationImportRpcs = RpcGroup.make(Count, Run, WriteSlots, WriteSlot);
