import { Effect, Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { AdrStatus, type WikiView } from "../wiki/contracts.ts";
import {
  WikiRuleVerificationCallFailed,
  verifyDeclarations,
  type WikiRuleVerification,
  type WikiRuleVerificationCall,
} from "./wiki-rule-verification.ts";

const provenance = { source: "user" as const, quote: "q" };
const view: WikiView = {
  domainPages: [
    {
      value: {
        slug: "vocabulary",
        title: "Vocabulary",
        summary: "terms",
        rules: [{ slug: "vocabulary", ruleId: "r1", body: "terms are bilingual", provenance }],
      },
      fromOverlay: false,
    },
  ],
  adrs: [],
  knowledgeArticles: [],
  vocabularyEntries: [
    {
      value: {
        koreanName: "어휘",
        englishName: "Vocabulary",
        meaning: "bilingual terms",
        forbiddenSynonyms: ["Dictionary"],
        provenance,
      },
      fromOverlay: false,
    },
  ],
};
const emptyView: WikiView = { ...view, domainPages: [], vocabularyEntries: [] };
const file = (exports: ReadonlyArray<string>, addedExports = exports) => ({
  path: "src/vocabulary.ts",
  declaration: `export declare const ${exports[0] ?? "x"}: () => number;`,
  exports,
  addedExports,
});

const run = (
  answer: Effect.Effect<Option.Option<string>, WikiRuleVerificationCallFailed>,
  files: ReadonlyArray<ReturnType<typeof file>>,
  wiki: WikiView = view,
) => {
  const calls: Array<WikiRuleVerificationCall> = [];
  const result = Effect.runSync(
    verifyDeclarations(
      (call) => {
        calls.push(call);
        return answer;
      },
      { files, view: wiki, conversationModel: null },
    ),
  );
  return { result, calls };
};
const failureOf = (review: WikiRuleVerification) =>
  review._tag === "NotPassed" ? review.failure : undefined;
const reply = (text: string) => Effect.succeedSome(text);

describe("WikiRuleVerifier", () => {
  it("rejects a forbidden export without a model call", () => {
    const { result, calls } = run(reply("{}"), [file(["loadDictionary"])]);
    expect(calls).toHaveLength(0);
    const failure = failureOf(result);
    expect(failure?._tag === "Rejected" ? failure.specVerification?.verification : undefined).toBe(
      "wiki_rule",
    );
  });

  it("asks the model about a file whose forbidden name was there before the change", () => {
    const { result, calls } = run(reply('{"passed":true,"summary":"ok","issues":[]}'), [
      file(["loadDictionary", "loadVocabulary"], ["loadVocabulary"]),
    ]);
    expect(calls).toHaveLength(1);
    expect(result).toEqual({ _tag: "Passed" });
  });

  it("passes an empty wiki or a change without exports without a model call", () => {
    expect(run(reply("{}"), [file(["loadVocabulary"])], emptyView)).toEqual({
      result: { _tag: "Passed" },
      calls: [],
    });
    expect(run(reply("{}"), [file([])])).toEqual({ result: { _tag: "Passed" }, calls: [] });
  });

  it("shows the whole vocabulary for unmapped exports and passes a wiki of only superseded ADRs", () => {
    const { calls } = run(reply('{"passed":true,"summary":"ok","issues":[]}'), [
      file(["fetchWidget"]),
    ]);
    expect(calls[0]?.prompt).toContain("Vocabulary -> 어휘: bilingual terms");
    const superseded: WikiView = {
      ...emptyView,
      adrs: [
        {
          value: {
            adrId: "ADR-1",
            title: "t",
            status: AdrStatus.cases.superseded.make({ supersededBy: "ADR-2" }),
            problem: "p",
            decision: "d",
            rejectedAlternatives: [],
            invariants: [],
            relatedDomainSlugs: [],
            modulePaths: [],
          },
          fromOverlay: false,
        },
      ],
    };
    expect(run(reply("{}"), [file(["fetchWidget"])], superseded)).toEqual({
      result: { _tag: "Passed" },
      calls: [],
    });
  });

  it("follows the model's answer and leaves unreadable or failed calls undecided", () => {
    const rejected = run(
      reply('{"passed":false,"summary":"bad","issues":[{"path":"p","symbol":"s","reason":"r"}]}'),
      [file(["loadVocabulary"])],
    );
    const failure = failureOf(rejected.result);
    expect(failure?._tag === "Rejected" ? failure.specVerification?.verification : undefined).toBe(
      "wiki_rule",
    );
    expect(rejected.calls[0]?.prompt).toContain("Vocabulary -> 어휘: bilingual terms");
    expect(rejected.calls[0]?.prompt).not.toContain("=> {");

    expect(
      run(reply('{"passed":true,"summary":"ok","issues":[]}'), [file(["loadVocabulary"])]).result,
    ).toEqual({ _tag: "Passed" });
    expect(failureOf(run(reply("not json"), [file(["loadVocabulary"])]).result)?._tag).toBe(
      "NoVerdict",
    );
    expect(
      failureOf(
        run(Effect.fail(WikiRuleVerificationCallFailed.make({})), [file(["loadVocabulary"])])
          .result,
      )?._tag,
    ).toBe("Unavailable");
    expect(failureOf(run(Effect.succeedNone, [file(["loadVocabulary"])]).result)?._tag).toBe(
      "ModelSelectionRequired",
    );
  });
});
