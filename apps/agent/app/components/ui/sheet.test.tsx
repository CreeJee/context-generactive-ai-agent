import { i18n } from "@lingui/core";
import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * Minimal jsdom behavior tests for the Sheet wrappers on @ui-sdk/react parts. The wrappers
 * are type-checked; what types cannot see is that the trigger opens the drawer and the sheet-*
 * data-slots render on the right elements: trigger outside the content, overlay and content,
 * and title/description/close inside the content. jsdom globals must exist before any
 * component module loads, so the components load dynamically after the setup.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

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
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLFieldSetElement",
  "HTMLSlotElement",
  "HTMLTemplateElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "ShadowRoot",
  "ParentNode",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  // SAFETY: `key` is a string from the list above, and every name in the list is a property of
  // the jsdom window; the cast only narrows the index type.
  Object.defineProperty(globalThis, key, {
    value: dom.window[key as keyof typeof dom.window],
    configurable: true,
    writable: true,
  });
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(dom.window, "ResizeObserver", {
  value: ResizeObserverStub,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, "ResizeObserver", {
  value: ResizeObserverStub,
  configurable: true,
  writable: true,
});

dom.window.Element.prototype.getAnimations = () => [];

const react = await import("react");
const { act } = react;
const { createRoot } = await import("react-dom/client");
const { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } = await import("./sheet");
const { I18nProvider } = await import("@lingui/react");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;

// SAFETY: the global this carries no declared IS_REACT_ACT_ENVIRONMENT; React reads it as an
// optional boolean at runtime, which is exactly the shape asserted here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: RootType[] = [];

const sdkCall = Effect.fn("sheet.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

const acting = (work: () => void) =>
  sdkCall(() =>
    act(() => {
      work();
      return Promise.resolve();
    }),
  );

const render = Effect.fn("sheet.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("sheet.unmountAll")(function* () {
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

const popupIn = (container: HTMLElement, slot: string) =>
  container.querySelector(`[data-slot="${slot}"]`) ??
  documentRef.body.querySelector(`[data-slot="${slot}"]`);

const press = Effect.fn("sheet.press")(function* (trigger: Element) {
  yield* acting(() => {
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  yield* Effect.sleep("80 millis");
});

function ControlledSheet() {
  const [open, setOpen] = react.useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>열기</button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left">
          <SheetTitle>제목</SheetTitle>
        </SheetContent>
      </Sheet>
    </>
  );
}

describe("Sheet wrappers on @ui-sdk/react Drawer (jsdom)", () => {
  it.live(
    "a controlled <Sheet open={open}> renders content on open and 0건 after close via onOpenChange",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <I18nProvider i18n={i18n}>
            <ControlledSheet />
          </I18nProvider>,
        );

        expect(popupIn(container, "sheet-content")).toBeNull();

        yield* press(container.querySelector("button")!);

        const content = popupIn(container, "sheet-content");
        expect(content).not.toBeNull();
        expect(content?.getAttribute("data-side")).toBe("left");
        expect(content?.querySelector('[data-slot="sheet-title"]')?.textContent).toContain("제목");

        yield* press(content!.querySelector('[data-slot="sheet-close"]')!);

        expect(popupIn(container, "sheet-content")).toBeNull();
        yield* unmountAll();
      }),
  );

  it.live(
    "the trigger opens the sheet; overlay, content, title and description carry their slots",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <I18nProvider i18n={i18n}>
            <Sheet>
              <SheetTrigger>열기</SheetTrigger>
              <SheetContent>
                <SheetTitle>제목</SheetTitle>
                <SheetDescription>설명</SheetDescription>
              </SheetContent>
            </Sheet>
          </I18nProvider>,
        );

        expect(popupIn(container, "sheet-content")).toBeNull();

        const trigger = container.querySelector('[data-slot="sheet-trigger"]');
        expect(trigger).not.toBeNull();
        yield* press(trigger!);
        const content = popupIn(container, "sheet-content");
        expect(content).not.toBeNull();
        expect(content?.querySelector('[data-slot="sheet-title"]')?.textContent).toContain("제목");
        expect(content?.querySelector('[data-slot="sheet-description"]')).not.toBeNull();
        expect(content?.querySelector('[data-slot="sheet-close"]')).not.toBeNull();
        expect(popupIn(container, "sheet-overlay")).not.toBeNull();
        yield* unmountAll();
      }),
  );

  it.live("the close button inside the content closes the sheet", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <I18nProvider i18n={i18n}>
          <Sheet>
            <SheetTrigger>열기</SheetTrigger>
            <SheetContent>
              <SheetTitle>제목</SheetTitle>
            </SheetContent>
          </Sheet>
        </I18nProvider>,
      );

      yield* press(container.querySelector('[data-slot="sheet-trigger"]')!);

      const close = popupIn(container, "sheet-close");
      expect(close).not.toBeNull();
      yield* press(close!);

      expect(popupIn(container, "sheet-content")).toBeNull();
      yield* unmountAll();
    }),
  );
});
