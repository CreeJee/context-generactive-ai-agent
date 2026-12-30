import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { externalToolsIn, writtenIn } from "../src/code-execution/written-strings.ts";

const strings = (code: string) =>
  Effect.map(writtenIn(code), (written) => [...written.strings].toSorted());
const keys = (code: string) =>
  Effect.map(writtenIn(code), (written) => [...written.keys].toSorted());
const externalTools = (code: string) =>
  Effect.map(externalToolsIn(code), (tools) => [...tools].toSorted());
/** The tag of the failure to read `code`. */
const unread = (code: string) => Effect.map(Effect.flip(writtenIn(code)), ({ _tag }) => _tag);

describe("the strings a program's code writes", () => {
  it.effect("reads quoted strings and templates without ${}", () =>
    Effect.gen(function* () {
      expect(yield* strings("const x = ['a', \"b\", `c`];")).toEqual(["a", "b", "c"]);
      expect(yield* strings('const x = "it\'s";')).toEqual(["it's"]);
      expect(yield* strings("const x = `a\nb`;")).toEqual(["a\nb"]);
    }),
  );

  it.effect("does not count a literal with an escape", () =>
    Effect.gen(function* () {
      const code = [
        'const a = "line\\nbreak";',
        "const b = 'it\\'s';",
        'const c = ["\\x72m", "\\u0072m"];',
      ].join("\n");
      expect(yield* strings(code)).toEqual([]);
    }),
  );

  it.effect("does not count the parts of a template with ${}", () =>
    Effect.gen(function* () {
      expect(yield* strings("const y = 1; const x = `x${y}z`;")).toEqual([]);
    }),
  );

  it.effect("counts the parts of a joined string, not the whole", () =>
    Effect.gen(function* () {
      expect(yield* strings('const x = "a" + "b";')).toEqual(["a", "b"]);
    }),
  );

  it.effect("does not count text in a comment or in a type", () =>
    Effect.gen(function* () {
      expect(yield* strings('// "in a comment"\n/* "block" */\nconst n = 1;')).toEqual([]);
      expect(yield* strings('const y = 1 as never; const x: "typed" = y as "cast";')).toEqual([]);
    }),
  );

  it.effect("does not count a value inside text the program parses", () =>
    Effect.gen(function* () {
      expect(yield* strings('const x = JSON.parse(\'{"k":"inner"}\');')).toEqual(['{"k":"inner"}']);
    }),
  );

  it.effect("reads nothing from code that does not parse", () =>
    Effect.gen(function* () {
      expect(yield* unread('const = ; const x = { a: "a" };')).toBe("CodeNotParsed");
      expect(yield* unread('const x = { a: "a" }; return await x({ a: );')).toBe("CodeNotParsed");
      // For this error the parser still gives the whole tree, with the object literal in it.
      expect(yield* unread('const x = { a: "a" }; ({ a = 1 });')).toBe("CodeNotParsed");
      expect(yield* strings("")).toEqual([]);
    }),
  );

  it.effect("reads the code as a function body", () =>
    Effect.gen(function* () {
      expect(yield* strings('await external_x({ text: "top" }); return 1;')).toEqual(["top"]);
    }),
  );
});

describe("the keys a program's code writes", () => {
  it.effect("reads the names of an object literal's properties", () =>
    Effect.gen(function* () {
      expect(
        yield* keys(
          "const short = 1; const x = { name: 1, short, run() {}, get read() { return 1; } };",
        ),
      ).toEqual(["name", "read", "run", "short"]);
    }),
  );

  it.effect("counts a quoted key as a string, and a computed key not at all", () =>
    Effect.gen(function* () {
      const code =
        'const k = ["a", "b"].join(""); const x = { "quoted": 1, [k]: 2, ["lit"]: 3, 7: 4 };';
      expect(yield* keys(code)).toEqual([]);
      expect(yield* strings(code)).toEqual(["", "a", "b", "lit", "quoted"]);
    }),
  );

  it.effect("does not count a name outside an object literal", () =>
    Effect.gen(function* () {
      expect(
        yield* keys(
          "const { taken } = input; class C { member = 1; method() {} } const f = (param) => (param ? taken : C);",
        ),
      ).toEqual([]);
    }),
  );

  it.effect("does not count a key's name as a string", () =>
    Effect.gen(function* () {
      expect(yield* strings("const x = { text: 1 };")).toEqual([]);
    }),
  );
});

describe("the external tools a program's code references", () => {
  it.effect(
    "reads direct calls, identifier aliases, shorthand properties, and member lookups",
    () =>
      Effect.gen(function* () {
        const code = [
          'await external_read_file({ path: "a" });',
          "const edit = external_edit_file;",
          "const obj = { external_write_file };",
          "await globalThis.external_delete_file?.({});",
          'await globalThis["external_write_outside_file"]?.({});',
          "await globalThis[`external_delete_outside_file`]?.({});",
        ].join("\n");
        expect(yield* externalTools(code)).toEqual([
          "delete_file",
          "delete_outside_file",
          "edit_file",
          "read_file",
          "write_file",
          "write_outside_file",
        ]);
      }),
  );

  it.effect(
    "ignores comments, TypeScript types, string literals, and non-shorthand object keys",
    () =>
      Effect.gen(function* () {
        const code = [
          "// external_write_file in line comment",
          "/* external_edit_file in block comment */",
          "type Alias = typeof external_delete_file;",
          "external_write_outside_file: for (const item of [0]) { continue external_write_outside_file; }",
          "external_delete_outside_file: { break external_delete_outside_file; }",
          'const suffix = "file";',
          "await globalThis[`external_write_${suffix}`]?.({});",
          'await external_search_files({ pattern: "external_write_file", external_edit_file: 1 });',
          "class Holder { external_delete_file() {} }",
        ].join("\n");
        expect(yield* externalTools(code)).toEqual(["search_files"]);
      }),
  );
});
