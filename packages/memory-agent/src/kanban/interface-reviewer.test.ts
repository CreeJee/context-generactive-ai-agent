import { Effect, Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { AdrStatus, type WikiView } from "../wiki/contracts.ts";
import {
  InterfaceReviewCallFailed,
  reviewDeclarations,
  type InterfaceReview,
  type InterfaceReviewCall,
} from "./interface-reviewer.ts";

const provenance = { source: "user" as const, quote: "q" };
const view: WikiView = {
  baseRevision: 1,
  goalInstanceId: null,
  domainPages: [
    {
      value: {
        slug: "glossary",
        title: "Glossary",
        summary: "terms",
        rules: [{ slug: "glossary", ruleId: "r1", body: "terms are bilingual", provenance }],
      },
      fromOverlay: false,
    },
  ],
  adrs: [],
  knowledgeArticles: [],
  glossaryTerms: [
    {
      value: {
        domainTerm: "단어사전",
        codeTerm: "Glossary",
        meaning: "bilingual terms",
        forbiddenSynonyms: ["Dictionary"],
        provenance,
      },
      fromOverlay: false,
    },
  ],
};
const emptyView: WikiView = { ...view, domainPages: [], glossaryTerms: [] };
const file = (exports: ReadonlyArray<string>) => ({
  path: "src/glossary.ts",
  declaration: `export declare const ${exports[0] ?? "x"}: () => number;`,
  exports,
});

const run = (
  answer: Effect.Effect<Option.Option<string>, InterfaceReviewCallFailed>,
  files: ReadonlyArray<ReturnType<typeof file>>,
  wiki: WikiView = view,
) => {
  const calls: Array<InterfaceReviewCall> = [];
  const result = Effect.runSync(
    reviewDeclarations(
      (call) => {
        calls.push(call);
        return answer;
      },
      { files, view: wiki, conversationModel: null },
    ),
  );
  return { result, calls };
};
const failureOf = (review: InterfaceReview) =>
  review._tag === "NotPassed" ? review.failure : undefined;
const reply = (text: string) => Effect.succeedSome(text);

describe("InterfaceReviewer", () => {
  it("rejects a forbidden export without a model call", () => {
    const { result, calls } = run(reply("{}"), [file(["loadDictionary"])]);
    expect(calls).toHaveLength(0);
    const failure = failureOf(result);
    expect(failure?._tag === "Rejected" ? failure.specCheck?.check : undefined).toBe("interface");
  });

  it("passes an empty wiki or a change without exports without a model call", () => {
    expect(run(reply("{}"), [file(["loadGlossary"])], emptyView)).toEqual({
      result: { _tag: "Passed" },
      calls: [],
    });
    expect(run(reply("{}"), [file([])])).toEqual({ result: { _tag: "Passed" }, calls: [] });
  });

  it("shows the whole glossary for unmapped exports and passes a wiki of only superseded ADRs", () => {
    const { calls } = run(reply('{"passed":true,"summary":"ok","issues":[]}'), [
      file(["fetchWidget"]),
    ]);
    expect(calls[0]?.prompt).toContain("Glossary -> 단어사전: bilingual terms");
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
      [file(["loadGlossary"])],
    );
    const failure = failureOf(rejected.result);
    expect(failure?._tag === "Rejected" ? failure.specCheck?.check : undefined).toBe("interface");
    expect(rejected.calls[0]?.prompt).toContain("Glossary -> 단어사전: bilingual terms");
    expect(rejected.calls[0]?.prompt).not.toContain("=> {");

    expect(
      run(reply('{"passed":true,"summary":"ok","issues":[]}'), [file(["loadGlossary"])]).result,
    ).toEqual({ _tag: "Passed" });
    expect(failureOf(run(reply("not json"), [file(["loadGlossary"])]).result)?._tag).toBe(
      "NoVerdict",
    );
    expect(
      failureOf(
        run(Effect.fail(InterfaceReviewCallFailed.make({})), [file(["loadGlossary"])]).result,
      )?._tag,
    ).toBe("Unavailable");
    expect(failureOf(run(Effect.succeedNone, [file(["loadGlossary"])]).result)?._tag).toBe(
      "ModelSelectionRequired",
    );
  });
});
