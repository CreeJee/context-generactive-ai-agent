import { Schema } from "effect";

/** One line of text of at most `characters`, starting with something written. */
export const oneLine = (characters: number) =>
  Schema.String.check(Schema.isPattern(/^\S[^\n\r]*$/), Schema.isMaxLength(characters));
