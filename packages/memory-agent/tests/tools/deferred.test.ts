import { it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { assert, describe, expect } from "vite-plus/test";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { toolParameters } from "../../src/model/tool-schema.ts";
import { readDeferredToolsName, deferredToolsFor } from "../../src/tools/deferred.ts";
import { runTool, type RunTool } from "../../src/tools/run-tool.ts";
import { matchGolden, runToolRequestBodies } from "../support/requests.ts";

/**
 * Deferred tools are offered and known as TanStack's deferred tool manager did, and a call by a deferred
 * tool's name opens it without read_deferred_tools.
 */

const PathInput = Schema.Struct({ path: Schema.String });
const definitions = [
  { name: "read_file", description: "Read a file.", parameters: PathInput, deferred: false },
  { name: "delete_file", description: "Delete a file.", parameters: PathInput, deferred: true },
  { name: "list_outside", description: "List outside.", parameters: PathInput, deferred: true },
];
const tools: ReadonlyArray<RunTool> = definitions.map((definition) =>
  runTool({ ...definition, handler: () => Effect.void }),
);

const readDeferred = (
  deferredTools: Effect.Success<ReturnType<typeof deferredToolsFor>>,
  names: string[],
) =>
  Effect.gen(function* () {
    const found = yield* deferredTools.find(readDeferredToolsName);
    assert(Option.isSome(found));
    const run = yield* found.value.prepare({ toolNames: names });
    return yield* run({ toolCallId: "call-1" });
  });

const offeredNames = (deferredTools: Effect.Success<ReturnType<typeof deferredToolsFor>>) =>
  Effect.map(deferredTools.offered, ({ tools: offered }) => offered.map((tool) => tool.tool.name));

const foundName = (
  deferredTools: Effect.Success<ReturnType<typeof deferredToolsFor>>,
  name: string,
) =>
  Effect.map(
    deferredTools.find(name),
    Option.map((tool) => tool.tool.name),
  );

describe("deferred tools", () => {
  it.effect("offer what TanStack offered before anything is known", () =>
    Effect.flatMap(runToolRequestBodies(tools), matchGolden("./__golden__/deferred.json")),
  );

  it.effect("answer a read_deferred_tools call and offer what it found from then on", () =>
    Effect.gen(function* () {
      const deferredTools = yield* deferredToolsFor(tools, []);
      expect(yield* readDeferred(deferredTools, ["delete_file", "nope"])).toEqual({
        tools: [
          {
            name: "delete_file",
            description: "Delete a file.",
            inputSchema: toolParameters(tools[1].tool),
          },
        ],
        errors: ["Unknown tool: 'nope'. Available tools: [list_outside]"],
      });
      expect(yield* offeredNames(deferredTools)).toEqual([
        "read_file",
        "delete_file",
        readDeferredToolsName,
      ]);
      yield* readDeferred(deferredTools, ["list_outside"]);
      expect(yield* offeredNames(deferredTools)).toEqual([
        "read_file",
        "delete_file",
        "list_outside",
      ]);
      expect(yield* foundName(deferredTools, readDeferredToolsName)).toEqual(
        Option.some(readDeferredToolsName),
      );
    }),
  );

  it.effect("run a deferred tool called by its name and offer it from then on", () =>
    Effect.gen(function* () {
      const deferredTools = yield* deferredToolsFor(tools, []);
      expect(yield* foundName(deferredTools, "delete_file")).toEqual(Option.some("delete_file"));
      expect(yield* offeredNames(deferredTools)).toEqual([
        "read_file",
        "delete_file",
        readDeferredToolsName,
      ]);
      expect(yield* foundName(deferredTools, "nope")).toEqual(Option.none());
      expect(yield* offeredNames(deferredTools)).toEqual([
        "read_file",
        "delete_file",
        readDeferredToolsName,
      ]);
    }),
  );

  it.effect("stay deferred to a provider that defers tools, whatever the run opened", () =>
    Effect.gen(function* () {
      const deferredTools = yield* deferredToolsFor(tools, [], true);
      const before = yield* deferredTools.offered;
      expect(before.tools.map((tool) => tool.tool.name)).toEqual([
        "read_file",
        readDeferredToolsName,
      ]);
      expect(before.deferredTools?.map((tool) => tool.tool.name)).toEqual([
        "delete_file",
        "list_outside",
      ]);
      yield* readDeferred(deferredTools, ["delete_file"]);
      expect(yield* foundName(deferredTools, "list_outside")).toEqual(Option.some("list_outside"));
      expect(yield* deferredTools.offered).toEqual(before);
    }),
  );

  it.effect("keep what the conversation known or called before", () =>
    Effect.gen(function* () {
      const history: ReadonlyArray<StoredMessage> = [
        { role: "user", content: "clean up" },
        {
          role: "assistant",
          toolCalls: [
            {
              id: "call-0",
              type: "function",
              function: {
                name: readDeferredToolsName,
                arguments: '{"toolNames":["list_outside"]}',
              },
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
      const deferredTools = yield* deferredToolsFor(tools, history);
      expect(yield* offeredNames(deferredTools)).toEqual([
        "read_file",
        "list_outside",
        "delete_file",
      ]);
    }),
  );
});
