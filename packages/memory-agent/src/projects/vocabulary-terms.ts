import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { oneLine } from "./one-line.ts";

/**
 * What words mean in a project, kept as one list per project.
 * The conversation that shapes a Goal finds what each word of the request means, from the
 * user, the code, a document or the web, and saves it. Every later run of the project, its
 * card agents and verifiers included, starts with the list as part of the project vocabulary
 * (`project-vocabulary.ts`), so one word keeps one meaning across cards and across Goals.
 */

/** How many words one project's vocabulary keeps. Every run is sent them all. */
export const maxVocabularyTerms = 80;

/** Where a term's meaning was found. A guess is not a source: it is a question for the user. */
const TermSource = Schema.Literals(["user", "code", "document", "web"]);

/** A term as this store keeps it: a word without a name in English. */
const SavedVocabularyTerm = Schema.Struct({
  term: oneLine(80).annotate({
    description:
      "The word or phrase as the project writes it. Letter case does not make another term.",
  }),
  meaning: oneLine(400).annotate({
    description:
      "What it means in this project, in one or two plain sentences, and what it is not when another meaning is likely.",
  }),
  forbiddenSynonyms: Schema.optionalKey(
    Schema.Array(oneLine(80)).check(Schema.isMaxLength(10)).annotate({
      description: "Other words for the same thing that this term replaces and nobody should use.",
    }),
  ),
  source: TermSource.annotate({
    description:
      "Where the meaning was found: user (the user said it), code (the project's code names or does it), document (a file of the project or one the user gave), web (an outside page).",
  }),
  reference: oneLine(300).annotate({
    description:
      "What shows the meaning: the user's words quoted, a file path with the name or line, or a URL.",
  }),
});
export type SavedVocabularyTerm = typeof SavedVocabularyTerm.Type;

const VocabularyTermEntry = Schema.Struct({
  ...SavedVocabularyTerm.fields,
  codeTerm: Schema.optionalKey(
    oneLine(80).annotate({
      description:
        "The term's one name in English, when the project writes the term in another language: English text uses it and names in code follow it (Unpaid order, unpaidOrder). No other term may have it. A Goal's card is then refused when a name it exports holds one of the term's forbidden synonyms, so forbid only words that are wrong in every name.",
    }),
  ),
});
export type VocabularyTermEntry = typeof VocabularyTermEntry.Type;

export const SaveVocabularyInput = Schema.Struct({
  terms: Schema.optionalKey(
    Schema.Array(VocabularyTermEntry).check(Schema.isMaxLength(maxVocabularyTerms)).annotate({
      description:
        "Terms to put on the list. One that is already listed gets the meaning, source and reference given here, and keeps its codeTerm and forbidden synonyms when none are given.",
    }),
  ),
  remove: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(maxVocabularyTerms)).annotate({
      description: "Listed terms to take off the list: ones the project no longer uses.",
    }),
  ),
});

export const saveVocabularySpec = {
  name: "save_vocabulary",
  description: `Keep what words mean in this project on the project's term list, which every later conversation, card agent and verifier of the project starts with. Save only what the user confirmed: a word, its name in English or a meaning they gave you, or one you proposed and they agreed to. What you found in the code, a document or an outside page is a proposal until then. A term is worth proposing when the request uses a word that could be read two ways, a word the project uses in its own sense, or two words for one thing (keep one and give the other as a forbidden synonym; its name in English is its codeTerm, not another term). When the user corrects a meaning, save the term again with the corrected one. The list holds at most ${maxVocabularyTerms} terms. Returns which terms were saved and how many the list holds.`,
  parameters: SaveVocabularyInput,
} as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const removed = SqlSchema.void({
    Request: Schema.Struct({
      projectId: Schema.String,
      terms: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: ({ projectId, terms }) => sql`
      DELETE FROM project_terms
      WHERE project_id = ${projectId} AND term IN (SELECT value FROM json_each(${terms}))`,
  });
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  return {
    /**
     * Takes `remove` off the saved terms and puts `terms` on them, as one change. A term already
     * there keeps its place, and its forbidden synonyms when none are given.
     */
    change: Effect.fn("ProjectVocabularyTerms.change")(function* (
      projectId: string,
      {
        terms = [],
        remove = [],
      }: {
        readonly terms?: ReadonlyArray<SavedVocabularyTerm>;
        readonly remove?: ReadonlyArray<string>;
      },
    ) {
      const savedAt = yield* isoNow;
      yield* removed({ projectId, terms: remove });
      yield* Effect.forEach(
        terms,
        ({ term, meaning, forbiddenSynonyms, source, reference }) => sql`
          INSERT INTO project_terms (project_id, term, meaning, forbidden_synonyms, source, reference, saved_at)
          VALUES (${projectId}, ${term.trim()}, ${meaning.trim()},
            ${JSON.stringify(forbiddenSynonyms ?? [])}, ${source}, ${reference.trim()}, ${savedAt})
          ON CONFLICT(project_id, term) DO UPDATE
            SET term = excluded.term, meaning = excluded.meaning,
                forbidden_synonyms = iif(${forbiddenSynonyms === undefined ? 0 : 1},
                  excluded.forbidden_synonyms, project_terms.forbidden_synonyms),
                source = excluded.source,
                reference = excluded.reference, saved_at = excluded.saved_at`,
        { discard: true, concurrency: 1 },
      );
    }, sql.withTransaction),
  };
});

/**
 * Each project's saved terms, the words without a name in English. `ProjectVocabulary` reads and
 * changes them with the wiki's vocabulary as one list.
 */
export class ProjectVocabularyTerms extends Context.Service<
  ProjectVocabularyTerms,
  Effect.Success<typeof make>
>()("memory-agent/projects/vocabulary-terms/ProjectVocabularyTerms") {
  static readonly layer = Layer.effect(ProjectVocabularyTerms, make);
}
