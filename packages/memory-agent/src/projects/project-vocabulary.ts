import { Array as Arr, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { asRunFailed, type RunHook } from "../run-loop/run.ts";
import { optionalProperty } from "../optional-property.ts";
import { ToolFailed } from "../tools/failure.ts";
import { runTool, type RunTool } from "../tools/run-tool.ts";
import { VocabularyEntry, type WikiVocabularyEntry } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { GoalStates } from "../goals/goal-state.ts";
import { ProjectVocabularyCommand } from "./vocabulary-command.ts";
import {
  maxVocabularyEntries,
  type EditVocabularyInput,
  editVocabularySpec,
  VocabularyEntriesWithoutEnglishName,
  type VocabularyEntryInput,
  type VocabularyEntryWithoutEnglishName,
} from "./vocabulary-entries.ts";

/**
 * The one vocabulary a run of a project reads: the wiki's entries, which have an English name, and
 * the ones without. The two are stored apart; only their reading is joined
 * (`Wiki.readProjectVocabulary`).
 */

/** One entry as a run reads it: its names, the words it replaces and its meaning. */
const entryLine = ({ koreanName, englishName, forbiddenSynonyms, meaning }: VocabularyEntry) => {
  const notes = [
    ...(englishName === null ? [] : [`in English and in code: ${englishName}`]),
    ...(forbiddenSynonyms.length === 0 ? [] : [`never: ${forbiddenSynonyms.join(", ")}`]),
  ];
  return `- ${koreanName}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}: ${meaning}`;
};

/**
 * The order to use the vocabulary, and the vocabulary with every meaning whole. Empty when there is
 * nothing to use or save. A list cut to words or first sentences, with a tool for the rest, made
 * answers wrong: the model did not look up what it did not know was cut (eval/tool-use.ts
 * `vocabulary-meaning`, `vocabulary-detail`).
 */
const vocabularyPrompt = (entries: ReadonlyArray<VocabularyEntry>, canSaveEntries: boolean) => {
  const vocabularyRules = [
    ...(entries.length === 0
      ? []
      : ["Use these words, with these meanings, in what you write and in the names you choose."]),
    ...(canSaveEntries
      ? [
          `Get a new word confirmed: propose the word, its name in English and its meaning to the user in your answer, and save it with ${editVocabularySpec.name} only once they agree. A word, name or meaning the user gave you is already confirmed; save it.`,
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

/** The entry a change is to is not in the vocabulary, as when it was changed elsewhere meanwhile. */
export class VocabularyEntryNotFound extends Schema.TaggedError<
  VocabularyEntryNotFound,
  { readonly brand: unique symbol }
>()("VocabularyEntryNotFound", { koreanName: Schema.String }) {}

/** The entry was changed since the user read it, by a conversation, a Goal or another window. */
export class VocabularyEntryChanged extends Schema.TaggedError<
  VocabularyEntryChanged,
  { readonly brand: unique symbol }
>()("VocabularyEntryChanged", { koreanName: Schema.String }) {}

const sameEntry = Schema.toEquivalence(VocabularyEntry);

/** One of the names the entry would have is another entry's already, case aside. */
export class VocabularyNameTaken extends Schema.TaggedError<
  VocabularyNameTaken,
  { readonly brand: unique symbol }
>()("VocabularyNameTaken", { koreanName: Schema.String }) {}

const namesOf = ({ koreanName, englishName }: VocabularyEntry) => [
  koreanName,
  ...(englishName === null ? [] : [englishName]),
];

const isSameName = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
const sharedNames = Arr.intersectionWith(isSameName);
const namesWithout = Arr.differenceWith(isSameName);

/** Whether a name of the one is a name of the other in either language: they would be one word. */
const shareName = (one: VocabularyEntry, other: VocabularyEntry) =>
  sharedNames(namesOf(one), namesOf(other)).length > 0;

/** An entry the user confirmed, and where its meaning was found. */
interface ConfirmedVocabularyEntry extends VocabularyEntry {
  readonly source: VocabularyEntryWithoutEnglishName["source"];
  readonly reference: string;
}

const trimmed = ({
  koreanName,
  englishName,
  meaning,
  reference,
  ...entry
}: ConfirmedVocabularyEntry) => ({
  ...entry,
  koreanName: koreanName.trim(),
  englishName: englishName === null ? null : englishName.trim(),
  meaning: meaning.trim(),
  reference: reference.trim(),
});

/**
 * The entry one of `edit_vocabulary`'s writes, and the listed one it writes over. One given no
 * englishName is the listed entry that has its name in either language. What it leaves out stays
 * as the listed entry has it.
 */
const writtenEntry = (
  { koreanName, englishName, meaning, forbiddenSynonyms, source, reference }: VocabularyEntryInput,
  listedEntries: ReadonlyArray<VocabularyEntry>,
) => {
  const listed = Arr.findFirst(listedEntries, (entry) =>
    (englishName === undefined ? namesOf(entry) : [entry.koreanName]).some((name) =>
      isSameName(name, koreanName.trim()),
    ),
  );
  const kept = Option.getOrElse(listed, () => ({
    koreanName,
    englishName: null,
    forbiddenSynonyms: [],
  }));
  const written = trimmed({
    // The name is corrected to the letter case given; one found by its English name keeps its own.
    koreanName: isSameName(kept.koreanName, koreanName.trim()) ? koreanName : kept.koreanName,
    englishName: englishName ?? kept.englishName,
    meaning,
    forbiddenSynonyms: forbiddenSynonyms ?? kept.forbiddenSynonyms,
    source,
    reference,
  });
  return { listed, written };
};

/**
 * The entry as the wiki keeps it. Its source is who confirmed it, so a document or a page the
 * meaning was found in is named in the quote.
 */
const wikiEntryOf = (
  { koreanName, meaning, forbiddenSynonyms, source, reference }: ConfirmedVocabularyEntry,
  englishName: string,
): WikiVocabularyEntry => ({
  koreanName,
  englishName,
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
  /** The conversation; for a subagent or a Goal task agent the one that started it. */
  readonly sessionId: string;
}

const make = Effect.gen(function* () {
  const wiki = yield* Wiki;
  const goalStates = yield* GoalStates;
  const withoutEnglishName = yield* VocabularyEntriesWithoutEnglishName;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const entriesFor = Effect.fn("ProjectVocabulary.entriesFor")(function* ({
    projectId,
    sessionId,
  }: VocabularyConversation) {
    const goalInstanceId = yield* goalStates.goalInstanceId(sessionId);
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
    written: ReadonlyArray<WikiVocabularyEntry>,
  ) {
    const editId = yield* random.uuidV4();
    yield* wiki.openUserEdit(projectId, editId);
    yield* Effect.forEach(
      removed,
      (koreanName) => wiki.overlay.deleteVocabularyEntry(projectId, editId, koreanName),
      { discard: true, concurrency: 1 },
    );
    yield* Effect.forEach(
      written,
      (entry) => wiki.overlay.saveVocabularyEntry(projectId, editId, entry),
      { discard: true, concurrency: 1 },
    );
    yield* wiki.promoteOverlay(editId);
  });

  /**
   * Takes `replaced` out of the vocabulary and puts the written entries in it. An entry goes to one
   * store only, the wiki when it has an English name, so the next change finds what this one wrote.
   * A vocabulary grown past {@link maxVocabularyEntries} is refused. Gives the vocabulary as it is
   * afterwards.
   */
  const replaceEntries = Effect.fn("ProjectVocabulary.replaceEntries")(function* (
    projectId: string,
    change: {
      readonly entries: ReadonlyArray<VocabularyEntry>;
      readonly replaced: ReadonlyArray<VocabularyEntry>;
      readonly written: ReadonlyArray<ConfirmedVocabularyEntry>;
    },
  ) {
    const { entries, replaced, written } = change;
    const unnamed = written.filter(({ englishName }) => englishName === null);
    const named = written.flatMap((entry) =>
      entry.englishName === null ? [] : [wikiEntryOf(entry, entry.englishName)],
    );
    yield* withoutEnglishName.change(projectId, {
      // An entry is kept in its place when its name stays.
      remove: Arr.difference(
        replaced.flatMap(namesOf),
        unnamed.map(({ koreanName }) => koreanName),
      ),
      entries: unnamed,
    });
    const leavingWiki = replaced.filter(({ englishName }) => englishName !== null);
    if (leavingWiki.length > 0 || named.length > 0) {
      yield* changeWikiVocabulary(
        projectId,
        leavingWiki.map(({ koreanName }) => koreanName),
        named,
      );
    }
    const now = yield* read(projectId);
    if (now.length > maxVocabularyEntries && now.length > entries.length) {
      return yield* ToolFailed.make({
        code: "too_many_entries",
        tag: "ProjectVocabularyFull",
        detail: `The vocabulary would hold ${now.length} entries and holds at most ${maxVocabularyEntries}. In the same call, take off with remove the ones the project no longer uses. Nothing was changed.`,
        refused: true,
      });
    }
    return now;
  });

  /**
   * What `edit_vocabulary` does, as one change. A name two entries would have is refused: it would
   * then have two meanings. It answers what changed, not the vocabulary: the agent already reads
   * that in its prompt.
   */
  const save = Effect.fn("ProjectVocabulary.save")(
    function* (
      projectId: string,
      { entries: given = [], remove = [] }: typeof EditVocabularyInput.Type,
    ) {
      const entries = yield* read(projectId);
      const asked = remove.map((name) => name.trim());
      const isAsked = (entry: VocabularyEntry) => sharedNames(namesOf(entry), asked).length > 0;
      const listedEntries = entries.filter((entry) => !isAsked(entry));
      const changes = given.map((entry) => writtenEntry(entry, listedEntries));
      const isReplaced = (entry: VocabularyEntry) =>
        isAsked(entry) || changes.some(({ listed }) => Option.contains(listed, entry));
      const written = changes.map((change) => change.written);
      const afterwards = [...entries.filter((entry) => !isReplaced(entry)), ...written];
      const taken = Arr.findFirst(
        written,
        (entry) => Arr.countBy(afterwards, (other) => shareName(other, entry)) > 1,
      );
      if (Option.isSome(taken)) {
        return yield* nameTaken(
          `"${taken.value.koreanName}" would have the same name as another entry. When the two are one word, keep one of them and take the other off with remove in the same call; else give each a name of its own.`,
        );
      }
      const now = yield* replaceEntries(projectId, {
        entries,
        replaced: entries.filter(isReplaced),
        written,
      });
      const notListed = namesWithout(asked, entries.flatMap(namesOf));
      return {
        savedEntries: written.map(({ koreanName }) => koreanName),
        totalEntries: now.length,
        ...optionalProperty("notListed", notListed.length === 0 ? undefined : notListed),
      };
    },
    sql.withTransaction,
    Effect.catchTags(
      {
        ToolFailed: (failed) => Effect.fail(failed),
        // The project's own entries were compared above, so a Goal that has not merged has the name.
        EnglishNameTaken: ({ englishName }) =>
          Effect.fail(
            nameTaken(
              `A Goal in progress gives "${englishName}" to another entry. Give this one another englishName, or save it once that Goal has merged or stopped.`,
            ),
          ),
      },
      // A failure of a store names no statement.
      (error) =>
        Effect.fail(
          ToolFailed.make({
            code: "vocabulary_store_failed",
            tag: error._tag,
            detail: "The vocabulary could not be saved; try again or tell the user.",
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
    /** The entry the change is to, if it is still as the user read it. */
    const entryNamed = (koreanName: string) =>
      Effect.fromOption(Arr.findFirst(entries, (entry) => entry.koreanName === koreanName)).pipe(
        Effect.mapError(() => VocabularyEntryNotFound.make({ koreanName })),
        Effect.filterOrFail(
          (entry) => asRead === undefined || sameEntry(entry, asRead),
          () => VocabularyEntryChanged.make({ koreanName }),
        ),
      );

    return yield* ProjectVocabularyCommand.match(command, {
      remove: ({ koreanName }) =>
        Effect.flatMap(entryNamed(koreanName), (entry) =>
          replaceEntries(projectId, { entries, replaced: [entry], written: [] }),
        ),
      save: ({ koreanName, englishName, meaning, forbiddenSynonyms, replaces }) =>
        Effect.gen(function* () {
          const replaced = yield* Effect.transposeOption(
            Option.map(Option.fromUndefinedOr(replaces), entryNamed),
          );
          const written = trimmed({
            koreanName,
            englishName,
            meaning,
            forbiddenSynonyms,
            source: "user",
            reference: meaning,
          });
          if (
            entries.some((entry) => !Option.contains(replaced, entry) && shareName(entry, written))
          ) {
            return yield* VocabularyNameTaken.make({ koreanName });
          }
          return yield* replaceEntries(projectId, {
            entries,
            replaced: Option.toArray(replaced),
            written: [written],
          });
        }).pipe(
          // A Goal in progress gives the English name to another entry.
          Effect.catchTag("EnglishNameTaken", () =>
            Effect.fail(VocabularyNameTaken.make({ koreanName })),
          ),
        ),
    });
  }, sql.withTransaction);

  return {
    read,
    edit,
    save,

    /** The run's `edit_vocabulary` tool. */
    toolFor: (projectId: string): RunTool =>
      runTool({ ...editVocabularySpec, handler: (input) => save(projectId, input) }),

    /**
     * The vocabulary for an agent outside the engine, such as Claude Code or Codex, that has this
     * engine's MCP tools: the project's own, since its conversation has no Goal here.
     */
    promptForExternalAgent: (projectId: string) =>
      Effect.map(read(projectId), (entries) => vocabularyPrompt(entries, true).join("\n")),

    /**
     * The vocabulary, read once as the run starts and sent after the system prompts the hooks before
     * this one chose. An entry the run itself saves shows in the next run, so the run's prompt stays
     * the same from its first request to its last. `canSaveEntries` is whether the run has
     * edit_vocabulary; a run that cannot save gets no prompt from an empty vocabulary.
     */
    hookFor: Effect.fnUntraced(function* (
      conversation: VocabularyConversation,
      canSaveEntries: boolean,
    ) {
      const prompt = yield* Effect.cached(
        entriesFor(conversation).pipe(
          Effect.mapBoth({
            onSuccess: (entries) => vocabularyPrompt(entries, canSaveEntries),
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
