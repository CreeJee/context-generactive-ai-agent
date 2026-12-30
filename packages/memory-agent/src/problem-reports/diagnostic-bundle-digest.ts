import { HashSet, Match } from "effect";
import {
  BundleEvent,
  type BundleRun,
  type BundleSpan,
  type BundleSpanTotal,
  type BundleText,
  type DiagnosticBundle,
} from "./diagnostic-bundle-contract.ts";
import { problemReportPrompts } from "./prompts.ts";

/** One part of the bundle as the diagnosis model reads it, named by its place in the bundle. */
export interface DigestItem {
  readonly id: string;
  readonly label: string;
  readonly text: string;
}

/**
 * What of a bundle the diagnosis reads (decided 2026-10-18): an outline of every run, the
 * environment, and the full text around each failure, newest first. The whole bundle can be far
 * larger than a model request should be; the outline keeps the order of events in view, and the
 * failures carry the detail a cause is found in.
 */
export const digestLimits = {
  outlineChars: 8_000,
  environmentChars: 3_000,
  failureItems: 10,
  failureChars: 3_000,
} as const;

export const runPlace = (run: BundleRun) => `run-${run.seq}`;

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

const shown = (text: BundleText) =>
  text.cut ? problemReportPrompts.digest.cut(text.text) : text.text;

const callStatus = (ok: boolean | null | undefined) =>
  Match.value(ok).pipe(
    Match.when(true, () => "ok"),
    Match.when(false, () => "FAILED"),
    Match.when(Match.null, () => "?"),
    Match.when(Match.undefined, () => "no result"),
    Match.exhaustive,
  );

const eventLine = BundleEvent.match({
  Message: (event) => `${event.role}: ${clip(event.text.text.replace(/\s+/g, " "), 120)}`,
  ToolCall: (event) => `call-${event.seq} ${event.name ?? "?"} → ${callStatus(event.result?.ok)}`,
  Approval: (event) =>
    `approval ${event.tool ?? "?"} ${event.status}${event.approved === null ? "" : event.approved ? " approved" : " denied"}`,
  Trace: (event) =>
    `agent delegation ${event.status}${event.failure === null ? "" : ` failure=${event.failure}`}`,
});

const runHead = (run: BundleRun) =>
  `${runPlace(run)} ${run.status} ${run.startedAt}${run.error === null ? "" : ` error=${run.error.code ?? "unknown"}`}`;

/** One line for a failed span: its path, failure, time and numeric attributes. */
export const spanLine = (span: BundleSpan) => {
  const attributes = Object.entries(span.attributes).map(([key, value]) => `${key}=${value}`);
  return `${span.path.join(" › ")}: ${span.failure} ${Math.round(span.durationMs)}ms${
    attributes.length === 0 ? "" : ` (${attributes.join(", ")})`
  }`;
};

/** One line for a span path's total: how often it ran, how long in all and at most, from when. */
export const spanTotalLine = (total: BundleSpanTotal) =>
  `${total.path.join(" › ")} ×${total.count}${total.failed > 0 ? ` (${total.failed} failed)` : ""}: ${Math.round(
    total.totalMs,
  )}ms, max ${Math.round(total.maxMs)}ms, first ${total.firstStartedAt}`;

/** A run failed, or something in it did. */
export const runHasFailure = (run: BundleRun) =>
  run.error !== null ||
  run.failedSpans.length > 0 ||
  run.events.some(
    BundleEvent.match({
      ToolCall: (event) => event.result?.ok === false,
      Approval: (event) => event.approved === false,
      Trace: (event) => event.failure !== null,
      Message: () => false,
    }),
  );

