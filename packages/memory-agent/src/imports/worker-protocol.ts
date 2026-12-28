import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { ImportWorkerFailureReason, PassProgress } from "./contracts.ts";
import { ImportSourceName } from "./items.ts";

/** Effect RPC between the server and the import worker (`worker.ts`). */

/** What the import worker is started with; the server owns every field. */
export const ImportWorkerSetup = Schema.Struct({
  storageRoot: Schema.String,
  /** Where the other agents keep their transcripts (`.claude`, `.codex`). */
  home: Schema.String,
});
export type ImportWorkerSetup = typeof ImportWorkerSetup.Type;

/** The import worker could not run a pass or a count at all. */
export class ImportWorkerFailed extends Schema.TaggedError<
  ImportWorkerFailed,
  { readonly brand: unique symbol }
>()("ImportWorkerFailed", { reason: ImportWorkerFailureReason }) {}

const TranscriptCounts = Schema.Array(
  Schema.Struct({ source: ImportSourceName, transcripts: Schema.Finite }),
);

/** What a pass streams: any number of `Progress` events, then one `Finished`. */
export const PassEvent = Schema.TaggedUnion({
  Progress: PassProgress.fields,
  Finished: { ...PassProgress.fields, counts: TranscriptCounts },
});
export type PassEvent = typeof PassEvent.Type;

/** Transcripts on disk per source. */
export const Count = Rpc.make("Count", { success: TranscriptCounts, error: ImportWorkerFailed });
/** One pass over every transcript. */
export const Run = Rpc.make("Run", { success: PassEvent, error: ImportWorkerFailed, stream: true });
/** One event per piece of a pass that asks for its write slot (`write-slots.ts`). */
export const WriteSlots = Rpc.make("WriteSlots", { stream: true });
/** Lets the oldest asking piece write; it returns once that piece is written. */
export const WriteSlot = Rpc.make("WriteSlot");

export const ImportRpcs = RpcGroup.make(Count, Run, WriteSlots, WriteSlot);
