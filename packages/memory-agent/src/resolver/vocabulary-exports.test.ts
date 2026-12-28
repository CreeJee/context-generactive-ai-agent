import { describe, expect, it } from "vite-plus/test";
import { checkVocabularyExports } from "./vocabulary-exports.ts";

const vocabularyTerms = [
  {
    domainTerm: "어휘",
    codeTerm: "Vocabulary",
    meaning: "bilingual terms",
    forbiddenSynonyms: ["term list", "Dictionary"],
    provenance: { source: "user" as const, quote: "q" },
  },
];

describe("checkVocabularyExports", () => {
  it("sorts exports into forbidden, canonical and unmapped", () => {
    const result = checkVocabularyExports({
      vocabularyTerms,
      files: [
        {
          path: "src/a.ts",
          exports: [
            { name: "loadTermList", kind: "value" },
            { name: "user_dictionary_store", kind: "value" },
            { name: "VOCABULARYEntry", kind: "type" },
            { name: "termsListing", kind: "value" },
          ],
        },
      ],
    });
    expect(
      result.forbidden.map((hit) => [hit.symbol, hit.matchedForbidden, hit.canonicalCodeTerm]),
    ).toEqual([
      ["loadTermList", "term list", "Vocabulary"],
      ["user_dictionary_store", "Dictionary", "Vocabulary"],
    ]);
    expect(result.canonical.map((hit) => hit.symbol)).toEqual(["VOCABULARYEntry"]);
    expect(result.unmapped).toEqual([{ path: "src/a.ts", symbol: "termsListing" }]);
  });
});
