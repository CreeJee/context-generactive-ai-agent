import { JSDOM } from "jsdom";

/**
 * jsdom behavior tests for the ui-sdk based Combobox wrapper: what types can't check.
 *
 * ui-sdk's ComboboxItem registers its `label` for filtering and the selected-item text at
 * mount/update time, not from a type. These tests open the list by clicking the trigger,
 * filter by typing into the input (the item's `label`, not its children, decides matches),
 * select an item and check the input's value becomes the item's label, and check the empty
 * message shows once nothing matches.
 *
 * The globals the components read must exist before any app module loads, and this file's
 * static imports would hoist above the setup, so app modules load dynamically after it.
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
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLFieldSetElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "AbortController",
  "AbortSignal",
  "ResizeObserver",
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

// jsdom has no Web Animations API; ui-sdk's open/close presence watches
// getAnimations() to know when an exit animation (none, here) has finished.
Object.defineProperty(dom.window.Element.prototype, "getAnimations", {
  value: () => [],
  configurable: true,
  writable: true,
});

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { it } = await import("@effect/vitest");
const { describe, expect, afterEach } = await import("vite-plus/test");
const { Cause, Effect } = await import("effect");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;
const mounts: RootType[] = [];

const WAIT_MS = 120;

const sdkCall = Effect.fn("comboboxTest.sdkCall")(function* <A>(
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

const clickElement = (element: Element) =>
  Effect.gen(function* () {
    yield* acting(() =>
      element.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
      ),
    );
    yield* Effect.sleep(WAIT_MS);
  });

/** Sets an input's value through the native setter so React's change detection sees it, then fires `input`. */
function setNativeInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
    input,
    value,
  );
}

const typeIntoInput = (input: HTMLInputElement, value: string) =>
  Effect.gen(function* () {
    yield* acting(() => {
      setNativeInputValue(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    yield* Effect.sleep(WAIT_MS);
  });

describe("Combobox wrapper on @ui-sdk/react parts (jsdom)", () => {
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

  it.live("열고 라벨로 거르고 고르면 입력란에 라벨이 뜨고, 안 맞으면 빈 상태가 보인다", () =>
    Effect.gen(function* () {
      const {
        Combobox,
        ComboboxContent,
        ComboboxEmpty,
        ComboboxInput,
        ComboboxItem,
        ComboboxList,
      } = yield* Effect.promise(() => import("./combobox"));

      const picks: string[] = [];
      const tree = (
        <Combobox
          itemToLabel={(value: string) => (value === "alpha" ? "Alpha" : "Beta")}
          onValueChange={(value) => {
            if (value !== null) picks.push(value);
          }}
        >
          <ComboboxInput aria-label="pick" />
          <ComboboxContent>
            <ComboboxEmpty>맞는 항목이 없습니다.</ComboboxEmpty>
            <ComboboxList>
              <ComboboxItem value="alpha" label="Alpha">
                Alpha
              </ComboboxItem>
              <ComboboxItem value="beta" label="Beta">
                Beta
              </ComboboxItem>
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      );

      yield* mountTree(tree);

      // Closed at first: the content isn't mounted.
      expect(documentRef.querySelector("[data-slot='combobox-content']")).toBeNull();

      // Open it, through the trigger inside the input.
      const trigger = documentRef.querySelector("[data-slot='combobox-trigger']");
      expect(trigger).toBeTruthy();
      yield* clickElement(trigger!);

      const content = documentRef.querySelector("[data-slot='combobox-content']");
      expect(content).toBeTruthy();
      expect(documentRef.querySelectorAll("[data-slot='combobox-item']")).toHaveLength(2);

      // Filter by label: only "Beta" matches "be".
      // SAFETY: the tree above renders exactly one ComboboxInput, whose part is an <input>; the
      // selector only narrows the element to the type that data-slot is known to be an instance of.
      const input = documentRef.querySelector("[data-slot='combobox-input']") as HTMLInputElement;
      expect(input).toBeTruthy();
      yield* typeIntoInput(input, "be");

      const visibleItems = [...documentRef.querySelectorAll("[data-slot='combobox-item']")].filter(
        (item) => !item.hasAttribute("hidden"),
      );
      expect(visibleItems).toHaveLength(1);
      expect(visibleItems[0]?.textContent).toContain("Beta");

      // Selecting it shows its label in the input.
      yield* clickElement(visibleItems[0]);
      expect(picks).toEqual(["beta"]);
      expect(input.value).toBe("Beta");

      // Nothing matches: the empty message shows, and every item is hidden.
      yield* clickElement(documentRef.querySelector("[data-slot='combobox-trigger']")!);
      yield* typeIntoInput(input, "zzz");

      const empty = documentRef.querySelector("[data-slot='combobox-empty']");
      expect(empty).toBeTruthy();
      expect(empty?.getAttribute("data-empty")).not.toBeNull();
      expect(
        [...documentRef.querySelectorAll("[data-slot='combobox-item']")].every((item) =>
          item.hasAttribute("hidden"),
        ),
      ).toBe(true);
    }),
  );
});
