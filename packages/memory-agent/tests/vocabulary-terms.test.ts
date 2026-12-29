import { Array as Arr, Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { optionalProperty } from "../src/optional-property.ts";
import { ProjectVocabulary } from "../src/projects/project-vocabulary.ts";
import { maxVocabularyTerms } from "../src/projects/vocabulary-terms.ts";
import { Projects } from "../src/projects/projects.ts";
import { Wiki } from "../src/wiki/wiki.ts";
import { callTool, failureCode } from "./support/run-tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

/** A project of its own, so the vocabulary a test reads is the one it wrote. */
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

const cardEntry = { term: "Card", codeTerm: null, meaning: card.meaning, forbiddenSynonyms: [] };

const assumption = {
  term: "에이전트 가정",
  meaning: "What the agent decided without the user.",
  source: "user" as const,
  reference: "said so",
};

testAgent()("save_vocabulary", (it) => {
  it.effect("a list is kept per project, and letter case does not make another term", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const other = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      expect(yield* vocabulary.read(id)).toEqual([]);
      const goal = { ...card, term: "Goal", forbiddenSynonyms: ["Objective"] };
      yield* vocabulary.save(id, { terms: [card, goal] });
      const corrected = { ...card, term: "card", meaning: "One unit of work on the board." };
      expect(yield* vocabulary.save(id, { terms: [corrected], remove: ["GOAL", "Plan"] })).toEqual({
        savedTerms: ["card"],
        totalTerms: 1,
        notListed: ["Plan"],
      });
      expect(yield* vocabulary.read(id)).toEqual([
        { ...cardEntry, term: "card", meaning: corrected.meaning },
      ]);
      expect(yield* vocabulary.read(other.id)).toEqual([]);
      // A corrected meaning keeps the forbidden synonyms unless the correction gives others.
      yield* vocabulary.save(id, { terms: [{ ...corrected, forbiddenSynonyms: ["Ticket"] }] });
      yield* vocabulary.save(id, { terms: [card] });
      expect(yield* vocabulary.read(id)).toEqual([{ ...cardEntry, forbiddenSynonyms: ["Ticket"] }]);
      yield* vocabulary.save(id, { terms: [{ ...card, forbiddenSynonyms: [] }] });
      expect(yield* vocabulary.read(id)).toEqual([cardEntry]);
    }),
  );

  it.effect("a term and its name in English listed as two words become one", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const tool = [vocabulary.toolFor(id)];
      yield* vocabulary.save(id, {
        terms: [
          card,
          { ...assumption, forbiddenSynonyms: ["guess"] },
          { ...assumption, term: "AgentAssumption" },
        ],
      });
      const named = { ...assumption, codeTerm: "AgentAssumption" };
      expect(yield* failureCode(callTool(tool, "save_vocabulary", { terms: [named] }))).toBe(
        "name_taken",
      );
      expect(yield* vocabulary.read(id)).toHaveLength(3);

      expect(
        yield* callTool(tool, "save_vocabulary", { terms: [named], remove: ["AgentAssumption"] }),
      ).toEqual({ savedTerms: ["에이전트 가정"], totalTerms: 2 });
      const entry = {
        term: "에이전트 가정",
        codeTerm: "AgentAssumption",
        meaning: assumption.meaning,
        forbiddenSynonyms: ["guess"],
      };
      expect(yield* vocabulary.read(id)).toEqual([cardEntry, entry]);
      expect((yield* (yield* Wiki).readBase(id)).vocabularyTerms).toMatchObject([
        {
          value: { domainTerm: "에이전트 가정", provenance: { source: "user", quote: "said so" } },
        },
      ]);

      // Corrected by either name, it stays one word with both.
      yield* vocabulary.save(id, { terms: [{ ...assumption, meaning: "A corrected meaning." }] });
      const byEnglishName = { ...assumption, term: "agentAssumption", meaning: "Corrected again." };
      expect(
        yield* vocabulary.save(id, { terms: [{ ...byEnglishName, forbiddenSynonyms: ["가정"] }] }),
      ).toEqual({ savedTerms: ["에이전트 가정"], totalTerms: 2 });
      expect(yield* vocabulary.read(id)).toEqual([
        cardEntry,
        { ...entry, meaning: "Corrected again.", forbiddenSynonyms: ["가정"] },
      ]);
      // Taken off and saved again in one call, it keeps nothing it had.
      yield* vocabulary.save(id, { terms: [assumption], remove: ["AgentAssumption"] });
      expect(yield* vocabulary.read(id)).toEqual([
        cardEntry,
        { ...cardEntry, term: "에이전트 가정", meaning: assumption.meaning },
      ]);
      // Either name takes a word off.
      yield* vocabulary.save(id, { terms: [named] });
      expect(yield* vocabulary.save(id, { remove: ["agentassumption"] })).toEqual({
        savedTerms: [],
        totalTerms: 1,
      });
      expect(yield* vocabulary.read(id)).toEqual([cardEntry]);
    }),
  );

  it.effect("letter case beyond ASCII does not make another word", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      yield* vocabulary.save(id, { terms: [{ ...card, term: "État" }] });
      yield* vocabulary.save(id, { terms: [{ ...card, term: "état" }] });
      expect(yield* vocabulary.read(id)).toEqual([{ ...cardEntry, term: "état" }]);
    }),
  );

  it.effect("a document a wiki word's meaning was found in stays named", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const page = { source: "document" as const, reference: "docs/vocabulary.md" };
      yield* (yield* ProjectVocabulary).save(id, {
        terms: [{ ...assumption, ...page, codeTerm: "AgentAssumption" }],
      });
      expect((yield* (yield* Wiki).readBase(id)).vocabularyTerms).toMatchObject([
        { value: { provenance: { source: "user", quote: "document: docs/vocabulary.md" } } },
      ]);
    }),
  );

  it.effect("two words with one name between them in the same call are refused", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const first = { ...assumption, codeTerm: "assumption" };
      const refused = (second: string, codeTerm?: string) =>
        failureCode(
          vocabulary.save(id, {
            terms: [
              first,
              { ...assumption, term: second, ...optionalProperty("codeTerm", codeTerm) },
            ],
          }),
        );
      expect(yield* refused("추정", "Assumption")).toBe("name_taken");
      expect(yield* refused("Assumption")).toBe("name_taken");
      expect(yield* vocabulary.read(id)).toEqual([]);
    }),
  );

  it.effect("a list that would be too long is refused and stays as it was", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const tool = [vocabulary.toolFor(id)];
      const numbered = (count: number, from = 0) =>
        Arr.makeBy(count, (index) => ({ ...card, term: `term ${from + index}` }));
      // The answer names what was saved, without the list or where each meaning was found.
      expect(
        yield* callTool(tool, "save_vocabulary", { terms: numbered(2), remove: ["Plan"] }),
      ).toEqual({ savedTerms: ["term 0", "term 1"], totalTerms: 2, notListed: ["Plan"] });
      yield* callTool(tool, "save_vocabulary", { terms: numbered(maxVocabularyTerms) });
      const [oneMore] = numbered(1, maxVocabularyTerms);
      expect(yield* failureCode(vocabulary.save(id, { terms: [oneMore] }))).toBe("too_many_terms");
      // A word with a name in English counts too, though the wiki keeps it.
      expect(
        yield* failureCode(vocabulary.save(id, { terms: [{ ...oneMore, codeTerm: "oneMore" }] })),
      ).toBe("too_many_terms");
      expect(yield* vocabulary.read(id)).toHaveLength(maxVocabularyTerms);
    }),
  );

  it.effect("a guess is not a source", () =>
    Effect.gen(function* () {
      const project = yield* freshProject;
      const tool = [(yield* ProjectVocabulary).toolFor(project.id)];
      expect(
        yield* Effect.exit(
          callTool(tool, "save_vocabulary", { terms: [{ ...card, source: "assumed" }] }),
        ),
      ).toMatchObject({ _tag: "Failure" });
    }),
  );
});
