import { Schema } from "effect";
import { JsonTaggedUnion } from "../json-tagged-union.ts";
import { oneLine } from "./one-line.ts";

/**
 * What the user changes in a project's glossary by hand.
 *
 * - `put` { term, codeTerm, meaning, forbiddenSynonyms, replaces? }: adds a word, or writes over
 *   the one now called `replaces`.
 * - `remove` { term }: takes a word off the glossary.
 */
export const ProjectGlossaryCommand = JsonTaggedUnion({
  put: {
    term: oneLine(80),
    codeTerm: Schema.NullOr(oneLine(80)),
    meaning: oneLine(400),
    forbiddenSynonyms: Schema.Array(oneLine(80)).check(Schema.isMaxLength(10)),
    replaces: Schema.optionalKey(Schema.String),
  },
  remove: { term: Schema.String },
});
export type ProjectGlossaryCommand = typeof ProjectGlossaryCommand.Type;
