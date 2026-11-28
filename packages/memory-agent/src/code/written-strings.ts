import { Effect, HashSet, Predicate, Schema } from "effect";
import { transform } from "sucrase";
import { requireRuntime } from "../runtime/resources.ts";

/** What a program's code writes out in full, for whoever reviews the code to read. */
export interface Written {
  /**
   * The values of its string literals, and of its template literals without `${}`. A literal with
   * an escape is not one: its value is not the text the reviewer read.
   */
  readonly strings: HashSet.HashSet<string>;
  /**
   * The property names its object literals write as a name: `{ text: 1 }`, `{ text }`, a method's
   * or getter's name. A quoted name is in `strings`. A computed name is not written here, nor is a
   * name in a destructuring pattern or a class.
   */
  readonly keys: HashSet.HashSet<string>;
}

export const nothingWritten: Written = { strings: HashSet.empty(), keys: HashSet.empty() };

/** The parser, a native addon loaded as a runtime package, could not be loaded on this machine. */
export class CodeParserUnavailable extends Schema.TaggedError<
  CodeParserUnavailable,
  { readonly brand: unique symbol }
>()("CodeParserUnavailable", {}) {}

/** The code is not a program the sandbox can run: its types do not strip, or it does not parse. */
export class CodeNotParsed extends Schema.TaggedError<
  CodeNotParsed,
  { readonly brand: unique symbol }
>()("CodeNotParsed", {}) {}

/**
 * What the code of a program writes out in full. A reviewed tool's call runs in the program only
 * with these (`tools/code.ts`), so whoever reviewed the code read every string such a call can
 * carry. A string the program builds (joined, read from a call's result, parsed from text) is not
 * one, nor is text in a comment or in a type.
 */
export const writtenIn = Effect.fn("writtenIn")(function* (code: string) {
  const { parseSync, Visitor } = yield* requireRuntime("oxc-parser").pipe(
    Effect.mapError(() => CodeParserUnavailable.make({})),
  );
  // The same transform as the sandbox's worker (`worker.ts`), so this reads the text that runs.
  const text = yield* Effect.try({
    try: () =>
      transform(`async function __program() {\n${code}\n}`, {
        transforms: ["typescript"],
        disableESTransforms: true,
      }).code,
    catch: () => CodeNotParsed.make({}),
  });
  const parsed = parseSync("program.js", text, { sourceType: "script" });
  // The parser gives a tree for the part it could read even when the code has an error.
  if (parsed.errors.length > 0) return yield* CodeNotParsed.make({});
  return yield* Effect.sync((): Written => {
    const strings: Array<string> = [];
    const keys: Array<string> = [];
    new Visitor({
      // A quoted property name is a literal too, and is visited as one.
      Literal: ({ value, raw }) => {
        if (Predicate.isString(value) && raw?.slice(1, -1) === value) strings.push(value);
      },
      TemplateLiteral: ({ quasis: [only], expressions }) => {
        // A template turns a carriage return into a line feed; such a value is not as written.
        if (
          expressions.length === 0 &&
          only !== undefined &&
          only.value.cooked === only.value.raw
        ) {
          strings.push(only.value.raw);
        }
      },
      ObjectExpression: ({ properties }) => {
        properties.forEach((property) => {
          if (
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier"
          ) {
            keys.push(property.key.name);
          }
        });
      },
    }).visit(parsed.program);
    return { strings: HashSet.fromIterable(strings), keys: HashSet.fromIterable(keys) };
  });
});
