import { describe, expect, it } from "vite-plus/test";
import { writtenIn } from "../src/code/written-strings.ts";

const strings = (code: string) => [...writtenIn(code).strings].toSorted();
const keys = (code: string) => [...writtenIn(code).keys].toSorted();

describe("the strings a program's code writes", () => {
  it("reads quoted strings and templates without ${}", () => {
    expect(strings("const x = ['a', \"b\", `c`];")).toEqual(["a", "b", "c"]);
    expect(strings('const x = "it\'s";')).toEqual(["it's"]);
    expect(strings("const x = `a\nb`;")).toEqual(["a\nb"]);
  });

  it("does not count a literal with an escape", () => {
    expect(
      strings(
        [
          'const a = "line\\nbreak";',
          "const b = 'it\\'s';",
          'const c = ["\\x72m", "\\u0072m"];',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("does not count the parts of a template with ${}", () => {
    expect(strings("const y = 1; const x = `x${y}z`;")).toEqual([]);
  });

  it("counts the parts of a joined string, not the whole", () => {
    expect(strings('const x = "a" + "b";')).toEqual(["a", "b"]);
  });

  it("does not count text in a comment or in a type", () => {
    expect(strings('// "in a comment"\n/* "block" */\nconst n = 1;')).toEqual([]);
    expect(strings('const y = 1 as never; const x: "typed" = y as "cast";')).toEqual([]);
  });

  it("does not count a value inside text the program parses", () => {
    expect(strings('const x = JSON.parse(\'{"k":"inner"}\');')).toEqual(['{"k":"inner"}']);
  });

  it("gives nothing for code that does not parse", () => {
    expect(writtenIn('const = ; const x = { a: "a" };')).toEqual(writtenIn(""));
    expect(strings("")).toEqual([]);
  });

  it("reads the code as a function body", () => {
    expect(strings('await external_x({ text: "top" }); return 1;')).toEqual(["top"]);
  });
});

describe("the keys a program's code writes", () => {
  it("reads the names of an object literal's properties", () => {
    expect(
      keys("const short = 1; const x = { name: 1, short, run() {}, get read() { return 1; } };"),
    ).toEqual(["name", "read", "run", "short"]);
  });

  it("counts a quoted key as a string, and a computed key not at all", () => {
    const code =
      'const k = ["a", "b"].join(""); const x = { "quoted": 1, [k]: 2, ["lit"]: 3, 7: 4 };';
    expect(keys(code)).toEqual([]);
    expect(strings(code)).toEqual(["", "a", "b", "lit", "quoted"]);
  });

  it("does not count a name outside an object literal", () => {
    expect(
      keys(
        "const { taken } = input; class C { member = 1; method() {} } const f = (param) => (param ? taken : C);",
      ),
    ).toEqual([]);
  });

  it("does not count a key's name as a string", () => {
    expect(strings("const x = { text: 1 };")).toEqual([]);
  });
});
