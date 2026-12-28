import { Config, Context, Effect, Layer, Match, Option, type Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Attachments } from "../attachments/attachments.ts";
import type { Attachment } from "../attachments/contracts.ts";
import type { GlobalConfigFailed } from "../config/global-config.ts";
import { ImageGenerationSettings } from "../config/image-generation-settings.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  CrossProviderMediaRunApproval,
  ImageApprovalReason,
} from "./image-generation-contracts.ts";

/** Every image is made by this OpenAI model through the Images API. */
const imageModel = "gpt-image-2";
/** Names the way an image is made, in the user's approval and in the stored conversation. */
const imageRouteId = `media:openai:direct_adapter:${imageModel}`;

const OpenAIImageResponse = Schema.Struct({
  data: Schema.NonEmptyArray(Schema.Struct({ b64_json: Schema.String })),
});

export interface ImageGenerationRequest {
  /** The model of the conversation the image is asked for in. */
  readonly conversationModel: Pick<ModelSelection, "provider" | "model">;
  readonly prompt: string;
  /** The user agreed to a paid generation. */
  readonly approved: boolean;
  readonly runId?: string;
  readonly crossProviderApproval?: CrossProviderMediaRunApproval;
}

/** A generated image, stored as an attachment, and what made it. */
export interface GeneratedImageAsset {
  readonly attachment: Attachment;
  readonly provider: "openai";
  readonly model: string;
  readonly routeId: string;
}

/** The user must approve first; `approval` is what a run on another provider is approved with. */
export class ImageApprovalRequired extends Schema.TaggedError<
  ImageApprovalRequired,
  { readonly brand: unique symbol }
>()("ImageApprovalRequired", {
  reason: ImageApprovalReason,
  approval: Schema.optionalKey(CrossProviderMediaRunApproval),
}) {}

/** The image cannot be made or kept as things are set up; nothing was asked of OpenAI yet unless storing failed. */
export class ImageRouteUnavailable extends Schema.TaggedError<
  ImageRouteUnavailable,
  { readonly brand: unique symbol }
>()("ImageRouteUnavailable", {
  reason: Schema.Literals([
    "prompt_empty",
    "settings_unavailable",
    /** The user has image generation turned off. */
    "context_denied",
    /** The app has no OpenAI API key. */
    "no_direct_route",
    /** The user does not let Claude conversations send image prompts to OpenAI. */
    "consent_disabled",
    /** The conversation runs on a compatible endpoint, which has no consent setting. */
    "endpoint_unsupported",
    "attachment_persistence_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** OpenAI refused the paid request, could not be reached, or answered without a usable image. */
export class ImageExecutionFailed extends Schema.TaggedError<
  ImageExecutionFailed,
  { readonly brand: unique symbol }
>()("ImageExecutionFailed", { cause: Schema.Defect() }) {}

const sameApproval = Schema.toEquivalence(CrossProviderMediaRunApproval);

const make = Effect.gen(function* () {
  const settings = yield* ImageGenerationSettings;
  const attachments = yield* Attachments;
  const crypto = yield* SecureRandom.SecureRandom;
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);

  const unreadable = (cause: Config.ConfigError | GlobalConfigFailed) =>
    ImageRouteUnavailable.make({ reason: "settings_unavailable", cause });

  const apiKey = Config.option(Config.Redacted("OPENAI_API_KEY")).pipe(
    Effect.mapError(unreadable),
    Effect.flatMap(
      Effect.fromOption(() => ImageRouteUnavailable.make({ reason: "no_direct_route" })),
    ),
  );

  /** What a Claude conversation's user must still approve, as their setting and approval say. */
  const missingClaudeApproval = Effect.fnUntraced(function* (request: ImageGenerationRequest) {
    const mode = yield* Effect.mapError(settings.claudeConsent, unreadable);
    if (mode === "disabled")
      return yield* ImageRouteUnavailable.make({ reason: "consent_disabled" });
    if (mode === "always") return Option.none<CrossProviderMediaRunApproval>();
    const { provider, model } = request.conversationModel;
    const approval: CrossProviderMediaRunApproval = {
      runId: request.runId ?? (yield* crypto.uuidV4()),
      initiatorChatRouteId: `chat:${provider}:${model}`,
      executorMediaRouteId: imageRouteId,
      capability: "media.image.generate",
    };
    const given = request.crossProviderApproval;
    return given !== undefined && sameApproval(given, approval)
      ? Option.none()
      : Option.some(approval);
  });

  /** The approval the user must still give before the conversation's prompt goes to OpenAI. */
  const missingApproval = (request: ImageGenerationRequest) =>
    Match.value(request.conversationModel.provider).pipe(
      Match.when("openai", () => Effect.succeedNone),
      Match.when("anthropic", () => missingClaudeApproval(request)),
      Match.when("openai-compatible", () =>
        Effect.fail(ImageRouteUnavailable.make({ reason: "endpoint_unsupported" })),
      ),
      Match.exhaustive,
    );

  /** The paid request. Interrupting it aborts the call to OpenAI. */
  const requestImage = (key: Redacted.Redacted, prompt: string) =>
    HttpClientRequest.post("https://api.openai.com/v1/images/generations").pipe(
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({ model: imageModel, prompt, output_format: "png" }),
      client.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenAIImageResponse)),
      Effect.flatMap(({ data: [image] }) => Effect.fromResult(Base64.decode(image.b64_json))),
      Effect.tapError(logFailure("Image generation failed")),
      Effect.mapError((cause) => ImageExecutionFailed.make({ cause })),
    );

  return {
    /**
     * Makes and stores a paid image. Every refusal comes before the paid request. What an API key
     * would not change is said before a missing key, and an approval is asked for only once the
     * image could be made with it.
     */
    generate: Effect.fn("ImageGeneration.generate")(function* (request: ImageGenerationRequest) {
      if (!request.approved) return yield* ImageApprovalRequired.make({ reason: "paid_execution" });
      const prompt = request.prompt.trim();
      if (prompt.length === 0) return yield* ImageRouteUnavailable.make({ reason: "prompt_empty" });
      const { imageGenerationEnabled } = yield* Effect.mapError(settings.read, unreadable);
      if (!imageGenerationEnabled)
        return yield* ImageRouteUnavailable.make({ reason: "context_denied" });
      const missing = yield* missingApproval(request);
      const key = yield* apiKey;
      if (Option.isSome(missing))
        return yield* ImageApprovalRequired.make({
          reason: "cross_provider",
          approval: missing.value,
        });
      const attachment = yield* attachments.save(yield* requestImage(key, prompt)).pipe(
        Effect.tapError(logFailure("Generated image not stored")),
        Effect.mapError((failure) =>
          Match.value(failure).pipe(
            // OpenAI answered with something other than an image the app keeps.
            Match.tag("AttachmentRejected", (cause) => ImageExecutionFailed.make({ cause })),
            Match.orElse((cause) =>
              ImageRouteUnavailable.make({ reason: "attachment_persistence_failed", cause }),
            ),
          ),
        ),
      );
      const asset: GeneratedImageAsset = {
        attachment,
        provider: "openai",
        model: imageModel,
        routeId: imageRouteId,
      };
      return asset;
    }),
  };
});

/** Makes a paid image from a user's prompt as written, under what the user allowed. */
export class ImageGeneration extends Context.Service<
  ImageGeneration,
  Effect.Success<typeof make>
>()("memory-agent/providers/image-generation/ImageGeneration") {
  static readonly layer = Layer.effect(ImageGeneration, make).pipe(
    Layer.provide(FetchHttpClient.layer),
  );
}
