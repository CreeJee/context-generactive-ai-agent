import * as Num from "effect/Number";
import { it } from "@effect/vitest";
import { Context, Deferred, Effect, Fiber, Layer, Ref, Stream } from "effect";
import { describe, expect } from "vite-plus/test";
import { createLiveRuns } from "../../src/agent/live-runs.ts";
import { RunFailed } from "../../src/run-loop/run.ts";
import { RunCancellations } from "../../src/runtime/run-cancellation.ts";

const claimOptions = (sessionId: string) => ({
  sessionId,
  runId: "run",
  controller: new AbortController(),
});

const fixture = Effect.gen(function* () {
  const cancellations = Context.get(yield* Layer.build(RunCancellations.layer), RunCancellations);
  const first = yield* cancellations.allocate("service_shutdown");
  const second = yield* cancellations.allocate("service_shutdown");
  return { runs: yield* createLiveRuns, first: first.controller, second: second.controller };
});

describe("createLiveRuns", () => {
  it.effect("a write holds the session against a run", () =>
    Effect.gen(function* () {
      const liveRuns = yield* createLiveRuns;

      const during = yield* liveRuns.writing("s", liveRuns.claim(claimOptions("s")));
      const after = yield* liveRuns.claim(claimOptions("s"));

      expect(during).toBeNull();
      expect(after).not.toBeNull();
    }),
  );

  it.effect("a run holds the session against a write", () =>
    Effect.gen(function* () {
      const liveRuns = yield* createLiveRuns;
      const wrote = yield* Ref.make(0);
      const write = Ref.updateAndGet(wrote, Num.increment);

      const claim = yield* liveRuns.claim(claimOptions("s"));
      const during = yield* liveRuns.writing("s", write);
      expect(during).toBeNull();
      expect(yield* Ref.get(wrote)).toBe(0);

      yield* claim?.release ?? Effect.void;
      const after = yield* liveRuns.writing("s", write);
      expect(after).toBe(1);
    }),
  );

  it.effect("a write is not shown as a run", () =>
    Effect.gen(function* () {
      const liveRuns = yield* createLiveRuns;

      // `writing` answers null itself when a run holds the session, so the reading is wrapped.
      const seen = yield* liveRuns.writing(
        "s",
        Effect.map(liveRuns.get("s"), (run) => ({ run })),
      );

      expect(seen).toEqual({ run: null });
    }),
  );

  it.effect("a failed write lets go of the session", () =>
    Effect.gen(function* () {
      const liveRuns = yield* createLiveRuns;

      const failed = yield* Effect.flip(liveRuns.writing("s", Effect.fail("boom")));
      const claimed = yield* liveRuns.claim(claimOptions("s"));

      expect(failed).toBe("boom");
      expect(claimed).not.toBeNull();
    }),
  );

  it.effect("run end waits for the work after the run before releasing its lifetime", () =>
    Effect.gen(function* () {
      const { runs, first } = yield* fixture;
      const afterRunStarted = yield* Deferred.make<void>();
      const complete = yield* Deferred.make<void>();
      const claim = yield* runs.claim({
        sessionId: "session",
        runId: "first",
        controller: first,
        afterRun: Deferred.succeed(afterRunStarted, undefined).pipe(
          Effect.andThen(Deferred.await(complete)),
        ),
      });
      const active = yield* runs.get("session");
      expect(claim).not.toBeNull();
      expect(active).not.toBeNull();
      if (claim === null || active === null) return;
      const release = yield* Effect.forkChild(claim.release);
      const ended = yield* Effect.forkChild(active.ended);
      yield* Deferred.await(afterRunStarted);
      expect(release.pollUnsafe()).toBeUndefined();
      expect(ended.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(complete, undefined);
      yield* Fiber.join(release);
      yield* Fiber.join(ended);
      expect(yield* runs.get("session")).toBeNull();
    }),
  );

  it.effect("one session has one active stream and releases its claim on completion", () =>
    Effect.gen(function* () {
      const { runs, first, second } = yield* fixture;
      const claim = yield* runs.claim({ sessionId: "session", runId: "first", controller: first });
      expect(claim).not.toBeNull();
      if (claim === null) return;
      const again = { sessionId: "session", runId: "second", controller: second };
      expect(yield* runs.claim(again)).toBeNull();
      yield* Stream.runDrain(claim.track(Stream.empty));
      expect(yield* runs.get("session")).toBeNull();
      expect(yield* runs.claim(again)).not.toBeNull();
    }),
  );

  it.effect("a failing stream preserves its typed failure and frees the session", () =>
    Effect.gen(function* () {
      const { runs, first } = yield* fixture;
      const claim = yield* runs.claim({ sessionId: "session", runId: "first", controller: first });
      const active = yield* runs.get("session");
      expect(claim).not.toBeNull();
      expect(active).not.toBeNull();
      if (claim === null || active === null) return;
      const failure = RunFailed.make({ message: "stream failed" });
      expect(yield* Stream.runDrain(claim.track(Stream.fail(failure))).pipe(Effect.flip)).toBe(
        failure,
      );
      yield* active.ended;
      expect(yield* runs.get("session")).toBeNull();
    }),
  );
});
