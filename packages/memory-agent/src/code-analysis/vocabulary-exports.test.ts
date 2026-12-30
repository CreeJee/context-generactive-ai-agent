import { describe, expect, it } from "vite-plus/test";
import { checkVocabularyExports } from "./vocabulary-exports.ts";

const vocabularyEntries = [
  {
    koreanName: "어휘",
    englishName: "Vocabulary",
    meaning: "bilingual terms",
    forbiddenSynonyms: ["term list", "Dictionary"],
    provenance: { source: "user" as const, quote: "q" },
  },
];

describe("checkVocabularyExports", () => {
  it("sorts exports into forbidden, canonical and unmapped", () => {
    const result = checkVocabularyExports({
      vocabularyEntries,
      files: [
        {
          path: "src/a.ts",
          exports: ["loadTermList", "user_dictionary_store", "VOCABULARYEntry", "termsListing"],
        },
      ],
    });
    expect(
      result.forbidden.map((hit) => [hit.symbol, hit.matchedForbidden, hit.englishName]),
    ).toEqual([
      ["loadTermList", "term list", "Vocabulary"],
      ["user_dictionary_store", "Dictionary", "Vocabulary"],
    ]);
    expect(result.canonical.map((hit) => hit.symbol)).toEqual(["VOCABULARYEntry"]);
    expect(result.unmapped).toEqual([{ path: "src/a.ts", symbol: "termsListing" }]);
  });
});
