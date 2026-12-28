import { Effect, Struct } from "effect";
import type { ImageApprovalRequired, ImageRouteUnavailable } from "memory-agent";

/** What an image generation's failures answer, for a conversation's image route. */
export const imageGenerationRefusals = {
  ImageApprovalRequired: (failure: ImageApprovalRequired) =>
    Effect.fail({
      error: "image_approval_required",
      ...Struct.pick(failure, ["reason", "approval"]),
    } as const),
  ImageRouteUnavailable: ({ reason }: ImageRouteUnavailable) =>
    Effect.fail({ error: "image_route_unavailable", reason } as const),
  ImageExecutionFailed: () => Effect.fail({ error: "image_execution_failed" } as const),
};
