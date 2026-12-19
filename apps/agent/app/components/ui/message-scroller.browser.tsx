import { it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import { render } from "vitest-browser-react";
import { describe, expect } from "vite-plus/test";
import "../../app.css";
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "./message-scroller";

const sdkCall = Effect.fn("MessageScrollerBrowserTest.sdkCall")(
  <A,>(call: () => A | PromiseLike<A>) =>
    Effect.tryPromise({
      try: () => Promise.resolve(call()),
      catch: (cause) => new Cause.UnknownError(cause),
    }),
);

function ScrollerTree({
  items,
  autoScroll = false,
  defaultScrollPosition = "end",
}: {
  items: readonly string[];
  autoScroll?: boolean;
  defaultScrollPosition?: "start" | "end" | "last-anchor";
}) {
  return (
    <MessageScrollerProvider autoScroll={autoScroll} defaultScrollPosition={defaultScrollPosition}>
      <MessageScroller className="h-60 overflow-hidden">
        <MessageScrollerViewport className="h-60 overflow-y-auto">
          <MessageScrollerContent className="flex flex-col">
            {items.map((id) => (
              <MessageScrollerItem key={id} messageId={id} className="h-24 shrink-0">
                {id}
              </MessageScrollerItem>
            ))}
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

const getViewport = (container: Element) => {
  const viewport = container.querySelector('[data-slot="message-scroller-viewport"]');
  expect(viewport).not.toBeNull();
  return viewport;
};

describe("MessageScroller", () => {
  it.live("follows the bottom when autoScroll receives new content", () =>
    Effect.gen(function* () {
      const screen = yield* sdkCall(() =>
        render(<ScrollerTree items={["a", "b", "c", "d"]} autoScroll />),
      );
      const viewport = getViewport(screen.container);
      if (viewport === null) return;
      yield* sdkCall(() =>
        expect
          .poll(() => Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop))
          .toBeLessThanOrEqual(2),
      );

      yield* sdkCall(() =>
        screen.rerender(<ScrollerTree items={["a", "b", "c", "d", "e", "f"]} autoScroll />),
      );
      yield* sdkCall(() =>
        expect
          .poll(() => Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop))
          .toBeLessThanOrEqual(2),
      );
    }),
  );

  it.live("keeps the user position when scrolled up and preserves anchor on prepend", () =>
    Effect.gen(function* () {
      const screen = yield* sdkCall(() =>
        render(<ScrollerTree items={["a", "b", "c", "d", "e"]} autoScroll />),
      );
      const viewport = getViewport(screen.container);
      if (viewport === null) return;
      yield* sdkCall(() =>
        expect
          .poll(() => Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop))
          .toBeLessThanOrEqual(2),
      );

      viewport.scrollTop = 96;
      viewport.dispatchEvent(new Event("scroll"));
      yield* sdkCall(() => expect.poll(() => viewport.scrollTop).toBe(96));

      const beforeTop = viewport.scrollTop;
      const beforeHeight = viewport.scrollHeight;
      yield* sdkCall(() =>
        screen.rerender(<ScrollerTree items={["x", "a", "b", "c", "d", "e"]} autoScroll />),
      );
      yield* sdkCall(() =>
        expect
          .poll(() => viewport.scrollTop)
          .toBeGreaterThanOrEqual(beforeTop + (viewport.scrollHeight - beforeHeight) - 2),
      );
    }),
  );
});
