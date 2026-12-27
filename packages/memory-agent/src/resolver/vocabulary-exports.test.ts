import { describe, expect, it } from "vite-plus/test";
import { checkVocabularyExports } from "./vocabulary-exports.ts";

const vocabularyTerms = [
  {
    domainTerm: "어휘",
    codeTerm: "Glossary",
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
            { name: "GLOSSARYEntry", kind: "type" },
            { name: "termsListing", kind: "value" },
          ],
        },
      ],
    });
    expect(
      result.forbidden.map((hit) => [hit.symbol, hit.matchedForbidden, hit.canonicalCodeTerm]),
    ).toEqual([
      ["loadTermList", "term list", "Glossary"],
      ["user_dictionary_store", "Dictionary", "Glossary"],
    ]);
    expect(result.canonical.map((hit) => hit.symbol)).toEqual(["GLOSSARYEntry"]);
    expect(result.unmapped).toEqual([{ path: "src/a.ts", symbol: "termsListing" }]);
  });
});
