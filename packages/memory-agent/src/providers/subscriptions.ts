import { Effect, Layer } from "effect";
import { GlobalConfig } from "../config/global-config.ts";
import { SubscriptionAccountClients } from "../oauth/account-bound.ts";
import { providerProtocols } from "../oauth/protocol.ts";
import { createSubscriptionOAuthClient, OAuthKeychain } from "../oauth/subscription-oauth.ts";
import { createSubscriptionProvider } from "./subscription-provider.ts";
import { ProviderRegistry, providerRegistryFrom } from "./registry.ts";
import type { SubscriptionAccountProvider } from "./contracts.ts";
import {
  createSubscriptionRuntime,
  createSubscriptionRuntimeImplementation,
  type SubscriptionRuntimeDependencies,
} from "./subscription-runtime.ts";

const make = Effect.gen(function* () {
  const config = yield* GlobalConfig;
  const vault = yield* OAuthKeychain;
  const openaiClient = yield* createSubscriptionOAuthClient({
    protocol: providerProtocols.openai,
    store: vault.store,
  });
  const anthropicClient = yield* createSubscriptionOAuthClient({
    protocol: providerProtocols.anthropic,
    store: vault.store,
  });
  const openai = yield* createSubscriptionProvider({
    protocol: providerProtocols.openai,
    config,
    client: { ...openaiClient, startLogin: openaiClient.startLogin() },
  });
  const anthropic = yield* createSubscriptionProvider({
    protocol: providerProtocols.anthropic,
    config,
    client: { ...anthropicClient, startLogin: anthropicClient.startLogin() },
  });

  return providerRegistryFrom({
    configurations: [openai, anthropic],
    runtimes: [
      createSubscriptionRuntime("openai", openaiClient, openai.contextWindow),
      createSubscriptionRuntime("anthropic", anthropicClient, anthropic.contextWindow),
    ],
    subscriptionDependencies: (provider) =>
      Effect.succeed(
        provider === "openai"
          ? { client: openaiClient, catalogWindow: openai.contextWindow }
          : { client: anthropicClient, catalogWindow: anthropic.contextWindow },
      ),
  });
});

/** Product subscription auth, catalogs, and native model runtimes for both providers. */
export const SubscriptionProviderRegistry = Layer.effect(ProviderRegistry, make);

/** App runtime: dynamically select only for NEW calls and pin the selected client per run. */
const makeForAccounts = Effect.gen(function* () {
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
  // A run pins the selected account, or the stored account its selection names.
  const dependencies = {
    openai: {
      client: openaiClient.forRun,
      accountClient: openaiClient.forAccount,
      catalogWindow: openai.contextWindow,
    },
    anthropic: {
      client: anthropicClient.forRun,
      accountClient: anthropicClient.forAccount,
      catalogWindow: anthropic.contextWindow,
    },
  } satisfies Record<SubscriptionAccountProvider, SubscriptionRuntimeDependencies>;
  return providerRegistryFrom({
    configurations: [openai, anthropic],
    runtimes: [
      createSubscriptionRuntimeImplementation("openai").bind(dependencies.openai),
      createSubscriptionRuntimeImplementation("anthropic").bind(dependencies.anthropic),
    ],
    subscriptionDependencies: (provider) => Effect.succeed(dependencies[provider]),
  });
});

export const AccountSubscriptionProviderRegistry = Layer.effect(
  ProviderRegistry,
  makeForAccounts,
).pipe(Layer.provide(SubscriptionAccountClients.layer));
