import { describe, expect, it } from "vite-plus/test";
import type { WikiView } from "./contracts.ts";
import { renderWikiMarkdown } from "./markdown.ts";

const provenance = { source: "user", quote: "said so" } as const;

const view: WikiView = {
  domainPages: [
    {
      fromOverlay: false,
      value: {
        slug: "goal-board",
        title: "Goal board",
        summary: "Goal의 Goal 태스크",
        rules: [
          { slug: "goal-board", ruleId: "r2", body: "two", provenance },
          { slug: "goal-board", ruleId: "r1", body: "one", provenance },
        ],
      },
    },
    { fromOverlay: true, value: { slug: "goal", title: "Goal", summary: "목표", rules: [] } },
  ],
  knowledgeArticles: [
    {
      fromOverlay: false,
      value: {
        slug: "overview",
        title: "Overview",
        summary: "배경 지식",
        body: "설명 본문",
        provenance,
        relatedDomainSlugs: ["goal-board"],
      },
    },
  ],
  adrs: [
    {
      fromOverlay: false,
      value: {
        adrId: "0002",
        title: "Two",
        status: { _tag: "accepted" },
        problem: "p",
        decision: "d",
        rejectedAlternatives: [],
        invariants: ["i"],
        relatedDomainSlugs: ["goal-board", "goal"],
        modulePaths: [],
      },
    },
    {
      fromOverlay: false,
      value: {
        adrId: "0001",
        title: "One",
        status: { _tag: "superseded", supersededBy: "0002" },
        problem: "p",
        decision: "d",
        rejectedAlternatives: [],
        invariants: [],
        relatedDomainSlugs: [],
        modulePaths: [],
      },
    },
  ],
  vocabularyEntries: [
    {
      fromOverlay: false,
      value: {
        koreanName: "Goal 태스크",
        englishName: "goalTask",
        meaning: "m",
        forbiddenSynonyms: [],
        provenance,
      },
    },
    {
      fromOverlay: false,
      value: {
        koreanName: "계획자",
        englishName: "planner",
        meaning: "m",
        forbiddenSynonyms: [],
        provenance,
      },
    },
  ],
};

const reversed: WikiView = {
  ...view,
  domainPages: view.domainPages
    .map((page) => ({
      ...page,
      value: { ...page.value, rules: [...page.value.rules].toReversed() },
    }))
    .toReversed(),
  adrs: [...view.adrs].toReversed(),
  knowledgeArticles: [...view.knowledgeArticles].toReversed(),
  vocabularyEntries: [...view.vocabularyEntries].toReversed(),
};

describe("renderWikiMarkdown", () => {
  it("gives the same files whatever order the entries come in", () => {
    const files = renderWikiMarkdown(view);
    expect(Object.keys(files)).toEqual([
      "vocabulary.md",
      "adr/0001.md",
      "adr/0002.md",
      "domain/goal-board.md",
      "domain/goal.md",
      "knowledge/overview.md",
    ]);
    expect(renderWikiMarkdown(reversed)).toEqual(files);
    expect(JSON.stringify(renderWikiMarkdown(reversed))).toBe(JSON.stringify(files));
  });
});
