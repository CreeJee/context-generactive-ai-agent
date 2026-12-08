import { describe, expect, it } from "@effect/vitest";
import { textPreview } from "./text-outline.ts";

/** The outline lines of a preview, after its heading. */
const outlineOf = (preview: string) =>
  preview.split("Outline of the full result, each element at the offset to read it from:\n")[1];

describe("text preview", () => {
  it("keeps the start and end and outlines the elements at their offsets", () => {
    const rows = Array.from(
      { length: 400 },
      (_, index) => `      <text id="2:${index}" name="Label ${index}" x="0" y="${index}" />`,
    );
    const text = [
      '<canvas id="1:1" name="Page">',
      '  <frame id="1:2" name="Body" x="0" y="0">',
      '    <frame id="1:3" name="List">',
      ...rows,
      "    </frame>",
      "  </frame>",
      "</canvas>",
    ].join("\n");
    const preview = textPreview(text);
    expect(preview.startsWith('<canvas id="1:1" name="Page">\n')).toBe(true);
    expect(preview).toContain("</canvas>");
    // The 400 rows do not fit, so the outline stops above them and says so.
    expect(outlineOf(preview)).toBe(
      [
        '@0 canvas 1:1 "Page"',
        `  @${text.indexOf('<frame id="1:2"')} frame 1:2 "Body"`,
        `    @${text.indexOf('<frame id="1:3"')} frame 1:3 "List"`,
        "(400 deeper elements are not listed: search the full result for an id or name.)",
      ].join("\n"),
    );
    expect(preview.length).toBeLessThan(text.length / 2);
  });

  it("outlines design code by its node ids and functions", () => {
    const filler = Array.from(
      { length: 600 },
      (_, index) => `const img${index} = "asset-${index}";`,
    );
    const code = [
      ...filler,
      "function Card({ title }: Props) {",
      "  return (",
      '    <div className="relative" data-node-id="5:1" data-name="Card">',
      '      <p className="text-sm" data-node-id="5:2">{title}</p>',
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const outline = outlineOf(textPreview(code));
    expect(outline).toBe(
      [
        `@${code.indexOf("function Card")} function Card`,
        `  @${code.indexOf("<div")} div 5:1 "Card"`,
        `    @${code.indexOf("<p ")} p 5:2`,
      ].join("\n"),
    );
  });

  it("sends text without named elements as its start and end", () => {
    const text = Array.from({ length: 2_000 }, (_, index) => `line ${index}`).join("\n");
    const preview = textPreview(text);
    expect(preview).not.toContain("Outline");
    expect(preview).toContain("characters are left out here: read them by offset or search");
    expect(preview.endsWith("line 1999")).toBe(true);
  });
});
