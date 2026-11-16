import { it } from "@effect/vitest";
import { RegistryProvider } from "@effect/atom-react";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Cause, Clock, Effect } from "effect";
import type { ReactNode } from "react";
import { render } from "vitest-browser-react";
import { expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";
import "../../app.css";
import { BackgroundTaskIndicator } from "./background-task-panel";

const Providers = ({ children }: { readonly children: ReactNode }) => (
  <I18nProvider i18n={i18n}>
    <RegistryProvider>{children}</RegistryProvider>
  </I18nProvider>
);

const sdkCall = Effect.fn("BackgroundTaskPanelTest.sdkCall")(<A,>(call: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: () => Promise.resolve(call()),
    catch: (cause) => new Cause.UnknownError(cause),
  }),
);

it.live("background task popover shows how long each task has run, as time goes on", () =>
  Effect.gen(function* () {
    // Fake timers that still move on their own, so the page runs while the test skips ahead.
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    const startedAt = yield* Clock.currentTimeMillis;
    const screen = yield* sdkCall(() =>
      render(
        <div className="p-80">
          <BackgroundTaskIndicator
            tasks={[{ id: "t1", kind: "shell", title: "pnpm test", startedAt }]}
          />
        </div>,
        { wrapper: Providers },
      ),
    );

    // Nothing renders the page again while the task runs; opening the list still reads the time.
    yield* sdkCall(() => vi.advanceTimersByTimeAsync(120_000));
    yield* sdkCall(() => screen.getByRole("button", { name: /백그라운드 1개/ }).click());
    yield* sdkCall(() => expect.element(page.getByText("pnpm test")).toBeVisible());
    yield* sdkCall(() => expect.element(page.getByText("스킬 2분")).toBeVisible());

    // While the list is open, the time keeps going.
    yield* sdkCall(() => vi.advanceTimersByTimeAsync(60_000));
    yield* sdkCall(() => expect.element(page.getByText("스킬 3분")).toBeVisible());
  }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers()))),
);
