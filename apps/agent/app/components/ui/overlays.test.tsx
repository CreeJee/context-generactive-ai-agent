import { i18n } from "@lingui/core";
import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The overlay and transition wrappers in behavior, without a browser: popover opening and closing
 * from its trigger, tabs selecting through a nested trigger, collapsible unmounting a closed panel
 * while keepMounted keeps it hidden, and the tooltip content's hidden contract that sidebar reads.
 * The wrappers now bind @ui-sdk/react parts (0.1.0-beta.23); these tests pin what types cannot
 * see: the rendered state attributes, the kept data-slot values and the trigger wiring.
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
const { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } =
  await import("./popover");
const { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } = await import("./tooltip");
const { HoverCard, HoverCardContent, HoverCardTrigger } = await import("./hover-card");
const { Collapsible, CollapsibleContent, CollapsibleTrigger } = await import("./collapsible");
const { Tabs, TabsContent, TabsList, TabsTrigger } = await import("./tabs");
const {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} = await import("./dialog");
const { I18nProvider } = await import("@lingui/react");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;

// SAFETY: the global this carries no declared IS_REACT_ACT_ENVIRONMENT; React reads it as an
// optional boolean at runtime, which is exactly the shape asserted here.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: RootType[] = [];

const sdkCall = Effect.fn("overlays.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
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
const render = Effect.fn("overlays.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("overlays.unmountAll")(function* () {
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

/** An open popup renders in the top layer, outside the mount point; a closed part stays inline. */
const popupIn = (container: HTMLElement, slot: string) =>
  container.querySelector(`[data-slot="${slot}"]`) ??
  documentRef.body.querySelector(`[data-slot="${slot}"]`);

/** A press the ui-sdk triggers read: pointer down, pointer up, click. */
const press = Effect.fn("overlays.press")(function* (trigger: Element) {
  yield* acting(() => {
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
    trigger.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  // An open popup mounts its content across requestAnimationFrame ticks.
  yield* Effect.sleep("80 millis");
});

describe("Overlay and transition wrappers on @ui-sdk/react parts (jsdom)", () => {
  it.live("collapsible: opening mounts the panel with the kept slot; closing unmounts it", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Collapsible>
          <CollapsibleTrigger>펼치기</CollapsibleTrigger>
          <CollapsibleContent>
            <div>내용</div>
          </CollapsibleContent>
        </Collapsible>,
      );

      // Closed: the panel is not in the page at all.
      expect(container.querySelector('[data-slot="collapsible-content"]')).toBeNull();
      const trigger = container.querySelector("button");
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");

      yield* press(trigger!);

      const content = container.querySelector('[data-slot="collapsible-content"]');
      expect(content).not.toBeNull();
      expect(content?.textContent).toContain("내용");
      expect(content?.getAttribute("data-open")).not.toBeNull();
      expect(trigger?.getAttribute("aria-expanded")).toBe("true");
      // The trigger itself carries data-open while its panel is open, so a `group` on it can
      // style a chevron with group-data-open: (not Base UI's data-panel-open).
      expect(trigger?.getAttribute("data-open")).not.toBeNull();
      // The trigger names the panel it controls.
      expect(trigger?.getAttribute("aria-controls")).toBe(content?.getAttribute("id"));

      yield* press(trigger!);
      expect(container.querySelector('[data-slot="collapsible-content"]')).toBeNull();
    }),
  );

  it.live("collapsible: keepMounted keeps the closed panel in the page, hidden", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Collapsible>
          <CollapsibleTrigger>펼치기</CollapsibleTrigger>
          <CollapsibleContent keepMounted>
            <div>내용</div>
          </CollapsibleContent>
        </Collapsible>,
      );

      const content = container.querySelector('[data-slot="collapsible-content"]');
      expect(content).not.toBeNull();
      expect(content?.getAttribute("data-closed")).not.toBeNull();
      expect(content?.getAttribute("hidden")).not.toBeNull();
    }),
  );

  it.live("tabs: selecting through a trigger nested in the list moves the panel", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Tabs defaultValue="alpha" orientation="vertical">
          <TabsList aria-label="페이지">
            <TabsTrigger value="alpha">알파</TabsTrigger>
            {/* The settings dialog wraps each trigger in its own group element. */}
            <div>
              <TabsTrigger value="beta">베타</TabsTrigger>
            </div>
          </TabsList>
          <TabsContent value="alpha">알파 내용</TabsContent>
          <TabsContent value="beta">베타 내용</TabsContent>
        </Tabs>,
      );

      // The root carries the orientation the list and trigger classes read through group data.
      expect(container.firstElementChild?.getAttribute("data-orientation")).toBe("vertical");

      const beta = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "베타",
      );
      expect(beta?.getAttribute("aria-selected")).toBe("false");
      // The unselected panel is not in the page until its tab is selected.
      expect(container.textContent).not.toContain("베타 내용");

      yield* press(beta!);

      expect(beta?.getAttribute("aria-selected")).toBe("true");
      expect(beta?.getAttribute("data-selected")).not.toBeNull();
      expect(beta?.getAttribute("data-slot")).toBe("tabs-trigger");
      // The selected panel is the only one in the page, and it is the beta one.
      const betaPanel = container.querySelector('[data-slot="tabs-content"]');
      expect(betaPanel?.getAttribute("data-selected")).not.toBeNull();
      expect(betaPanel?.textContent).toContain("베타 내용");
    }),
  );

  it.live("popover: the trigger opens and closes the popup with its parts in place", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Popover>
          <PopoverTrigger>열기</PopoverTrigger>
          <PopoverContent side="top">
            <PopoverHeader>
              <PopoverTitle>제목</PopoverTitle>
            </PopoverHeader>
          </PopoverContent>
        </Popover>,
      );

      expect(container.querySelector('[data-slot="popover-content"]')).toBeNull();

      yield* press(container.querySelector("button")!);

      // An open popup renders in the top layer, outside the mount point.
      const content = popupIn(container, "popover-content");
      expect(content).not.toBeNull();
      expect(content?.textContent).toContain("제목");
      expect(content?.querySelector('[data-slot="popover-title"]')).not.toBeNull();
      expect(content?.querySelector('[data-slot="popover-header"]')).not.toBeNull();
      // The content is labelled by its title, as the previous Base UI binding was.
      expect(content?.getAttribute("aria-labelledby")).not.toBeNull();

      yield* press(container.querySelector("button")!);
      expect(popupIn(container, "popover-content")).toBeNull();
    }),
  );

  it.live(
    "tooltip: the closed content is hidden, the open one is not, a caller's hidden wins",
    () =>
      Effect.gen(function* () {
        // sidebar reads hidden on the content while it is collapsed or mobile; closed stays hidden.
        const closed = yield* render(
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>대상</TooltipTrigger>
              <TooltipContent>설명</TooltipContent>
            </Tooltip>
          </TooltipProvider>,
        );
        const closedContent = closed.querySelector('[data-slot="tooltip-content"]');
        expect(closedContent?.getAttribute("hidden")).not.toBeNull();
        expect(closedContent?.getAttribute("data-closed")).not.toBeNull();
        yield* unmountAll();

        const open = yield* render(
          <TooltipProvider>
            <Tooltip defaultOpen>
              <TooltipTrigger>대상</TooltipTrigger>
              <TooltipContent>설명</TooltipContent>
            </Tooltip>
          </TooltipProvider>,
        );
        // An open tooltip renders in the top layer, outside the mount point.
        yield* Effect.sleep("80 millis");
        const openContent = popupIn(open, "tooltip-content");
        // Open and shown: the element the sidebar's collapse state reads as visible.
        expect(openContent).not.toBeNull();
        expect(openContent?.getAttribute("hidden")).toBeNull();
        yield* unmountAll();

        // The caller's hidden wins while open, as sidebar's expanded state needs.
        const forced = yield* render(
          <TooltipProvider>
            <Tooltip defaultOpen>
              <TooltipTrigger>대상</TooltipTrigger>
              <TooltipContent hidden>설명</TooltipContent>
            </Tooltip>
          </TooltipProvider>,
        );
        yield* Effect.sleep("80 millis");
        expect(
          forced.querySelector('[data-slot="tooltip-content"]')?.getAttribute("hidden"),
        ).not.toBeNull();
      }),
  );

  it.live("hover-card: a controlled card opens from the root, where ui-sdk reads the delay", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <HoverCard open>
          <HoverCardTrigger render={<button type="button" />}>대상</HoverCardTrigger>
          <HoverCardContent side="top">카드</HoverCardContent>
        </HoverCard>,
      );

      // An open card renders in the top layer, outside the mount point.
      yield* Effect.sleep("80 millis");
      const content = popupIn(container, "hover-card-content");
      expect(content).not.toBeNull();
      expect(content?.getAttribute("data-open")).not.toBeNull();
      expect(content?.textContent).toContain("카드");
    }),
  );

  it.live(
    "dialog: opening from the trigger mounts content and overlay in the portal, and the X button closes it",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <I18nProvider i18n={i18n}>
            <Dialog>
              <DialogTrigger>열기</DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>제목</DialogTitle>
                  <DialogDescription>설명</DialogDescription>
                </DialogHeader>
              </DialogContent>
            </Dialog>
          </I18nProvider>,
        );

        expect(popupIn(container, "dialog-content")).toBeNull();
        expect(popupIn(container, "dialog-overlay")).toBeNull();

        yield* press(container.querySelector("button")!);

        // An open dialog renders in the top layer, outside the mount point.
        const content = popupIn(container, "dialog-content");
        expect(content).not.toBeNull();
        expect(content?.textContent).toContain("제목");
        expect(content?.querySelector('[data-slot="dialog-title"]')).not.toBeNull();
        expect(content?.querySelector('[data-slot="dialog-description"]')).not.toBeNull();
        expect(popupIn(container, "dialog-overlay")).not.toBeNull();
        // The content is named by its title.
        expect(content?.getAttribute("aria-labelledby")).not.toBeNull();
        // The X close button defaults to shown.
        const close = content?.querySelector('[data-slot="dialog-close"]');
        expect(close).not.toBeNull();

        // Pressing it closes the dialog.
        yield* press(close!);
        yield* Effect.sleep("80 millis");
        expect(popupIn(container, "dialog-content")).toBeNull();
      }),
  );

  it.live(
    "dialog: showCloseButton={false} hides the X button; DialogFooter showCloseButton keeps one",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <I18nProvider i18n={i18n}>
            <Dialog>
              <DialogTrigger>열기</DialogTrigger>
              <DialogContent showCloseButton={false}>
                <DialogHeader>
                  <DialogTitle>제목</DialogTitle>
                </DialogHeader>
                <DialogFooter showCloseButton>
                  <button type="button">저장</button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </I18nProvider>,
        );

        yield* press(container.querySelector("button")!);

        const content = popupIn(container, "dialog-content");
        expect(content).not.toBeNull();
        // The default X button is hidden; the only dialog-close left is the footer's Close.
        const closes = [...(content?.querySelectorAll('[data-slot="dialog-close"]') ?? [])];
        expect(closes).toHaveLength(1);
        expect(closes[0]?.textContent).toContain("Close");
        expect(content?.textContent).toContain("저장");
      }),
  );
});
