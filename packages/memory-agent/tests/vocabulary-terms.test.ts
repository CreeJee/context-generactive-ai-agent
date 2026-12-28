import { Array as Arr, Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { maxVocabularyTerms, ProjectVocabularyTerms } from "../src/projects/vocabulary-terms.ts";
import { Projects } from "../src/projects/projects.ts";
import { callTool, failureCode } from "./support/run-tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

/** A project of its own, so the term list a test reads is the one it wrote. */
const freshProject = Effect.gen(function* () {
  const { base } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectory({ directory: base, prefix: "terms-" });
  return yield* (yield* Projects).add(root);
});

const card = {
  term: "Card",
  meaning: "One step of a Plan, run by one agent in a folder of its own.",
  source: "code" as const,
  reference: "src/workflow/card.ts CardStatus",
};

testAgent()("project terms", (it) => {
  it.effect("a list is kept per project, and letter case does not make another term", () =>
    Effect.gen(function* () {
      const project = yield* freshProject;
      const other = yield* freshProject;
      const terms = yield* ProjectVocabularyTerms;
      expect(yield* terms.list(project.id)).toEqual([]);
      yield* terms.change(project.id, {
        terms: [
          card,
          {
            term: "Goal",
            meaning: "What the user wants done.",
            forbiddenSynonyms: ["Objective"],
            source: "user",
            reference: '"Goal"',
          },
        ],
      });
      const corrected = { ...card, term: "card", meaning: "One unit of work on the board." };
      expect(
        yield* terms.change(project.id, { terms: [corrected], remove: ["GOAL", "Plan"] }),
      ).toEqual({ terms: [corrected], notListed: ["Plan"] });
      expect(yield* terms.list(other.id)).toEqual([]);
      // A corrected meaning keeps the forbidden synonyms unless the correction gives others.
      const forbidding = { ...corrected, forbiddenSynonyms: ["Ticket"] };
      yield* terms.change(project.id, { terms: [forbidding] });
      yield* terms.change(project.id, { terms: [card] });
      expect(yield* terms.list(project.id)).toEqual([{ ...card, forbiddenSynonyms: ["Ticket"] }]);
      yield* terms.change(project.id, { terms: [{ ...card, forbiddenSynonyms: [] }] });
      expect(yield* terms.list(project.id)).toEqual([card]);
    }),
  );

  it.effect("a list that would be too long is refused and stays as it was", () =>
    Effect.gen(function* () {
      const project = yield* freshProject;
      const terms = yield* ProjectVocabularyTerms;
      const tool = [terms.toolFor(project.id)];
      const numbered = (count: number, from = 0) =>
        Arr.makeBy(count, (index) => ({ ...card, term: `term ${from + index}` }));
      // The answer names what was saved, without the list or where each meaning was found.
      expect(
        yield* callTool(tool, "save_vocabulary", { terms: numbered(2), remove: ["Plan"] }),
      ).toEqual({ savedTerms: ["term 0", "term 1"], totalTerms: 2, notListed: ["Plan"] });
      yield* callTool(tool, "save_vocabulary", { terms: numbered(maxVocabularyTerms) });
      expect(
        yield* failureCode(
          callTool(tool, "save_vocabulary", { terms: numbered(1, maxVocabularyTerms) }),
        ),
      ).toBe("too_many_terms");
      expect(yield* terms.list(project.id)).toHaveLength(maxVocabularyTerms);
    }),
  );

  it.effect("a guess is not a source", () =>
    Effect.gen(function* () {
      const project = yield* freshProject;
      const tool = [(yield* ProjectVocabularyTerms).toolFor(project.id)];
      expect(
        yield* Effect.exit(
          callTool(tool, "save_vocabulary", { terms: [{ ...card, source: "assumed" }] }),
        ),
      ).toMatchObject({ _tag: "Failure" });
    }),
  );
});
