import { Effect, Layer } from "effect";
import { GlobalSettings } from "../settings/global.ts";
import { SubscriptionAccountClients } from "../oauth/account-bound.ts";
import { providerProtocols } from "../oauth/protocol.ts";
import { createSubscriptionProvider } from "./subscription-provider.ts";
import { ProviderRegistry, providerRegistryFrom } from "./registry.ts";
import { createSubscriptionRuntime } from "./subscription-runtime.ts";

const make = Effect.gen(function* () {
  const config = yield* GlobalSettings;
  const { openai: openaiClient, anthropic: anthropicClient } = yield* SubscriptionAccountClients;
  const openai = yield* createSubscriptionProvider({
    protocol: providerProtocols.openai,
    config,
    client: openaiClient.client,
    modelListKey: openaiClient.modelListKey,
  });
  const anthropic = yield* createSubscriptionProvider({
    protocol: providerProtocols.anthropic,
    config,
    client: anthropicClient.client,
    modelListKey: anthropicClient.modelListKey,
  });
  return providerRegistryFrom({
    configurations: [openai, anthropic],
    // A run pins the selected account, or the stored account its selection names.
    runtimes: [
      createSubscriptionRuntime({
        provider: "openai",
        client: openaiClient.forRun,
        accountClient: openaiClient.forAccount,
        modelListWindow: openai.contextWindow,
      }),
      createSubscriptionRuntime({
        provider: "anthropic",
        client: anthropicClient.forRun,
        accountClient: anthropicClient.forAccount,
        modelListWindow: anthropic.contextWindow,
      }),
    ],
  });
});

/** Sign-in, model lists and runtimes of both subscription providers, over the stored accounts. */
export const SubscriptionProviderRegistry = Layer.effect(ProviderRegistry, make).pipe(
  Layer.provide(SubscriptionAccountClients.layer),
);
