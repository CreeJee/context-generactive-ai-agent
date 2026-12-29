import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import type { RunScope } from "../src/loop/run.ts";
import { ProjectVocabularyCommand } from "../src/projects/vocabulary-command.ts";
import {
  ProjectVocabulary,
  type VocabularyConversation,
} from "../src/projects/project-vocabulary.ts";
import { Projects } from "../src/projects/projects.ts";
import { VocabularyEntriesWithoutEnglishName } from "../src/projects/vocabulary-entries.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import type { WikiVocabularyEntry } from "../src/wiki/contracts.ts";
import { Wiki } from "../src/wiki/wiki.ts";
import { sqlAll, sqlExec } from "./support/sql.ts";
import { TestEnv, testAgent } from "./support/test-env.ts";

const scope: RunScope = {
  threadId: "thread",
  runId: "run",
  emit: () => Effect.void,
  inBackground: Effect.ignore,
};

const newConversation = Effect.gen(function* () {
  const { base } = yield* TestEnv;
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectory({ directory: base, prefix: "vocabulary-" });
  const project = yield* (yield* Projects).add(root);
  const session = yield* (yield* Sessions).create(project.id);
  return { projectId: project.id, sessionId: session.id } satisfies VocabularyConversation;
});

const savedEntry = (koreanName: string, meaning: string) => ({
  koreanName,
  meaning,
  forbiddenSynonyms: [],
  source: "user" as const,
  reference: "the user said so",
});

const order: WikiVocabularyEntry = {
  koreanName: "주문",
  englishName: "order",
  meaning: "The wiki's meaning of an order.",
  forbiddenSynonyms: ["purchase"],
  provenance: { source: "user", quote: "said so" },
};

/** The entries kept outside the wiki, by name. */
const namesOutsideWiki = (projectId: string) =>
  sqlAll(
    "SELECT korean_name FROM vocabulary_entries_without_english_name WHERE project_id = ?",
    projectId,
  );

/** What the vocabulary adds to a run's system prompts. */
const vocabularyPromptFor = Effect.fnUntraced(function* (
  conversation: VocabularyConversation,
  canSaveEntries: boolean,
) {
  const hook = yield* (yield* ProjectVocabulary).hookFor(conversation, canSaveEntries);
  const request = yield* hook.request(scope, { system: ["BASE"], history: [], tools: [] });
  return request.system.slice(1);
});

