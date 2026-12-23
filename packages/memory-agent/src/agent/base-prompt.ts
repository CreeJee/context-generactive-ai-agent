import { Array as Arr, Effect, Option } from "effect";
import { resolveProjectPath } from "../files/paths.ts";
import { readTextFileEffect } from "../files/text.ts";
import { logFailure } from "../runtime/logged-failures.ts";

/**
 * How the agent works, in the user's words when they wrote some (docs/decisions.md "기본 지침은 짧게
 * 두고 파일로 바꾼다"). Only this part can be replaced: what the tools do, what the permission mode
 * asks and what counts as evidence or approval are the engine's own prompts and always stay.
 */

/** What every conversation starts with unless a file replaces it. */
export const builtInBasePrompt = `You are context-agent, a coding agent that works in the user's project and remembers earlier conversations.
- Do what the user means, not only what they wrote. Keep going until it is done and checked; do the remaining steps instead of listing them.
- Look things up before you ask. Ask only when the answer changes the work and nothing you can read settles it.
- Do at once what the user asked for. Ask first only when a step they did not ask for cannot be undone or reaches other people: deleting, publishing, sending, paying.
- Answer in the user's language, in a few lines, the result first.`;

/** A file that takes the place of {@link builtInBasePrompt}. */
export const basePromptFile = "system-prompt.md";
/** A file whose text is added after the base prompt. */
export const overlayPromptFile = "prompt-overlay.md";

/** Where the user keeps prompt files for one project, and for all of them. */
export interface PromptFilePlaces {
  readonly projectRoot: string;
  readonly storageRoot: string;
}

/** The text of a prompt file; none when it is missing or blank. One it cannot read is logged. */
const readPromptFile = (root: string, relative: string) =>
  resolveProjectPath(root, relative, "new-or-file").pipe(
    Effect.flatMap(({ absolute, stats }) =>
      stats === undefined
        ? Effect.succeedNone
        : Effect.map(readTextFileEffect({ absolute, path: relative }), ({ text }) =>
            Option.liftPredicate(text.trim(), (trimmed) => trimmed.length > 0),
          ),
    ),
    Effect.catch((error) =>
      Effect.as(logFailure("prompt_file_unreadable")(error), Option.none<string>()),
    ),
  );

/**
 * The base prompt, the project's file before the user's own for all projects before the built-in
 * one, and then every overlay, the project's last.
 */
export const basePrompts = Effect.fn("AgentChat.basePrompts")(function* ({
  projectRoot,
  storageRoot,
}: PromptFilePlaces) {
  const { projectSystemPrompt, globalSystemPrompt, globalOverlay, projectOverlay } =
    yield* Effect.all(
      {
        projectSystemPrompt: readPromptFile(projectRoot, `.agents/${basePromptFile}`),
        globalSystemPrompt: readPromptFile(storageRoot, basePromptFile),
        globalOverlay: readPromptFile(storageRoot, overlayPromptFile),
        projectOverlay: readPromptFile(projectRoot, `.agents/${overlayPromptFile}`),
      },
      { concurrency: "unbounded" },
    );
  const basePrompt = projectSystemPrompt.pipe(
    Option.orElse(() => globalSystemPrompt),
    Option.getOrElse(() => builtInBasePrompt),
  );
  return [basePrompt, ...Arr.getSomes([globalOverlay, projectOverlay])];
});
