import { Function as EffectFunction } from "effect";
import type { AppChangedEvent, AppReadyEvent, AppSyncPoint } from "memory-agent/app-api";
import { invalidationKeys } from "./query-keys";

export type QueryKey = readonly unknown[];

/** The newest point the invalidator knows; null until the page or a stream tells it. */
interface Seen {
  readonly startedAt: number | null;
  readonly revision: number | null;
}

/**
 * SSE changes invalidate their query immediately; ready repairs missed events. `current` is the
 * sync point the page's first read started from, or null when it has none.
 */
export const createEventInvalidator: {
  (
    root: QueryKey,
    current: AppSyncPoint | null,
  ): (invalidate: (key: QueryKey) => void) => ReturnType<typeof createEventInvalidatorBody>;
} & typeof createEventInvalidatorBody = EffectFunction.dual(3, createEventInvalidatorBody);
function createEventInvalidatorBody(
  invalidate: (key: QueryKey) => void,
  root: QueryKey,
  current: AppSyncPoint | null,
) {
  let state: Seen = {
    startedAt: current?.startedAt ?? null,
    revision: current?.revision ?? null,
  };

  return {
    ready(next: AppReadyEvent) {
      // The first ready closes the initial query/subscription gap: it does nothing when it matches
      // the sync point the page read from, and reloads everything when there is none or it
      // differs. Later ready events only need repair if the stream missed a revision while
      // disconnected, or the server restarted (a new startedAt).
      if (
        state.revision === null ||
        state.startedAt !== next.startedAt ||
        state.revision !== next.revision
      )
        invalidate(root);
      state = { startedAt: next.startedAt, revision: next.revision };
    },
    changed(event: AppChangedEvent) {
      if (state.revision !== null && event.revision <= state.revision) return;
      state = { ...state, revision: event.revision };
      for (const key of invalidationKeys(event)) invalidate(key);
    },
  };
}
