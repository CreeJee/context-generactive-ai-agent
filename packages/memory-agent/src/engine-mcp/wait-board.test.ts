import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { AppEventFrame } from "../events/contracts.ts";
import { type WaitSnapshot, waitForBoard, wakeReason } from "./wait-board.ts";

const card = {
  id: "a",
  status: "ready",
  dependsOn: [],
  held: false,
  awaitingApproval: false,
  failures: 0,
  notBefore: null,
  stop: null,
  commitSha: null,
};

const running = {
  loopStopped: false,
  paused: false,
  plannerStalled: false,
  allHeld: false,
  merge: null,
};

const quiet: WaitSnapshot = {
  goal: { status: "active" },
  stageOnly: false,
  plan: { version: 1, status: "executing" },
  kanbanActive: true,
  running,
  cards: [card],
  decisions: [],
  approvals: [],
  overlay: { status: null, specEntries: 0 },
};

const changedFrame: AppEventFrame = {
  id: "1",
  event: "changed",
  data: { scope: "session", projectId: "p", sessionId: "s", topic: "run-state", revision: 1 },
};

describe("wakeReason", () => {
  it("puts an open decision before every held card", () => {
    expect(
      wakeReason({
        ...quiet,
        decisions: [{ request: "r" }],
        running: { ...running, allHeld: true },
      }),
    ).toBe("decision");
    expect(wakeReason({ ...quiet, running: { ...running, allHeld: true } })).toBe("all_held");
  });

  it("counts a draft Overlay as an approval only when it has a spec entry", () => {
    expect(wakeReason({ ...quiet, overlay: { status: "draft", specEntries: 0 } })).toBeNull();
    expect(wakeReason({ ...quiet, overlay: { status: "draft", specEntries: 1 } })).toBe("approval");
  });

  it("is staged only while the board does not run", () => {
    const staged = {
      ...quiet,
      stageOnly: true,
      plan: { version: 1, status: "ready" },
      kanbanActive: false,
    };
    expect(wakeReason({ ...staged, running: null })).toBe("staged");
    expect(wakeReason(staged)).toBeNull();
  });

  it("is blocked when no card works, can run or waits out a delay", () => {
    expect(wakeReason({ ...quiet, cards: [{ ...card, status: "blocked" }] })).toBe("blocked");
    expect(
      wakeReason({
        ...quiet,
        cards: [
          { ...card, status: "blocked" },
          { ...card, id: "b" },
        ],
      }),
    ).toBeNull();
  });

  it("counts a delay only on a card the loop starts once it ends", () => {
    const blockedWith = (delayed: WaitSnapshot["cards"][number]) =>
      wakeReason({ ...quiet, cards: [{ ...card, status: "blocked" }, delayed] });
    const due = { ...card, id: "b", notBefore: 1 };
    expect(blockedWith(due)).toBeNull();
    expect(blockedWith({ ...due, held: true })).toBe("blocked");
    expect(blockedWith({ ...due, dependsOn: ["a"] })).toBe("blocked");
  });

  it("reads a merge made by hand as merged, after loop_stopped", () => {
    const merged = { ...quiet, running: { ...running, merge: { state: "ManualMerge" } } };
    expect(wakeReason(merged)).toBe("merged");
    expect(wakeReason({ ...merged, running: { ...merged.running, loopStopped: true } })).toBe(
      "loop_stopped",
    );
  });
});

/** A fake session stream that starts with its ready frame and records when it ends. */
const fakeBoard = (snapshot: WaitSnapshot) =>
  Effect.gen(function* () {
    const frames = yield* Queue.unbounded<AppEventFrame>();
    yield* Queue.offer(frames, { event: "ready", data: { revision: 0 } });
    const closed = yield* Ref.make(false);
    const board = yield* Ref.make(snapshot);
    const firstRead = yield* Deferred.make<void>();
    const events = Effect.succeed(
      Stream.fromQueue(frames).pipe(Stream.ensuring(Ref.set(closed, true))),
    );
    const read = Effect.tap(Ref.get(board), () => Deferred.succeed(firstRead, undefined));
    return { frames, closed, board, firstRead, events, read };
  });

describe("waitForBoard", () => {
  it.effect("answers at once when a reason holds, and ends its subscription", () =>
    Effect.gen(function* () {
      const fake = yield* fakeBoard({ ...quiet, decisions: [{ request: "r" }] });
      const answer = yield* waitForBoard({ ...fake, timeoutMs: 1000, waitForChange: false });
      expect(answer.reason).toBe("decision");
      expect(answer.timedOut).toBe(false);
      expect(yield* Ref.get(fake.closed)).toBe(true);
    }),
  );

  it.effect("with waitForChange answers after an event that changed the board", () =>
    Effect.gen(function* () {
      const fake = yield* fakeBoard({ ...quiet, decisions: [{ request: "r" }] });
      const fiber = yield* Effect.forkChild(
        waitForBoard({ ...fake, timeoutMs: 1000, waitForChange: true }),
      );
      yield* Deferred.await(fake.firstRead);
      yield* Ref.set(fake.board, { ...quiet, cards: [{ ...card, failures: 1 }] });
      yield* Queue.offer(fake.frames, changedFrame);
      const answer = yield* Fiber.join(fiber);
      expect(answer.reason).toBe("changed");
      expect(answer.snapshot.cards[0]?.failures).toBe(1);
      expect(yield* Ref.get(fake.closed)).toBe(true);
    }),
  );

  it.effect("answers timeout past timeoutMs", () =>
    Effect.gen(function* () {
      const fake = yield* fakeBoard(quiet);
      const fiber = yield* Effect.forkChild(
        waitForBoard({ ...fake, timeoutMs: 500, waitForChange: false }),
      );
      yield* Deferred.await(fake.firstRead);
      yield* TestClock.adjust("500 millis");
      const answer = yield* Fiber.join(fiber);
      expect(answer).toMatchObject({ reason: "timeout", timedOut: true });
      expect(yield* Ref.get(fake.closed)).toBe(true);
    }),
  );

  it.effect("ends its subscription when interrupted", () =>
    Effect.gen(function* () {
      const fake = yield* fakeBoard(quiet);
      const fiber = yield* Effect.forkChild(
        waitForBoard({ ...fake, timeoutMs: 1000, waitForChange: false }),
      );
      yield* Deferred.await(fake.firstRead);
      yield* Fiber.interrupt(fiber);
      expect(yield* Ref.get(fake.closed)).toBe(true);
    }),
  );
});
