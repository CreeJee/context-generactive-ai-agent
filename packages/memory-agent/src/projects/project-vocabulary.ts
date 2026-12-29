import { Array as Arr, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { optionalProperty } from "../optional-property.ts";
import { ToolFailed } from "../tools/failure.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import { type VocabularyTerm, ProjectVocabularyEntry } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { Workflows } from "../workflow/workflow.ts";
import { ProjectVocabularyCommand } from "./vocabulary-command.ts";
import {
  maxVocabularyTerms,
  ProjectVocabularyTerms,
  type SavedVocabularyTerm,
  type SaveVocabularyInput,
  saveVocabularySpec,
  type VocabularyTermEntry,
} from "./vocabulary-terms.ts";

/**
 * The one vocabulary a run of a project reads:
 * the terms its conversations saved and the wiki's vocabulary, as one list. The two are stored apart;
 * only their reading is joined (`Wiki.readProjectVocabulary`).
 */

/** One word of the list, with its name in English, the words it replaces and its meaning. */
const entryLine = ({ term, codeTerm, forbiddenSynonyms, meaning }: ProjectVocabularyEntry) => {
  const notes = [
    ...(codeTerm === null ? [] : [`in English and in code: ${codeTerm}`]),
    ...(forbiddenSynonyms.length === 0 ? [] : [`never: ${forbiddenSynonyms.join(", ")}`]),
  ];
  return `- ${term}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}: ${meaning}`;
};

/**
 * The order to use the vocabulary, and the vocabulary with every meaning whole. Empty when there is
 * nothing to use or save. A list cut to words or first sentences, with a tool for the rest, made
 * answers wrong: the model did not look up what it did not know was cut (eval/tool-use.ts
 * `vocabulary-meaning`, `vocabulary-detail`).
 */
const vocabularyPrompt = (
  entries: ReadonlyArray<ProjectVocabularyEntry>,
  canSaveTerms: boolean,
) => {
  const vocabularyRules = [
    ...(entries.length === 0
      ? []
      : ["Use these words, with these meanings, in what you write and in the names you choose."]),
    ...(canSaveTerms
      ? [
          `Get a new word confirmed: propose the word, its name in English and its meaning to the user in your answer, and save it with ${saveVocabularySpec.name} only once they agree. A word, name or meaning the user gave you is already confirmed; save it.`,
        ]
      : []),
    ...(entries.length === 0
      ? []
      : ["When the user, the code or your task gives one another meaning, say so."]),
  ];
  return vocabularyRules.length === 0
    ? []
    : [["[Project vocabulary]", vocabularyRules.join(" "), ...entries.map(entryLine)].join("\n")];
};

/** The word a change is to is not in the vocabulary, as when it was changed elsewhere meanwhile. */
export class VocabularyEntryNotFound extends Schema.TaggedError<
  VocabularyEntryNotFound,
  { readonly brand: unique symbol }
>()("VocabularyEntryNotFound", { term: Schema.String }) {}

/** The word was changed since the user read it, by a conversation, a Goal or another window. */
export class VocabularyEntryChanged extends Schema.TaggedError<
  VocabularyEntryChanged,
  { readonly brand: unique symbol }
>()("VocabularyEntryChanged", { term: Schema.String }) {}

const sameEntry = Schema.toEquivalence(ProjectVocabularyEntry);

/** Another word of the vocabulary already has this term or this name in code, case aside. */
export class VocabularyEntryTaken extends Schema.TaggedError<
  VocabularyEntryTaken,
  { readonly brand: unique symbol }
>()("VocabularyEntryTaken", { term: Schema.String }) {}

/** The names an entry holds, by which another entry with one of them would be the same word. */
const namesOf = ({ term, codeTerm }: Pick<ProjectVocabularyEntry, "term" | "codeTerm">) => [
  term,
  ...(codeTerm === null ? [] : [codeTerm]),
];

const isSameName = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
const sharedNames = Arr.intersectionWith(isSameName);
const namesWithout = Arr.differenceWith(isSameName);

/** Whether the two are one word: a name of the one is a name of the other. */
const isSameWord = (one: ProjectVocabularyEntry, other: ProjectVocabularyEntry) =>
  sharedNames(namesOf(one), namesOf(other)).length > 0;

/** A word the user confirmed, and where its meaning was found. */
interface ConfirmedWord extends ProjectVocabularyEntry {
  readonly source: SavedVocabularyTerm["source"];
  readonly reference: string;
}

const trimmed = ({ term, codeTerm, meaning, reference, ...word }: ConfirmedWord) => ({
  ...word,
  term: term.trim(),
  codeTerm: codeTerm === null ? null : codeTerm.trim(),
  meaning: meaning.trim(),
  reference: reference.trim(),
});

/**
 * The word a term of `save_vocabulary` writes, and the listed one it writes over. A term given no
 * codeTerm is the listed word that has its name in either language. What it leaves out stays as
 * the listed word has it.
 */
const writtenWord = (
  { term, codeTerm, meaning, forbiddenSynonyms, source, reference }: VocabularyTermEntry,
  listedWords: ReadonlyArray<ProjectVocabularyEntry>,
) => {
  const listed = Arr.findFirst(listedWords, (entry) =>
    (codeTerm === undefined ? namesOf(entry) : [entry.term]).some((name) =>
      isSameName(name, term.trim()),
    ),
  );
  const kept = Option.getOrElse(listed, () => ({ term, codeTerm: null, forbiddenSynonyms: [] }));
  const word = trimmed({
    // The word is corrected to the letter case given; its name in English is no new term for it.
    term: isSameName(kept.term, term.trim()) ? term : kept.term,
    codeTerm: codeTerm ?? kept.codeTerm,
    meaning,
    forbiddenSynonyms: forbiddenSynonyms ?? kept.forbiddenSynonyms,
    source,
    reference,
  });
  return { listed, word };
};

/**
 * The word as the wiki keeps it. Its source is who confirmed it, so a document or a page the
 * meaning was found in is named in the quote.
 */
const wikiTermOf = (
  { term, meaning, forbiddenSynonyms, source, reference }: ConfirmedWord,
  codeTerm: string,
): VocabularyTerm => ({
  domainTerm: term,
  codeTerm,
  meaning,
  forbiddenSynonyms,
  provenance: Match.value(source).pipe(
    Match.when("user", () => ({ source: "user" as const, quote: reference })),
    Match.when("code", () => ({ source: "code_confirmed" as const, quote: reference })),
    Match.whenOr("document", "web", (found) => ({
      source: "user" as const,
      quote: `${found}: ${reference}`,
    })),
    Match.exhaustive,
  ),
});

const nameTaken = (detail: string) =>
  ToolFailed.make({
    code: "name_taken",
    tag: "VocabularyNameTaken",
    detail: `${detail} Nothing was changed.`,
    refused: true,
  });

/** Whose vocabulary: a project's, with what the conversation's Goal changes in the wiki. */
export interface VocabularyConversation {
  readonly projectId: string;
  /** The conversation; for a subagent or a card agent the one that started it. */
  readonly sessionId: string;
}

const make = Effect.gen(function* () {
  const wiki = yield* Wiki;
  const workflows = yield* Workflows;
  const terms = yield* ProjectVocabularyTerms;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const entriesFor = Effect.fn("ProjectVocabulary.entriesFor")(function* ({
    projectId,
    sessionId,
  }: VocabularyConversation) {
    const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
    const overlay = yield* Option.match(Option.fromNullishOr(goalInstanceId), {
      onNone: () => Effect.succeedNone,
      onSome: (goal) => wiki.activeOverlay(projectId, goal),
    });
    return yield* wiki.readProjectVocabulary(projectId, overlay);
  });

  /** The project's vocabulary without any Goal's changes. */
  const read = (projectId: string) => wiki.readProjectVocabulary(projectId, Option.none());

  /** Changes the wiki's vocabulary as one promoted Overlay, so the wiki's history keeps the change. */
  const changeWikiVocabulary = Effect.fn("ProjectVocabulary.changeWikiVocabulary")(function* (
    projectId: string,
    removed: ReadonlyArray<string>,
    written: ReadonlyArray<VocabularyTerm>,
  ) {
    const editId = yield* random.uuidV4();
    yield* wiki.openUserEdit(projectId, editId);
    yield* Effect.forEach(
      removed,
      (domainTerm) => wiki.deleteVocabularyTerm(projectId, editId, domainTerm),
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(written, (entry) => wiki.putVocabularyTerm(projectId, editId, entry), {
      discard: true,
      concurrency: 1,
    });
    yield* wiki.promoteOverlay(editId);
  });

  /**
   * Takes `replaced` out of the vocabulary and puts the written words in it. A word goes to one
   * store only, the wiki when it has a name in English and the saved terms when it has none, so the
   * next change finds what this one wrote. A list grown past {@link maxVocabularyTerms} is refused.
   * Gives the vocabulary as it is afterwards.
   */
  const replaceWords = Effect.fn("ProjectVocabulary.replaceWords")(function* (
    projectId: string,
    change: {
      readonly entries: ReadonlyArray<ProjectVocabularyEntry>;
      readonly replaced: ReadonlyArray<ProjectVocabularyEntry>;
      readonly written: ReadonlyArray<ConfirmedWord>;
    },
  ) {
    const { entries, replaced, written } = change;
    const saved = written.filter(({ codeTerm }) => codeTerm === null);
    const named = written.flatMap((word) =>
      word.codeTerm === null ? [] : [wikiTermOf(word, word.codeTerm)],
    );
    yield* terms.change(projectId, {
      // A saved term is kept in its place on the list when its name stays.
      remove: Arr.difference(
        replaced.flatMap(namesOf),
        saved.map(({ term }) => term),
      ),
      terms: saved,
    });
    const leavingWiki = replaced.filter(({ codeTerm }) => codeTerm !== null);
    if (leavingWiki.length > 0 || named.length > 0) {
      yield* changeWikiVocabulary(
        projectId,
        leavingWiki.map(({ term }) => term),
        named,
      );
    }
    const now = yield* read(projectId);
    if (now.length > maxVocabularyTerms && now.length > entries.length) {
      return yield* ToolFailed.make({
        code: "too_many_terms",
        tag: "ProjectVocabularyFull",
        detail: `The list would hold ${now.length} terms and holds at most ${maxVocabularyTerms}. In the same call, take off with remove the ones the project no longer uses. Nothing was changed.`,
        refused: true,
      });
    }
    return now;
  });

  /**
   * What `save_vocabulary` does, as one change. A name two words would have is refused: it would
   * then have two meanings. It answers what changed, not the list: the agent already reads the
   * vocabulary in its prompt.
   */
  const save = Effect.fn("ProjectVocabulary.save")(
    function* (
      projectId: string,
      { terms: given = [], remove = [] }: typeof SaveVocabularyInput.Type,
    ) {
      const entries = yield* read(projectId);
      const asked = remove.map((name) => name.trim());
      const isAsked = (entry: ProjectVocabularyEntry) =>
        sharedNames(namesOf(entry), asked).length > 0;
      const listedWords = entries.filter((entry) => !isAsked(entry));
      const changes = given.map((term) => writtenWord(term, listedWords));
      const isReplaced = (entry: ProjectVocabularyEntry) =>
        isAsked(entry) || changes.some(({ listed }) => Option.contains(listed, entry));
      const written = changes.map(({ word }) => word);
      const words = [...entries.filter((entry) => !isReplaced(entry)), ...written];
      const taken = Arr.findFirst(
        written,
        (word) => Arr.countBy(words, (other) => isSameWord(other, word)) > 1,
      );
      if (Option.isSome(taken)) {
        return yield* nameTaken(
          `"${taken.value.term}" would have the same name as another word. When the two are one word, keep one of them and take the other off with remove in the same call; else give each a name of its own.`,
        );
      }
      const now = yield* replaceWords(projectId, {
        entries,
        replaced: entries.filter(isReplaced),
        written,
      });
      const notListed = namesWithout(asked, entries.flatMap(namesOf));
      return {
        savedTerms: written.map(({ term }) => term),
        totalTerms: now.length,
        ...optionalProperty("notListed", notListed.length === 0 ? undefined : notListed),
      };
    },
    sql.withTransaction,
    Effect.catchTags(
      {
        ToolFailed: (failed) => Effect.fail(failed),
        // The project's own words were compared above, so a Goal that has not merged has the name.
        VocabularyTermTaken: ({ term }) =>
          Effect.fail(
            nameTaken(
              `A Goal in progress gives "${term}" to another word. Give this word another codeTerm, or save it once that Goal has merged or stopped.`,
            ),
          ),
      },
      // A failure of a store names no statement.
      (error) =>
        Effect.fail(
          ToolFailed.make({
            code: "project_terms_store_failed",
            tag: error._tag,
            detail: "The term list could not be saved; try again or tell the user.",
          }),
        ),
    ),
  );

  /**
   * Makes the user's change to the vocabulary at once: the user writing it is its confirmation.
   * Gives the vocabulary as it is afterwards.
   */
  const edit = Effect.fn("ProjectVocabulary.edit")(function* (
    projectId: string,
    command: ProjectVocabularyCommand,
  ) {
    const entries = yield* read(projectId);
    const { asRead } = command;
    /** The word the change is to, if it is still as the user read it. */
    const entryNamed = (term: string) =>
      Effect.fromOption(Arr.findFirst(entries, (entry) => entry.term === term)).pipe(
        Effect.mapError(() => VocabularyEntryNotFound.make({ term })),
        Effect.filterOrFail(
          (entry) => asRead === undefined || sameEntry(entry, asRead),
          () => VocabularyEntryChanged.make({ term }),
        ),
      );

    return yield* ProjectVocabularyCommand.match(command, {
      remove: ({ term }) =>
        Effect.flatMap(entryNamed(term), (entry) =>
          replaceWords(projectId, { entries, replaced: [entry], written: [] }),
        ),
      put: ({ term, codeTerm, meaning, forbiddenSynonyms, replaces }) =>
        Effect.gen(function* () {
          const replaced = yield* Effect.transposeOption(
            Option.map(Option.fromUndefinedOr(replaces), entryNamed),
          );
          const word = trimmed({
            term,
            codeTerm,
            meaning,
            forbiddenSynonyms,
            source: "user",
            reference: meaning,
          });
          const holder = Arr.findFirst(
            entries,
            (entry) => !Option.contains(replaced, entry) && isSameWord(entry, word),
          );
          if (Option.isSome(holder)) {
            return yield* VocabularyEntryTaken.make({ term: holder.value.term });
          }
          return yield* replaceWords(projectId, {
            entries,
            replaced: Option.toArray(replaced),
            written: [word],
          });
        }),
    }).pipe(
      // A Goal in progress gives the name in English to another word.
      Effect.catchTag("VocabularyTermTaken", (taken) =>
        Effect.fail(VocabularyEntryTaken.make({ term: taken.term })),
      ),
    );
  }, sql.withTransaction);

  return {
    read,
    edit,
    save,

    /** The run's `save_vocabulary` tool. */
    toolFor: (projectId: string): RunTool =>
      runTool({ ...saveVocabularySpec, handler: (input) => save(projectId, input) }),

    /**
     * The vocabulary for an agent outside the engine, such as Claude Code or Codex, that has this
     * engine's MCP tools: the project's own, since its conversation has no Goal here.
     */
    promptForExternalAgent: (projectId: string) =>
      Effect.map(read(projectId), (entries) => vocabularyPrompt(entries, true).join("\n")),

    /**
     * The vocabulary, read once as the run starts and sent after the system prompts the hooks before
     * this one chose. A term the run itself saves shows in the next run, so the run's prompt stays
     * the same from its first request to its last. `canSaveTerms` is whether the run has
     * save_vocabulary; a run that cannot save gets no prompt from an empty vocabulary.
     */
    hookFor: Effect.fnUntraced(function* (
      conversation: VocabularyConversation,
      canSaveTerms: boolean,
    ) {
      const prompt = yield* Effect.cached(
        entriesFor(conversation).pipe(
          Effect.mapBoth({
            onSuccess: (entries) => vocabularyPrompt(entries, canSaveTerms),
            onFailure: asRunFailed,
          }),
        ),
      );
      return {
        request: (_scope, request) =>
          Effect.map(prompt, (added) => ({ ...request, system: [...request.system, ...added] })),
      } satisfies RunHook;
    }),
  };
});

/** Each project's vocabulary as its runs read it. */
export class ProjectVocabulary extends Context.Service<
  ProjectVocabulary,
  Effect.Success<typeof make>
>()("memory-agent/projects/project-vocabulary/ProjectVocabulary") {
  static readonly layer = Layer.effect(ProjectVocabulary, make);
}
