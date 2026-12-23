import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect, it } from "@effect/vitest";
import { promptCacheExpired, type StoredContextUsage } from "./context-usage.ts";

const answeredAtStart: StoredContextUsage = {
  inputTokens: 1,
  cachedTokens: null,
  compactionStage: null,
  respondedAt: 0,
  estimatedTokens: null,
};

it.effect("the latest request's cache is gone once the provider's time for it passed", () =>
  Effect.gen(function* () {
    const cacheFor = Duration.minutes(5);
    yield* TestClock.adjust("4 minutes");
    expect(yield* promptCacheExpired(answeredAtStart, cacheFor)).toBe(false);
    yield* TestClock.adjust("1 minute");
    expect(yield* promptCacheExpired(answeredAtStart, cacheFor)).toBe(true);
    // A conversation without a request, or whose usage was kept without its time, has none to lose.
    expect(yield* promptCacheExpired(null, cacheFor)).toBe(false);
    expect(yield* promptCacheExpired({ ...answeredAtStart, respondedAt: null }, cacheFor)).toBe(
      false,
    );
  }),
);
