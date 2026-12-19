import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * Behavior that command.tsx's types don't pin: @ui-sdk/react/command (0.1.0-beta.23) replaced
 * cmdk, and its contract differs enough (data-highlighted instead of data-selected, hidden
 * instead of unmounted on filter, onSelect wired through a plain click/keydown) that it needs its
 * own tests. See README.md's command Invariants and data-slot list.
 *
 * The jsdom globals must exist before any component module loads, and this file's static imports
 * of the wrappers would hoist above the setup, so the modules load dynamically after it.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// Node defines some of these as getter-only, so each is redefined.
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
  "ShadowRoot",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] satisfies readonly string[];

for (const key of installedGlobals) {
  // SAFETY: `key` is a string from the list above, and every name in the list is a property of the
  // jsdom window; the cast only narrows the index type.
  Object.defineProperty(globalThis, key, {
    value: dom.window[key as keyof typeof dom.window],
    configurable: true,
    writable: true,
  });
}

// Floating UI's auto-update watches elements; jsdom has no ResizeObserver.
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

// jsdom has no Web Animations; the ui-sdk presence code reads a part's animations to know when its
// exit is over. An empty list means "already finished", which is what these tests assume anyway.
dom.window.Element.prototype.getAnimations = () => [];

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Command, CommandDialog, CommandInput, CommandList, CommandEmpty, CommandItem } =
  await import("./command");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect, vi } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;

// SAFETY: the global this carries no declared IS_REACT_ACT_ENVIRONMENT; React reads it as an
// optional boolean at runtime, which is exactly the shape asserted here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: RootType[] = [];

