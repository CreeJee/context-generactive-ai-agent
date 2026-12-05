import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The Sheet wrappers in behavior, without a browser: the closed sheet keeps its content out of the
 * page, an open sheet renders the content in the top layer with the kept data-slot and the chosen
 * side, and the close button on the content closes it. The wrappers bind @ui-sdk/react Drawer parts
 * (0.1.0-beta.23); these tests pin what types cannot see: the rendered attributes and the close wiring.
 *
 * The jsdom globals must exist before any component module loads, so this file's modules load
 * dynamically after the setup.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// jsdom has no Web Animations; the ui-sdk presence code reads a part's animations to know when its
// exit is over. An empty list means "already finished".
dom.window.Element.prototype.getAnimations = () => [];

// jsdom has no layout and no ResizeObserver (the Drawer binds one to measure the sheet).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  configurable: true,
  writable: true,
});

// The globals the sheet modules read must exist before they load. Node defines some of them as
// getter-only, so each is redefined.
const installedGlobals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "AbortController",
  "AbortSignal",
  "EventTarget",
  "Element",
  "Node",
  "Text",
  "DocumentFragment",
  "HTMLElement",
  "SVGElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLSlotElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "ShadowRoot",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  // SAFETY: `key` is a member of the `installedGlobals` list above, and every name in the list is a
  // property of the jsdom window; the cast only narrows the index type.
  Object.defineProperty(globalThis, key, {
    value: dom.window[key as keyof typeof dom.window],
    configurable: true,
    writable: true,
  });
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@lingui/react");
const { i18n } = await import("../../i18n");
const { Sheet, SheetContent, SheetDescription, SheetTitle } = await import("./sheet");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;

// SAFETY: the global this carries no declared IS_REACT_ACT_ENVIRONMENT; React reads it as a
// boolean at runtime, which is exactly the shape asserted here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: RootType[] = [];

const sdkCall = Effect.fn("sheet.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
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
const render = Effect.fn("sheet.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(<I18nProvider i18n={i18n}>{ui}</I18nProvider>);
  });
  return container;
});

const unmountAll = Effect.fn("sheet.unmountAll")(function* () {
  yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
    discard: true,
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

/** The SheetContent renders in the top layer, outside the mount point. */
const contentIn = (container: HTMLElement) =>
  documentRef.body.querySelector('[data-slot="drawer-content"]') ??
  container.querySelector('[data-slot="drawer-content"]');

/** A press the drawer's close part reads: pointer down, pointer up, click. */
const press = Effect.fn("sheet.press")(function* (element: Element) {
  yield* acting(() => {
    element.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    element.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  yield* Effect.sleep("80 millis");
});

describe("Sheet wrappers on @ui-sdk/react Drawer (jsdom)", () => {
  it.live("closed by default: no sheet content in the page", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Sheet>
          <SheetContent>
            <SheetTitle>제목</SheetTitle>
          </SheetContent>
        </Sheet>,
      );

      expect(contentIn(container)).toBeNull();
    }),
  );

  it.live("open: renders the sheet content in the top layer with the kept slot and side", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Sheet defaultOpen>
          <SheetContent side="left">
            <SheetTitle>제목</SheetTitle>
            <SheetDescription>설명</SheetDescription>
          </SheetContent>
        </Sheet>,
      );
      yield* Effect.sleep("80 millis");

      const content = contentIn(container);
      expect(content).not.toBeNull();
      expect(content?.getAttribute("data-side")).toBe("left");
      expect(content?.querySelector('[data-slot="drawer-title"]')?.textContent).toContain("제목");
      expect(content?.textContent).toContain("설명");
      // The showCloseButton default renders the close part on the content.
      expect(content?.querySelector('[data-slot="drawer-close"]')).not.toBeNull();
    }),
  );

  it.live("the close button on the content closes the sheet", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Sheet defaultOpen>
          <SheetContent>
            <SheetTitle>제목</SheetTitle>
          </SheetContent>
        </Sheet>,
      );
      yield* Effect.sleep("80 millis");
      const close = contentIn(container)?.querySelector('[data-slot="drawer-close"]');
      expect(close).not.toBeNull();

      yield* press(close!);

      // The close is part of the drawer: the content leaves the page.
      expect(contentIn(container)).toBeNull();
    }),
  );
});
