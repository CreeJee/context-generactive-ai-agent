import { Array as Arr, Effect, FileSystem, HashSet, Path } from "effect";
import { exportedNames, exportedNamesBefore } from "../resolver/code-graph.ts";
import type { ForbiddenExport } from "../resolver/contracts.ts";
import { checkVocabularyExports } from "../resolver/vocabulary-exports.ts";
import type { DomainQuestion } from "../questions/contracts.ts";
import { questionStatusText } from "../questions/markdown.ts";
import { nulSeparated, runProcess } from "../runtime/run-process.ts";
import { AdrStatus, type VocabularyTerm, type WikiView } from "../wiki/contracts.ts";
import { goalBranchName } from "./worktree.ts";

/**
 * The wiki in a card's run: the Goal's effective view as read-only context for the card's agent
 * and verifier, and the 어휘 export 검사 the verifier runs before its subagent.
 */

const listed = (title: string, items: ReadonlyArray<string>) =>
  items.length === 0 ? [] : [`${title}:`, ...items.map((item) => `- ${item}`)];

/**
 * The view as prompt text; "" for an empty view, so the prompt stays as it was. Its vocabulary is not
 * here: every run reads it in the project vocabulary (`projects/project-vocabulary.ts`).
 */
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
  const parts = [
    ...listed("Domain rules", rules),
    ...listed("Background knowledge (non-normative)", knowledge),
    ...listed("Architecture decisions", adrs),
  ];
  return parts.length === 0
    ? ""
    : ["Project wiki (read-only context; do not edit it):", ...parts].join("\n");
};

/**
 * The Goal's domain questions as prompt text: an open question is built with its default, an
 * answered one (also while reconciling or after merge) with the answer. "" without questions.
 */
export const questionContextText = (questions: ReadonlyArray<DomainQuestion>): string =>
  questions.length === 0
    ? ""
    : [
        "Domain questions (build what each line says):",
        ...questions.map(
          (question) =>
            `- ${question.questionId} ${question.question}: ${questionStatusText(question)}`,
        ),
      ].join("\n");

const codeFile = /\.tsx?$/;
const testFile = /(^|\/)(__tests__|tests)\/|\.(test|spec)\.tsx?$/;

/**
 * The names the change at `root` newly exports from non-test .ts/.tsx files, against the Goal commit
 * it holds (tracked changes and new untracked files), that use a vocabulary entry's forbidden synonym.
 * A name the changed files already exported is not the card's to answer for. Reads only.
 */
export const forbiddenExportsAt = Effect.fn("CardWiki.forbiddenExports")(function* (
  root: string,
  goalInstanceId: string,
  vocabularyTerms: ReadonlyArray<VocabularyTerm>,
) {
  if (vocabularyTerms.every((vocabularyTerm) => vocabularyTerm.forbiddenSynonyms.length === 0)) {
    return [];
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    runProcess({ command: "git", args: ["-C", root, ...args] }).pipe(
      Effect.map(({ stdout }) => nulSeparated(stdout)),
    );
  const changed = yield* git([
    "diff",
    "--name-only",
    "-z",
    "--relative",
    "--merge-base",
    `refs/heads/${goalBranchName(goalInstanceId)}`,
  ]);
  const added = yield* git(["ls-files", "-z", "--others", "--exclude-standard"]);
  const candidates = Arr.dedupe([...changed, ...added]).filter(
    (file) => codeFile.test(file) && !testFile.test(file),
  );
  const before = yield* exportedNamesBefore(root, goalBranchName(goalInstanceId));
  const files = yield* Effect.forEach(
    candidates,
    (file) =>
      Effect.gen(function* () {
        const full = path.join(root, file);
        if (!(yield* fs.exists(full))) return [];
        const names = yield* exportedNames(file, yield* fs.readFileString(full));
        return [{ path: file, exports: names.filter((name) => !HashSet.has(before, name)) }];
      }),
    { concurrency: 1 },
  );
  return checkVocabularyExports({ files: files.flat(), vocabularyTerms }).forbidden;
});

/** The verifier's reason for forbidden exports. */
export const forbiddenExportsNote = (forbidden: ReadonlyArray<ForbiddenExport>): string =>
  [
    "Exports use a vocabulary term's forbidden synonym; rename them to the code term:",
    ...forbidden.map(
      (hit) =>
        `- ${hit.path}: ${hit.symbol} uses "${hit.matchedForbidden}"; use codeTerm "${hit.canonicalCodeTerm}" (${hit.domainTerm})`,
    ),
  ].join("\n");