const sdkCall = Effect.fn("command.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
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
const render = Effect.fn("command.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("command.unmountAll")(function* () {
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

/** An open popup renders in the top layer, outside the mount point; a closed part stays inline. */
const popupIn = (container: HTMLElement, slot: string) =>
  container.querySelector(`[data-slot="${slot}"]`) ??
  documentRef.body.querySelector(`[data-slot="${slot}"]`);

const keydown = Effect.fn("command.keydown")(function* (el: Element, key: string) {
  yield* acting(() => {
    el.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
});

// React patches HTMLInputElement's own `value` setter to track "real" changes. Setting through
// that patched setter before dispatching the native event would make React think nothing changed,
// and skip calling the handler command.tsx wires through `onChange`. The native setter, read before
// React patches it, bypasses that tracker, the same way `@testing-library/react`'s `fireEvent` does.
const setNativeInputValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(
    input,
    value,
  );
};

const type = Effect.fn("command.type")(function* (input: HTMLInputElement, value: string) {
  yield* acting(() => {
    setNativeInputValue(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  // The field's filter and `CommandEmpty`'s `empty` state settle a microtask after mount/filter.
  yield* Effect.sleep("20 millis");
});

describe("Command on @ui-sdk/react/command (jsdom)", () => {
  it.live(
    "item: arrow-down moves data-highlighted, and Enter on the field runs the highlighted item's onSelect",
    () =>
      Effect.gen(function* () {
        const onSelectAlpha = vi.fn();
        const onSelectBeta = vi.fn();
        const container = yield* render(
          <Command>
            <CommandInput aria-label="명령 검색" />
            <CommandList>
              <CommandItem value="alpha" label="알파" onSelect={onSelectAlpha}>
                알파
              </CommandItem>
              <CommandItem value="beta" label="베타" onSelect={onSelectBeta}>
                베타
              </CommandItem>
            </CommandList>
          </Command>,
        );
        yield* Effect.sleep("20 millis");

        const input = container.querySelector("input")!;
        const [alpha, beta] = [...container.querySelectorAll('[data-slot="command-item"]')];

        // autoHighlight highlights the first item by default.
        expect(alpha?.getAttribute("data-highlighted")).not.toBeNull();
        expect(beta?.getAttribute("data-highlighted")).toBeNull();

        yield* keydown(input, "ArrowDown");
        expect(alpha?.getAttribute("data-highlighted")).toBeNull();
        expect(beta?.getAttribute("data-highlighted")).not.toBeNull();

        yield* keydown(input, "Enter");
        expect(onSelectBeta).toHaveBeenCalledTimes(1);
        expect(onSelectAlpha).not.toHaveBeenCalled();

        // A click on an item runs its own onSelect too, regardless of the highlight.
        yield* acting(() => {
          alpha.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
        });
        expect(onSelectAlpha).toHaveBeenCalledTimes(1);
      }),
  );

  it.live(
    "filter: typing hides commands that don't match, and CommandEmpty shows once none match",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <Command>
            <CommandInput aria-label="명령 검색" />
            <CommandList>
              <CommandEmpty>결과 없음</CommandEmpty>
              <CommandItem value="apple" label="apple">
                apple
              </CommandItem>
              <CommandItem value="banana" label="banana">
                banana
              </CommandItem>
            </CommandList>
          </Command>,
        );
        yield* Effect.sleep("20 millis");

        const input = container.querySelector("input")!;
        const apple = container.querySelector('[data-slot="command-item"][id$="apple"]');
        const banana = container.querySelector('[data-slot="command-item"][id$="banana"]');
        const empty = () => container.querySelector('[data-slot="command-empty"]');

        // Nothing is filtered yet, and CommandEmpty renders nothing.
        expect(apple?.hasAttribute("hidden")).toBe(false);
        expect(banana?.hasAttribute("hidden")).toBe(false);
        expect(empty()?.textContent).toBe("");

        yield* type(input, "app");
        expect(apple?.hasAttribute("hidden")).toBe(false);
        expect(banana?.hasAttribute("hidden")).toBe(true);
        expect(empty()?.textContent).toBe("");

        yield* type(input, "xyz");
        expect(apple?.hasAttribute("hidden")).toBe(true);
        expect(banana?.hasAttribute("hidden")).toBe(true);
        expect(empty()?.textContent).toBe("결과 없음");
      }),
  );

  it.live(
    "variant: default and composer each carry their own class, and the README's data-slot names render",
    () =>
      Effect.gen(function* () {
        const defaultContainer = yield* render(
          <Command>
            <CommandInput aria-label="검색" />
            <CommandList>
              <CommandItem value="only" label="only">
                only
              </CommandItem>
            </CommandList>
          </Command>,
        );

        const root = defaultContainer.querySelector('[data-slot="command"]');
        expect(root?.className).toContain("bg-popover");
        expect(root?.className).not.toContain("text-foreground");
        expect(
          defaultContainer.querySelector('[data-slot="command-input-wrapper"]'),
        ).not.toBeNull();
        expect(defaultContainer.querySelector('[data-slot="command-input"]')).not.toBeNull();
        expect(defaultContainer.querySelector('[data-slot="command-list"]')).not.toBeNull();
        expect(defaultContainer.querySelector('[data-slot="command-item"]')).not.toBeNull();
        yield* unmountAll();

        const composerContainer = yield* render(
          <Command variant="composer">
            <CommandInput aria-label="검색" />
            <CommandList>
              <CommandItem value="only" label="only">
                only
              </CommandItem>
            </CommandList>
          </Command>,
        );
        const composerRoot = composerContainer.querySelector('[data-slot="command"]');
        expect(composerRoot?.className).toContain("text-foreground");
        expect(composerRoot?.className).not.toContain("bg-popover");
      }),
  );

  it.live(
    "CommandDialog: showCloseButton defaults to false, and the sr-only title/description name the content",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <CommandDialog open title="팔레트" description="명령을 검색하세요">
            <Command>
              <CommandInput aria-label="검색" />
              <CommandList>
                <CommandItem value="only" label="only">
                  only
                </CommandItem>
              </CommandList>
            </Command>
          </CommandDialog>,
        );
        yield* Effect.sleep("80 millis");

        // The sr-only header renders in the page (not conditioned on open), named by the README.
        const header = container.querySelector('[data-slot="dialog-header"]');
        expect(header?.className).toContain("sr-only");
        const title = container.querySelector('[data-slot="dialog-title"]');
        expect(title?.textContent).toBe("팔레트");
        expect(container.querySelector('[data-slot="dialog-description"]')?.textContent).toBe(
          "명령을 검색하세요",
        );

        // An open dialog's content renders in the top layer, outside the mount point.
        const content = popupIn(container, "dialog-content");
        expect(content).not.toBeNull();
        // The content is named by the sr-only title, not by a visible label of its own.
        expect(content?.getAttribute("aria-labelledby")).toBe(title?.getAttribute("id"));
        // showCloseButton defaults to false for CommandDialog: no X button.
        expect(content?.querySelector('[data-slot="dialog-close"]')).toBeNull();
      }),
  );
});
