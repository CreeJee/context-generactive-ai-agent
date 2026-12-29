import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { oneLine } from "./one-line.ts";

/**
 * What words mean in a project, kept as one vocabulary per project.
 * The conversation that shapes a Goal finds what each word of the request means, from the
 * user, the code, a document or the web, and saves it. Every later run of the project, its
 * Goal task agents and verifiers included, starts with the project vocabulary
 * (`project-vocabulary.ts`), so one word keeps one meaning across Goal tasks and across Goals.
 */

/** How many entries one project's vocabulary keeps. Every run is sent them all. */
export const maxVocabularyEntries = 80;

/** Where an entry's meaning was found. A guess is not a source: it is a question for the user. */
const MeaningSource = Schema.Literals(["user", "code", "document", "web"]);

const VocabularyEntryInput = Schema.Struct({
  koreanName: oneLine(80).annotate({
    description:
      "The word or phrase as the project writes it in Korean, or as it is when the project has it in English only (Run). Letter case does not make another entry.",
  }),
  englishName: Schema.optionalKey(
    oneLine(80).annotate({
      description:
        "The entry's one name in English, when koreanName is not already English: English text uses it and names in code follow it (Unpaid order, unpaidOrder). No other entry may have it. A Goal's Goal task is then refused when a name it exports holds one of the entry's forbidden synonyms, so forbid only words that are wrong in every name.",
    }),
  ),
  meaning: oneLine(400).annotate({
    description:
      "What it means in this project, in one or two plain sentences, and what it is not when another meaning is likely.",
  }),
  forbiddenSynonyms: Schema.optionalKey(
    Schema.Array(oneLine(80)).check(Schema.isMaxLength(10)).annotate({
      description: "Other words for the same thing that this entry replaces and nobody should use.",
    }),
  ),
  source: MeaningSource.annotate({
    description:
      "Where the meaning was found: user (the user said it), code (the project's code names or does it), document (a file of the project or one the user gave), web (an outside page).",
  }),
  reference: oneLine(300).annotate({
    description:
      "What shows the meaning: the user's words quoted, a file path with the name or line, or a URL.",
  }),
});
export type VocabularyEntryInput = typeof VocabularyEntryInput.Type;

/** An entry as this store keeps it. One with an English name is the wiki's. */
export type VocabularyEntryWithoutEnglishName = Required<Omit<VocabularyEntryInput, "englishName">>;

export const EditVocabularyInput = Schema.Struct({
  entries: Schema.optionalKey(
    Schema.Array(VocabularyEntryInput).check(Schema.isMaxLength(maxVocabularyEntries)).annotate({
      description:
        "Entries to put in the vocabulary. One that is already there gets the meaning, source and reference given here, and keeps its englishName and forbidden synonyms when none are given.",
    }),
  ),
  remove: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(maxVocabularyEntries)).annotate({
      description:
        "The names of entries to take out of the vocabulary: ones the project no longer uses.",
    }),
  ),
});

export const editVocabularySpec = {
  name: "edit_vocabulary",
  description: `Keep what words mean in this project in the project's vocabulary, which every later conversation, Goal task agent and verifier of the project starts with. Save only what the user confirmed: a word, its name in English or a meaning they gave you, or one you proposed and they agreed to. What you found in the code, a document or an outside page is a proposal until then. An entry is worth proposing when the request uses a word that could be read two ways, a word the project uses in its own sense, or two words for one thing (keep one and give the other as a forbidden synonym; its name in English is its englishName, not another entry). When the user corrects a meaning, save the entry again with the corrected one. The vocabulary holds at most ${maxVocabularyEntries} entries. Returns which entries were saved and how many the vocabulary holds.`,
  parameters: EditVocabularyInput,
} as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const removeNamed = SqlSchema.void({
    Request: Schema.Struct({
      projectId: Schema.String,
      names: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: ({ projectId, names }) => sql`
      DELETE FROM vocabulary_entries_without_english_name
      WHERE project_id = ${projectId} AND korean_name IN (SELECT value FROM json_each(${names}))`,
  });
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  return {
    /**
     * Takes the entries named `remove` out and puts `entries` in, as one change. An entry already
     * there keeps its place.
     */
    change: Effect.fn("VocabularyEntriesWithoutEnglishName.change")(function* (
      projectId: string,
      {
        entries = [],
        remove = [],
      }: {
        readonly entries?: ReadonlyArray<VocabularyEntryWithoutEnglishName>;
        readonly remove?: ReadonlyArray<string>;
      },
    ) {
      const savedAt = yield* isoNow;
      yield* removeNamed({ projectId, names: remove });
      yield* Effect.forEach(
        entries,
        ({ koreanName, meaning, forbiddenSynonyms, source, reference }) => sql`
          INSERT INTO vocabulary_entries_without_english_name
            (project_id, korean_name, meaning, forbidden_synonyms, source, reference, saved_at)
          VALUES (${projectId}, ${koreanName}, ${meaning}, ${JSON.stringify(forbiddenSynonyms)},
            ${source}, ${reference}, ${savedAt})
          ON CONFLICT(project_id, korean_name) DO UPDATE
            SET korean_name = excluded.korean_name, meaning = excluded.meaning,
                forbidden_synonyms = excluded.forbidden_synonyms, source = excluded.source,
                reference = excluded.reference, saved_at = excluded.saved_at`,
        { discard: true, concurrency: 1 },
      );
    }, sql.withTransaction),
  };
});

/**
 * Each project's vocabulary entries without an English name. The wiki keeps the ones with one, and
 * `ProjectVocabulary` reads and changes both as one vocabulary.
 */
export class VocabularyEntriesWithoutEnglishName extends Context.Service<
  VocabularyEntriesWithoutEnglishName,
  Effect.Success<typeof make>
>()("memory-agent/projects/vocabulary-entries/VocabularyEntriesWithoutEnglishName") {
  static readonly layer = Layer.effect(VocabularyEntriesWithoutEnglishName, make);
}
