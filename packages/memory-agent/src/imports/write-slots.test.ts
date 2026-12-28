import { Deferred, Effect, Fiber, Stream } from "effect";
import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { WriteSlots } from "./write-slots.ts";

layer(WriteSlots.layer)((it) => {
  it.effect("writes a piece only in its slot, and holds the slot until it is written", () =>
    Effect.gen(function* () {
      const slots = yield* WriteSlots;
      const writing = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const piece = yield* Effect.forkChild(
        slots.writing(
          Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(written)),
        ),
      );
      yield* Stream.runDrain(Stream.take(slots.asked, 1));
      expect(yield* Deferred.isDone(writing)).toBe(false);

      const slot = yield* Effect.forkChild(slots.grant);
      yield* Deferred.await(writing);
      // The server keeps its connection held while the piece writes.
      expect(slot.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(written, undefined);
      yield* Fiber.join(slot);
      yield* Fiber.join(piece);
    }),
  );
});
