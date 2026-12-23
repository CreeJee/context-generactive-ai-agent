import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import { type GlossaryTerm, ProjectGlossaryEntry } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { Workflows } from "../workflow/workflow.ts";
import { ProjectGlossaryCommand } from "./glossary-command.ts";
import { ProjectTerms, saveProjectTermsSpec } from "./terms.ts";

/**
 * The one glossary a run of a project reads (docs/decisions.md "모든 대화가 단어사전 하나를 읽는다"):
 * the terms its conversations saved and the wiki's glossary, as one list. The two are stored apart;
 * only their reading is joined (`Wiki.readProjectGlossary`).
 */

/** One word of the list, with its name in code, the words it replaces and its meaning. */
const entryLine = ({ term, codeTerm, forbiddenSynonyms, meaning }: ProjectGlossaryEntry) => {
  const notes = [
    ...(codeTerm === null ? [] : [`in code: ${codeTerm}`]),
    ...(forbiddenSynonyms.length === 0 ? [] : [`never: ${forbiddenSynonyms.join(", ")}`]),
  ];
  return `- ${term}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}: ${meaning}`;
};

/**
 * The order to use the glossary, and the glossary with every meaning whole. Empty when there is
 * nothing to use or save. A list cut to words or first sentences, with a tool for the rest, made
 * answers wrong: the model did not look up what it did not know was cut (eval/tool-use.ts
 * `glossary-meaning`, `glossary-detail`).
 */
const glossaryPrompt = (entries: ReadonlyArray<ProjectGlossaryEntry>, canSaveTerms: boolean) => {
  const glossaryRules = [
    ...(entries.length === 0
      ? []
      : ["Use these words, with these meanings, in what you write and in the names you choose."]),
    ...(canSaveTerms
      ? [
          `Get a new word confirmed: propose the word and its meaning to the user in your answer, and save it with ${saveProjectTermsSpec.name} only once they agree. A word or meaning the user gave you is already confirmed; save it.`,
        ]
      : []),
    ...(entries.length === 0
      ? []
      : ["When the user, the code or your task gives one another meaning, say so."]),
  ];
  return glossaryRules.length === 0
    ? []
    : [["[Project glossary]", glossaryRules.join(" "), ...entries.map(entryLine)].join("\n")];
};

/** The word a change is to is not in the glossary, as when it was changed elsewhere meanwhile. */
export class GlossaryWordNotFound extends Schema.TaggedError<
  GlossaryWordNotFound,
  { readonly brand: unique symbol }
>()("GlossaryWordNotFound", { term: Schema.String }) {}

/** The word was changed since the user read it, by a conversation, a Goal or another window. */
export class GlossaryWordChanged extends Schema.TaggedError<
  GlossaryWordChanged,
  { readonly brand: unique symbol }
>()("GlossaryWordChanged", { term: Schema.String }) {}

const sameEntry = Schema.toEquivalence(ProjectGlossaryEntry);

/** Another word of the glossary already has this term or this name in code, case aside. */
export class GlossaryWordTaken extends Schema.TaggedError<
  GlossaryWordTaken,
  { readonly brand: unique symbol }
>()("GlossaryWordTaken", { term: Schema.String }) {}

/** The names an entry holds, by which another entry with one of them would be the same word. */
const namesOf = ({ term, codeTerm }: Pick<ProjectGlossaryEntry, "term" | "codeTerm">) => [
  term,
  ...(codeTerm === null ? [] : [codeTerm]),
];

const isSameName = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
const sharedNames = Arr.intersectionWith(isSameName);
const namesWithout = Arr.differenceWith(isSameName);

/** Whose glossary: a project's, with what the conversation's Goal changes in the wiki. */
export interface GlossaryConversation {
  readonly projectId: string;
  /** The conversation; for a subagent or a card agent the one that started it. */
  readonly sessionId: string;
}

