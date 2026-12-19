import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * Minimal jsdom behavior tests for the ScrollArea wrappers on @ui-sdk/react parts. The
 * wrappers are type-checked; what types cannot see is that the ui-sdk primitive renders the
 * parts with the data-slot convention the rest of the UI reads (roots, viewport, scrollbar,
 * thumb), that the viewport receives its ref and onScroll, and that the ScrollBar carries its
 * orientation. The globals the component reads must exist before any component module loads,
 * so every app import below is dynamic.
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
  "HTMLDivElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
] satisfies readonly string[];

for (const key of installedGlobals) {
  if (!(key in globalThis)) {
    // SAFETY: every name in the list is a property of the jsdom window; the cast only
    // narrows the index type.
    Object.defineProperty(globalThis, key, {
      value: dom.window[key as keyof typeof dom.window],
      configurable: true,
      writable: true,
    });
  }
}

// jsdom has no layout and no ResizeObserver (the Scroll Area viewport binds one), so a
// never-firing stub stands in. SAFETY: the stub is a plain assignment onto jsdom's missing
// global; jsdom has no ResizeObserver to replace with, and the stub implements the same
// public surface the Scroll Area binds.
if (Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver") === undefined) {
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  });
}

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const react = await import("react");
const { act } = react;
const { createRoot } = await import("react-dom/client");
const { ScrollArea } = await import("./scroll-area");
const { it } = await import("@effect/vitest");
const { describe, expect, afterEach } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;
const mounts: RootType[] = [];

const sdkCall = Effect.fn("scrollAreaTest.sdkCall")(function* <A>(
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

/** Renders the tree and returns the mount point. */
const render = Effect.fn("scrollAreaTest.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("scrollAreaTest.unmountAll")(function* () {
  yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
    discard: true,
    concurrency: 1,
  });
});

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* unmountAll();
      documentRef.body.replaceChildren();
    }),
  ),
);

describe("ScrollArea wrappers on @ui-sdk/react parts (jsdom)", () => {
  it.live("renders children into the viewport with the kept data-slot convention", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <ScrollArea>
          <div>내용</div>
        </ScrollArea>,
      );

      const root = container.firstElementChild;
      expect(root?.getAttribute("data-slot")).toBe("scroll-area");
      const viewport = container.querySelector('[data-slot="scroll-area-viewport"]');
      expect(viewport).not.toBeNull();
      expect(viewport?.textContent).toContain("내용");
      // The auto-rendered scrollbar and the corner are in place.
      expect(container.querySelector('[data-slot="scroll-area-scrollbar"]')).not.toBeNull();
    }),
  );

  it.live("passes the viewport ref and onScroll to the viewport", () =>
    Effect.gen(function* () {
      const viewportRef = react.createRef<HTMLDivElement>();
      let scrolled = false;
      const container = yield* render(
        <ScrollArea viewportRef={viewportRef} onViewportScroll={() => (scrolled = true)}>
          <div>내용</div>
        </ScrollArea>,
      );

      const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
      expect(viewportRef.current).not.toBeNull();
      expect(viewportRef.current).toBe(viewport);

      viewport?.dispatchEvent(new dom.window.Event("scroll"));
      expect(scrolled).toBe(true);
    }),
  );

  it.live("ScrollBar carries its orientation and the thumb's slot", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <ScrollArea>
          <div>내용</div>
        </ScrollArea>,
      );

      const scrollbar = container.querySelector('[data-slot="scroll-area-scrollbar"]');
      expect(scrollbar?.getAttribute("data-orientation")).toBe("vertical");
      expect(scrollbar?.querySelector('[data-slot="scroll-area-thumb"]')).not.toBeNull();
    }),
  );
});
