import { Cache, Effect } from "effect";
import type { CompatibleEndpointSettings, ProviderModel } from "memory-agent";

/** What `/api/models` answered for an endpoint; the selected one when `account` is undefined. */
interface AnsweredModels {
  readonly account: string | undefined;
  readonly models: ReadonlyArray<ProviderModel>;
}

/**
 * Asks an endpoint, after its registered models were answered, whether it publishes something else
 * about them, and runs `announce` when it does. The same answer is checked once in 30 seconds:
 * clients read again after each announcement, and an endpoint whose lists alternate would
 * otherwise keep them reading.
 */
export const compatibleEndpointModelRefresh = Effect.fnUntraced(function* (
  settings: {
    readonly refreshPublished: CompatibleEndpointSettings["Service"]["refreshPublished"];
  },
  announce: Effect.Effect<void>,
) {
  const checked = yield* Cache.make({
    capacity: 64,
    timeToLive: "30 seconds",
    lookup: ({ account }: AnsweredModels) =>
      Effect.flatMap(settings.refreshPublished(account), (changed) =>
        Effect.when(announce, Effect.succeed(changed)),
      ),
  });
  return (answered: AnsweredModels) => Effect.asVoid(Cache.get(checked, answered));
});
