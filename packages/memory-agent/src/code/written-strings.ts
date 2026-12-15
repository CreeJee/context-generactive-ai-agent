import { Effect, HashSet, Option, Predicate, Schema } from "effect";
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
  /**
   * Tool names referenced as `external_<tool>` in executable code (identifiers, member accesses,
   * and static string subscripts, excluding comments, types, plain strings, and property labels).
   */
  readonly externalTools: HashSet.HashSet<string>;
}

export const nothingWritten: Written = {
  strings: HashSet.empty(),
  keys: HashSet.empty(),
  externalTools: HashSet.empty(),
};

const externalPrefix = "external_";
const externalToolName = (name: string): Option.Option<string> =>
  Option.liftPredicate(
    name.slice(externalPrefix.length),
    (toolName) => name.startsWith(externalPrefix) && toolName.length > 0,
  );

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
    const externalTools: Array<string> = [];
    const nonReferenceIdentifiers = new WeakSet<object>();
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
      Property: (node) => {
        if (!node.computed && !node.shorthand && node.key.type === "Identifier") {
          nonReferenceIdentifiers.add(node.key);
        }
      },
      MethodDefinition: (node) => {
        if (!node.computed && node.key.type === "Identifier") {
          nonReferenceIdentifiers.add(node.key);
        }
      },
      PropertyDefinition: (node) => {
        if (!node.computed && node.key.type === "Identifier") {
          nonReferenceIdentifiers.add(node.key);
        }
      },
      LabeledStatement: (node) => {
        nonReferenceIdentifiers.add(node.label);
      },
      BreakStatement: (node) => {
        if (node.label !== null) nonReferenceIdentifiers.add(node.label);
      },
      ContinueStatement: (node) => {
        if (node.label !== null) nonReferenceIdentifiers.add(node.label);
      },
      MemberExpression: (node) => {
        if (!node.computed) return;
        if (node.property.type === "Literal" && Predicate.isString(node.property.value)) {
          externalTools.push(...Option.toArray(externalToolName(node.property.value)));
          return;
        }
        if (
          node.property.type === "TemplateLiteral" &&
          node.property.expressions.length === 0 &&
          node.property.quasis[0] !== undefined
        ) {
          externalTools.push(
            ...Option.toArray(
              externalToolName(
                node.property.quasis[0].value.cooked ?? node.property.quasis[0].value.raw,
              ),
            ),
          );
        }
      },
      Identifier: (node) => {
        if (!nonReferenceIdentifiers.has(node)) {
          externalTools.push(...Option.toArray(externalToolName(node.name)));
        }
      },
    }).visit(parsed.program);
    return {
      strings: HashSet.fromIterable(strings),
      keys: HashSet.fromIterable(keys),
      externalTools: HashSet.fromIterable(externalTools),
    };
  });
});

/** Engine tool names referenced as `external_<tool>` in `code` (excluding comments, types, plain strings, and property labels). */
export const externalToolsIn = (code: string) =>
  Effect.map(writtenIn(code), ({ externalTools }) => externalTools);
