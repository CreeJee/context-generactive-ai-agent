import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";
import { ProjectVocabularyEntry } from "../wiki/contracts.ts";
import { oneLine } from "./one-line.ts";

/**
 * What the user changes in a project's vocabulary by hand.
 *
 * - `put` { term, codeTerm, meaning, forbiddenSynonyms, replaces?, asRead? }: adds a word, or
 *   writes over the one now called `replaces`.
 * - `remove` { term, asRead? }: takes a word off the vocabulary.
 *
 * `asRead` is the word as the user saw it when they began the change. The change is refused when
 * the word is another by now, so it never writes over what they did not see.
 */
export const ProjectVocabularyCommand = JsonTaggedUnion({
  put: {
    term: oneLine(80),
    codeTerm: Schema.NullOr(oneLine(80)),
    meaning: oneLine(400),
    forbiddenSynonyms: Schema.Array(oneLine(80)).check(Schema.isMaxLength(10)),
    replaces: Schema.optionalKey(Schema.String),
    asRead: Schema.optionalKey(ProjectVocabularyEntry),
  },
  remove: { term: Schema.String, asRead: Schema.optionalKey(ProjectVocabularyEntry) },
});
export type ProjectVocabularyCommand = typeof ProjectVocabularyCommand.Type;
