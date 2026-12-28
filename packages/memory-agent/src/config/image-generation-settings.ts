import { Context, Effect, Layer } from "effect";
import type {
  CrossProviderMediaConsentMode,
  CrossProviderMediaConsentSettings,
} from "./contracts.ts";
import { GlobalConfig } from "./global-config.ts";

/** The saved consent for a Claude conversation's image prompts going to OpenAI. */
const claudeConsentKey = "anthropic->openai:media.image.generate";
const noConsents: CrossProviderMediaConsentSettings = { version: 1, pairs: {} };

const make = Effect.gen(function* () {
  const config = yield* GlobalConfig;
  const read = Effect.map(config.read, (settings) => ({
    imageGenerationEnabled: settings.imageGenerationEnabled ?? false,
    crossProviderMediaConsent: settings.crossProviderMediaConsent ?? noConsents,
  }));
  return {
    read,
    /** Whether a Claude conversation may send image prompts to OpenAI; never until the user says so. */
    claudeConsent: Effect.map(
      read,
      ({ crossProviderMediaConsent }): CrossProviderMediaConsentMode =>
        crossProviderMediaConsent.pairs[claudeConsentKey] ?? "disabled",
    ),
    setEnabled: (enabled: boolean) => config.update({ imageGenerationEnabled: enabled }),
    setClaudeConsent: (mode: CrossProviderMediaConsentMode) =>
      Effect.flatMap(read, ({ crossProviderMediaConsent }) =>
        config.update({
          crossProviderMediaConsent: {
            ...crossProviderMediaConsent,
            pairs: { ...crossProviderMediaConsent.pairs, [claudeConsentKey]: mode },
          },
        }),
      ),
  };
});

/** Image generation settings kept in the global config; off until the user turns it on. */
export class ImageGenerationSettings extends Context.Service<
  ImageGenerationSettings,
  Effect.Success<typeof make>
>()("memory-agent/config/image-generation-settings/ImageGenerationSettings") {
  static readonly layer = Layer.effect(ImageGenerationSettings, make);
}
