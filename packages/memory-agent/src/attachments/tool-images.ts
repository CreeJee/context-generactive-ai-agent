import { Effect, Match, Schema } from "effect";
import { ContentParts } from "../chat-store/schema.ts";
import { failureAnnotations } from "../runtime/logged-failures.ts";
import type { AttachmentsApi } from "./attachments.ts";
import { attachmentUrl } from "./urls.ts";

type Part = (typeof ContentParts.Type)[number];

const isContentParts = Schema.is(ContentParts);

/** The kind of failure a note names, never its text, which can carry a path. */
const failureReason = (error: { readonly _tag: string }) =>
  Match.value(error).pipe(
    Match.tag("AttachmentRejected", ({ reason }) => reason),
    Match.orElse(({ _tag }) => _tag),
  );

/**
 * A part of tool content with its image data stored as an upload: it then shows the image by its
 * URL, as an image the user attached does. An image that cannot be stored becomes a note saying so.
 */
const storedPart = (attachments: Pick<AttachmentsApi, "save">, part: Part) =>
  part.type === "image" && part.source.type === "data"
    ? attachments.save(Buffer.from(part.source.value, "base64")).pipe(
        Effect.map((stored): Part => ({
          type: "image",
          source: { type: "url", value: attachmentUrl(stored.id), mimeType: stored.mimeType },
        })),
        Effect.catch((error) =>
          Effect.as(Effect.logWarning("tool_image_not_kept", failureAnnotations(error)), {
            type: "text",
            content: `[The tool returned an image (${part.source.mimeType}) that cannot be shown: ${failureReason(error)}.]`,
          } satisfies Part),
        ),
      )
    : Effect.succeed(part);

/**
 * A tool's result with the images it returned stored as uploads (docs/decisions.md, 2026-12-08).
 * The conversation then keeps their URLs, not their data, and each request shows them to the model
 * as images (`modelImagesHook`). A result without an image is passed on as it is.
 */
export const keptImages =
  (attachments: Pick<AttachmentsApi, "save">) =>
  <A>(result: A): Effect.Effect<A | ReadonlyArray<Part>> =>
    isContentParts(result) && result.some((part) => part.type === "image")
      ? Effect.forEach(result, (part) => storedPart(attachments, part), { concurrency: 1 })
      : Effect.succeed(result);