const environmentText = (bundle: DiagnosticBundle) => {
  const { environment } = bundle;
  return [
    `release ${environment.release} · ${environment.platform} · ${environment.runtime}`,
    `model ${environment.provider ?? "?"}/${environment.model ?? "?"} · Goal task concurrency ${environment.goalTaskConcurrency ?? "default"}`,
    ...bundle.integrations.items.map(
      (item) =>
        `${item.kind} ${item.name} (${item.scope}): ${item.status}${item.code === null ? "" : ` ${item.code}`}`,
    ),
    ...bundle.conversationImports.items.map((item) => `conversation import ${item.health}`),
    ...bundle.boards.items.map(
      (board) =>
        `board ${board.ref} ${board.status} orchestration=${board.health}; ${board.goalTasks
          .filter((goalTask) => goalTask.reason !== null || goalTask.failureStreak > 0)
          .map(
            (goalTask) =>
              `${goalTask.goalTask} fails=${goalTask.failureStreak} ${goalTask.reason ?? ""}`,
          )
          .join("; ")}`,
    ),
    ...bundle.defects.items.map(
      (defect) => `defect ${defect.tag} @ ${defect.location} ×${defect.count} (${defect.lastAt})`,
    ),
  ].join("\n");
};

/** Span totals the failure text ends with, so a long text loses them first. */
const failureTotals = 10;

/**
 * A failing run's error, the message that asked for it, each failed call or refusal, and where its
 * time went.
 */
const failureText = (run: BundleRun) => {
  const lastAsk = run.events
    .filter(BundleEvent.guards.Message)
    .findLast((event) => event.role === "user");
  const parts = [
    runHead(run),
    ...(run.error === null ? [] : [`error detail: ${shown(run.error.detail)}`]),
    ...(lastAsk === undefined ? [] : [`user asked: ${shown(lastAsk.text)}`]),
    ...run.failedSpans.map((span) => `failed span: ${spanLine(span)}`),
    ...run.events.flatMap(
      BundleEvent.match({
        ToolCall: (event): string[] =>
          event.result?.ok === false
            ? [
                `call-${event.seq} ${event.name ?? "?"} input: ${shown(event.input)}`,
                `call-${event.seq} result: ${shown(event.result.text)}`,
              ]
            : [],
        Approval: (event) => (event.approved === false ? [eventLine(event)] : []),
        Message: () => [],
        Trace: () => [],
      }),
    ),
    ...run.spanTotals.slice(0, failureTotals).map((total) => `time: ${spanTotalLine(total)}`),
  ];
  return parts.join("\n");
};

/** Every place in the bundle an observation may cite. */
export function bundlePlaces(bundle: DiagnosticBundle): HashSet.HashSet<string> {
  return HashSet.fromIterable([
    "environment",
    "timeline",
    ...bundle.timeline.items.flatMap((run) => [
      runPlace(run),
      ...run.events
        .filter(BundleEvent.guards.ToolCall)
        .map((event) => `${runPlace(run)}/call-${event.seq}`),
    ]),
  ]);
}

export function diagnosisDigest(bundle: DiagnosticBundle): DigestItem[] {
  const outline = bundle.timeline.items
    .map((run) => [runHead(run), ...run.events.map((event) => `  ${eventLine(event)}`)].join("\n"))
    .join("\n");
  const failing = bundle.timeline.items
    .filter(runHasFailure)
    .toReversed()
    .slice(0, digestLimits.failureItems);
  return [
    {
      id: "environment",
      label: problemReportPrompts.digest.environment,
      text: clip(environmentText(bundle), digestLimits.environmentChars),
    },
    {
      id: "timeline",
      label: problemReportPrompts.digest.timeline(
        bundle.timeline.items.length,
        bundle.session.runCount,
      ),
      // The newest runs matter most: an outline over the limit loses its oldest lines.
      text:
        outline.length > digestLimits.outlineChars
          ? `…${outline.slice(outline.length - digestLimits.outlineChars + 1)}`
          : outline,
    },
    ...failing.map((run) => ({
      id: runPlace(run),
      label: problemReportPrompts.digest.failure(runPlace(run)),
      text: clip(failureText(run), digestLimits.failureChars),
    })),
  ];
}
