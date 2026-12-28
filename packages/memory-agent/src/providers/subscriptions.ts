import { Effect, Layer } from "effect";
import { GlobalConfig } from "../config/global-config.ts";
import { SubscriptionAccountClients } from "../oauth/account-bound.ts";
import { providerProtocols } from "../oauth/protocol.ts";
import { createSubscriptionProvider } from "./subscription-provider.ts";
import { ProviderRegistry, providerRegistryFrom } from "./registry.ts";
import { createSubscriptionRuntime } from "./subscription-runtime.ts";

const make = Effect.gen(function* () {
  const config = yield* GlobalConfig;
  const { openai: openaiClient, anthropic: anthropicClient } = yield* SubscriptionAccountClients;
  const openai = yield* createSubscriptionProvider({
    protocol: providerProtocols.openai,
    config,
    client: openaiClient.client,
    catalogKey: openaiClient.catalogKey,
  });
  const anthropic = yield* createSubscriptionProvider({
    protocol: providerProtocols.anthropic,
    config,
    client: anthropicClient.client,
    catalogKey: anthropicClient.catalogKey,
  });
  return providerRegistryFrom({
    configurations: [openai, anthropic],
    // A run pins the selected account, or the stored account its selection names.
    runtimes: [
      createSubscriptionRuntime({
        provider: "openai",
        client: openaiClient.forRun,
        accountClient: openaiClient.forAccount,
        catalogWindow: openai.contextWindow,
      }),
      createSubscriptionRuntime({
        provider: "anthropic",
        client: anthropicClient.forRun,
        accountClient: anthropicClient.forAccount,
        catalogWindow: anthropic.contextWindow,
      }),
    ],
  });
});

/** Sign-in, model catalogs and runtimes of both subscription providers, over the stored accounts. */
export const SubscriptionProviderRegistry = Layer.effect(ProviderRegistry, make).pipe(
  Layer.provide(SubscriptionAccountClients.layer),
);
