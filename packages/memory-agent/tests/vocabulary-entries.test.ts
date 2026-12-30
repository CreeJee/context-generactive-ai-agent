import { Array as Arr, Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { optionalProperty } from "../src/optional-property.ts";
import { ProjectVocabulary } from "../src/projects/project-vocabulary.ts";
import { ProjectVocabularyCommand } from "../src/projects/vocabulary-command.ts";
import { Projects } from "../src/projects/projects.ts";
import { Wiki } from "../src/wiki/wiki.ts";
import { callTool, failureCode } from "./support/run-tools.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

/** A project of its own, so the vocabulary a test reads is the one it wrote. */
const freshProject = Effect.gen(function* () {
  const { base } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectory({ directory: base, prefix: "vocabulary-" });
  return yield* (yield* Projects).add(root);
});

const goalTask = {
  koreanName: "Goal task",
  meaning: "One step of a Plan, run by one agent in a folder of its own.",
  source: "code" as const,
  reference: "src/goals/goal-task.ts GoalTaskStatus",
};

const goalTaskEntry = {
  koreanName: "Goal task",
  englishName: null,
  meaning: goalTask.meaning,
  forbiddenSynonyms: [],
};

const assumption = {
  koreanName: "에이전트 가정",
  meaning: "What the agent decided without the user.",
  source: "user" as const,
  reference: "said so",
};

testAgent()("edit_vocabulary", (it) => {
  it.effect("a vocabulary is kept per project, and letter case does not make another entry", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const other = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      expect(yield* vocabulary.read(id)).toEqual([]);
      const goal = { ...goalTask, koreanName: "Goal", forbiddenSynonyms: ["Objective"] };
      yield* vocabulary.save(id, { entries: [goalTask, goal] });
      const corrected = {
        ...goalTask,
        koreanName: "goal task",
        meaning: "One unit of work on the board.",
      };
      expect(
        yield* vocabulary.save(id, { entries: [corrected], remove: ["GOAL", "Plan"] }),
      ).toEqual({
        savedEntries: ["goal task"],
        totalEntries: 1,
        notListed: ["Plan"],
      });
      expect(yield* vocabulary.read(id)).toEqual([
        { ...goalTaskEntry, koreanName: "goal task", meaning: corrected.meaning },
      ]);
      expect(yield* vocabulary.read(other.id)).toEqual([]);
      // A corrected meaning keeps the forbidden synonyms unless the correction gives others.
      yield* vocabulary.save(id, { entries: [{ ...corrected, forbiddenSynonyms: ["Ticket"] }] });
      yield* vocabulary.save(id, { entries: [goalTask] });
      expect(yield* vocabulary.read(id)).toEqual([
        { ...goalTaskEntry, forbiddenSynonyms: ["Ticket"] },
      ]);
      yield* vocabulary.save(id, { entries: [{ ...goalTask, forbiddenSynonyms: [] }] });
      expect(yield* vocabulary.read(id)).toEqual([goalTaskEntry]);
    }),
  );

  it.effect("a word and its name in English listed as two entries become one", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const tool = [vocabulary.toolFor(id)];
      yield* vocabulary.save(id, {
        entries: [
          goalTask,
          { ...assumption, forbiddenSynonyms: ["guess"] },
          { ...assumption, koreanName: "AgentAssumption" },
        ],
      });
      const named = { ...assumption, englishName: "AgentAssumption" };
      expect(yield* failureCode(callTool(tool, "edit_vocabulary", { entries: [named] }))).toBe(
        "name_taken",
      );
      expect(yield* vocabulary.read(id)).toHaveLength(3);

      expect(
        yield* callTool(tool, "edit_vocabulary", { entries: [named], remove: ["AgentAssumption"] }),
      ).toEqual({ savedEntries: ["에이전트 가정"], totalEntries: 2 });
      const entry = {
        koreanName: "에이전트 가정",
        englishName: "AgentAssumption",
        meaning: assumption.meaning,
        forbiddenSynonyms: ["guess"],
      };
      expect(yield* vocabulary.read(id)).toEqual([goalTaskEntry, entry]);
      expect((yield* (yield* Wiki).readBase(id)).vocabularyEntries).toMatchObject([
        {
          value: { koreanName: "에이전트 가정", provenance: { source: "user", quote: "said so" } },
        },
      ]);

      // Corrected by either name, it stays one word with both.
      yield* vocabulary.save(id, { entries: [{ ...assumption, meaning: "A corrected meaning." }] });
      const byEnglishName = {
        ...assumption,
        koreanName: "agentAssumption",
        meaning: "Corrected again.",
      };
      expect(
        yield* vocabulary.save(id, {
          entries: [{ ...byEnglishName, forbiddenSynonyms: ["가정"] }],
        }),
      ).toEqual({ savedEntries: ["에이전트 가정"], totalEntries: 2 });
      expect(yield* vocabulary.read(id)).toEqual([
        goalTaskEntry,
        { ...entry, meaning: "Corrected again.", forbiddenSynonyms: ["가정"] },
      ]);
      // Taken off and saved again in one call, it keeps nothing it had.
      yield* vocabulary.save(id, { entries: [assumption], remove: ["AgentAssumption"] });
      expect(yield* vocabulary.read(id)).toEqual([
        goalTaskEntry,
        { ...goalTaskEntry, koreanName: "에이전트 가정", meaning: assumption.meaning },
      ]);
      // Either name takes a word off.
      yield* vocabulary.save(id, { entries: [named] });
      expect(yield* vocabulary.save(id, { remove: ["agentassumption"] })).toEqual({
        savedEntries: [],
        totalEntries: 1,
      });
      expect(yield* vocabulary.read(id)).toEqual([goalTaskEntry]);
    }),
  );

  it.effect("letter case beyond ASCII does not make another word", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      yield* vocabulary.save(id, { entries: [{ ...goalTask, koreanName: "État" }] });
      yield* vocabulary.save(id, { entries: [{ ...goalTask, koreanName: "état" }] });
      expect(yield* vocabulary.read(id)).toEqual([{ ...goalTaskEntry, koreanName: "état" }]);
    }),
  );

  it.effect("a document a wiki word's meaning was found in stays named", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const page = { source: "document" as const, reference: "docs/vocabulary.md" };
      yield* (yield* ProjectVocabulary).save(id, {
        entries: [{ ...assumption, ...page, englishName: "AgentAssumption" }],
      });
      expect((yield* (yield* Wiki).readBase(id)).vocabularyEntries).toMatchObject([
        { value: { provenance: { source: "user", quote: "document: docs/vocabulary.md" } } },
      ]);
    }),
  );

  it.effect("two words with one name between them in the same call are refused", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const first = { ...assumption, englishName: "assumption" };
      const refused = (second: string, englishName?: string) =>
        failureCode(
          vocabulary.save(id, {
            entries: [
              first,
              {
                ...assumption,
                koreanName: second,
                ...optionalProperty("englishName", englishName),
              },
            ],
          }),
        );
      expect(yield* refused("추정", "Assumption")).toBe("name_taken");
      expect(yield* refused("Assumption")).toBe("name_taken");
      expect(yield* vocabulary.read(id)).toEqual([]);
    }),
  );

  it.effect("the vocabulary can grow beyond a single tool call and still be edited by hand", () =>
    Effect.gen(function* () {
      const { id } = yield* freshProject;
      const vocabulary = yield* ProjectVocabulary;
      const tool = [vocabulary.toolFor(id)];
      const numbered = (count: number, from = 0) =>
        Arr.makeBy(count, (index) => ({ ...goalTask, koreanName: `word ${from + index}` }));
      // The answer names what was saved, without the list or where each meaning was found.
      expect(
        yield* callTool(tool, "edit_vocabulary", { entries: numbered(2), remove: ["Plan"] }),
      ).toEqual({ savedEntries: ["word 0", "word 1"], totalEntries: 2, notListed: ["Plan"] });
      const batch = numbered(500, 2);
      expect(yield* callTool(tool, "edit_vocabulary", { entries: batch })).toMatchObject({
        totalEntries: 502,
      });
      const updated = yield* vocabulary.edit(
        id,
        ProjectVocabularyCommand.cases.save.make({ ...goalTaskEntry, englishName: "GoalTask" }),
      );
      expect(updated).toHaveLength(503);
      expect(yield* vocabulary.promptForExternalAgent(id)).toContain("word 501");
      expect(
        yield* callTool(tool, "edit_vocabulary", {
          remove: batch.map((entry) => entry.koreanName),
        }),
      ).toEqual({ savedEntries: [], totalEntries: 3 });
    }),
  );

  it.effect("a guess is not a source", () =>
    Effect.gen(function* () {
      const project = yield* freshProject;
      const tool = [(yield* ProjectVocabulary).toolFor(project.id)];
      expect(
        yield* Effect.exit(
          callTool(tool, "edit_vocabulary", { entries: [{ ...goalTask, source: "assumed" }] }),
        ),
      ).toMatchObject({ _tag: "Failure" });
    }),
  );
});