const make = Effect.gen(function* () {
  const wiki = yield* Wiki;
  const workflows = yield* Workflows;
  const terms = yield* ProjectTerms;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const entriesFor = Effect.fn("ProjectGlossary.entriesFor")(function* ({
    projectId,
    sessionId,
  }: GlossaryConversation) {
    const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
    const overlay = yield* Option.match(Option.fromNullishOr(goalInstanceId), {
      onNone: () => Effect.succeedNone,
      onSome: (goal) => wiki.activeOverlay(projectId, goal),
    });
    return yield* wiki.readProjectGlossary(projectId, overlay);
  });

  /** The project's glossary without any Goal's changes. */
  const read = (projectId: string) => wiki.readProjectGlossary(projectId, Option.none());

  /** Changes the wiki's glossary as one promoted Overlay, so the wiki's history keeps the change. */
  const changeWikiGlossary = Effect.fn("ProjectGlossary.changeWikiGlossary")(function* (
    projectId: string,
    removed: Option.Option<string>,
    written: Option.Option<GlossaryTerm>,
  ) {
    const editId = yield* random.uuidV4();
    yield* wiki.openUserEdit(projectId, editId);
    yield* Effect.transposeOption(
      Option.map(removed, (domainTerm) => wiki.deleteGlossaryTerm(projectId, editId, domainTerm)),
    );
    yield* Effect.transposeOption(
      Option.map(written, (entry) => wiki.putGlossaryTerm(projectId, editId, entry)),
    );
    yield* wiki.promoteOverlay(editId);
  });

  /**
   * Makes the user's change to the glossary at once: the user writing it is its confirmation. A
   * word is left in one store only, the wiki when it has a name in code and the saved terms when it
   * has none, so the next edit finds what this one wrote. Gives the glossary as it is afterwards.
   */
  const edit = Effect.fn("ProjectGlossary.edit")(function* (
    projectId: string,
    command: ProjectGlossaryCommand,
  ) {
    const entries = yield* read(projectId);
    const { asRead } = command;
    /** The word the change is to, if it is still as the user read it. */
    const entryNamed = (term: string) =>
      Effect.fromOption(Arr.findFirst(entries, (entry) => entry.term === term)).pipe(
        Effect.mapError(() => GlossaryWordNotFound.make({ term })),
        Effect.filterOrFail(
          (entry) => asRead === undefined || sameEntry(entry, asRead),
          () => GlossaryWordChanged.make({ term }),
        ),
      );
    const inWiki = (entry: ProjectGlossaryEntry) =>
      entry.codeTerm === null ? Option.none() : Option.some(entry.term);

    yield* ProjectGlossaryCommand.match(command, {
      remove: ({ term }) =>
        Effect.gen(function* () {
          const entry = yield* entryNamed(term);
          yield* terms.change(projectId, { remove: namesOf(entry) });
          if (entry.codeTerm !== null) {
            yield* changeWikiGlossary(projectId, inWiki(entry), Option.none());
          }
        }),
      put: ({ replaces, asRead: _read, ...written }) =>
        Effect.gen(function* () {
          const replaced = yield* Effect.transposeOption(
            Option.map(Option.fromUndefinedOr(replaces), entryNamed),
          );
          const names = namesOf(written);
          const holder = Arr.findFirst(
            entries,
            (entry) =>
              !Option.contains(replaced, entry) && sharedNames(namesOf(entry), names).length > 0,
          );
          if (Option.isSome(holder)) {
            return yield* GlossaryWordTaken.make({ term: holder.value.term });
          }
          const { term, codeTerm, meaning, forbiddenSynonyms } = written;
          const replacedNames = Option.match(replaced, { onNone: () => [], onSome: namesOf });
          const wikiTerm = Option.flatMap(replaced, inWiki);
          const savedTerm = { term, meaning, forbiddenSynonyms, source: "user" as const };
          yield* terms.change(
            projectId,
            codeTerm === null
              ? {
                  // Kept in its place on the list when its name stays.
                  remove: namesWithout(replacedNames, names),
                  terms: [{ ...savedTerm, reference: "The user's change in the glossary." }],
                }
              : { remove: replacedNames },
          );
          if (codeTerm === null && Option.isNone(wikiTerm)) return;
          yield* changeWikiGlossary(
            projectId,
            wikiTerm,
            codeTerm === null
              ? Option.none()
              : Option.some({
                  domainTerm: term,
                  codeTerm,
                  meaning,
                  forbiddenSynonyms,
                  provenance: { source: "user", quote: meaning },
                }),
          );
        }),
    });
    return yield* read(projectId);
  }, sql.withTransaction);

  return {
    read,
    edit,

    /**
     * The glossary for an agent outside the engine, such as Claude Code or Codex, that has this
     * engine's MCP tools: the project's own, since its conversation has no Goal here.
     */
    promptForExternalAgent: (projectId: string) =>
      Effect.map(read(projectId), (entries) => glossaryPrompt(entries, true).join("\n")),

    /**
     * The glossary, read once as the run starts and sent after the system prompts the hooks before
     * this one chose. A term the run itself saves shows in the next run, so the run's prompt stays
     * the same from its first request to its last. `canSaveTerms` is whether the run has
     * save_project_terms; a run that cannot save gets no prompt from an empty glossary.
     */
    hookFor: Effect.fnUntraced(function* (
      conversation: GlossaryConversation,
      canSaveTerms: boolean,
    ) {
      const prompt = yield* Effect.cached(
        entriesFor(conversation).pipe(
          Effect.mapBoth({
            onSuccess: (entries) => glossaryPrompt(entries, canSaveTerms),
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

/** Each project's glossary as its runs read it. */
export class ProjectGlossary extends Context.Service<
  ProjectGlossary,
  Effect.Success<typeof make>
>()("memory-agent/projects/project-glossary/ProjectGlossary") {
  static readonly layer = Layer.effect(ProjectGlossary, make);
}
