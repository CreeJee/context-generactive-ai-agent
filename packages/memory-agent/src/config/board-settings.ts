import * as Num from "effect/Number";
import { Context, Effect, Layer, Option, PubSub, Schema } from "effect";
import { availableCores } from "../runtime/host-system.ts";
import { GoalTaskConcurrency } from "./contracts.ts";
import { GlobalConfig } from "./global-config.ts";

/** Half the cores, at least 1 and at most 4. */
export const defaultGoalTaskConcurrency = (cores: number) =>
  Num.clamp(Math.floor(cores / 2), { minimum: 1, maximum: 4 });

export class BoardSettingsRefused extends Schema.TaggedError<
  BoardSettingsRefused,
  { readonly brand: unique symbol }
>()("BoardSettingsRefused", { reason: Schema.Literals(["concurrency_out_of_range"]) }) {}

/** The user's choice when there is one, and the value Goal tasks actually run with. */
export interface GoalTaskConcurrencySetting {
  readonly configured: Option.Option<number>;
  readonly effective: number;
}

const make = (cores: number) =>
  Effect.gen(function* () {
    const config = yield* GlobalConfig;
    const fallback = defaultGoalTaskConcurrency(cores);
    const changed = yield* PubSub.unbounded<GoalTaskConcurrencySetting>();
    const current = Effect.map(config.read, (settings): GoalTaskConcurrencySetting => ({
      configured: Option.fromUndefinedOr(settings.goalTaskConcurrency),
      effective: settings.goalTaskConcurrency ?? fallback,
    }));
    /** Reads the saved value back and tells subscribers what Goal tasks now run with. */
    const announce = Effect.tap(current, (setting) => PubSub.publish(changed, setting));
    return {
      concurrency: current,
      /** Each saved change from here on, as Goal tasks now run with it; scoped to the subscriber. */
      changes: PubSub.subscribe(changed),
      /** Saves a user value after checking its range; the Goal task queue gate applies it at once. */
      setConcurrency: Effect.fn("BoardSettings.setConcurrency")(function* (value: number) {
        const checked = yield* Schema.decodeEffect(GoalTaskConcurrency)(value).pipe(
          Effect.mapError(() => BoardSettingsRefused.make({ reason: "concurrency_out_of_range" })),
        );
        yield* config.update({ goalTaskConcurrency: checked });
        return yield* announce;
      }),
      /** Drops the user value so the machine default applies again. */
      resetConcurrency: config
        .update({ goalTaskConcurrency: undefined })
        .pipe(Effect.andThen(announce)),
    };
  });

/** Board execution settings kept in the global config. */
export class BoardSettings extends Context.Service<
  BoardSettings,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/config/board-settings/BoardSettings") {
  static readonly layer = (cores?: number) =>
    Layer.effect(
      BoardSettings,
      Effect.flatMap(cores === undefined ? availableCores : Effect.succeed(cores), make),
    );
}
