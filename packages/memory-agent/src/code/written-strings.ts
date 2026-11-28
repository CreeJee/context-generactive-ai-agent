import { parse, tokTypes, type Token } from "acorn";
import { HashSet, Result } from "effect";
import { transform } from "sucrase";

interface Script {
  /** The program as the sandbox runs it: its types removed. */
  readonly text: string;
  readonly tokens: ReadonlyArray<Token>;
}

/** The script and its tokens; no tokens when the code does not parse. */
const scriptOf = (code: string): Script =>
  Result.getOrElse(
    Result.try((): Script => {
      // The same transform as the sandbox's worker (`worker.ts`), so this reads the text that runs.
      const text = transform(`async function __program() {\n${code}\n}`, {
        transforms: ["typescript"],
        disableESTransforms: true,
      }).code;
      const tokens: Array<Token> = [];
      parse(text, { ecmaVersion: "latest", sourceType: "script", onToken: tokens });
      return { text, tokens };
    }),
    (): Script => ({ text: "", tokens: [] }),
  );

/**
 * The strings a program's code writes out in full: its string literals, and its template literals
 * without `${}`. A reviewed tool's call runs in the program only with these (`tools/code.ts`), so
 * whoever reviewed the code read every string such a call can carry. A string the program builds
 * (joined, read from a call's result, parsed from text) is not one, nor is text in a comment or in
 * a type. Nor is a literal with an escape: its value is not the text the reviewer read.
 */
export const writtenStrings = (code: string): HashSet.HashSet<string> => {
  const { text, tokens } = scriptOf(code);
  return HashSet.fromIterable(
    tokens.flatMap((token, index) => {
      // A string token spans its quotes; a template token spans only its text.
      const quoted = token.type === tokTypes.string;
      const template =
        token.type === tokTypes.template &&
        tokens[index - 1]?.type === tokTypes.backQuote &&
        tokens[index + 1]?.type === tokTypes.backQuote;
      const between = quoted
        ? text.slice(token.start + 1, token.end - 1)
        : text.slice(token.start, token.end);
      // Without a backslash the text between the quotes is the value itself. A template also turns
      // a carriage return into a line feed, so one with a carriage return is not counted either.
      const asWritten = !between.includes("\\") && !(template && between.includes("\r"));
      return (quoted || template) && asWritten ? [between] : [];
    }),
  );
};
