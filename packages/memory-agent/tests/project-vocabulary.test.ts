import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import type { RunScope } from "../src/loop/run.ts";
import { ProjectVocabularyCommand } from "../src/projects/vocabulary-command.ts";
import {
  ProjectVocabulary,
  type VocabularyConversation,
} from "../src/projects/project-vocabulary.ts";
import { Projects } from "../src/projects/projects.ts";
import { ProjectVocabularyTerms } from "../src/projects/vocabulary-terms.ts";
import { Sessions } from "../src/sessions/sessions.ts";
import type { VocabularyTerm } from "../src/wiki/contracts.ts";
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

const savedTerm = (term: string, meaning: string) => ({
  term,
  meaning,
  forbiddenSynonyms: [],
  source: "user" as const,
  reference: "the user said so",
});

const order: VocabularyTerm = {
  domainTerm: "주문",
  codeTerm: "order",
  meaning: "The wiki's meaning of an order.",
  forbiddenSynonyms: ["purchase"],
  provenance: { source: "user", quote: "said so" },
};

/** The words the saved terms keep, without the wiki's. */
const savedTermsOf = (projectId: string) =>
  sqlAll("SELECT term FROM vocabulary_terms WHERE project_id = ?", projectId);

/** What the vocabulary adds to a run's system prompts. */
const vocabularyPromptFor = Effect.fnUntraced(function* (
  conversation: VocabularyConversation,
  canSaveTerms: boolean,
) {
  const hook = yield* (yield* ProjectVocabulary).hookFor(conversation, canSaveTerms);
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
        expect(added).toContain("save_vocabulary");
      }),
  );

  it.effect("a run reads saved terms and the wiki's as one list, a shared word once", () =>
    Effect.gen(function* () {
      const conversation = yield* newConversation;
      const wiki = yield* Wiki;
      yield* wiki.putVocabularyTerm(conversation.projectId, "seed", order);
      yield* wiki.promoteOverlay("seed");
      yield* (yield* ProjectVocabularyTerms).change(conversation.projectId, {
        terms: [
          savedTerm("Card", "One step of a Plan."),
          { ...savedTerm("Order", "What the user corrected it to."), forbiddenSynonyms: ["buy"] },
        ],
      });
      const [added] = yield* vocabularyPromptFor(conversation, false);
      expect(added?.split("\n").slice(2)).toEqual([
        "- Card: One step of a Plan.",
        "- 주문 (in English and in code: order; never: buy, purchase): What the user corrected it to.",
      ]);
      expect(added).not.toContain("save_vocabulary");

      // The conversation's Goal, and so its card agents, read the word as the Goal's Overlay has it.
      yield* sqlExec(
        `INSERT INTO workflow_goal_identities (session_id, goal_instance_id, created_at)
         VALUES ('${conversation.sessionId}', 'goal', 'now')`,
      );
      yield* wiki.putVocabularyTerm(conversation.projectId, "goal", {
        ...order,
        domainTerm: "배송",
        codeTerm: "shipment",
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
      const terms = yield* ProjectVocabularyTerms;
      const { put: Put, remove: Remove } = ProjectVocabularyCommand.cases;
      const card = { term: "Card", meaning: "One step.", forbiddenSynonyms: ["ticket"] };

      // A word without a name in code is a saved term; the wiki does not change.
      expect(yield* vocabulary.edit(projectId, Put.make({ ...card, codeTerm: null }))).toEqual([
        { ...card, codeTerm: null },
      ]);
      expect(yield* wiki.readBaseRevision(projectId)).toBe(0);

      // Given one, it moves to the wiki under its new name.
      const named = { ...card, term: "카드", codeTerm: "Card" };
      expect(yield* vocabulary.edit(projectId, Put.make({ ...named, replaces: "Card" }))).toEqual([
        named,
      ]);
      expect(yield* savedTermsOf(projectId)).toEqual([]);
      expect(yield* wiki.listOverlays(projectId)).toMatchObject([
        { origin: "user_edit", status: "promoted", promotedRevision: 1, entryCount: 1 },
      ]);

      // A meaning a conversation saved for the same word goes with the change that replaces it.
      yield* terms.change(projectId, { terms: [savedTerm("card", "A saved meaning.")] });
      const corrected = { ...named, meaning: "The user's meaning." };
      expect(
        yield* vocabulary.edit(projectId, Put.make({ ...corrected, replaces: "카드" })),
      ).toEqual([corrected]);
      expect(yield* savedTermsOf(projectId)).toEqual([]);

      const taken = yield* Effect.flip(
        vocabulary.edit(projectId, Put.make({ ...card, term: "CARD", codeTerm: null })),
      );
      expect(taken._tag).toBe("VocabularyEntryTaken");
      const gone = yield* Effect.flip(
        vocabulary.edit(projectId, Put.make({ ...named, replaces: "Card" })),
      );
      expect(gone._tag).toBe("VocabularyEntryNotFound");

      // A change begun from a word that is another by now writes over nothing.
      const stale = { term: "카드", asRead: named };
      const changed = yield* Effect.flip(vocabulary.edit(projectId, Remove.make(stale)));
      expect(changed._tag).toBe("VocabularyEntryChanged");
      expect(yield* vocabulary.read(projectId)).toEqual([corrected]);

      yield* vocabulary.edit(
        projectId,
        Put.make({ ...card, codeTerm: null, replaces: "카드", asRead: corrected }),
      );
      expect((yield* wiki.readBase(projectId)).vocabularyTerms).toEqual([]);
      expect(yield* vocabulary.edit(projectId, Remove.make({ term: "Card" }))).toEqual([]);
    }),
  );
});
