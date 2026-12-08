import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { picturesIn } from "./previews.ts";
import { keptImages } from "./tool-images.ts";
import { attachmentUrl } from "./urls.ts";

const shot = "a".repeat(64);
const other = "b".repeat(64);

it("a tool result names each upload it shows once, and no other image", () => {
  expect(
    picturesIn([
      { type: "text", content: "the screen" },
      { type: "image", source: { type: "url", value: attachmentUrl(shot), mimeType: "image/png" } },
      { type: "image", source: { type: "url", value: attachmentUrl(shot), mimeType: "image/png" } },
      { type: "image", source: { type: "url", value: "https://example.com/a.png" } },
      { type: "image", source: { type: "data", value: "iVBO", mimeType: "image/png" } },
      { type: "image", source: { type: "url", value: attachmentUrl(other) } },
    ]),
  ).toEqual([shot, other]);
  expect(picturesIn("plain text")).toEqual([]);
});

it.effect("a result without an image is passed on without touching the store", () =>
  Effect.gen(function* () {
    const kept = keptImages({ save: () => Effect.die("saved a result without an image") });
    const parts = [{ type: "text", content: "only text" }] as const;
    expect(yield* kept(parts)).toBe(parts);
    expect(yield* kept("plain text")).toBe("plain text");
  }),
);
