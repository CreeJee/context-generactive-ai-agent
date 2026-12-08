import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { contentOf } from "./client.ts";

describe("MCP result content", () => {
  it.effect("joins text blocks into one text, a blank line apart", () =>
    Effect.gen(function* () {
      expect(
        yield* contentOf([
          { type: "text", text: '<frame id="1:2" />' },
          { type: "text", text: "" },
          { type: "text", text: "Use the ids above." },
        ]),
      ).toBe('<frame id="1:2" />\n\nUse the ids above.');
      expect(yield* contentOf([])).toBe("");
    }),
  );

  it.effect("keeps content with an image as its parts", () =>
    Effect.gen(function* () {
      expect(
        yield* contentOf([
          { type: "text", text: "Screenshot" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ]),
      ).toEqual([
        { type: "text", content: "Screenshot" },
        { type: "image", source: { type: "data", value: "AAAA", mimeType: "image/png" } },
      ]);
    }),
  );

  it.effect("shows an embedded image resource as the image it is", () =>
    Effect.gen(function* () {
      expect(
        yield* contentOf([
          {
            type: "resource",
            resource: { uri: "file:///shot.png", mimeType: "image/png", blob: "AAAA" },
          },
          {
            type: "resource",
            resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "a" },
          },
        ]),
      ).toEqual([
        { type: "image", source: { type: "data", value: "AAAA", mimeType: "image/png" } },
        { type: "text", content: '{"uri":"file:///a.txt","mimeType":"text/plain","text":"a"}' },
      ]);
    }),
  );
});
