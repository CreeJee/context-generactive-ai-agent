import { Schema } from "effect";
import { AttachmentMimeType } from "../attachments/contracts.ts";
import { JsonValue } from "../json.ts";
import { ModelSelection } from "../providers/contracts.ts";

/**
 * What an editor asks one model call to write (`POST /api/generation`). This module imports no
 * server code, so the browser bundle can use it.
 */

/** The largest image a request carries, before base64. */
export const maxGenerationImageBytes = 5 * 1024 * 1024;
/** How many images a request carries at most. */
export const maxGenerationImages = 4;

/** An image the model sees with the prompt, as base64 bytes. */
export const GenerationImage = Schema.Struct({
  mimeType: AttachmentMimeType,
  data: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(Math.ceil(maxGenerationImageBytes / 3) * 4),
  ),
});
export type GenerationImage = typeof GenerationImage.Type;

export const GenerationRequest = Schema.Struct({
  /** What to write and what to write it from. */
  prompt: Schema.NonEmptyString,
  /** The JSON Schema the answer must match. */
  schema: Schema.Record(Schema.String, JsonValue),
  /** The model that answers; without one, the app's selected model. */
  model: Schema.optionalKey(ModelSelection),
  /** Left out when the model does not read images; the prompt is sent without them. */
  images: Schema.optionalKey(
    Schema.Array(GenerationImage).check(Schema.isMaxLength(maxGenerationImages)),
  ),
});
export type GenerationRequest = typeof GenerationRequest.Type;
