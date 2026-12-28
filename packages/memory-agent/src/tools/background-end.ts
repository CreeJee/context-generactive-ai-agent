import { Schema } from "effect";
import { jsonTagged } from "../json-tagged-union.ts";

/**
 * What a background task ran. Commands no longer go on in the background; notifications an older
 * version stored still tell how their tasks ended.
 */
export const BackgroundKind = Schema.Literals(["shell", "external_agent"]);

/** How a background task ended. A command that exited non-zero still completed, with its output. */
export const BackgroundEndedStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/** A background task's end, as the orchestrator's notifications keep it until a run tells the model. */
export const BackgroundTaskEnd = Schema.TaggedStruct("BackgroundEnd", {
  taskId: Schema.String,
  /** The run that started the task: a chat run, or one of the kanban board's (`isBoardRun`). */
  parentRunId: Schema.String,
  kind: BackgroundKind,
  title: Schema.String,
  status: BackgroundEndedStatus,
}).pipe(jsonTagged);
export type BackgroundTaskEnd = typeof BackgroundTaskEnd.Type;
