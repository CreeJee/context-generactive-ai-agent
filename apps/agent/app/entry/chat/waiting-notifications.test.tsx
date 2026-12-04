import { i18n } from "@lingui/core";
import { Cause, Effect } from "effect";
import { JSDOM } from "jsdom";

/**
 * The waiting notifications above the composer, in a DOM without a browser: Base UI unmounts a
 * closed panel, so the folded list renders no row and pressing the heading mounts them.
 *
 * The jsdom globals must exist before any component module loads, and this file's static imports of
 * app modules would hoist above the setup, so the component modules load dynamically after it.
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

// jsdom has no Web Animations; the ui-sdk presence code (the collapsible's exit animation) reads a
// part's animations to know when its exit is over. An empty list means "already finished".
dom.window.Element.prototype.getAnimations = () => [];

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@lingui/react");
const { WaitingNotifications } = await import("./waiting-notifications");
const { it } = await import("@effect/vitest");
const { afterEach, describe, expect } = await import("vite-plus/test");

type WaitingNotification = import("../api").WaitingNotification;
type RootType = import("react-dom/client").Root;

const mounts: RootType[] = [];
const documentRef = dom.window.document;

const sdkCall = Effect.fn("waitingNotifications.sdkCall")(function* <A>(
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

const renderList = Effect.fn("waitingNotifications.renderList")(function* (
  items: readonly WaitingNotification[],
) {
  const container = documentRef.createElement("div");
  documentRef.body.append(container);
  const root = createRoot(container);
  mounts.push(root);
  yield* acting(() =>
    root.render(
      <I18nProvider i18n={i18n}>
        <WaitingNotifications items={items} />
      </I18nProvider>,
    ),
  );
  return container;
});

afterEach(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forEach(mounts.splice(0), (root) => acting(() => root.unmount()), {
        discard: true,
      });
      documentRef.body.replaceChildren();
    }),
  ),
);

const body = "handover-body";
const title = "pnpm test";
const items: readonly WaitingNotification[] = [
  {
    _tag: "Conversation",
    id: "n1",
    createdAt: "2026-11-29T09:00:00.000Z",
    fromSessionId: "s2",
    fromTitle: "다른 쪽 대화",
    body,
    delivery: "next_run",
  },
  {
    _tag: "BackgroundEnd",
    id: "n2",
    createdAt: "2026-11-29T09:01:00.000Z",
    title,
    kind: "shell",
    status: "failed",
  },
];

describe("WaitingNotifications (jsdom)", () => {
  it.live("renders nothing when no notification waits", () =>
    Effect.gen(function* () {
      const container = yield* renderList([]);
      expect(container.innerHTML).toBe("");
    }),
  );

  it.live("shows the count folded and the rows once the heading is pressed", () =>
    Effect.gen(function* () {
      const container = yield* renderList(items);
      const trigger = container.querySelector("button");
      expect(trigger?.textContent).toBe("다음 답에 함께 전할 알림 2개");
      expect(container.textContent).not.toContain(body);
      expect(container.textContent).not.toContain(title);

      if (trigger === null) return yield* Effect.die(new Error("no heading button"));
      yield* acting(() => {
        trigger.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      });
      const rows = [...container.querySelectorAll("li")].map((row) => row.textContent);
      expect(rows).toEqual([`다른 쪽 대화${body}`, `백그라운드 작업${title}실패함`]);
    }),
  );
});
