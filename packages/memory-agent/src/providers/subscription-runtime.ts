import { Duration, Effect, Function as EffectFunction, Schema, type Scope } from "effect";
import {
  subscriptionModel,
  shownSubscriptionFailure,
  type StreamingOAuthClient,
} from "../model/subscription.ts";
import type { OAuthProfileRejected } from "../oauth/accounts.ts";
import type { OAuthHarnessError } from "../oauth/validation-harness.ts";
import {
  ModelUnavailable,
  SubscriptionModelSelection,
  type AgentModelRuntime,
  type CacheRetention,
  type SubscriptionAccountProvider,
} from "./contracts.ts";

const contextWindows: Readonly<Record<SubscriptionAccountProvider, number>> = {
  openai: 258_400,
  anthropic: 200_000,
};

/**
 * How long each provider keeps a request's prefix after it was last sent, by the retention asked
 * for. Anthropic keeps what `cache_control` asks for. OpenAI caches on its own, documented as 5 to
 * 10 minutes without use, and this endpoint takes no retention field, so the short end is assumed.
 */
const promptCacheFor: Readonly<
  Record<SubscriptionAccountProvider, Readonly<Record<CacheRetention, Duration.Duration>>>
> = {
  openai: { none: Duration.zero, short: Duration.minutes(5), long: Duration.minutes(5) },
  anthropic: { none: Duration.zero, short: Duration.minutes(5), long: Duration.hours(1) },
};

export interface SubscriptionRuntimeDependencies {
  /** The client, or the run's account client, held until the run's scope closes. */
  readonly client:
    | StreamingOAuthClient
    | Effect.Effect<StreamingOAuthClient, OAuthHarnessError | OAuthProfileRejected, Scope.Scope>;
  /**
   * A stored account's client, held until the run's scope closes, for a selection that names its
   * account. Without it such a selection runs on `client`.
   */
  readonly accountClient?: (
    account: string,
  ) => Effect.Effect<StreamingOAuthClient, OAuthHarnessError | OAuthProfileRejected, Scope.Scope>;
  readonly catalogWindow?: (model: string) => number | null;
}

/**
 * Retain code, not a runtime bound to an account or run. The central owner supplies dependencies
 * anew at bind time; account selection still happens once per run's model through client.forRun.
 * This SDK boundary owns no auth, broker, active-run registry, or application resources.
 */
export function createSubscriptionRuntimeImplementation(provider: SubscriptionAccountProvider) {
  const fallbackWindow = contextWindows[provider];
  return Object.freeze({
    bind({
      client,
      accountClient,
      catalogWindow = () => null,
    }: SubscriptionRuntimeDependencies): AgentModelRuntime {
      const clientFor = (chosen: SubscriptionModelSelection) =>
        chosen.account !== undefined && accountClient !== undefined
          ? accountClient(chosen.account)
          : client;
      return {
        provider,
        model: (selection, run) =>
          Effect.gen(function* () {
            const chosen = yield* Effect.filterOrFail(
              Effect.succeed(selection),
              (candidate): candidate is SubscriptionModelSelection =>
                Schema.is(SubscriptionModelSelection)(candidate) && candidate.provider === provider,
              () => ModelUnavailable.make(selection),
            );
            // Pinned for the run, so the account never changes mid-run. A run without a usable
            // account is a defect, as the client factory's throw was.
            const source = clientFor(chosen);
            const pinned = yield* Effect.isEffect(source)
              ? Effect.orDie(source)
              : Effect.succeed(source);
            return {
              model: yield* subscriptionModel({
                client: pinned,
                selection: chosen,
                promptCache: { retention: run.cacheRetention, key: run.threadId },
              }),
              // Stored with each answer, as in the conversations already kept.
              source: { provider, api: "text", model: chosen.model },
              shownFailure: shownSubscriptionFailure,
              defersTools: provider === "anthropic",
              promptCacheFor: promptCacheFor[provider][run.cacheRetention],
            };
          }),
        contextWindow: (model) => catalogWindow(model) ?? fallbackWindow,
        contextWindowKnown: (model) => catalogWindow(model) !== null,
      };
    },
  });
}

type SubscriptionClient = SubscriptionRuntimeDependencies["client"];
type CatalogWindow = NonNullable<SubscriptionRuntimeDependencies["catalogWindow"]>;
export const createSubscriptionRuntime: {
  (client: SubscriptionClient): (provider: SubscriptionAccountProvider) => AgentModelRuntime;
  (
    client: SubscriptionClient,
    catalogWindow: CatalogWindow | undefined,
  ): (provider: SubscriptionAccountProvider) => AgentModelRuntime;
  (provider: SubscriptionAccountProvider, client: SubscriptionClient): AgentModelRuntime;
  (
    provider: SubscriptionAccountProvider,
    client: SubscriptionClient,
    catalogWindow: CatalogWindow | undefined,
  ): AgentModelRuntime;
} = EffectFunction.dual(
  (args) => Schema.is(Schema.Literals(["openai", "anthropic"]))(args[0]),
  createSubscriptionRuntimeBody,
);
function createSubscriptionRuntimeBody(
  provider: SubscriptionAccountProvider,
  client: SubscriptionClient,
  catalogWindow: (model: string) => number | null = () => null,
): AgentModelRuntime {
  return createSubscriptionRuntimeImplementation(provider).bind({ client, catalogWindow });
}
