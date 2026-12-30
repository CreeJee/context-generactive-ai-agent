import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { ChangeStreamFrame } from "../events/contracts.ts";
import { type WaitSnapshot, waitForBoard, wakeReason } from "./wait-board.ts";

const goalTask = {
  id: "a",
  status: "ready",
  dependsOn: [],
  suspended: false,
  awaitingApproval: false,
  failures: 0,
  notBefore: null,
  pendingReason: null,
  commitSha: null,
};

const running = {
  orchestrationStopped: false,
  paused: false,
  plannerStalled: false,
  allGoalTasksSuspended: false,
  merge: null,
};

const quiet: WaitSnapshot = {
  goal: { status: "active" },
  stageOnly: false,
  plan: { version: 1, status: "executing" },
  running,
  goalTasks: [goalTask],
  decisions: [],
  approvals: [],
  overlay: { status: null, specEntries: 0 },
};

const changedFrame: ChangeStreamFrame = {
  id: "1",
  event: "changed",
  data: { scope: "session", projectId: "p", sessionId: "s", topic: "run-state", revision: 1 },
};

describe("wakeReason", () => {
  it("puts an open decision before all Goal tasks being suspended", () => {
    expect(
      wakeReason({
        ...quiet,
        decisions: [{ request: "r" }],
        running: { ...running, allGoalTasksSuspended: true },
      }),
    ).toBe("decision");
    expect(wakeReason({ ...quiet, running: { ...running, allGoalTasksSuspended: true } })).toBe(
      "all_goal_tasks_suspended",
    );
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
    };
    expect(wakeReason({ ...staged, running: null })).toBe("staged");
    expect(wakeReason(staged)).toBeNull();
  });

  it("is blocked when no Goal task works, can run or waits out a delay", () => {
    expect(wakeReason({ ...quiet, goalTasks: [{ ...goalTask, status: "blocked" }] })).toBe(
      "blocked",
    );
    expect(
      wakeReason({
        ...quiet,
        goalTasks: [
          { ...goalTask, status: "blocked" },
          { ...goalTask, id: "b" },
        ],
      }),
    ).toBeNull();
  });

  it("counts a delay only on a Goal task Goal orchestration starts once it ends", () => {
    const blockedWith = (delayed: WaitSnapshot["goalTasks"][number]) =>
      wakeReason({ ...quiet, goalTasks: [{ ...goalTask, status: "blocked" }, delayed] });
    const due = { ...goalTask, id: "b", notBefore: 1 };
    expect(blockedWith(due)).toBeNull();
    expect(blockedWith({ ...due, suspended: true })).toBe("blocked");
    expect(blockedWith({ ...due, dependsOn: ["a"] })).toBe("blocked");
  });

  it("reads a merge made by hand as merged, after orchestration_stopped", () => {
    const merged = { ...quiet, running: { ...running, merge: { state: "ManualMerge" } } };
    expect(wakeReason(merged)).toBe("merged");
    expect(
      wakeReason({ ...merged, running: { ...merged.running, orchestrationStopped: true } }),
    ).toBe("orchestration_stopped");
  });
});

/** A fake session stream that starts with its ready frame and records when it ends. */
const fakeBoard = (snapshot: WaitSnapshot) =>
  Effect.gen(function* () {
    const frames = yield* Queue.unbounded<ChangeStreamFrame>();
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
      yield* Ref.set(fake.board, { ...quiet, goalTasks: [{ ...goalTask, failures: 1 }] });
      yield* Queue.offer(fake.frames, changedFrame);
      const answer = yield* Fiber.join(fiber);
      expect(answer.reason).toBe("changed");
      expect(answer.snapshot.goalTasks[0]?.failures).toBe(1);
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
