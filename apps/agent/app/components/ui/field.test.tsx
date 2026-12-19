import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * Minimal jsdom behavior tests for the Field wrappers on @ui-sdk/react parts. The wrappers
 * are type-checked; what types cannot see is the data-slot contract the rest of the UI reads,
 * that the label auto-wires an htmlFor, and how FieldError dedups and renders. Globals the
 * component reads must exist before any component module loads, so every app import is dynamic.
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
    // SAFETY: `key` is a string from the list above, and every name in the list is a property of
    // the jsdom window; the cast only narrows the index type.
    Object.defineProperty(globalThis, key, {
      value: dom.window[key as keyof typeof dom.window],
      configurable: true,
      writable: true,
    });
  }
}

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const react = await import("react");
const { act } = react;
const { createRoot } = await import("react-dom/client");
const { Field, FieldLabel, FieldError, FieldSeparator, FieldLegend } = await import("./field");
const { it } = await import("@effect/vitest");
const { describe, expect, afterEach } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const documentRef = dom.window.document;
const mounts: RootType[] = [];

const sdkCall = Effect.fn("fieldTest.sdkCall")(function* <A>(operation: () => A | PromiseLike<A>) {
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

const render = Effect.fn("fieldTest.render")(function* (ui: React.ReactElement) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => {
    root.render(ui);
  });
  return container;
});

const unmountAll = Effect.fn("fieldTest.unmountAll")(function* () {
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

describe("Field wrappers on @ui-sdk/react parts (jsdom)", () => {
  it.live("Field carries the data-slot and orientation contract", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Field orientation="horizontal">
          <input aria-label="name" />
        </Field>,
      );
      const field = container.querySelector('[data-slot="field"]');
      expect(field).not.toBeNull();
      expect(field?.getAttribute("data-orientation")).toBe("horizontal");
      expect(field?.getAttribute("role")).toBe("group");
    }),
  );

  it.live("FieldLabel keeps a caller htmlFor and data-slot", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <Field>
          <FieldLabel htmlFor="name">이름</FieldLabel>
          <input id="name" />
        </Field>,
      );
      const label = container.querySelector('[data-slot="field-label"]');
      expect(label).not.toBeNull();
      expect(label?.getAttribute("for")).toBe("name");
    }),
  );

  it.live("FieldLegend carries data-variant, defaulting to legend", () =>
    Effect.gen(function* () {
      const container = yield* render(<FieldLegend>제목</FieldLegend>);
      expect(
        container.querySelector('[data-slot="field-legend"]')?.getAttribute("data-variant"),
      ).toBe("legend");
    }),
  );

  it.live("FieldError renders a single error as text, deduped", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <FieldError
          errors={[{ message: "형식이 잘못됐습니다" }, { message: "형식이 잘못됐습니다" }]}
        />,
      );
      const error = container.querySelector('[data-slot="field-error"]');
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toBe("형식이 잘못됐습니다");
    }),
  );

  it.live("FieldError lists multiple distinct errors", () =>
    Effect.gen(function* () {
      const container = yield* render(
        <FieldError errors={[{ message: "첫 번째 오류" }, { message: "두 번째 오류" }]} />,
      );
      const items = container.querySelectorAll('[data-slot="field-error"] li');
      expect(items.length).toBe(2);
      expect(items[0]?.textContent).toBe("첫 번째 오류");
      expect(items[1]?.textContent).toBe("두 번째 오류");
    }),
  );

  it.live("FieldError renders children and ignores errors, and is null without either", () =>
    Effect.gen(function* () {
      const withChildren = yield* render(
        <FieldError errors={[{ message: "무시됨" }]}>직접 쓴 오류</FieldError>,
      );
      expect(withChildren.querySelector('[data-slot="field-error"]')?.textContent).toBe(
        "직접 쓴 오류",
      );

      const empty = yield* render(<FieldError errors={[]} />);
      expect(empty.querySelector('[data-slot="field-error"]')).toBeNull();
    }),
  );

  it.live("FieldSeparator marks data-content and renders the span only with children", () =>
    Effect.gen(function* () {
      const withChildren = yield* render(<FieldSeparator>구분선</FieldSeparator>);
      const separator = withChildren.querySelector('[data-slot="field-separator"]');
      expect(separator?.getAttribute("data-content")).toBe("true");
      expect(separator?.querySelector('[data-slot="field-separator-content"]')?.textContent).toBe(
        "구분선",
      );

      const empty = yield* render(<FieldSeparator />);
      expect(
        empty.querySelector('[data-slot="field-separator"]')?.getAttribute("data-content"),
      ).toBe("false");
      expect(empty.querySelector('[data-slot="field-separator-content"]')).toBeNull();
    }),
  );
});
