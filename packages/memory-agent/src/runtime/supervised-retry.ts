import { Cause, Data, Effect, Function as EffectFunction, Schedule, Schema } from "effect";
import { tagOf } from "./failure-tag.ts";
import { logDefect, logFailure } from "./logged-failures.ts";
import { JsonTaggedUnion } from "../json-tagged-union.ts";

/**
 * How work the engine repeats on its own stands (decided 2026-10-18), such as one Goal's
 * orchestration or watching for new transcripts. An expected failure is retried with backoff; when
 * the retries run out, or a defect happens, the work stops and stays stopped until a person
 * restarts it. A success resets the count.
 */
export const SupervisedRetryHealth = JsonTaggedUnion({
  Healthy: {},
  /** The step failed `attempt` times in a row and waits before trying again. */
  Retrying: { attempt: Schema.Int, of: Schema.Int },
  /** The retries ran out on an expected failure, named by its tag. */
  Exhausted: { error: Schema.String },
  /** A defect stopped the work; it was never retried. */
  Defected: {},
});
export type SupervisedRetryHealth = typeof SupervisedRetryHealth.Type;

export const healthyRetry: SupervisedRetryHealth = SupervisedRetryHealth.cases.Healthy.make({});

const retryHealthEquivalence = Schema.toEquivalence(SupervisedRetryHealth);
export const sameRetryHealth: {
  (that: SupervisedRetryHealth): (self: SupervisedRetryHealth) => boolean;
  (self: SupervisedRetryHealth, that: SupervisedRetryHealth): boolean;
} = EffectFunction.dual(2, retryHealthEquivalence);

/** Whether the work stopped and waits for a person to restart it. */
export const retryStopped = SupervisedRetryHealth.match({
  Healthy: () => false,
  Retrying: () => false,
  Exhausted: () => true,
  Defected: () => true,
});

const maxRetries = 5;

/** Exponential backoff from 10 seconds, each wait capped at 5 minutes, at most five retries. */
const retrySchedule = Schedule.max([
  Schedule.min([Schedule.exponential("10 seconds"), Schedule.spaced("5 minutes")]),
  Schedule.recurs(maxRetries),
]);

/** What one supervised step came to. */
export type SupervisedStep<A> = Data.TaggedEnum<{
  Continued: { readonly value: A };
  Stopped: { readonly health: SupervisedRetryHealth };
}>;
interface SupervisedStepDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: SupervisedStep<this["A"]>;
}
export const SupervisedStep = Data.taggedEnum<SupervisedStepDefinition>();

export interface RetrySupervision {
  /** Logged with each failure, by its tag only. */
  readonly message: string;
  readonly annotations?: Readonly<Record<string, string>>;
  /** Where the owner of the work keeps its health; called on every change of it. */
  readonly setHealth: (health: SupervisedRetryHealth) => Effect.Effect<void>;
}

/**
 * Runs one step of repeated work under the retry policy. An expected failure is retried on
 * `retrySchedule`; once the retries run out the step answers `Stopped` with `Exhausted`. A
 * defect is never retried: it is logged and answers `Stopped` with `Defected`. Interruption passes
 * through, since stopping the work is not a failure of it.
 */
export const superviseRetry =
  ({ message, annotations = {}, setHealth }: RetrySupervision) =>
  <A, E extends { readonly _tag: string }, R>(
    step: Effect.Effect<A, E, R>,
  ): Effect.Effect<SupervisedStep<A>, never, R> =>
    step.pipe(
      Effect.retry(
        retrySchedule.pipe(
          Schedule.setInputType<E>(),
          Schedule.tap(({ input, attempt }) =>
            Effect.andThen(
              logFailure(message, { ...annotations, attempt: String(attempt) })(input),
              setHealth(SupervisedRetryHealth.cases.Retrying.make({ attempt, of: maxRetries })),
            ),
          ),
        ),
      ),
      Effect.tap(() => setHealth(healthyRetry)),
      Effect.map((value): SupervisedStep<A> => SupervisedStep.Continued({ value })),
      Effect.catch((error) => {
        const health: SupervisedRetryHealth = SupervisedRetryHealth.cases.Exhausted.make({
          error: tagOf(error),
        });
        return logFailure(
          message,
          annotations,
        )(error).pipe(
          Effect.andThen(setHealth(health)),
          Effect.as<SupervisedStep<A>>(SupervisedStep.Stopped({ health })),
        );
      }),
      Effect.catchDefect((defect) => {
        const health: SupervisedRetryHealth = SupervisedRetryHealth.cases.Defected.make({});
        return logDefect(
          message,
          annotations,
        )(Cause.die(defect)).pipe(
          Effect.andThen(setHealth(health)),
          Effect.as<SupervisedStep<A>>(SupervisedStep.Stopped({ health })),
        );
      }),
    );
