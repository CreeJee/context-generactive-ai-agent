import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The Bubble part's variant behavior, in a DOM without a browser: each variant marks the bubble
 * with data-variant and fills its content through the root's classes; BubbleContent also keeps the
 * slot and class merge while the `render` prop replaces its tag.
 *
 * The jsdom globals must exist before the component module loads, and this file's static imports
 * of app modules would hoist above the setup, so the component module loads dynamically after it.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// Node defines some of these as getter-only, so each is redefined; defineProperty takes any
// property name, which is what makes plain string keys work without assertions.
const installedGlobals = [
  "window",
  "document",
  "navigator",
  "Element",
  "Node",
  "Text",
  "DocumentFragment",
  "HTMLElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}

// React's act only flushes updates when the environment says it is a test.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Bubble, BubbleContent } = await import("./bubble");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const mounts: RootType[] = [];

const documentRef = dom.window.document;

const sdkCall = Effect.fn("bubbleTest.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

/** React's act around `work`; returning a promise makes act wait for the work it scheduled. */
const acting = (work: () => void) =>
  sdkCall(() =>
    act(() => {
      work();
      return Promise.resolve();
    }),
  );

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
        discard: true,
        concurrency: 1,
      });
      documentRef.body.replaceChildren();
    }),
  ),
);

const renderBubble = Effect.fn("bubbleTest.renderBubble")(function* (element: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => root.render(element));
  return container;
});

const bubbleOf = (container: HTMLElement) => {
  const bubble = container.querySelector('[data-slot="bubble"]');
  if (bubble === null) throw new Error("no bubble rendered");
  return bubble;
};

describe("Bubble variant (jsdom)", () => {
  it.live("the default variant marks the bubble default", () =>
    Effect.gen(function* () {
      const container = yield* renderBubble(
        <Bubble>
          <BubbleContent>hi</BubbleContent>
        </Bubble>,
      );
      const bubble = bubbleOf(container);
      expect(bubble.getAttribute("data-variant")).toBe("default");
      expect(bubble.className).toContain("text-primary-foreground");
      const content = container.querySelector('[data-slot="bubble-content"]');
      expect(content).not.toBeNull();
      expect(content!.tagName.toLowerCase()).toBe("div");
    }),
  );

  it.live("variant=destructive marks the bubble destructive and fills its content", () =>
    Effect.gen(function* () {
      const container = yield* renderBubble(
        <Bubble variant="destructive">
          <BubbleContent>Something went wrong</BubbleContent>
        </Bubble>,
      );
      const bubble = bubbleOf(container);
      expect(bubble.getAttribute("data-variant")).toBe("destructive");
      expect(bubble.className).toContain("text-destructive");
    }),
  );

  it.live("BubbleContent render replaces the tag and keeps the slot", () =>
    Effect.gen(function* () {
      const container = yield* renderBubble(
        <Bubble>
          <BubbleContent render={<p />}>hi</BubbleContent>
        </Bubble>,
      );
      const content = container.querySelector('[data-slot="bubble-content"]');
      expect(content?.tagName.toLowerCase()).toBe("p");
      expect(content?.textContent).toBe("hi");
    }),
  );
});
