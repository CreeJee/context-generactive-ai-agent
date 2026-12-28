import { Array, Effect, Option, Schema } from "effect";
import {
  type OverlayChanges,
  overlayChangesFields,
  OverlayStatus,
  releasedVocabularyKeys,
} from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { AgentAssumption, DomainQuestion } from "./contracts.ts";
import { GoalQuestions } from "./questions.ts";

/**
 * Checkpoint ②'s 배포 전 브리핑: what the Goal's Overlay changes against Base, its domain
 * questions and agent assumptions. Never a code diff.
 */

/** What a Goal's Overlay changes against Base, with a Korean markdown summary. */
export const WikiDiff = Schema.Struct({
  ...overlayChangesFields,
  summaryMarkdown: Schema.String,
}).pipe(Schema.encodeKeys(releasedVocabularyKeys));
export type WikiDiff = typeof WikiDiff.Type;

export const PreReleaseBriefingView = Schema.Struct({
  goalInstanceId: Schema.String,
  overlayStatus: Schema.NullOr(OverlayStatus),
  wikiDiff: WikiDiff,
  questions: Schema.Struct({
    implementedDefaults: Schema.Array(DomainQuestion),
    answered: Schema.Array(DomainQuestion),
    reconcilingCount: Schema.Int,
  }),
  assumptions: Schema.Array(AgentAssumption),
  canRelease: Schema.Boolean,
});
export type PreReleaseBriefingView = typeof PreReleaseBriefingView.Type;

const section = <A>(
  heading: string,
  lines: ReadonlyArray<[string, ReadonlyArray<A>]>,
  label: (value: A) => string,
) => {
  const items = lines.flatMap(([verb, values]) =>
    values.map((value) => `- ${verb}: ${label(value)}`),
  );
  return items.length === 0 ? [] : [`### ${heading}`, ...items, ""];
};

/** The Overlay's changes with their Korean markdown summary. */
export const wikiDiff = (changes: OverlayChanges): WikiDiff => {
  const { domainPages, domainRules, knowledgeArticles, adrs, vocabularyTerms } = changes;
  const body = [
    ...section(
      "도메인 페이지",
      [
        ["추가", domainPages.added],
        ["수정", domainPages.modified],
        ["삭제", domainPages.removed],
      ],
      (page) => `${page.title} (${page.slug})`,
    ),
    ...section(
      "도메인 규칙",
      [
        ["추가", domainRules.added],
        ["수정", domainRules.modified],
        ["삭제", domainRules.removed],
      ],
      (rule) => `${rule.slug}/${rule.ruleId}: ${rule.body}`,
    ),
    ...section(
      "배경 지식",
      [
        ["추가", knowledgeArticles.added],
        ["수정", knowledgeArticles.modified],
        ["삭제", knowledgeArticles.removed],
      ],
      (article) => `${article.title} (${article.slug})`,
    ),
    ...section(
      "ADR",
      [
        ["추가", adrs.added],
        ["수정", adrs.modified],
        ["대체됨", adrs.superseded],
        ["삭제", adrs.removed],
      ],
      (adr) => `${adr.adrId} ${adr.title}`,
    ),
    ...section(
      "어휘",
      [
        ["추가", vocabularyTerms.added],
        ["수정", vocabularyTerms.modified],
        ["삭제", vocabularyTerms.removed],
      ],
      (entry) => `${entry.domainTerm} ↔ ${entry.codeTerm}`,
    ),
  ];
  const summaryMarkdown = ["## 위키 변경 요약", "", ...(body.length === 0 ? ["변경 없음"] : body)]
    .join("\n")
    .trimEnd();
  return { domainPages, domainRules, knowledgeArticles, adrs, vocabularyTerms, summaryMarkdown };
};

/** Assembles the Goal's 배포 전 브리핑 from its wiki Overlay, questions and assumptions. */
export const preReleaseBriefing = Effect.fn("preReleaseBriefing")(function* (
  projectId: string,
  goalInstanceId: string,
) {
  const wiki = yield* Wiki;
  const store = yield* GoalQuestions;
  const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
  const changes = yield* wiki.readOverlayChanges(projectId, goalInstanceId);
  const questions = yield* store.listQuestions(projectId, goalInstanceId);
  const assumptions = yield* store.listAssumptions(projectId, goalInstanceId);
  const overlayStatus = Option.getOrNull(Option.map(overlay, ({ status }) => status));
  const reconcilingCount = Array.countBy(
    questions,
    (question) => question.answer?.resolution === "reconciling",
  );
  return {
    goalInstanceId,
    overlayStatus,
    wikiDiff: wikiDiff(changes),
    questions: {
      implementedDefaults: questions.filter((question) => question.answer === null),
      answered: questions.filter((question) => question.answer !== null),
      reconcilingCount,
    },
    assumptions,
    canRelease: overlayStatus !== "draft" && reconcilingCount === 0,
  } satisfies PreReleaseBriefingView;
});
