import { describe, expect, it } from "vite-plus/test";
import { checkGlossaryExports } from "./glossary-exports.ts";

const glossaryTerms = [
  {
    domainTerm: "단어사전",
    codeTerm: "Glossary",
    meaning: "bilingual terms",
    forbiddenSynonyms: ["term list", "Dictionary"],
    provenance: { source: "user" as const, quote: "q" },
  },
];

describe("checkGlossaryExports", () => {
  it("sorts exports into forbidden, canonical and unmapped", () => {
    const result = checkGlossaryExports({
      glossaryTerms,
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
