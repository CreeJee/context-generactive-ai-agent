import { Array as Arr, Clock, Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { optionalProperty } from "../optional-property.ts";
import { ToolFailed } from "../tools/failure.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";

/**
 * What words mean in a project, kept as one list per project (docs/decisions.md "Goal은 맞춘 뒤에
 * 맡긴다"). The conversation that shapes a Goal finds what each word of the request means, from the
 * user, the code, a document or the web, and saves it here. Every later run of the project, its
 * card agents and verifiers included, starts with the list as part of the project glossary
 * (`project-glossary.ts`), so one word keeps one meaning across cards and across Goals.
 */

/** How many terms one project keeps. Every run is sent them all. */
export const maxProjectTerms = 80;

/** One line of text of at most `characters`, starting with something written. */
const oneLine = (characters: number) =>
  Schema.String.check(Schema.isPattern(/^\S[^\n\r]*$/), Schema.isMaxLength(characters));

/** Where a term's meaning was found. A guess is not a source: it is a question for the user. */
export const TermSource = Schema.Literals(["user", "code", "document", "web"]);
export type TermSource = typeof TermSource.Type;

export const ProjectTerm = Schema.Struct({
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
export type ProjectTerm = typeof ProjectTerm.Type;

export const SaveProjectTermsInput = Schema.Struct({
  terms: Schema.optionalKey(
    Schema.Array(ProjectTerm).check(Schema.isMaxLength(maxProjectTerms)).annotate({
      description:
        "Terms to put on the list. One that is already listed gets the meaning, source and reference given here, and keeps its forbidden synonyms when none are given.",
    }),
  ),
  remove: Schema.optionalKey(
    Schema.Array(Schema.String).check(Schema.isMaxLength(maxProjectTerms)).annotate({
      description: "Listed terms to take off the list: ones the project no longer uses.",
    }),
  ),
});

export const saveProjectTermsSpec = {
  name: "save_project_terms",
  description: `Keep what words mean in this project on the project's term list, which every later conversation, card agent and verifier of the project starts with. Save a term once you found what it means: the user said it, the project's code or a document shows it, or an outside page defines it. Never save a guess: when you could not find what a word of the request means, ask the user. Save a term when the request uses a word that could be read two ways, a word the project uses in its own sense, or two words for one thing (keep one and give the other as a forbidden synonym). When the user corrects a meaning, save the term again with the corrected one. The list holds at most ${maxProjectTerms} terms. Returns which terms were saved and how many the list holds.`,
  parameters: SaveProjectTermsInput,
} as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const listed = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({
      ...ProjectTerm.fields,
      forbiddenSynonyms: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: (projectId) => sql`
      SELECT term, meaning, forbidden_synonyms AS "forbiddenSynonyms", source, reference
      FROM project_terms
      WHERE project_id = ${projectId} ORDER BY rowid`,
  });
  const RemovedTerms = Schema.Struct({
    projectId: Schema.String,
    terms: Schema.fromJsonString(Schema.Array(Schema.String)),
  });
  // The column's NOCASE collation decides what matches, so the asked terms that are not listed
  // come from SQL rather than from comparing the deleted ones in app code.
  const notListedAmong = SqlSchema.findAll({
    Request: RemovedTerms,
    Result: Schema.Struct({ term: Schema.String }),
    execute: ({ projectId, terms }) => sql`
      SELECT asked.value AS term FROM json_each(${terms}) asked
      WHERE NOT EXISTS (SELECT 1 FROM project_terms listed
        WHERE listed.project_id = ${projectId} AND listed.term = asked.value)
      ORDER BY asked.key`,
  });
  const removed = SqlSchema.void({
    Request: RemovedTerms,
    execute: ({ projectId, terms }) => sql`
      DELETE FROM project_terms
      WHERE project_id = ${projectId} AND term IN (SELECT value FROM json_each(${terms}))`,
  });
  const isoNow = Effect.map(Clock.currentTimeMillis, (millis) =>
    DateTime.formatIso(DateTime.makeUnsafe(millis)),
  );

  /** The project's terms, in the order they were first saved. */
  const list = (projectId: string) =>
    listed(projectId).pipe(
      Effect.map((terms) =>
        terms.map(({ forbiddenSynonyms, ...term }): ProjectTerm =>
          forbiddenSynonyms.length === 0 ? term : { ...term, forbiddenSynonyms },
        ),
      ),
    );

  /**
   * Takes `remove` off the list and puts `terms` on it, as one change: a list that would hold more
   * than {@link maxProjectTerms} is refused and nothing changes. Gives the list as it is afterwards,
   * and the terms of `remove` that were not on it.
   */
  const change = Effect.fn("ProjectTerms.change")(function* (
    projectId: string,
    { terms = [], remove = [] }: typeof SaveProjectTermsInput.Type,
  ) {
    const savedAt = yield* isoNow;
    const asked = { projectId, terms: Arr.dedupe(remove.map((term) => term.trim())) };
    const notListed = (yield* notListedAmong(asked)).map((row) => row.term);
    yield* removed(asked);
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
    const now = yield* list(projectId);
    yield* Effect.when(
      Effect.fail(
        ToolFailed.make({
          code: "too_many_terms",
          tag: "ProjectTermsFull",
          detail: `The list would hold ${now.length} terms and holds at most ${maxProjectTerms}. In the same call, take off with remove the ones the project no longer uses. Nothing was changed.`,
          refused: true,
        }),
      ),
      Effect.succeed(now.length > maxProjectTerms),
    );

    return {
      terms: now,
      ...optionalProperty("notListed", notListed.length === 0 ? undefined : notListed),
    };
  }, sql.withTransaction);

  return {
    list,
    change,

    /**
     * The run's `save_project_terms` tool. It answers what changed, not the list: the run already
     * reads the glossary in its prompt, and where a meaning was found is a record, not something to
     * read back at every save. A failure of the store names no statement.
     */
    toolFor: (projectId: string): RunTool =>
      runTool({
        ...saveProjectTermsSpec,
        handler: (input) =>
          change(projectId, input).pipe(
            Effect.map(({ terms, notListed }) => ({
              saved: (input.terms ?? []).map(({ term }) => term.trim()),
              listed: terms.length,
              ...optionalProperty("notListed", notListed),
            })),
            Effect.catchTags({
              SqlError: (error) =>
                Effect.fail(
                  ToolFailed.make({
                    code: "project_terms_store_failed",
                    tag: error._tag,
                    detail: "The term list could not be saved; try again or tell the user.",
                  }),
                ),
              SchemaError: (error) =>
                Effect.fail(
                  ToolFailed.make({
                    code: "project_terms_store_failed",
                    tag: error._tag,
                    detail: "The term list could not be read back; try again or tell the user.",
                  }),
                ),
            }),
          ),
      }),
  };
});

/** Each project's term list. Reads and writes go through the owner's own `SqlClient`. */
export class ProjectTerms extends Context.Service<ProjectTerms, Effect.Success<typeof make>>()(
  "memory-agent/projects/terms/ProjectTerms",
) {
  static readonly layer = Layer.effect(ProjectTerms, make);
}
