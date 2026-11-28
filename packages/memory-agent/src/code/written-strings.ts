import { parse, type Literal } from "acorn";
import { simple } from "acorn-walk";
import { HashSet, Predicate, Result } from "effect";
import { transform } from "sucrase";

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

const nothing: Written = { strings: HashSet.empty(), keys: HashSet.empty() };

/** The literal's value, when it is a string written between its quotes without an escape. */
const stringOf = ({ value, raw }: Literal): ReadonlyArray<string> =>
  Predicate.isString(value) && raw?.slice(1, -1) === value ? [value] : [];

/**
 * What the code of a program writes out in full. A reviewed tool's call runs in the program only
 * with these (`tools/code.ts`), so whoever reviewed the code read every string such a call can
 * carry. A string the program builds (joined, read from a call's result, parsed from text) is not
 * one, nor is text in a comment or in a type. Code that does not parse writes nothing.
 */
export const writtenIn = (code: string): Written =>
  Result.getOrElse(
    Result.try((): Written => {
      // The same transform as the sandbox's worker (`worker.ts`), so this reads the text that runs.
      const text = transform(`async function __program() {\n${code}\n}`, {
        transforms: ["typescript"],
        disableESTransforms: true,
      }).code;
      const strings: Array<string> = [];
      const keys: Array<string> = [];
      simple(parse(text, { ecmaVersion: "latest", sourceType: "script" }), {
        Literal: (node) => {
          strings.push(...stringOf(node));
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
            // The walk visits a property's name only when it is computed.
            if (property.type !== "Property" || property.computed) return;
            if (property.key.type === "Identifier") keys.push(property.key.name);
            if (property.key.type === "Literal") strings.push(...stringOf(property.key));
          });
        },
      });
      return { strings: HashSet.fromIterable(strings), keys: HashSet.fromIterable(keys) };
    }),
    () => nothing,
  );
