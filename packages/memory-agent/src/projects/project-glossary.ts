import { Context, Effect, Layer, Option } from "effect";
import { asRunFailed, type RunHook } from "../loop/run.ts";
import type { ProjectGlossaryEntry } from "../wiki/contracts.ts";
import { Wiki } from "../wiki/wiki.ts";
import { Workflows } from "../workflow/workflow.ts";
import { saveProjectTermsSpec } from "./terms.ts";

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

/** Whose glossary: a project's, with what the conversation's Goal changes in the wiki. */
export interface GlossaryConversation {
  readonly projectId: string;
  /** The conversation; for a subagent or a card agent the one that started it. */
  readonly sessionId: string;
}

const make = Effect.gen(function* () {
  const wiki = yield* Wiki;
  const workflows = yield* Workflows;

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

  return {
    /**
     * The glossary for an agent outside the engine, such as Claude Code or Codex, that has this
     * engine's MCP tools: the project's own, since its conversation has no Goal here.
     */
    promptForExternalAgent: (projectId: string) =>
      Effect.map(wiki.readProjectGlossary(projectId, Option.none()), (entries) =>
        glossaryPrompt(entries, true).join("\n"),
      ),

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
