import type { WikiVocabularyEntry } from "../wiki/contracts.ts";
import type {
  CanonicalExport,
  ForbiddenExport,
  VocabularyExportCheck,
  UnmappedExport,
} from "./contracts.ts";

/**
 * Splits an identifier into lower-cased word tokens: PascalCase, camelCase and snake_case,
 * keeping a run of capitals as one acronym (`HTTPServer` → `http`, `server`).
 */
const identifierTokens = (identifier: string): ReadonlyArray<string> =>
  (identifier.match(/[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g) ?? []).map((token) =>
    token.toLowerCase(),
  );

const containsRun = (haystack: ReadonlyArray<string>, needle: ReadonlyArray<string>): boolean =>
  needle.length > 0 &&
  haystack.some((_, start) => needle.every((token, offset) => haystack[start + offset] === token));

/**
 * Sorts the export identifiers of changed files against the vocabulary: forbidden when a
 * forbidden synonym's tokens appear as a contiguous run, canonical when an English name's tokens
 * do, unmapped when neither does. Pure.
 */
export const checkVocabularyExports = (input: {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly exports: ReadonlyArray<string>;
  }>;
  readonly vocabularyEntries: ReadonlyArray<WikiVocabularyEntry>;
}): VocabularyExportCheck => {
  const symbols = input.files.flatMap((file) =>
    file.exports.map((symbol) => ({
      path: file.path,
      symbol,
      tokens: identifierTokens(symbol),
    })),
  );
  const forbidden: ReadonlyArray<ForbiddenExport> = symbols.flatMap(({ path, symbol, tokens }) =>
    input.vocabularyEntries.flatMap((entry) =>
      entry.forbiddenSynonyms
        .filter((synonym) => containsRun(tokens, identifierTokens(synonym)))
        .map((synonym) => ({
          path,
          symbol,
          matchedForbidden: synonym,
          koreanName: entry.koreanName,
          englishName: entry.englishName,
        })),
    ),
  );
  const canonical: ReadonlyArray<CanonicalExport> = symbols.flatMap(({ path, symbol, tokens }) =>
    input.vocabularyEntries
      .filter((entry) => containsRun(tokens, identifierTokens(entry.englishName)))
      .map((entry) => ({
        path,
        symbol,
        englishName: entry.englishName,
        koreanName: entry.koreanName,
      })),
  );
  const mapped = (path: string, symbol: string) =>
    forbidden.some((hit) => hit.path === path && hit.symbol === symbol) ||
    canonical.some((hit) => hit.path === path && hit.symbol === symbol);
  const unmapped: ReadonlyArray<UnmappedExport> = symbols
    .filter(({ path, symbol }) => !mapped(path, symbol))
    .map(({ path, symbol }) => ({ path, symbol }));
  return { forbidden, canonical, unmapped };
};
