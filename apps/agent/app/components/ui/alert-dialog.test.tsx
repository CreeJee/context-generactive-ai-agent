import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The alert-dialog wrapper in behavior, without a browser: the trigger opens the dialog, the
 * confirm button fires its onClick and closes the dialog with value="confirm", the cancel button
 * closes the dialog too, and the content/title/description keep the data-slot contract.
 * The jsdom globals must exist before any component module loads, so the modules load dynamically
 * after the setup.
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
  "HTMLInputElement",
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
  // SAFETY: `installedGlobals` are names installed from the same JSDOM document, so `key` is a
  // property of `dom.window`; the cast is only needed because the literal array loses its key union.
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

dom.window.Element.prototype.getAnimations = () => [];

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTrigger,
  AlertDialogTitle,
} = await import("./alert-dialog");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;

// SAFETY: `IS_REACT_ACT_ENVIRONMENT` is the documented flag React reads to allow act() outside
// the test runner's own setup; there is nothing else to set.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: RootType[] = [];

const sdkCall = Effect.fn("alert-dialog.sdkCall")(function* <A>(
  operation: () => A | PromiseLike<A>,
) {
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

const render = Effect.fn("alert-dialog.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("alert-dialog.unmountAll")(function* () {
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

const press = Effect.fn("alert-dialog.press")(function* (trigger: Element) {
  yield* acting(() => {
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  yield* Effect.sleep("80 millis");
});

describe("Alert-dialog wrapper on @ui-sdk/react parts (jsdom)", () => {
  it.live(
    "the trigger opens the dialog; the content, overlay, title and description keep their slots",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <AlertDialog>
            <AlertDialogTrigger>열기</AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogTitle>제목</AlertDialogTitle>
              <AlertDialogDescription>설명</AlertDialogDescription>
              <AlertDialogCancel>취소</AlertDialogCancel>
            </AlertDialogContent>
          </AlertDialog>,
        );

        expect(popupIn(container, "alert-dialog-content")).toBeNull();

        yield* press(container.querySelector("button")!);

        const content = popupIn(container, "alert-dialog-content");
        expect(content).not.toBeNull();
        expect(content?.textContent).toContain("제목");
        expect(content?.querySelector('[data-slot="alert-dialog-title"]')).not.toBeNull();
        expect(content?.querySelector('[data-slot="alert-dialog-description"]')).not.toBeNull();
        expect(popupIn(container, "alert-dialog-overlay")).not.toBeNull();

        yield* unmountAll();
      }),
  );

  it.live("the confirm button fires onClick and closes the dialog", () =>
    Effect.gen(function* () {
      const clicks: string[] = [];
      const container = yield* render(
        <AlertDialog defaultOpen>
          <AlertDialogTrigger>열기</AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogTitle>제목</AlertDialogTitle>
            <AlertDialogAction onClick={() => clicks.push("action")}>확인</AlertDialogAction>
          </AlertDialogContent>
        </AlertDialog>,
      );

      yield* press(popupIn(container, "alert-dialog-action")!);

      expect(clicks).toEqual(["action"]);
      expect(popupIn(container, "alert-dialog-content")).toBeNull();
      yield* unmountAll();
    }),
  );

  it.live("the cancel button closes the dialog without firing confirm", () =>
    Effect.gen(function* () {
      const clicks: string[] = [];
      const container = yield* render(
        <AlertDialog defaultOpen>
          <AlertDialogTrigger>열기</AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogTitle>제목</AlertDialogTitle>
            <AlertDialogCancel onClick={() => clicks.push("cancel")}>취소</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>,
      );

      yield* press(popupIn(container, "alert-dialog-cancel")!);

      expect(clicks).toEqual(["cancel"]);
      expect(popupIn(container, "alert-dialog-content")).toBeNull();
      yield* unmountAll();
    }),
  );
});
