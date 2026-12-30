import { Schema } from "effect";
import {
  CrossProviderImageRunApproval,
  ImageApprovalReason,
} from "../../providers/image-generation-contracts.ts";
import { engineRefusalFields, refusalWith } from "../refusal.ts";

const engineRefusal = refusalWith(engineRefusalFields);

/** An image asked for in a conversation; the conversation's model decides whose consent it needs. */
export const GenerateImage = Schema.Struct({
  prompt: Schema.NonEmptyString,
  /** The user agreed to a paid generation. */
  approved: Schema.Boolean,
  runId: Schema.optionalKey(Schema.String),
  crossProviderApproval: Schema.optionalKey(CrossProviderImageRunApproval),
  /**
   * Refused when given, so no paid image is made against a cap: what an image costs is not known
   * before it is made. 0.11.4 took the field and refused every such request too.
   */
  maximumEstimatedCostUsd: Schema.optionalKey(Schema.Never),
});
export type GenerateImage = typeof GenerateImage.Type;

/**
 * The generated image: the stored file's absolute path, which a client on the engine's machine shows
 * it from (an editor's reply embeds the file), and the model that made it.
 */
export const GeneratedImage = Schema.Struct({
  file: Schema.String,
  imageModel: Schema.String,
});
export type GeneratedImage = typeof GeneratedImage.Type;

/** The user must approve first; a run on another provider carries the approval to give back. */
export const ApprovalRequired = refusalWith({
  reason: Schema.optionalKey(ImageApprovalReason),
  approval: Schema.optionalKey(CrossProviderImageRunApproval),
})(409, ["image_approval_required"]);

/** The image cannot be made as things are set up; `reason` says why. */
export const RouteUnavailable = engineRefusal(422, ["image_route_unavailable"]);

/** The image provider failed the run. */
export const ExecutionFailed = engineRefusal(502, ["image_execution_failed"]);
