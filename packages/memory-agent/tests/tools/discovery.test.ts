import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { assert, describe, expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { toolParameters } from "../../src/model/tool-schema.ts";
import { discoveryToolName, lazyToolsFor } from "../../src/tools/discovery.ts";
import { runTool, type RunTool } from "../../src/tools/run-tool.ts";
import { matchGolden, runToolRequestBodies } from "../support/requests.ts";

/**
 * Lazy tools are offered and discovered as TanStack's lazy tool manager did
 * (docs/effect-ai-migration.md step 3), and a call by a lazy tool's name opens it without discovery.
 */

const PathInput = Schema.Struct({ path: Schema.String });
const definitions = [
  { name: "read_file", description: "Read a file.", parameters: PathInput, lazy: false },
  { name: "delete_file", description: "Delete a file.", parameters: PathInput, lazy: true },
  { name: "list_outside", description: "List outside.", parameters: PathInput, lazy: true },
];
const tools: ReadonlyArray<RunTool> = definitions.map((definition) =>
  runTool({ ...definition, handler: () => Effect.void }),
);

const discover = (lazyTools: Effect.Success<ReturnType<typeof lazyToolsFor>>, names: string[]) =>
  Effect.gen(function* () {
    const found = yield* lazyTools.find(discoveryToolName);
    assert(Option.isSome(found));
    const run = yield* found.value.prepare({ toolNames: names });
    return yield* run({ toolCallId: "call-1" });
  });

const offeredNames = (lazyTools: Effect.Success<ReturnType<typeof lazyToolsFor>>) =>
  Effect.map(lazyTools.offered, ({ tools: offered }) => offered.map((tool) => tool.tool.name));

const foundName = (lazyTools: Effect.Success<ReturnType<typeof lazyToolsFor>>, name: string) =>
  Effect.map(
    lazyTools.find(name),
    Option.map((tool) => tool.tool.name),
  );

describe("lazy tools", () => {
  it.effect("offer what TanStack offered before anything is discovered", () =>
    Effect.flatMap(runToolRequestBodies(tools), matchGolden("./__golden__/discovery.json")),
  );

  it.effect("answer a discovery call and offer what it found from then on", () =>
    Effect.gen(function* () {
      const lazyTools = yield* lazyToolsFor(tools, []);
      expect(yield* discover(lazyTools, ["delete_file", "nope"])).toEqual({
        tools: [
          {
            name: "delete_file",
            description: "Delete a file.",
            inputSchema: toolParameters(tools[1].tool),
          },
        ],
        errors: ["Unknown tool: 'nope'. Available tools: [list_outside]"],
      });
      expect(yield* offeredNames(lazyTools)).toEqual([
        "read_file",
        "delete_file",
        discoveryToolName,
      ]);
      yield* discover(lazyTools, ["list_outside"]);
      expect(yield* offeredNames(lazyTools)).toEqual(["read_file", "delete_file", "list_outside"]);
      expect(yield* foundName(lazyTools, discoveryToolName)).toEqual(
        Option.some(discoveryToolName),
      );
    }),
  );

  it.effect("run a lazy tool called by its name and offer it from then on", () =>
    Effect.gen(function* () {
      const lazyTools = yield* lazyToolsFor(tools, []);
      expect(yield* foundName(lazyTools, "delete_file")).toEqual(Option.some("delete_file"));
      expect(yield* offeredNames(lazyTools)).toEqual([
        "read_file",
        "delete_file",
        discoveryToolName,
      ]);
      expect(yield* foundName(lazyTools, "nope")).toEqual(Option.none());
      expect(yield* offeredNames(lazyTools)).toEqual([
        "read_file",
        "delete_file",
        discoveryToolName,
      ]);
    }),
  );

  it.effect("stay deferred to a provider that defers tools, whatever the run opened", () =>
    Effect.gen(function* () {
      const lazyTools = yield* lazyToolsFor(tools, [], true);
      const before = yield* lazyTools.offered;
      expect(before.tools.map((tool) => tool.tool.name)).toEqual(["read_file", discoveryToolName]);
      expect(before.deferredTools?.map((tool) => tool.tool.name)).toEqual([
        "delete_file",
        "list_outside",
      ]);
      yield* discover(lazyTools, ["delete_file"]);
      expect(yield* foundName(lazyTools, "list_outside")).toEqual(Option.some("list_outside"));
      expect(yield* lazyTools.offered).toEqual(before);
    }),
  );

  it.effect("keep what the conversation discovered or called before", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<StoredMessage> = [
        { role: "user", content: "clean up" },
        {
          role: "assistant",
          toolCalls: [
            {
              id: "call-0",
              type: "function",
              function: { name: discoveryToolName, arguments: '{"toolNames":["list_outside"]}' },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call-0",
          content: '{"tools":[{"name":"list_outside","description":""}]}',
        },
        {
          role: "assistant",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "delete_file", arguments: '{"path":"notes.txt"}' },
            },
          ],
        },
        { role: "tool", toolCallId: "call-1", content: "deleted" },
      ];
      const lazyTools = yield* lazyToolsFor(tools, history);
      expect(yield* offeredNames(lazyTools)).toEqual(["read_file", "list_outside", "delete_file"]);
    }),
  );
});
