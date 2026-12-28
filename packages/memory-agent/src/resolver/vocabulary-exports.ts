import type { VocabularyTerm } from "../wiki/contracts.ts";
import type {
  CanonicalExport,
  ExportSymbol,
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
 * forbidden synonym's tokens appear as a contiguous run, canonical when a codeTerm's tokens do,
 * unmapped when neither does. Pure.
 */
export const checkVocabularyExports = (input: {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly exports: ReadonlyArray<ExportSymbol>;
  }>;
  readonly vocabularyTerms: ReadonlyArray<VocabularyTerm>;
}): VocabularyExportCheck => {
  const symbols = input.files.flatMap((file) =>
    file.exports.map((symbol) => ({
      path: file.path,
      symbol: symbol.name,
      tokens: identifierTokens(symbol.name),
    })),
  );
  const forbidden: ReadonlyArray<ForbiddenExport> = symbols.flatMap(({ path, symbol, tokens }) =>
    input.vocabularyTerms.flatMap((entry) =>
      entry.forbiddenSynonyms
        .filter((synonym) => containsRun(tokens, identifierTokens(synonym)))
        .map((synonym) => ({
          path,
          symbol,
          matchedForbidden: synonym,
          domainTerm: entry.domainTerm,
          canonicalCodeTerm: entry.codeTerm,
        })),
    ),
  );
  const canonical: ReadonlyArray<CanonicalExport> = symbols.flatMap(({ path, symbol, tokens }) =>
    input.vocabularyTerms
      .filter((entry) => containsRun(tokens, identifierTokens(entry.codeTerm)))
      .map((entry) => ({ path, symbol, codeTerm: entry.codeTerm, domainTerm: entry.domainTerm })),
  );
  const mapped = (path: string, symbol: string) =>
    forbidden.some((hit) => hit.path === path && hit.symbol === symbol) ||
    canonical.some((hit) => hit.path === path && hit.symbol === symbol);
  const unmapped: ReadonlyArray<UnmappedExport> = symbols
    .filter(({ path, symbol }) => !mapped(path, symbol))
    .map(({ path, symbol }) => ({ path, symbol }));
  return { forbidden, canonical, unmapped };
};
