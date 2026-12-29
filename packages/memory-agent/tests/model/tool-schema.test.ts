import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { describe } from "vite-plus/test";
import { WriteOutsideFileInput } from "../../src/tools/definitions.ts";
import { runTool } from "../../src/tools/run-tool.ts";
import { matchGolden, toolRequestBodies } from "../support/requests.ts";

/**
 * A tool written with an Effect Schema reaches every provider with the draft 2020-12 parameters
 * Effect writes for it, as the golden requests keep them: bounds folded out of `allOf`, closed
 * objects, unions, records, optional fields and non-empty arrays.
 */

interface ToolCase {
  readonly name: string;
  readonly description: string;
  readonly parameters: Schema.Top & { readonly DecodingServices: never };
}

const cases: ReadonlyArray<ToolCase> = [
  { name: "write_outside_file", description: "Write a file.", parameters: WriteOutsideFileInput },
  {
    name: "save_note",
    description: "Save a note.",
    parameters: Schema.Struct({
      title: Schema.NonEmptyString.annotate({ description: "What it is about." }),
      body: Schema.String.pipe(
        Schema.check(Schema.isMinLength(1)),
        Schema.check(Schema.isMaxLength(8000)),
      ).annotate({ description: "At most 8000 characters." }),
      kind: Schema.optionalKey(
        Schema.Literals(["draft", "final"]).annotate({ description: "draft by default." }),
      ),
    }),
  },
  {
    name: "list_files",
    description: "List files.",
    parameters: Schema.Struct({
      directory: Schema.optionalKey(Schema.String.annotate({ description: "Where." })),
      offset: Schema.optionalKey(Schema.Int),
      order: Schema.Literals(["name", "time"]),
    }),
  },
  { name: "list_tasks", description: "List tasks.", parameters: Tool.EmptyParams },
  // Draft 2020-12 `prefixItems`, not draft-07's array `items`, which Anthropic refuses.
  {
    name: "tag_files",
    description: "Tag files.",
    parameters: Schema.Struct({ tags: Schema.NonEmptyArray(Schema.String) }),
  },
];

const modelTools = cases.map(
  (definition) => runTool({ ...definition, handler: () => Effect.void }).tool,
);

describe("tool parameters", () => {
  it.effect("are what each provider gets", () =>
    Effect.flatMap(toolRequestBodies(modelTools), matchGolden("./__golden__/tool-schema.json")),
  );
});
