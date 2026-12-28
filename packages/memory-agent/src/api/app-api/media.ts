import { Schema } from "effect";
import {
  CrossProviderMediaRunApproval,
  ImageApprovalReason,
} from "../../providers/image-generation-contracts.ts";
import { appRefusalFields, refusalWith } from "../refusal.ts";

const appRefusal = refusalWith(appRefusalFields);

/** An image asked for in a conversation; the conversation's model decides whose consent it needs. */
export const GenerateImage = Schema.Struct({
  prompt: Schema.NonEmptyString,
  /** The user agreed to a paid generation. */
  approved: Schema.Boolean,
  runId: Schema.optionalKey(Schema.String),
  crossProviderApproval: Schema.optionalKey(CrossProviderMediaRunApproval),
});
export type GenerateImage = typeof GenerateImage.Type;

/**
 * The generated image: the stored file's absolute path, which a client on the app's machine shows
 * it from (an editor's reply embeds the file), and the model that made it.
 */
export const GeneratedImage = Schema.Struct({
  file: Schema.String,
  executorMediaModel: Schema.String,
});
export type GeneratedImage = typeof GeneratedImage.Type;

/** The user must approve first; a run on another provider carries the approval to give back. */
export const ApprovalRequired = refusalWith({
  reason: Schema.optionalKey(ImageApprovalReason),
  approval: Schema.optionalKey(CrossProviderMediaRunApproval),
})(409, ["image_approval_required"]);

/** The image cannot be made as things are set up; `reason` says why. */
export const RouteUnavailable = appRefusal(422, ["image_route_unavailable"]);

/** The image provider failed the run. */
export const ExecutionFailed = appRefusal(502, ["image_execution_failed"]);

/** Every refusal of the group, for `appRefusalStatus`. */
export const mediaRefusals = [ApprovalRequired, RouteUnavailable, ExecutionFailed];
