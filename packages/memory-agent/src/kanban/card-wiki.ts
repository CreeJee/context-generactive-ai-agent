import { Array as Arr, Effect, FileSystem, HashMap, HashSet, Path } from "effect";
import { codeModuleOf } from "../resolver/code-graph.ts";
import type { ForbiddenExport } from "../resolver/contracts.ts";
import { checkGlossaryExports } from "../resolver/glossary-exports.ts";
import type { StakeholderQuestion } from "../questions/contracts.ts";
import { questionStatusText } from "../questions/markdown.ts";
import { runProcess } from "../runtime/run-process.ts";
import { AdrStatus, type GlossaryTerm, type WikiView } from "../wiki/contracts.ts";
import { goalBranchName } from "./worktree.ts";

/**
 * The wiki in a card's run: the Goal's effective view as read-only context for the card's agent
 * and verifier, and the 단어사전 export 검사 the verifier runs before its subagent.
 */

const listed = (title: string, items: ReadonlyArray<string>) =>
  items.length === 0 ? [] : [`${title}:`, ...items.map((item) => `- ${item}`)];

/** The view as prompt text; "" for an empty view, so the prompt stays as it was. */
export const wikiContextText = (view: WikiView): string => {
  const rules = view.domainPages.flatMap(({ value: page }) =>
    page.rules.map(
      (rule) =>
        `${page.title} ${rule.ruleId}: ${rule.body}${rule.specAnchor === undefined ? "" : ` (spec: ${rule.specAnchor.specKind} ${rule.specAnchor.specRef})`}`,
    ),
  );
  const knowledge = view.knowledgeArticles.map(
    ({ value: article }) => `${article.slug} ${article.title}: ${article.summary}`,
  );
  // Superseded decisions are history, not rules a card follows.
  const adrs = view.adrs
    .filter(({ value }) => AdrStatus.guards.accepted(value.status))
    .flatMap(({ value: adr }) => [
      `${adr.adrId} ${adr.title}: ${adr.decision}`,
      ...adr.invariants.map((invariant) => `  invariant: ${invariant}`),
    ]);
  const terms = view.glossaryTerms.map(({ value: entry }) =>
    [
      `${entry.domainTerm} <-> ${entry.codeTerm}`,
      ...(entry.forbiddenSynonyms.length === 0
        ? []
        : [`(do not use: ${entry.forbiddenSynonyms.join(", ")})`]),
    ].join(" "),
  );
  const parts = [
    ...listed("Domain rules", rules),
    ...listed("Background knowledge (non-normative)", knowledge),
    ...listed("Architecture decisions", adrs),
    ...listed("Glossary (domain term <-> code term)", terms),
  ];
  return parts.length === 0
    ? ""
    : ["Project wiki (read-only context; do not edit it):", ...parts].join("\n");
};

/**
 * The Goal's stakeholder questions as prompt text: an open question is built with its default, an
 * answered one (also while reconciling or after merge) with the answer. "" without questions.
 */
export const questionContextText = (questions: ReadonlyArray<StakeholderQuestion>): string =>
  questions.length === 0
    ? ""
    : [
        "Stakeholder questions (build what each line says):",
        ...questions.map(
          (question) =>
            `- ${question.questionId} ${question.question}: ${questionStatusText(question)}`,
        ),
      ].join("\n");

const codeFile = /\.tsx?$/;
const testFile = /(^|\/)(__tests__|tests)\/|\.(test|spec)\.tsx?$/;
const noResolution = { files: HashSet.empty<string>(), packages: HashMap.empty<string, string>() };

const lines = (stdout: string) => stdout.split("\n").filter((line) => line !== "");

/**
 * The exports of the non-test .ts/.tsx files changed at `root` against the Goal HEAD (tracked
 * changes and new untracked files) that use a glossary entry's forbidden synonym. Reads only.
 */
export const forbiddenExportsAt = Effect.fn("CardWiki.forbiddenExports")(function* (
  root: string,
  goalInstanceId: string,
  glossaryTerms: ReadonlyArray<GlossaryTerm>,
) {
  if (glossaryTerms.every((glossaryTerm) => glossaryTerm.forbiddenSynonyms.length === 0)) {
    return [];
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    runProcess({ command: "git", args: ["-C", root, ...args] }).pipe(
      Effect.map(({ stdout }) => lines(stdout)),
    );
  const changed = yield* git([
    "diff",
    "--name-only",
    "--relative",
    `refs/heads/${goalBranchName(goalInstanceId)}`,
  ]);
  const added = yield* git(["ls-files", "--others", "--exclude-standard"]);
  const candidates = Arr.dedupe([...changed, ...added]).filter(
    (file) => codeFile.test(file) && !testFile.test(file),
  );
  const files = yield* Effect.forEach(
    candidates,
    (file) =>
      Effect.gen(function* () {
        const full = path.join(root, file);
        if (!(yield* fs.exists(full))) return [];
        const module = yield* codeModuleOf(file, yield* fs.readFileString(full), noResolution);
        return [{ path: file, exports: module.exports }];
      }),
    { concurrency: 1 },
  );
  return checkGlossaryExports({ files: files.flat(), glossaryTerms }).forbidden;
});

/** The verifier's reason for forbidden exports. */
export const forbiddenExportsNote = (forbidden: ReadonlyArray<ForbiddenExport>): string =>
  [
    "Exports use a glossary term's forbidden synonym; rename them to the code term:",
    ...forbidden.map(
      (hit) =>
        `- ${hit.path}: ${hit.symbol} uses "${hit.matchedForbidden}"; use codeTerm "${hit.canonicalCodeTerm}" (${hit.domainTerm})`,
    ),
  ].join("\n");
