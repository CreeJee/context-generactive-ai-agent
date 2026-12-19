import { it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { render } from "vitest-browser-react";
import { describe, expect } from "vite-plus/test";
import "../../app.css";
import { CodeBlockContent } from "./code-block";

const sdkCall = Effect.fn("CodeBlockBrowserTest.sdkCall")(<A,>(call: () => A | PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

const lineTexts = (container: Element) =>
  Array.from(
    container.querySelectorAll('[data-slot="code-block-line-content"]'),
    (node) => node.textContent ?? "",
  );

describe("CodeBlockContent", () => {
  it.live("toggles data-wrap based on wrap prop", () =>
    Effect.gen(function* () {
      const wrapped = yield* sdkCall(() =>
        render(<CodeBlockContent wrap>const a = 1;</CodeBlockContent>),
      );
      const wrappedPre = wrapped.container.querySelector('[data-slot="code-block-content"]');
      expect(wrappedPre?.getAttribute("data-wrap")).toBe("true");

      const plain = yield* sdkCall(() => render(<CodeBlockContent>const a = 1;</CodeBlockContent>));
      const plainPre = plain.container.querySelector('[data-slot="code-block-content"]');
      expect(plainPre?.hasAttribute("data-wrap")).toBe(false);
    }),
  );

  it.live("splits numbered string content into lines and applies startLine", () =>
    Effect.gen(function* () {
      const numbered = yield* sdkCall(() =>
        render(
          <CodeBlockContent lineNumbers startLine={5}>
            {"line-a\nline-b\nline-c\n"}
          </CodeBlockContent>,
        ),
      );
      const pre = numbered.container.querySelector('[data-slot="code-block-content"]');
      expect(pre?.getAttribute("data-numbered")).toBe("true");
      expect(pre?.getAttribute("style")).toMatch(/--code-block-line-start:\s*4\b/);
      expect(lineTexts(numbered.container)).toEqual(["line-a", "line-b", "line-c"]);

      const unnumbered = yield* sdkCall(() =>
        render(<CodeBlockContent>{"line-a\nline-b"}</CodeBlockContent>),
      );
      expect(
        unnumbered.container
          .querySelector('[data-slot="code-block-content"]')
          ?.hasAttribute("data-numbered"),
      ).toBe(false);
      expect(lineTexts(unnumbered.container)).toEqual([]);
      expect(unnumbered.container.textContent).toContain("line-a\nline-b");

      const elementChild = yield* sdkCall(() =>
        render(
          <CodeBlockContent lineNumbers>
            <em>not a line</em>
          </CodeBlockContent>,
        ),
      );
      expect(elementChild.container.querySelector("em")?.textContent).toBe("not a line");
      expect(lineTexts(elementChild.container)).toEqual([]);
    }),
  );
});
