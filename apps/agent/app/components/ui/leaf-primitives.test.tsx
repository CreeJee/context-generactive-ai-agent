import { Effect, Schema } from "effect";
import { JSDOM } from "jsdom";

/**
 * The @ui-sdk leaf wrappers' DOM contracts that types can't see: data-slot passthrough
 * (input-group and field style their controls through custom data-slots on these parts),
 * the separator's data-horizontal/data-vertical compatibility attributes that
 * button-group, item and sidebar classes match on, and the button variant class mapping.
 *
 * The jsdom globals must exist before the component modules load, and this file's static
 * imports of app modules would hoist above the setup, so the component modules load
 * dynamically after it.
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
const { Button, buttonVariants } = await import("./button");
const { Input } = await import("./input");
const { Textarea } = await import("./textarea");
const { Label } = await import("./label");
const { Separator } = await import("./separator");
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

const first = (container: HTMLElement, selector: string) => {
  const found = container.querySelector(selector);
  // A missing part is a test failure, not an error path.
  expect(found).not.toBeNull();
  return found;
};

describe("ui-sdk leaf wrappers (jsdom)", () => {
  it.live("Button renders its variant classes and the button data-slot", () =>
    Effect.gen(function* () {
      const container = yield* render(<Button variant="outline">go</Button>);
      const button = first(container, "button");
      expect(button?.getAttribute("data-slot")).toBe("button");
      expect(button?.getAttribute("class")).toContain("border-border");
      expect(buttonVariants({ variant: "outline", size: "sm" })).toContain("border-border");
    }),
  );

  it.live("Button defaults to type=button so a bare press never submits a form", () =>
    Effect.gen(function* () {
      const container = yield* render(<Button>go</Button>);
      expect(first(container, "button")?.getAttribute("type")).toBe("button");
    }),
  );

  it.live("Input keeps the data-slot its caller passes", () =>
    Effect.gen(function* () {
      const container = yield* render(<Input data-slot="input-group-control" placeholder="x" />);
      const input = first(container, "input");
      expect(input?.getAttribute("data-slot")).toBe("input-group-control");
      // The wrapper's classes ride along through the render override.
      expect(input?.getAttribute("class")).toContain("border-input");
    }),
  );

  it.live("Input marks itself as the input data-slot by default", () =>
    Effect.gen(function* () {
      const container = yield* render(<Input placeholder="x" />);
      expect(first(container, "input")?.getAttribute("data-slot")).toBe("input");
    }),
  );

  it.live("Textarea keeps the data-slot its caller passes", () =>
    Effect.gen(function* () {
      const container = yield* render(<Textarea data-slot="input-group-control" />);
      expect(first(container, "textarea")?.getAttribute("data-slot")).toBe("input-group-control");
    }),
  );

  it.live("Label keeps the data-slot its caller passes", () =>
    Effect.gen(function* () {
      const container = yield* render(<Label data-slot="field-label">Plan</Label>);
      expect(first(container, "label")?.getAttribute("data-slot")).toBe("field-label");
    }),
  );

  it.live("Separator carries its orientation for styling", () =>
    Effect.gen(function* () {
      const horizontal = yield* render(<Separator />);
      const line = first(horizontal, '[data-slot="separator"]');
      expect(line?.getAttribute("data-orientation")).toBe("horizontal");
      expect(line?.hasAttribute("data-horizontal")).toBe(true);
      expect(line?.hasAttribute("data-vertical")).toBe(false);

      const vertical = yield* render(<Separator orientation="vertical" />);
      const bar = first(vertical, '[data-slot="separator"]');
      expect(bar?.getAttribute("data-orientation")).toBe("vertical");
      expect(bar?.hasAttribute("data-vertical")).toBe(true);
      expect(bar?.hasAttribute("data-horizontal")).toBe(false);
    }),
  );

  it.live("Separator keeps the data-slot its caller passes", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Separator data-slot="button-group-separator" orientation="vertical" />,
      );
      expect(first(container, '[role="separator"]')?.getAttribute("data-slot")).toBe(
        "button-group-separator",
      );
    }),
  );

  it.live("A renamed Button still presses its onClick", () =>
    Effect.gen(function* () {
      const presses = { count: 0 };
      const container = yield* render(
        <Button
          data-slot="dialog-close"
          onClick={() => {
            presses.count = presses.count + 1;
          }}
        >
          close
        </Button>,
      );
      first(container, '[data-slot="dialog-close"]')?.dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true }),
      );
      expect(presses.count).toBe(1);
    }),
  );

  it.live(
    "A caller's render element keeps its own attributes while the part's classes and slot merge in",
    () =>
      Effect.gen(function* () {
        const container = yield* render(
          <Button
            data-slot="dialog-close"
            render={
              <a href="/go" className="underline">
                go
              </a>
            }
          >
            go
          </Button>,
        );
        const anchor = first(container, "a");
        // The caller's element wins its own props; the wrapper's classes and data-slot merge in.
        expect(anchor?.getAttribute("href")).toBe("/go");
        expect(anchor?.textContent).toBe("go");
        expect(anchor?.getAttribute("data-slot")).toBe("dialog-close");
        const className = anchor?.getAttribute("class") ?? "";
        expect(className).toContain("underline");
        expect(className).toContain("bg-primary");
      }),
  );

  it.live("A caller's render element passes straight through when there is no slot override", () =>
    Effect.gen(function* () {
      const container = yield* render(<Button render={<a href="/plain">go</a>}>go</Button>);
      const anchor = first(container, "a");
      // No override: the caller's element goes to the part as-is, with the part's own slot.
      expect(anchor?.getAttribute("href")).toBe("/plain");
      expect(anchor?.getAttribute("data-slot")).toBe("button");
      expect(anchor?.textContent).toBe("go");
    }),
  );
});
