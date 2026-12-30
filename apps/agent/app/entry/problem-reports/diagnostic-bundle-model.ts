import { i18n, type MessageDescriptor } from "@lingui/core";
import { msg, t } from "@lingui/core/macro";
import { Array as Arr, Match } from "effect";
import { BundleEvent, type BundleText, type DiagnosticBundle } from "memory-agent/engine-api";

const bundleSections = [
  "integrations",
  "conversationImports",
  "boards",
  "defects",
  "timeline",
  "unlinked",
] as const;
export type BundleSection = (typeof bundleSections)[number];

/** Section names, as the gap lines name the part of the bundle that failed or was cut. */
const sectionNames = {
  integrations: msg`MCP 서버`,
  conversationImports: msg`대화 가져오기`,
  boards: msg`Goal 보드`,
  defects: msg`최근 결함`,
  timeline: msg`세션 타임라인`,
  unlinked: msg`run 없는 항목`,
} satisfies Record<BundleSection, MessageDescriptor>;

/** What the reader should know is missing from the bundle: failed sources and cut sections. */
export function bundleGaps(bundle: DiagnosticBundle): string[] {
  return bundleSections.flatMap((key) => {
    const part = bundle[key];
    const section = i18n._(sectionNames[key]);
    return Match.value(part.status).pipe(
      Match.when("failed", () => [t`${section}: 수집 실패`]),
      Match.whenOr("empty", "available", () =>
        part.truncated ? [t`${section}: 오래된 항목은 상한 때문에 빠졌음`] : [],
      ),
      Match.exhaustive,
    );
  });
}

/** How many texts in the bundle were cut to their limit. */
export function cutTexts(bundle: DiagnosticBundle): number {
  const texts = (event: BundleEvent): BundleText[] =>
    BundleEvent.match(event, {
      Message: ({ text }) => [text],
      ToolCall: ({ input, result }) => (result === null ? [input] : [input, result.text]),
      Approval: () => [],
      Trace: () => [],
    });
  return Arr.countBy(
    [
      ...bundle.timeline.items.flatMap((run) => [
        ...(run.error === null ? [] : [run.error.detail]),
        ...run.events.flatMap(texts),
      ]),
      ...bundle.unlinked.items.flatMap(texts),
    ],
    (text) => text.cut,
  );
}
