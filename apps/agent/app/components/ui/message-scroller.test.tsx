import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * jsdom-based behavior tests for the rewritten MessageScroller.
 *
 * jsdom reports zero-geometry everywhere and does not implement Element.scrollTo, so the geometry
 * is stubbed: the viewport's clientHeight/scrollHeight/getBoundingClientRect/scrollTo, and one
 * rect per item. The globals the component reads must exist before any app module loads, so every
 * app import below is dynamic and after the setup.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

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
  "HTMLDivElement",
  "HTMLSpanElement",
  "HTMLButtonElement",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "MouseEvent",
  "WheelEvent",
  "TouchEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
  "DOMRectReadOnly",
] satisfies readonly string[];

for (const key of installedGlobals) {
  if (!(key in globalThis)) {
    Object.defineProperty(globalThis, key, {
      value: dom.window[key],
      configurable: true,
      writable: true,
    });
  }
}

// jsdom lacks Element.scrollTo entirely; give every element a scrollable stub that records the
// target the component asked it to scroll to. Per-element getBoundingClientRect/clientHeight/
// scrollHeight are stubbed on demand per test.
// SAFETY: the stub is a plain assignment onto the jsdom prototype; jsdom has no scrollTo to
// replace with, and this prototype's shape is not part of the DOM types.
(dom.window.HTMLElement as any).prototype.scrollTo = function scrollTo({ top }: { top: number }) {
  this.scrollTop = top;
};

// jsdom has no layout and no ResizeObserver (the Scroll Area viewport binds one), so a
// never-firing stub stands in; jsdom's zero geometry means the observer would not change
// anything anyway. SAFETY: the stub is a plain assignment onto jsdom's missing global; jsdom
// has no ResizeObserver to replace with, and this prototype's shape is not part of the DOM types.
if (!("ResizeObserver" in globalThis)) {
  // SAFETY: ResizeObserver is absent in jsdom; nothing replaces it, and the stub implements
  // the same public surface the Scroll Area binds.
  (globalThis as any).ResizeObserver = class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const react = await import("react");
const { act } = react;
const { createRoot } = await import("react-dom/client");
const scroller = await import("./message-scroller");
const { it } = await import("@effect/vitest");
const { describe, expect, afterEach } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;
const mounts: RootType[] = [];

const sdkCall = Effect.fn("messageScrollerTest.sdkCall")(function* <A>(
  operation: () => A | PromiseLike<A>,
) {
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

function viewportOf() {
  const viewport = documentRef.querySelector<HTMLElement>(
    "[data-slot='message-scroller-viewport']",
  );
  if (viewport === null) throw new Error("no viewport rendered");
  return viewport;
}

const ITEM_HEIGHT = 100;
const VIEWPORT_HEIGHT = 250;
const WAIT_MS = 120;

function rectFor(top: number, height: number): DOMRect {
  return {
    bottom: top + height,
    height,
    left: 0,
    right: 800,
    top,
    width: 800,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

function items() {
  return Array.from(
    documentRef.querySelectorAll<HTMLElement>("[data-slot='message-scroller-item']"),
  );
}

function stubViewport(element: HTMLElement) {
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => VIEWPORT_HEIGHT,
  });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => items().length * ITEM_HEIGHT,
  });
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => rectFor(0, VIEWPORT_HEIGHT),
  });
}

function relayoutItems() {
  for (const item of items()) {
    item.getBoundingClientRect = () => {
      const current = items();
      const index = current.indexOf(item);
      return rectFor((index < 0 ? 0 : index) * ITEM_HEIGHT, ITEM_HEIGHT);
    };
  }
}

const buildTree = (
  items: string[],
  options?: { autoScroll?: boolean; defaultScrollPosition?: "start" | "end" | "last-anchor" },
) =>
  react.createElement(
    scroller.MessageScrollerProvider,
    {
      autoScroll: options?.autoScroll ?? false,
      defaultScrollPosition: options?.defaultScrollPosition ?? "end",
    },
    react.createElement(
      scroller.MessageScroller,
      null,
      react.createElement(
        scroller.MessageScrollerViewport,
        null,
        react.createElement(
          scroller.MessageScrollerContent,
          null,
          items.map((id) =>
            react.createElement(scroller.MessageScrollerItem, { key: id, messageId: id }, id),
          ),
        ),
      ),
    ),
  );

function mountTree(tree: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  return Effect.gen(function* () {
    yield* acting(() => root.render(tree));
    yield* Effect.sleep(WAIT_MS);
    return root;
  });
}

const flushAfter = () =>
  Effect.gen(function* () {
    yield* acting(() => {});
    yield* Effect.sleep(WAIT_MS);
  });

const rerender = (root: RootType, tree: React.ReactElement) =>
  Effect.gen(function* () {
    yield* acting(() => root.render(tree));
    yield* Effect.sleep(WAIT_MS);
  });

const dispatchScroll = (viewport: HTMLElement) =>
  Effect.gen(function* () {
    yield* acting(() => viewport.dispatchEvent(new dom.window.Event("scroll")));
    yield* Effect.sleep(WAIT_MS);
  });

describe("MessageScroller (jsdom)", () => {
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

  it.live("autoScroll이 새 내용을 받으면 아래 끝을 따라간다", () =>
    Effect.gen(function* () {
      const root = yield* mountTree(buildTree(["a", "b", "c"], { autoScroll: true }));

      const viewport = viewportOf();
      stubViewport(viewport);
      relayoutItems();

      yield* rerender(root, buildTree(["a", "b", "c", "d"], { autoScroll: true }));

      relayoutItems();

      // Wait for the mutation handler to run; the stick-to-bottom path scrolls the viewport
      // to the bottom of the content.
      yield* flushAfter();

      const expected = items().length * ITEM_HEIGHT - VIEWPORT_HEIGHT;
      expect(viewport.scrollTop).toBe(expected);
    }),
  );

  it.live("위로 끼워진 새 항목이 있어도 보이던 항목의 자리가 유지된다", () =>
    Effect.gen(function* () {
      const root = yield* mountTree(buildTree(["a", "b", "c"]));

      const viewport = viewportOf();
      stubViewport(viewport);
      relayoutItems();

      // Establish a restore target: scroll once, which re-captures the first visible item's
      // viewport position.
      yield* dispatchScroll(viewport);

      yield* rerender(root, buildTree(["x", "a", "b", "c"]));

      relayoutItems();

      yield* flushAfter();

      // the first item that was visible ("a") must stay at the same viewport position:
      // it moved down by one item height, so the viewport scrolls down by exactly one height
      expect(viewport.scrollTop).toBe(ITEM_HEIGHT);
    }),
  );
});
