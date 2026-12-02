import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { describe, expect, test } from "vite-plus/test";
import { CodeBlockContent } from "./code-block";

const render = (node: ReactElement) => renderToStaticMarkup(node);

const lines = (html: string) =>
  [...html.matchAll(/data-slot="code-block-line-content"[^>]*>([^<]*)</g)].map((m) => m[1]);

describe("CodeBlockContent wrap", () => {
  test("marks the pre with data-wrap when wrap is on", () => {
    const html = render(<CodeBlockContent wrap>const a = 1;</CodeBlockContent>);
    expect(html).toContain('data-slot="code-block-content"');
    expect(html).toContain('data-wrap="true"');
  });

  test("omits the data-wrap attribute otherwise", () => {
    const html = render(<CodeBlockContent>const a = 1;</CodeBlockContent>);
    expect(html).not.toContain('data-wrap="');
  });
});

describe("CodeBlockContent lineNumbers", () => {
  test("splits one string into one line per line, stripping the trailing newline", () => {
    const html = render(
      <CodeBlockContent lineNumbers>{"line-a\nline-b\nline-c\n"}</CodeBlockContent>,
    );
    expect(html).toContain('data-numbered="true"');
    expect(lines(html)).toEqual(["line-a", "line-b", "line-c"]);
  });

  test("does not split children that are not a string", () => {
    const html = render(
      <CodeBlockContent lineNumbers>
        <em>not a line</em>
      </CodeBlockContent>,
    );
    expect(html).toContain("<em>not a line</em>");
    expect(lines(html)).toEqual([]);
  });

  test("renders children as-is without lineNumbers", () => {
    const html = render(<CodeBlockContent>{"line-a\nline-b"}</CodeBlockContent>);
    expect(html).not.toContain('data-numbered="');
    expect(lines(html)).toEqual([]);
    expect(html).toContain("line-a\nline-b");
  });

  test("carries startLine as the counter start of the first line", () => {
    const html = render(
      <CodeBlockContent lineNumbers startLine={5}>
        {"a\nb"}
      </CodeBlockContent>,
    );
    expect(html).toContain("--code-block-line-start:4");
  });
});
