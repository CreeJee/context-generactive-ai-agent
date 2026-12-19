import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The Message part's align behavior, in a DOM without a browser: align="end" marks the message as
 * end-aligned and reverses its row; the default start leaves the row forward. The chat view renders
 * user messages with align="end".
 *
 * The jsdom globals must exist before the component module loads, and this file's static imports
 * of app modules would hoist above the setup, so the component module loads dynamically after it.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

// Node defines some of these as getter-only, so each is redefined; defineProperty takes any
// property name, which is what makes plain string keys work without assertions.
const installedGlobals = [
  "window",
  "document",
  "navigator",
  "Element",
  "Node",
  "Text",
  "DocumentFragment",
  "HTMLElement",
  "SVGElement",
  "Event",
  "CustomEvent",
  "MouseEvent",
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

// React's act only flushes updates when the environment says it is a test.
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
  writable: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Message, MessageContent } = await import("./message");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type RootType = import("react-dom/client").Root;

const mounts: RootType[] = [];

const documentRef = dom.window.document;

const sdkCall = Effect.fn("messageTest.sdkCall")(function* <A>(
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

const renderMessage = Effect.fn("messageTest.renderMessage")(function* (
  element: React.ReactElement,
) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() => root.render(element));
  return container;
});

const messageOf = (container: HTMLElement) => {
  const message = container.querySelector('[data-slot="message"]');
  if (message === null) throw new Error("no message rendered");
  return message;
};

describe("Message align (jsdom)", () => {
  it.live("align=end marks the message as end-aligned and reverses its row", () =>
    Effect.gen(function* () {
      const container = yield* renderMessage(
        <Message align="end">
          <MessageContent>user text</MessageContent>
        </Message>,
      );
      const message = messageOf(container);
      expect(message.getAttribute("data-align")).toBe("end");
      expect(message.className).toContain("data-[align=end]:flex-row-reverse");
    }),
  );

  it.live("the default start leaves the row forward", () =>
    Effect.gen(function* () {
      const container = yield* renderMessage(
        <Message>
          <MessageContent>assistant text</MessageContent>
        </Message>,
      );
      const message = messageOf(container);
      expect(message.getAttribute("data-align")).toBe("start");
    }),
  );
});
