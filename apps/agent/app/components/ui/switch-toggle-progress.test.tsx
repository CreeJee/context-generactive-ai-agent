import { Effect, Schema } from "effect";
import { JSDOM } from "jsdom";

/**
 * The @ui-sdk leaf wrappers for switch, toggle and progress: the DOM contracts
 * that types can't see — data-slot passthrough, the press callbacks, the
 * state attributes and the value the progressbar reports.
 *
 * The jsdom globals must exist before the component modules load, and this
 * file's static imports of app modules would hoist above the setup, so the
 * component modules load dynamically after it.
 */

class HarnessError extends Schema.TaggedError<HarnessError, { readonly brand: unique symbol }>()(
  "HarnessError",
  {
    cause: Schema.Defect(),
  },
) {}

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
  "HTMLLabelElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "HTMLFieldSetElement",
  "HTMLFormElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
] satisfies readonly string[];

for (const key of installedGlobals) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Switch } = await import("./switch");
const { Toggle, toggleVariants } = await import("./toggle");
const { Progress, ProgressLabel, ProgressValue } = await import("./progress");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");
import * as React from "react";

type RootType = import("react-dom/client").Root;

const mounts: RootType[] = [];

const documentRef = dom.window.document;

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forEach(
        mounts.splice(0),
        (root) =>
          Effect.tryPromise({
            try: () => {
              act(() => {
                root.unmount();
              });
              return Promise.resolve();
            },
            catch: (cause) => HarnessError.make({ cause }),
          }),
        { concurrency: 1 },
      );
      documentRef.body.replaceChildren();
    }),
  ),
);

const render = (element: React.ReactElement) =>
  Effect.tryPromise({
    try: () => {
      const container = documentRef.createElement("div");
      documentRef.body.append(container);
      const root = createRoot(container);
      mounts.push(root);
      act(() => {
        root.render(element);
      });
      return Promise.resolve(container);
    },
    catch: (cause) => HarnessError.make({ cause }),
  });

const first = <T extends Element = Element>(container: HTMLElement, selector: string): T => {
  const found = container.querySelector(selector);
  expect(found).not.toBeNull();
  // SAFETY: the expect above proved the node exists, so the assertion only narrows its type.
  return found as T;
};

const press = (element: Element) => {
  act(() => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
};

describe("switch, toggle and progress leaf wrappers (jsdom)", () => {
  it.live("Switch renders a switch control with the data-slot and the caller's data-size", () =>
    Effect.gen(function* () {
      const container = yield* render(<Switch size="sm" aria-label="autosave" />);
      const root = first<HTMLButtonElement>(container, '[data-slot="switch"]');
      expect(root.getAttribute("role")).toBe("switch");
      expect(root.getAttribute("data-size")).toBe("sm");
      const thumb = first(container, '[data-slot="switch-thumb"]');
      expect(thumb).toBeDefined();
    }),
  );

  it.live("Switch toggles checked state and reports it", () =>
    Effect.gen(function* () {
      const checks: boolean[] = [];
      const container = yield* render(
        <Switch
          aria-label="autosave"
          onCheckedChange={(checked) => {
            checks.push(checked);
          }}
        />,
      );
      const root = first<HTMLButtonElement>(container, '[data-slot="switch"]');
      expect(root.getAttribute("aria-checked")).toBe("false");
      press(root);
      expect(checks).toEqual([true]);
      const afterPress = first<HTMLButtonElement>(container, '[data-slot="switch"]');
      expect(afterPress.getAttribute("aria-checked")).toBe("true");
      expect(afterPress.hasAttribute("data-checked")).toBe(true);
    }),
  );

  it.live("Switch keeps the checked state one the caller drives it", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Switch checked={true} onCheckedChange={() => {}} aria-label="autosave" />,
      );
      const root = first<HTMLButtonElement>(container, '[data-slot="switch"]');
      expect(root.getAttribute("aria-checked")).toBe("true");
      expect(root.hasAttribute("data-checked")).toBe(true);
    }),
  );

  it.live("Toggle renders a button and reports pressed state", () =>
    Effect.gen(function* () {
      const container = yield* render(<Toggle aria-label="favorite" />);
      const root = first<HTMLButtonElement>(container, '[data-slot="toggle"]');
      expect(root.getAttribute("aria-pressed")).toBe("false");
      press(root);
      const afterPress = first<HTMLButtonElement>(container, '[data-slot="toggle"]');
      expect(afterPress.getAttribute("aria-pressed")).toBe("true");
      expect(afterPress.hasAttribute("data-pressed")).toBe(true);
    }),
  );

  it.live("Toggle variant classes ride through and the export keeps its shape", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Toggle variant="outline" size="sm">
          go
        </Toggle>,
      );
      const root = first<HTMLButtonElement>(container, '[data-slot="toggle"]');
      const className = root.getAttribute("class") ?? "";
      expect(className).toContain("border-input");
      expect(className).toContain("text-3xs");
      expect(toggleVariants({ variant: "outline", size: "sm" })).toContain("border-input");
    }),
  );

  it.live("Progress renders a progressbar carrying its value", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Progress value={40} aria-label="downloading model">
          <ProgressLabel>Model</ProgressLabel>
        </Progress>,
      );
      const root = first<HTMLElement>(container, '[data-slot="progress"]');
      expect(root.getAttribute("role")).toBe("progressbar");
      expect(root.getAttribute("aria-valuenow")).toBe("40");
      const label = first(container, '[data-slot="progress-label"]');
      expect(label.textContent).toBe("Model");
      const track = first(container, '[data-slot="progress-track"]');
      expect(first(container, '[data-slot="progress-indicator"]')).toBeDefined();
      expect(track).toBeDefined();
    }),
  );

  it.live("Progress reports indeterminate state while the value is unknown", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Progress value={null} aria-label="downloading model">
          <ProgressLabel>Model</ProgressLabel>
        </Progress>,
      );
      const root = first<HTMLElement>(container, '[data-slot="progress"]');
      expect(root.hasAttribute("data-indeterminate")).toBe(true);
      expect(root.hasAttribute("aria-valuenow")).toBe(false);
    }),
  );

  it.live("Progress shows the formatted value by default", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Progress value={25} aria-label="downloading model">
          <ProgressValue />
        </Progress>,
      );
      const value = first(container, '[data-slot="progress-value"]');
      expect(value.textContent).toBe("25%");
    }),
  );
});
