import { Schema } from "effect";
import { msg } from "@lingui/core/runtime-macro";
import { i18n } from "../i18n.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

// Shapes and wording shared by the engine and the settings page; nothing here reaches the
// database, the file system or a model.

/** One thing to improve in one repository and the evidence for it. */
export const ImprovementItem = Schema.Struct({
  /**
   * A tool failure or Goal task keeps its id across scans. A correction group has no fixed key: it is
   * named after its oldest correction in the lookback window, so its id changes once that
   * correction leaves the window.
   */
  id: Schema.String,
  repository: Schema.String,
  source: Schema.Literals(["correction", "tool_failure", "goal_task_failure"]),
  title: Schema.String,
  /** How many signals it groups; a Goal task counts its failures and replans. */
  count: Schema.Int,
  /**
   * Memory entry ids, or a Goal task's id after its Goal's (`<goal>/<goalTask>`); the newest first, at most
   * {@link grouping.evidence}.
   */
  evidence: Schema.Array(Schema.String),
  excerpts: Schema.Array(Schema.String),
  latestAt: Schema.NullOr(Schema.String),
});
export type ImprovementItem = typeof ImprovementItem.Type;

/** What the model made of one item: the problem and how to stop it, or why it could not say. */
export const ItemInterpretation = JsonTaggedUnion({
  interpreted: {
    /** One line naming the problem. */
    title: Schema.String,
    /** What kept going wrong, from the evidence. */
    problem: Schema.String,
    /** The instruction to add to the repository's agent guidance file. */
    rule: Schema.String,
    /** The code, script or configuration change that removes the cause. */
    change: Schema.String,
    acceptance: Schema.String,
  },
  /** The model could not be asked or did not answer usably; the item keeps its raw evidence. */
  failed: { reason: Schema.Literals(["model_failed", "invalid_answer"]) },
});
export type ItemInterpretation = typeof ItemInterpretation.Type;

/** An item the model judged worth fixing, or could not judge. */
export const ReportedItem = Schema.Struct({
  ...ImprovementItem.fields,
  interpretation: ItemInterpretation,
});
export type ReportedItem = typeof ReportedItem.Type;

/** One repository's recorded report: the Markdown document and the items in it. */
export const ImprovementReport = Schema.Struct({
  repository: Schema.String,
  /** Where the document was written, under the storage folder. */
  file: Schema.String,
  markdown: Schema.String,
  items: Schema.Array(ReportedItem),
});
export type ImprovementReport = typeof ImprovementReport.Type;

export const ImprovementScan = Schema.Struct({
  generatedAt: Schema.String,
  reports: Schema.Array(ImprovementReport),
});
export type ImprovementScan = typeof ImprovementScan.Type;

/** Why a scan stopped short. `internal` is a defect; its cause goes to the log, not the page. */
export const ScanFailure = Schema.Literals([
  "storage",
  "report",
  "embedding",
  "model_unavailable",
  "model_unreachable",
  "internal",
]);
export type ScanFailure = typeof ScanFailure.Type;

const Progress = Schema.Struct({ done: Schema.Int, total: Schema.Int });

/** Where the background scan stands. A finished scan's result is the recorded index. */
export const ScanState = JsonTaggedUnion({
  idle: {},
  running: {
    startedAt: Schema.String,
    /** Repositories whose items were all read; the total is known once signals are grouped. */
    repositories: Progress,
    /** Items the model has read, out of all it will read. */
    items: Progress,
  },
  failed: { reason: ScanFailure, at: Schema.String },
  /** The user stopped it; nothing of that scan was recorded. */
  stopped: { at: Schema.String },
});
export type ScanState = typeof ScanState.Type;

/**
 * How the engine names each kind of item, in reports and on the settings page. Resolved when the
 * module loads: the settings page renders the labels as plain text.
 */
export const sourceLabels = {
  correction: i18n._(
    msg({
      message: "반복된 정정",
      comment: "Kind of improvement item: the user corrected the agent the same way more than once",
    }),
  ),
  tool_failure: i18n._(
    msg({
      message: "반복된 도구 실패",
      comment: "Kind of improvement item: the same tool call kept failing",
    }),
  ),
  goal_task_failure: i18n._(
    msg({
      message: "Goal 태스크 실패",
      comment: "Kind of improvement item: a Goal task failed or was replanned",
    }),
  ),
} satisfies Record<ImprovementItem["source"], string>;

/** The item's name: the model's title when it read the item, otherwise the grouping label. */
export const reportedTitle = (item: ReportedItem) =>
  ItemInterpretation.match(item.interpretation, {
    interpreted: ({ title }) => title,
    failed: () => item.title,
  });
