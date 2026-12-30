import {
  type Adr,
  AdrStatus,
  type DomainPage,
  type DomainRule,
  type WikiVocabularyEntry,
  type KnowledgeArticle,
  type WikiProvenance,
  type WikiView,
} from "./contracts.ts";

/**
 * A pure markdown projection of a wiki view: path → file text. Entries are sorted by key so the
 * same view always gives the same text, whatever order its arrays came in. Nothing here writes
 * files or touches git; the engine SQLite tables stay the source of truth.
 */

const byKey =
  <A>(key: (a: A) => string) =>
  (a: A, b: A): number => {
    const left = key(a);
    const right = key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };

const sorted = <A>(items: ReadonlyArray<A>, key: (a: A) => string): ReadonlyArray<A> =>
  [...items].toSorted(byKey(key));

const overlayMark = (fromOverlay: boolean): ReadonlyArray<string> =>
  fromOverlay ? ["> Changed by the Goal Overlay.", ""] : [];

const provenanceLine = (provenance: WikiProvenance): string =>
  `WikiProvenance: ${provenance.source}${provenance.memoryNodeId === undefined ? "" : ` (${provenance.memoryNodeId})`} — "${provenance.quote}"`;

const ruleLines = (rule: DomainRule): ReadonlyArray<string> => [
  `### ${rule.ruleId}`,
  "",
  rule.body,
  "",
  provenanceLine(rule.provenance),
  ...(rule.specAnchor === undefined
    ? []
    : [`Spec: ${rule.specAnchor.specKind} ${rule.specAnchor.specRef}`]),
  "",
];

const domainPageText = (page: DomainPage, fromOverlay: boolean): string =>
  [
    `# ${page.title}`,
    "",
    ...overlayMark(fromOverlay),
    page.summary,
    "",
    ...(page.rules.length === 0
      ? []
      : ["## Rules", "", ...sorted(page.rules, (rule) => rule.ruleId).flatMap(ruleLines)]),
  ].join("\n");

const listSection = (title: string, items: ReadonlyArray<string>): ReadonlyArray<string> =>
  items.length === 0 ? [] : [`## ${title}`, "", ...items.map((item) => `- ${item}`), ""];

const adrStatusText = (adr: Adr): string =>
  AdrStatus.match(adr.status, {
    accepted: () => "accepted",
    superseded: ({ supersededBy }) =>
      supersededBy === undefined ? "superseded" : `superseded by ${supersededBy}`,
  });

const adrText = (adr: Adr, fromOverlay: boolean): string =>
  [
    `# ${adr.adrId}: ${adr.title}`,
    "",
    ...overlayMark(fromOverlay),
    `Status: ${adrStatusText(adr)}`,
    "",
    "## Problem",
    "",
    adr.problem,
    "",
    "## Decision",
    "",
    adr.decision,
    "",
    ...listSection(
      "Rejected alternatives",
      sorted(adr.rejectedAlternatives, (alt) => alt.alternative).map(
        (alt) => `${alt.alternative}: ${alt.reason}`,
      ),
    ),
    ...listSection("Invariants", adr.invariants),
    ...listSection(
      "Related domains",
      sorted(adr.relatedDomainSlugs, (slug) => slug),
    ),
    ...listSection(
      "Modules",
      sorted(adr.modulePaths, (path) => path),
    ),
  ].join("\n");

const vocabularyLines = (
  entry: WikiVocabularyEntry,
  fromOverlay: boolean,
): ReadonlyArray<string> => [
  `## ${entry.koreanName} — \`${entry.englishName}\``,
  "",
  ...overlayMark(fromOverlay),
  entry.meaning,
  "",
  ...(entry.forbiddenSynonyms.length === 0
    ? []
    : [`Forbidden synonyms: ${sorted(entry.forbiddenSynonyms, (s) => s).join(", ")}`]),
  provenanceLine(entry.provenance),
  "",
];

const knowledgeText = (article: KnowledgeArticle, fromOverlay: boolean): string =>
  [
    `# ${article.title}`,
    "",
    ...overlayMark(fromOverlay),
    article.summary,
    "",
    ...(article.body.length === 0 ? [] : [article.body, ""]),
    ...listSection(
      "Related domains",
      sorted(article.relatedDomainSlugs, (slug) => slug),
    ),
    provenanceLine(article.provenance),
    "",
  ].join("\n");

/**
 * Renders a wiki view as markdown files keyed by path: the vocabulary, then the entries by path.
 * Context Agent v0.11.0 copies only the first 40, and the vocabulary is what the others are read by.
 */
export const renderWikiMarkdown = (view: WikiView): Readonly<Record<string, string>> => {
  const pages = view.domainPages.map(
    ({ value, fromOverlay }) =>
      [`domain/${value.slug}.md`, domainPageText(value, fromOverlay)] as const,
  );
  const knowledgeArticles = view.knowledgeArticles.map(
    ({ value, fromOverlay }) =>
      [`knowledge/${value.slug}.md`, knowledgeText(value, fromOverlay)] as const,
  );
  const adrs = view.adrs.map(
    ({ value, fromOverlay }) => [`adr/${value.adrId}.md`, adrText(value, fromOverlay)] as const,
  );
  const vocabulary = [
    "# Vocabulary",
    "",
    ...sorted(view.vocabularyEntries, (entry) => entry.value.koreanName.toLowerCase()).flatMap(
      ({ value, fromOverlay }) => vocabularyLines(value, fromOverlay),
    ),
  ].join("\n");
  return Object.fromEntries([
    ["vocabulary.md", vocabulary] as const,
    ...sorted([...pages, ...knowledgeArticles, ...adrs], ([path]) => path),
  ]);
};
