import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vite-plus/test";
import {
  forbiddenExportsAt,
  forbiddenExportsNote,
  questionContextText,
  wikiContextText,
} from "../../src/goal-board/goal-task-wiki.ts";
import type { WikiVocabularyEntry, WikiView } from "../../src/wiki/contracts.ts";

const provenance = { source: "user", quote: "said so" } as const;
const entry: WikiVocabularyEntry = {
  koreanName: "주문",
  englishName: "order",
  meaning: "a purchase",
  forbiddenSynonyms: ["purchase"],
  provenance,
};

const emptyView: WikiView = {
  domainPages: [],
  knowledgeArticles: [],
  adrs: [],
  vocabularyEntries: [],
};

describe("questionContextText", () => {
  const question = {
    questionId: "q1",
    recipientRole: "기획자",
    origin: "new_spec",
    question: "환불 기간은?",
    context: "",
    choices: [],
    defaultChoiceId: "d7",
    defaultRationale: "",
    affectedRuleIds: [],
    affectedGoalTaskIds: [],
    number: 1,
    answer: null,
  } as const;
  it("shows the default for open questions, the answer for answered ones, and nothing without questions", () => {
    expect(questionContextText([])).toBe("");
    const text = questionContextText([
      question,
      {
        ...question,
        questionId: "q2",
        number: 2,
        answer: { choiceId: "d30", resolution: "reconciling", answeredAt: "2026-12-18" },
      },
    ]);
    expect(text).toContain("q1 환불 기간은?: 미응답 — 기본값(d7)으로 구현");
    expect(text).toContain("q2 환불 기간은?: 확정 응답(d30)");
  });
});

describe("wikiContextText", () => {
  it("is empty for an empty view and summarizes rules and ADRs, leaving the vocabulary to the run's own", () => {
    expect(wikiContextText(emptyView)).toBe("");
    const text = wikiContextText({
      ...emptyView,
      domainPages: [
        {
          fromOverlay: false,
          value: {
            slug: "order",
            title: "주문",
            summary: "요약",
            rules: [{ slug: "order", ruleId: "R1", body: "주문은 취소할 수 있다", provenance }],
          },
        },
      ],
      adrs: [
        {
          fromOverlay: true,
          value: {
            adrId: "ADR-1",
            title: "Store",
            status: { _tag: "accepted" },
            problem: "p",
            decision: "Use SQLite",
            rejectedAlternatives: [],
            invariants: ["one writer"],
            relatedDomainSlugs: [],
            modulePaths: [],
          },
        },
      ],
      vocabularyEntries: [{ fromOverlay: false, value: entry }],
    });
    expect(text).toContain("R1: 주문은 취소할 수 있다");
    expect(text).toContain("Use SQLite");
    expect(text).toContain("one writer");
    expect(text).not.toContain("purchase");
  });

  it("leaves out superseded ADRs", () => {
    const adr = (adrId: string, accepted: boolean) => ({
      fromOverlay: false,
      value: {
        adrId,
        title: adrId,
        status: accepted
          ? { _tag: "accepted" as const }
          : { _tag: "superseded" as const, supersededBy: "ADR-2" },
        problem: "p",
        decision: `decision of ${adrId}`,
        rejectedAlternatives: [],
        invariants: [`invariant of ${adrId}`],
        relatedDomainSlugs: [],
        modulePaths: [],
      },
    });
    const text = wikiContextText({ ...emptyView, adrs: [adr("ADR-1", false), adr("ADR-2", true)] });
    expect(text).toContain("decision of ADR-2");
    expect(text).not.toContain("ADR-1");
  });
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

/** A repository on Goal branch g1, with `committed` in it, whose working tree holds `files` on top. */
const worktree = (files: Record<string, string>, committed: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const write = Effect.forEach(
      ([file, text]: readonly [string, string]) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }),
          () => fs.writeFileString(path.join(root, file), text),
        ),
      { concurrency: 1 },
    );
    yield* write(Object.entries({ "base.ts": "export const purchaseOld = 1;\n", ...committed }));
    yield* git(root, "init", "-q", "-b", "ctx/goal/g1");
    yield* git(root, "add", "-A");
    yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    yield* write(Object.entries(files));
    return root;
  });

layer(NodeServices.layer)((it) => {
  it.effect("finds forbidden exports in changed non-test files only", () =>
    Effect.gen(function* () {
      const root = yield* worktree({
        "src/cart.ts": "export const purchaseTotal = 1;\nexport const orderId = 2;\n",
        "src/cart.test.ts": "export const purchaseFixture = 1;\n",
      });
      const forbidden = yield* forbiddenExportsAt(root, "g1", [entry]);
      expect(forbidden.map(({ path, symbol }) => [path, symbol])).toEqual([
        ["src/cart.ts", "purchaseTotal"],
      ]);
      const note = forbiddenExportsNote(forbidden);
      expect(note).toContain("src/cart.ts");
      expect(note).toContain("purchaseTotal");
      expect(note).toContain('"order"');
    }),
  );

  it.effect("asks only for the names the Goal task adds, also when it moves an old one", () =>
    Effect.gen(function* () {
      const root = yield* worktree({
        "base.ts": "export const purchaseNew = 2;\n",
        "src/moved.ts": "export const purchaseOld = 1;\n",
      });
      const forbidden = yield* forbiddenExportsAt(root, "g1", [entry]);
      expect(forbidden.map(({ path, symbol }) => [path, symbol])).toEqual([
        ["base.ts", "purchaseNew"],
      ]);
    }),
  );

  it.effect("asks for a name the code takes from a test, not for one another module gave", () =>
    Effect.gen(function* () {
      const root = yield* worktree(
        {
          "src/all.ts": [
            'export { purchaseLine } from "./lines.ts";',
            'export { purchaseLine as purchaseAlias } from "./lines.ts";',
            "",
          ].join("\n"),
          "src/used.ts": [
            'import { purchaseLine as line } from "./lines.ts";',
            "export { line as purchaseLine, line as purchaseUsed };",
            "",
          ].join("\n"),
          "src/cart.test.ts": "export const other = 1;\n",
          "src/cart.ts": "export const { a: purchaseFixture, ...purchaseRest } = { a: 1 };\n",
        },
        {
          "src/all.ts": 'export * from "./lines.ts";\n',
          "src/cart.test.ts": "export const purchaseFixture = 1;\n",
          "src/lines.ts": "export const purchaseLine = 1;\n",
        },
      );
      const forbidden = yield* forbiddenExportsAt(root, "g1", [entry]);
      expect(forbidden.map(({ path, symbol }) => [path, symbol])).toEqual([
        ["src/all.ts", "purchaseAlias"],
        ["src/cart.ts", "purchaseFixture"],
        ["src/cart.ts", "purchaseRest"],
        ["src/used.ts", "purchaseUsed"],
      ]);
    }),
  );

  it.effect("passes test files, built files and unmapped exports", () =>
    Effect.gen(function* () {
      const root = yield* worktree({
        "src/other.ts": "export const shipping = 1;\n",
        "tests/x.test.ts": "export const purchaseCase = 1;\n",
        "dist/out.ts": "export const purchaseOut = 1;\n",
      });
      expect(yield* forbiddenExportsAt(root, "g1", [entry])).toEqual([]);
    }),
  );
});
