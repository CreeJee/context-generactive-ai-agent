import { assert, describe, it } from "@effect/vitest";
import { Config, ConfigProvider, Deferred, Effect, Fiber, Latch, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  ExecutionSlotWait,
  ExecutionSlots,
  type ExecutionSlotLimits,
  ExecutionSaturated,
} from "../src/runtime/execution-slots.ts";

const limits: ExecutionSlotLimits = {
  workflow: { active: 1, queued: 1 },
  model: { active: 1, queued: 1 },
  tool: { active: 1, queued: 1 },
};

describe("ExecutionSlots", () => {
  it.effect("enforces active and queued capacity, then starts queued work after release", () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(ExecutionSlots.layer(limits));
      const executionSlots = yield* Effect.provideContext(ExecutionSlots, services);
      const holderStarted = yield* Deferred.make<void>();
      const releaseHolder = yield* Latch.make();

      const holder = yield* Effect.forkChild(
        executionSlots.run(
          "workflow",
          Deferred.succeed(holderStarted, undefined).pipe(
            Effect.andThen(releaseHolder.await),
            Effect.as("holder" as const),
          ),
        ),
      );
      yield* Deferred.await(holderStarted);

      const queued = yield* Effect.forkChild(
        executionSlots.run("workflow", Effect.succeed("queued" as const)),
      );
      yield* Effect.yieldNow;

      assert.deepStrictEqual(yield* executionSlots.snapshot("workflow"), {
        active: 1,
        queued: 1,
        activeLimit: 1,
        queueCapacity: 1,
      });

      // A request starting new work waits a while for room, then hears the engine is busy.
      const refused = yield* Effect.forkChild(
        Effect.flip(
          executionSlots.run(
            "workflow",
            Effect.succeed("must not run"),
            ExecutionSlotWait.upTo({ duration: "1 second" }),
          ),
        ),
      );
      yield* TestClock.adjust("5 seconds");
      const saturated = yield* Fiber.join(refused);
      assert.instanceOf(saturated, ExecutionSaturated);
      assert.deepStrictEqual(
        {
          kind: saturated.kind,
          active: saturated.active,
          queued: saturated.queued,
          capacity: saturated.capacity,
        },
        { kind: "workflow", active: 1, queued: 1, capacity: 2 },
      );

      yield* releaseHolder.open;
      assert.strictEqual(yield* Fiber.join(holder), "holder");
      assert.strictEqual(yield* Fiber.join(queued), "queued");
      assert.deepStrictEqual(yield* executionSlots.snapshot("workflow"), {
        active: 0,
        queued: 0,
        activeLimit: 1,
        queueCapacity: 1,
      });
    }),
  );

  it.effect("running work waits out saturation and starts once a holder is interrupted", () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        ExecutionSlots.layer({
          ...limits,
          model: { active: 1, queued: 0 },
        }),
      );
      const executionSlots = yield* Effect.provideContext(ExecutionSlots, services);
      const holderStarted = yield* Deferred.make<void>();
      const neverRelease = yield* Latch.make();

      const holder = yield* Effect.forkChild(
        executionSlots.run(
          "model",
          Deferred.succeed(holderStarted, undefined).pipe(Effect.andThen(neverRelease.await)),
        ),
      );
      yield* Deferred.await(holderStarted);

      // No room even to queue: work already running keeps trying instead of failing.
      const waiting = yield* Effect.forkChild(
        executionSlots.run("model", Effect.succeed("waited")),
      );
      yield* TestClock.adjust("10 seconds");
      assert.isUndefined(waiting.pollUnsafe());

      yield* Fiber.interrupt(holder);
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual(yield* Fiber.join(waiting), "waited");
      assert.deepStrictEqual(yield* executionSlots.snapshot("model"), {
        active: 0,
        queued: 0,
        activeLimit: 1,
        queueCapacity: 0,
      });
    }),
  );

  it.effect("fails layer construction for an invalid limit setting", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(Layer.build(ExecutionSlots.layer()));
      assert.instanceOf(failure, Config.ConfigError);
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { CONTEXT_AGENT_TOOL_CONCURRENCY: "0" } }),
      ),
    ),
  );
});
