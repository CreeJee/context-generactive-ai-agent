import { Schema } from "effect";
import { ProviderId } from "./contracts.ts";

/**
 * What image generation asks the user before it runs, as clients and the server see it. This module
 * imports no server code, so the browser bundle can use it.
 */

/** The user's approval of sending one image prompt to another provider. */
export const CrossProviderMediaRunApproval = Schema.Struct({
  runId: Schema.String,
  initiatorChatRouteId: Schema.TemplateLiteral(["chat:", ProviderId, ":", Schema.String]),
  executorMediaRouteId: Schema.String,
  capability: Schema.Literal("media.image.generate"),
});
export type CrossProviderMediaRunApproval = typeof CrossProviderMediaRunApproval.Type;

/** What the user must approve first: a paid run, or a run on another provider. */
export const ImageApprovalReason = Schema.Literals(["paid_execution", "cross_provider"]);
export type ImageApprovalReason = typeof ImageApprovalReason.Type;
