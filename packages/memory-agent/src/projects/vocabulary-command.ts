import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";
import { VocabularyEntry } from "../wiki/contracts.ts";
import { oneLine } from "./one-line.ts";

/**
 * What the user changes in a project's vocabulary by hand.
 *
 * - `save` { koreanName, englishName, meaning, forbiddenSynonyms, replaces?, asRead? }: adds an
 *   entry, or writes over the one whose koreanName is now `replaces`.
 * - `remove` { koreanName, asRead? }: takes an entry out of the vocabulary.
 *
 * `asRead` is the entry as the user saw it when they began the change. The change is refused when
 * the entry is another by now, so it never writes over what they did not see.
 */
export const ProjectVocabularyCommand = JsonTaggedUnion({
  save: {
    koreanName: oneLine(80),
    englishName: Schema.NullOr(oneLine(80)),
    meaning: oneLine(400),
    forbiddenSynonyms: Schema.Array(oneLine(80)).check(Schema.isMaxLength(10)),
    replaces: Schema.optionalKey(Schema.String),
    asRead: Schema.optionalKey(VocabularyEntry),
  },
  remove: { koreanName: Schema.String, asRead: Schema.optionalKey(VocabularyEntry) },
});
export type ProjectVocabularyCommand = typeof ProjectVocabularyCommand.Type;
