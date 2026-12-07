import { describe, expect, it } from "@effect/vitest";
import { Option } from "effect";
import { FileChange, provenDiff } from "./file-diff.ts";

const { delete_file, edit_file, write_file } = FileChange.cases;
const file = (text: string, sha256 = "sha-of-read") => Option.some({ text, sha256 });
const at = "/repo/a.ts";

describe("provenDiff", () => {
  it("places an edit by the file it was made of, or reads it back from the file it left", () => {
    const edit = edit_file.make({ path: "a.ts", oldText: "foo()", newText: "foo()\nbar()" });
    const placed = Option.some({ path: at, oldText: "x\nfoo()\n", newText: "x\nfoo()\nbar()\n" });
    const left = file("x\nfoo()\nbar()\n");
    expect(provenDiff({ change: edit, path: at, before: file("x\nfoo()\n"), after: left })).toEqual(
      placed,
    );
    // Read only once the tool had run: making the edit again would show it twice.
    expect(provenDiff({ change: edit, path: at, before: left, after: left })).toEqual(placed);
    // While the tool runs, a read the change does not name by its sha256 proves nothing.
    expect(
      provenDiff({ change: edit, path: at, before: file("x\nfoo()\n"), after: Option.none() }),
    ).toEqual(Option.none());
  });

  it("shows no edit whose place it cannot read back", () => {
    const removal = edit_file.make({ path: "a.ts", oldText: "b\n", newText: "" });
    expect(
      provenDiff({ change: removal, path: at, before: Option.none(), after: file("a\nc\n") }),
    ).toEqual(Option.none());
  });

  it("matches an edit written with plain newlines in a CRLF file", () => {
    const edit = edit_file.make({ path: "a.ts", oldText: "a\nb", newText: "a\nB" });
    expect(
      provenDiff({ change: edit, path: at, before: Option.none(), after: file("a\r\nB\r\n") }),
    ).toEqual(Option.some({ path: at, oldText: "a\r\nb\r\n", newText: "a\r\nB\r\n" }));
  });

  it("shows a new file whole, and a replaced or deleted one from the file its sha256 names", () => {
    const created = write_file.make({ path: "a.ts", content: "new\n" });
    expect(
      provenDiff({ change: created, path: at, before: Option.none(), after: Option.none() }),
    ).toEqual(Option.some({ path: at, oldText: null, newText: "new\n" }));
    const deleted = delete_file.make({ path: "a.ts", expectedSha256: "sha-of-read" });
    expect(
      provenDiff({ change: deleted, path: at, before: file("old\n"), after: Option.none() }),
    ).toEqual(Option.some({ path: at, oldText: "old\n", newText: "" }));
    // A read after something else changed the file is not what the change started from.
    expect(
      provenDiff({
        change: deleted,
        path: at,
        before: file("other\n", "sha-of-other"),
        after: Option.none(),
      }),
    ).toEqual(Option.none());
  });
});