testAgent()("project vocabulary", (it) => {
  it.effect(
    "an empty vocabulary asks a run that can save to save, and says nothing to others",
    () =>
      Effect.gen(function* () {
        const conversation = yield* newConversation;
        expect(yield* vocabularyPromptFor(conversation, false)).toEqual([]);
        const [added] = yield* vocabularyPromptFor(conversation, true);
        expect(added).toContain("[Project vocabulary]");
        expect(added).toContain("edit_vocabulary");
      }),
  );

  it.effect("a run reads both stores as one vocabulary, a word they share once", () =>
    Effect.gen(function* () {
      const conversation = yield* newConversation;
      const wiki = yield* Wiki;
      yield* wiki.overlay.saveVocabularyEntry(conversation.projectId, "seed", order);
      yield* wiki.promoteOverlay("seed");
      yield* (yield* VocabularyEntriesWithoutEnglishName).change(conversation.projectId, {
        entries: [
          savedEntry("Goal task", "One step of a Plan."),
          { ...savedEntry("Order", "What the user corrected it to."), forbiddenSynonyms: ["buy"] },
        ],
      });
      const [added] = yield* vocabularyPromptFor(conversation, false);
      expect(added?.split("\n").slice(2)).toEqual([
        "- Goal task: One step of a Plan.",
        "- 주문 (in English and in code: order; never: purchase, buy): What the user corrected it to.",
      ]);
      expect(added).not.toContain("edit_vocabulary");

      // The conversation's Goal, and so its Goal task agents, read the word as the Goal's Overlay has it.
      yield* sqlExec(
        `INSERT INTO workflow_goal_identities (session_id, goal_instance_id, created_at)
         VALUES ('${conversation.sessionId}', 'goal', 'now')`,
      );
      yield* wiki.overlay.saveVocabularyEntry(conversation.projectId, "goal", {
        ...order,
        koreanName: "배송",
        englishName: "shipment",
        forbiddenSynonyms: [],
      });
      expect((yield* vocabularyPromptFor(conversation, false))[0]).toContain(
        "- 배송 (in English and in code: shipment): ",
      );
      const other = yield* (yield* Sessions).create(conversation.projectId);
      const outside = yield* vocabularyPromptFor({ ...conversation, sessionId: other.id }, false);
      expect(outside[0]).not.toContain("배송");
    }),
  );

  it.effect("the user's change is one word in one store, and the wiki's history keeps it", () =>
    Effect.gen(function* () {
      const { projectId } = yield* newConversation;
      const vocabulary = yield* ProjectVocabulary;
      const wiki = yield* Wiki;
      const entriesWithoutEnglishName = yield* VocabularyEntriesWithoutEnglishName;
      const { save: Save, remove: Remove } = ProjectVocabularyCommand.cases;
      const goalTask = {
        koreanName: "Goal task",
        meaning: "One step.",
        forbiddenSynonyms: ["ticket"],
      };

      // A word without an English name stays out of the wiki, which does not change.
      expect(
        yield* vocabulary.edit(projectId, Save.make({ ...goalTask, englishName: null })),
      ).toEqual([{ ...goalTask, englishName: null }]);
      expect(yield* wiki.readBaseRevision(projectId)).toBe(0);

      // Given one, it moves to the wiki under its new name.
      const named = { ...goalTask, koreanName: "Goal 태스크", englishName: "Goal task" };
      expect(
        yield* vocabulary.edit(projectId, Save.make({ ...named, replaces: "Goal task" })),
      ).toEqual([named]);
      expect(yield* namesOutsideWiki(projectId)).toEqual([]);
      expect(yield* wiki.listOverlays(projectId)).toMatchObject([
        { origin: "user_edit", status: "promoted", promotedRevision: 1, entryCount: 1 },
      ]);

      // A meaning a conversation saved for the same word goes with the change that replaces it.
      yield* entriesWithoutEnglishName.change(projectId, {
        entries: [savedEntry("goal task", "A saved meaning.")],
      });
      const corrected = { ...named, meaning: "The user's meaning." };
      expect(
        yield* vocabulary.edit(projectId, Save.make({ ...corrected, replaces: "Goal 태스크" })),
      ).toEqual([corrected]);
      expect(yield* namesOutsideWiki(projectId)).toEqual([]);

      const taken = yield* Effect.flip(
        vocabulary.edit(
          projectId,
          Save.make({ ...goalTask, koreanName: "GOAL TASK", englishName: null }),
        ),
      );
      expect(taken._tag).toBe("VocabularyNameTaken");
      const gone = yield* Effect.flip(
        vocabulary.edit(projectId, Save.make({ ...named, replaces: "Goal task" })),
      );
      expect(gone._tag).toBe("VocabularyEntryNotFound");

      // A change begun from a word that is another by now writes over nothing.
      const stale = { koreanName: "Goal 태스크", asRead: named };
      const changed = yield* Effect.flip(vocabulary.edit(projectId, Remove.make(stale)));
      expect(changed._tag).toBe("VocabularyEntryChanged");
      expect(yield* vocabulary.read(projectId)).toEqual([corrected]);

      yield* vocabulary.edit(
        projectId,
        Save.make({ ...goalTask, englishName: null, replaces: "Goal 태스크", asRead: corrected }),
      );
      expect((yield* wiki.readBase(projectId)).vocabularyEntries).toEqual([]);
      expect(yield* vocabulary.edit(projectId, Remove.make({ koreanName: "Goal task" }))).toEqual(
        [],
      );
    }),
  );
});
