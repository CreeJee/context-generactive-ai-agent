import { Context, Effect, Layer } from "effect";
import type {
  CrossProviderImageConsentMode,
  CrossProviderImageConsentSettings,
} from "./contracts.ts";
import { GlobalSettings } from "./global.ts";

/** The saved consent for a Claude conversation's image prompts going to OpenAI. */
const claudeConsentKey = "anthropic->openai:media.image.generate";
const noConsents: CrossProviderImageConsentSettings = { version: 1, pairs: {} };

const make = Effect.gen(function* () {
  const config = yield* GlobalSettings;
  const read = Effect.map(config.read, (settings) => ({
    imageGenerationEnabled: settings.imageGenerationEnabled ?? false,
    crossProviderImageConsent: settings.crossProviderImageConsent ?? noConsents,
  }));
  return {
    read,
    /** Whether a Claude conversation may send image prompts to OpenAI; never until the user says so. */
    claudeConsent: Effect.map(
      read,
      ({ crossProviderImageConsent }): CrossProviderImageConsentMode =>
        crossProviderImageConsent.pairs[claudeConsentKey] ?? "disabled",
    ),
    setEnabled: (enabled: boolean) => config.update({ imageGenerationEnabled: enabled }),
    setClaudeConsent: (mode: CrossProviderImageConsentMode) =>
      Effect.flatMap(read, ({ crossProviderImageConsent }) =>
        config.update({
          crossProviderImageConsent: {
            ...crossProviderImageConsent,
            pairs: { ...crossProviderImageConsent.pairs, [claudeConsentKey]: mode },
          },
        }),
      ),
  };
});

/** Image generation settings kept in the global config; off until the user turns it on. */
export class ImageGenerationSettings extends Context.Service<
  ImageGenerationSettings,
  Effect.Success<typeof make>
>()("memory-agent/settings/image-generation-settings/ImageGenerationSettings") {
  static readonly layer = Layer.effect(ImageGenerationSettings, make);
}
