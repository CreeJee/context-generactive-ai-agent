import { Duration, Effect, FiberHandle } from "effect";

/**
 * How long a model stays loaded after its last use. Loaded, the embedder and the reranker take
 * about 2 GB between them, whether or not anyone searches; loading one again takes about 2 s
 * (docs/decisions.md, 2026-12-25).
 */
export const modelIdleTime = Duration.minutes(5);

/**
 * Runs `release` once nothing has called the returned effect for {@link modelIdleTime}. Call it
 * when a use ends; each call starts the wait again.
 */
export const releaseWhenIdle = <R>(release: Effect.Effect<void, never, R>) =>
  Effect.map(FiberHandle.make(), (timer) =>
    FiberHandle.run(timer, Effect.delay(release, modelIdleTime)).pipe(Effect.asVoid),
  );
