import { Duration, Effect, Schema, type Scope } from "effect";
import {
  subscriptionModel,
  shownSubscriptionFailure,
  type StreamingOAuthClient,
} from "../model/subscription.ts";
import type { OAuthAccountRejected } from "../oauth/accounts.ts";
import type { SubscriptionOAuthError } from "../oauth/subscription-oauth.ts";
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

/** A signed-in client, held until the run's scope closes. */
type RunClient = Effect.Effect<
  StreamingOAuthClient,
  SubscriptionOAuthError | OAuthAccountRejected,
  Scope.Scope
>;

export interface SubscriptionRuntimeOptions {
  readonly provider: SubscriptionAccountProvider;
  /** Taken once per run's model, so the account a run started on never changes mid-run. */
  readonly client: RunClient;
  /**
   * A stored account's client, for a selection that names its account. Without it such a selection
   * runs on `client`.
   */
  readonly accountClient?: (account: string) => RunClient;
  readonly modelListWindow?: (model: string) => number | null;
}

/** The models of one subscription provider. Making it neither selects an account nor holds one. */
export const createSubscriptionRuntime = ({
  provider,
  client,
  accountClient,
  modelListWindow = () => null,
}: SubscriptionRuntimeOptions): AgentModelRuntime => ({
  provider,
  model: (selection, run) =>
    Effect.gen(function* () {
      const chosen = yield* Effect.filterOrFail(
        Effect.succeed(selection),
        (candidate): candidate is SubscriptionModelSelection =>
          Schema.is(SubscriptionModelSelection)(candidate) && candidate.provider === provider,
        () => ModelUnavailable.make(selection),
      );
      // A run without a usable account is a defect, as the client factory's throw was.
      const pinned = yield* Effect.orDie(
        chosen.account !== undefined && accountClient !== undefined
          ? accountClient(chosen.account)
          : client,
      );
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
  contextWindow: (model) => modelListWindow(model) ?? contextWindows[provider],
  contextWindowKnown: (model) => modelListWindow(model) !== null,
});
