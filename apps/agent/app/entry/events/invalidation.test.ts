import { describe, expect, test, vi } from "vite-plus/test";
import { createEventInvalidator } from "./invalidation";
import { appQueryKeys } from "./query-keys";

const root = appQueryKeys.session.root("p1", "s1");

const queueChanged = (revision: number) => ({
  scope: "session" as const,
  projectId: "p1",
  sessionId: "s1",
  topic: "queue" as const,
  revision,
});

describe("createEventInvalidator", () => {
  test("ready immediately repairs the snapshot/open race", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, null);
    invalidator.ready({ startedAt: 5, revision: 0 });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(root);
  });

  test("the first ready that matches the page's sync point reloads nothing", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, { startedAt: 5, revision: 3 });
    invalidator.ready({ startedAt: 5, revision: 3 });
    expect(invalidate).not.toHaveBeenCalled();
  });

  test("the first ready reloads when changes were published after the sync point", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, { startedAt: 5, revision: 3 });
    invalidator.ready({ startedAt: 5, revision: 4 });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(root);
  });

  test("the first ready reloads when the server restarted after the sync point", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, { startedAt: 5, revision: 3 });
    invalidator.ready({ startedAt: 9, revision: 3 });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(root);
  });

  test("a later ready reloads when the server restarted at the same revision", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, null);
    invalidator.ready({ startedAt: 5, revision: 3 });
    invalidate.mockClear();
    invalidator.ready({ startedAt: 9, revision: 3 });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(root);
  });

  test("invalidates changed keys immediately and ignores duplicate revisions", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, null);
    invalidator.changed(queueChanged(7));
    invalidator.changed(queueChanged(7));
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(appQueryKeys.session.queue("p1", "s1"));
    invalidator.ready({ startedAt: 5, revision: 7 });
    expect(invalidate).toHaveBeenCalledTimes(2);
    invalidator.ready({ startedAt: 5, revision: 8 });
    expect(invalidate).toHaveBeenCalledTimes(3);
  });

  test("changes at or before the sync point are ignored, later ones invalidate", () => {
    const invalidate = vi.fn();
    const invalidator = createEventInvalidator(invalidate, root, { startedAt: 5, revision: 3 });
    invalidator.ready({ startedAt: 5, revision: 3 });
    invalidator.changed(queueChanged(3));
    invalidator.changed(queueChanged(2));
    expect(invalidate).not.toHaveBeenCalled();
    invalidator.changed(queueChanged(4));
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith(appQueryKeys.session.queue("p1", "s1"));
  });
});
