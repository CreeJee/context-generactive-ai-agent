import { HashSet } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { writtenStrings } from "../src/code/written-strings.ts";

const written = (code: string) => [...writtenStrings(code)].toSorted();
const has = (code: string, text: string) => HashSet.has(writtenStrings(code), text);

describe("the strings a program's code writes", () => {
  it("reads quoted strings and templates without ${}", () => {
    expect(written("const x = ['a', \"b\", `c`];")).toEqual(["a", "b", "c"]);
    expect(has('const x = "it\'s";', "it's")).toBe(true);
    expect(has("const x = `a\nb`;", "a\nb")).toBe(true);
  });

  it("does not count a literal with an escape", () => {
    expect(
      written(
        [
          'const a = "line\\nbreak";',
          "const b = 'it\\'s';",
          'const c = ["\\x72m", "\\u0072m"];',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("does not count the parts of a template with ${}", () => {
    expect(written("const y = 1; const x = `x${y}z`;")).toEqual([]);
  });

  it("counts the parts of a joined string, not the whole", () => {
    expect(written('const x = "a" + "b";')).toEqual(["a", "b"]);
  });

  it("does not count text in a comment or in a type", () => {
    expect(written('// "in a comment"\n/* "block" */\nconst n = 1;')).toEqual([]);
    expect(written('const y = 1 as never; const x: "typed" = y as "cast";')).toEqual([]);
  });

  it("does not count a value inside text the program parses", () => {
    expect(written('const x = JSON.parse(\'{"k":"inner"}\');')).toEqual(['{"k":"inner"}']);
  });

  it("gives nothing for code that does not parse", () => {
    expect(written('const = ; const x = "a";')).toEqual([]);
  });

  it("reads the code as a function body", () => {
    expect(written('await external_x({ text: "top" }); return 1;')).toEqual(["top"]);
  });
});
