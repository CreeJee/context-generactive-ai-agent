import * as Num from "effect/Number";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { BoardStorageFailed, BoardStorageReason } from "../goal-board/goal-task-attempts.ts";
import { DefectRecorder } from "./defect-recorder.ts";
import { SupervisedRetryHealth, SupervisedStep, superviseRetry } from "./supervised-retry.ts";

const storageFailed = BoardStorageFailed.make({
  operation: "goal_task",
  reason: BoardStorageReason.cases.Missing.make({}),
});

const supervised = Effect.gen(function* () {
  const seen = yield* Ref.make<SupervisedRetryHealth[]>([]);
  const runs = yield* Ref.make(0);
  const supervise = superviseRetry({
    message: "loop step failed",
    setHealth: (health) => Ref.update(seen, (all) => [...all, health]),
  });
  return { seen, runs, supervise };
});

describe("superviseRetry", () => {
  it.effect("retries an expected failure five times with backoff, then stops as exhausted", () =>
    Effect.gen(function* () {
      const { seen, runs, supervise } = yield* supervised;
      const fiber = yield* Effect.forkChild(
        supervise(Effect.andThen(Ref.update(runs, Num.increment), Effect.fail(storageFailed))),
      );
      // 10s, 20s, 40s, 80s, 160s: well under the 5 minute cap.
      yield* TestClock.adjust("9 seconds");
      expect(yield* Ref.get(runs)).toBe(1);
      yield* TestClock.adjust("301 seconds");
      expect(yield* Ref.get(runs)).toBe(6);
      const result = yield* Fiber.join(fiber);
      expect(yield* Ref.get(runs)).toBe(6);
      const exhausted = SupervisedRetryHealth.cases.Exhausted.make({ error: "BoardStorageFailed" });
      expect(result).toEqual(SupervisedStep.Stopped({ health: exhausted }));
      expect(yield* Ref.get(seen)).toEqual([
        ...[1, 2, 3, 4, 5].map((attempt) =>
          SupervisedRetryHealth.cases.Retrying.make({ attempt, of: 5 }),
        ),
        exhausted,
      ]);
    }),
  );

  it.effect("a success after retries makes the loop healthy again", () =>
    Effect.gen(function* () {
      const { seen, runs, supervise } = yield* supervised;
      const fiber = yield* Effect.forkChild(
        supervise(
          Ref.updateAndGet(runs, Num.increment).pipe(
            Effect.filterOrFail(
              (n) => n >= 3,
              () => storageFailed,
            ),
          ),
        ),
      );
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(fiber)).toEqual(SupervisedStep.Continued({ value: 3 }));
      expect((yield* Ref.get(seen)).at(-1)).toEqual(SupervisedRetryHealth.cases.Healthy.make({}));
    }),
  );

  it.effect("stops on a defect at once, without retrying, and reports it", () =>
    Effect.gen(function* () {
      const { seen, runs, supervise } = yield* supervised;
      const reported = yield* Ref.make<string[]>([]);
      const result = yield* supervise(
        Effect.andThen(Ref.update(runs, Num.increment), Effect.die("bug")),
      ).pipe(
        Effect.provideService(DefectRecorder, {
          report: (event) => Ref.update(reported, (all) => [...all, event.message]),
          recent: Effect.succeed([]),
        }),
      );
      const defected = SupervisedRetryHealth.cases.Defected.make({});
      expect(result).toEqual(SupervisedStep.Stopped({ health: defected }));
      expect(yield* Ref.get(runs)).toBe(1);
      expect(yield* Ref.get(seen)).toEqual([defected]);
      expect(yield* Ref.get(reported)).toEqual(["loop step failed"]);
    }),
  );
});
