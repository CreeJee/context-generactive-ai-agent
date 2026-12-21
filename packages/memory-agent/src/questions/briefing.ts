import { Array, Effect, Option, Schema } from "effect";
import {
  Adr,
  AdrStatus,
  DomainRule,
  GlossaryTerm,
  KnowledgeArticle,
  OverlayStatus,
  type DomainPage,
  type WikiView,
} from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { AgentAssumption, StakeholderQuestion } from "./contracts.ts";
import { GoalQuestions } from "./questions.ts";

/**
 * Checkpoint ②'s 배포 전 브리핑: what the Goal's Overlay changes against Base, its stakeholder
 * questions and agent assumptions. Never a code diff.
 */

const PageSummary = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});
type PageSummary = typeof PageSummary.Type;

const Changes = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    added: Schema.Array(value),
    modified: Schema.Array(value),
    removed: Schema.Array(value),
  });

export const WikiDiff = Schema.Struct({
  domainPages: Changes(PageSummary),
  domainRules: Changes(DomainRule),
  knowledgeArticles: Changes(KnowledgeArticle),
  adrs: Schema.Struct({ ...Changes(Adr).fields, superseded: Schema.Array(Adr) }),
  glossaryTerms: Changes(GlossaryTerm),
  summaryMarkdown: Schema.String,
});
export type WikiDiff = typeof WikiDiff.Type;

export const PreReleaseBriefingView = Schema.Struct({
  goalInstanceId: Schema.String,
  overlayStatus: Schema.NullOr(OverlayStatus),
  wikiDiff: WikiDiff,
  questions: Schema.Struct({
    implementedDefaults: Schema.Array(StakeholderQuestion),
    answered: Schema.Array(StakeholderQuestion),
    reconcilingCount: Schema.Int,
  }),
  assumptions: Schema.Array(AgentAssumption),
  canRelease: Schema.Boolean,
});
export type PreReleaseBriefingView = typeof PreReleaseBriefingView.Type;

interface Diffed<A> {
  readonly added: ReadonlyArray<A>;
  readonly modified: ReadonlyArray<A>;
  readonly removed: ReadonlyArray<A>;
}

/** Compares two keyed lists; modified carries the new value. */
const diffBy = <A>(
  base: ReadonlyArray<A>,
  next: ReadonlyArray<A>,
  key: (value: A) => string,
): Diffed<A> => {
  const before = (value: A) => base.find((old) => key(old) === key(value));
  return {
    added: next.filter((value) => before(value) === undefined),
    modified: next.filter((value) => {
      const old = before(value);
      return old !== undefined && JSON.stringify(old) !== JSON.stringify(value);
    }),
    removed: base.filter((old) => !next.some((value) => key(value) === key(old))),
  };
};

const pagesOf = (view: WikiView): ReadonlyArray<PageSummary> =>
  view.domainPages.map(({ value }) => ({
    slug: value.slug,
    title: value.title,
    summary: value.summary,
  }));
const rulesOf = (view: WikiView): ReadonlyArray<DomainRule> =>
  view.domainPages.flatMap(({ value }: { readonly value: DomainPage }) => value.rules);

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

/** Diffs the Goal's effective view against Base, with a Korean markdown summary. */
const wikiDiff = (base: WikiView, effective: WikiView): WikiDiff => {
  const domainPages = diffBy(pagesOf(base), pagesOf(effective), (page) => page.slug);
  const domainRules = diffBy(
    rulesOf(base),
    rulesOf(effective),
    (rule) => `${rule.slug}/${rule.ruleId}`,
  );
  const knowledgeArticles = diffBy(
    base.knowledgeArticles.map(({ value }) => value),
    effective.knowledgeArticles.map(({ value }) => value),
    (article) => article.slug,
  );
  const adrDiff = diffBy(
    base.adrs.map(({ value }) => value),
    effective.adrs.map(({ value }) => value),
    (adr) => adr.adrId,
  );
  const superseded = adrDiff.modified.filter(
    (adr) =>
      AdrStatus.guards.superseded(adr.status) &&
      !base.adrs.some(
        ({ value }) => value.adrId === adr.adrId && AdrStatus.guards.superseded(value.status),
      ),
  );
  const adrs = {
    ...adrDiff,
    modified: adrDiff.modified.filter((adr) => !superseded.includes(adr)),
    superseded,
  };
  const glossaryTerms = diffBy(
    base.glossaryTerms.map(({ value }) => value),
    effective.glossaryTerms.map(({ value }) => value),
    (entry) => entry.domainTerm.toLowerCase(),
  );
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
      "단어사전",
      [
        ["추가", glossaryTerms.added],
        ["수정", glossaryTerms.modified],
        ["삭제", glossaryTerms.removed],
      ],
      (entry) => `${entry.domainTerm} ↔ ${entry.codeTerm}`,
    ),
  ];
  const summaryMarkdown = ["## 위키 변경 요약", "", ...(body.length === 0 ? ["변경 없음"] : body)]
    .join("\n")
    .trimEnd();
  return { domainPages, domainRules, knowledgeArticles, adrs, glossaryTerms, summaryMarkdown };
};

/** What a Goal's effective view changes against Base, as the wiki endpoint shows it. */
export const overlayDiff = (views: {
  readonly base: WikiView;
  readonly effective: WikiView;
}): WikiDiff => wikiDiff(views.base, views.effective);

/** Assembles the Goal's 배포 전 브리핑 from its wiki Overlay, questions and assumptions. */
export const preReleaseBriefing = Effect.fn("preReleaseBriefing")(function* (
  projectId: string,
  goalInstanceId: string,
) {
  const wiki = yield* Wiki;
  const store = yield* GoalQuestions;
  const overlay = yield* wiki.findOverlay(projectId, goalInstanceId);
  const base = yield* wiki.readView(projectId, null);
  const effective = yield* wiki.readView(projectId, goalInstanceId);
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
    wikiDiff: wikiDiff(base, effective),
    questions: {
      implementedDefaults: questions.filter((question) => question.answer === null),
      answered: questions.filter((question) => question.answer !== null),
      reconcilingCount,
    },
    assumptions,
    canRelease: overlayStatus !== "draft" && reconcilingCount === 0,
  } satisfies PreReleaseBriefingView;
});
