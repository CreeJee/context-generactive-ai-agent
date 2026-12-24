import {
  Array as Arr,
  Context,
  Effect,
  HashSet,
  Iterable,
  type JsonSchema,
  MutableHashMap,
  Option,
  Order,
  Predicate,
  Ref,
  Result,
  Schema,
} from "effect";
import type { StoredMessage } from "../chat-store/schema.ts";
import { toolParameters } from "../model/tool-schema.ts";
import type { StoredContent } from "../model/prompt.ts";
import { optionalProperty } from "../optional-property.ts";
import { runTool, type RunTool } from "./run-tool.ts";

/**
 * Lazy tools, first kept as TanStack's `LazyToolManager` kept them (docs/effect-ai-migration.md
 * step 3). A request lists a lazy tool by name only, in the discovery tool's description, until the
 * model asks for it or calls it by name; from then on, in this run or a later one of the
 * conversation, it is offered in full.
 *
 * A provider that defers tools gets every lazy one in full from the start and holds it back until a
 * discovery answer names it, so opening one leaves what the provider cached as it was.
 */

/** The discovery tool's name, which stored conversations call it by. */
export const discoveryToolName = "__lazy__tool__discovery__";

/** The discovery call is how the model asks for a lazy tool; it is not part of the work. */
export const isDiscoveryCall = (name: string) => name === discoveryToolName;

/** Whether the provider holds a tool back until a discovery answer names it. */
export const DeferredTool = Context.Reference<boolean>("memory-agent/tools/DeferredTool", {
  defaultValue: () => false,
});

const DiscoveryInput = Schema.Struct({ toolNames: Schema.Array(Schema.String) });

/** The parameters as TanStack sent them, written in JSON Schema rather than built from one. */
const discoveryParameters = {
  type: "object",
  properties: {
    toolNames: {
      type: "array",
      items: { type: "string" },
      description:
        "List of tool names to discover. Each name must match one of the available tools.",
    },
  },
  required: ["toolNames"],
};

/** The part of a discovery call's stored result that says what it discovered. */
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  ),
);

/** The tools a discovery call's stored answer found. */
export const discoveredTools = (content: StoredContent): ReadonlyArray<string> =>
  Option.match(decodeAnswer(Predicate.isString(content) ? content : JSON.stringify(content)), {
    onNone: () => [],
    onSome: ({ tools }) => tools.map(({ name }) => name),
  });

/** The lazy tools a conversation discovered or called by name, in the order it did. */
const discoveredIn = (history: ReadonlyArray<StoredMessage>, lazy: HashSet.HashSet<string>) => {
  const calls = HashSet.fromIterable(
    Iterable.flatMap(history, (message) =>
      message.role === "assistant"
        ? (message.toolCalls ?? [])
            .filter((call) => call.function.name === discoveryToolName)
            .map((call) => call.id)
        : [],
    ),
  );
  return Arr.dedupe(
    history.flatMap((message) =>
      message.role === "assistant"
        ? (message.toolCalls ?? [])
            .filter((call) => HashSet.has(lazy, call.function.name))
            .map((call) => call.function.name)
        : message.role === "tool" && HashSet.has(calls, message.toolCallId)
          ? discoveredTools(message.content).filter((name) => HashSet.has(lazy, name))
          : [],
    ),
  );
};

/** A lazy tool a discovery call found, as its answer describes it. */
interface Found {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema.JsonSchema;
}

/** What a step offers the model. */
export interface OfferedTools {
  /** The tools the request lists before the conversation. */
  readonly tools: ReadonlyArray<RunTool>;
  /** The lazy tools sent beside them to a provider that defers tools; absent for the others. */
  readonly deferredTools?: ReadonlyArray<RunTool>;
}

/**
 * The run's tools with TanStack's lazy discovery, seeded with what `history` discovered.
 * `defersTools` is the model's (`RunModel.defersTools`).
 */
export const lazyToolsFor = Effect.fnUntraced(function* (
  tools: ReadonlyArray<RunTool>,
  history: ReadonlyArray<StoredMessage>,
  defersTools?: boolean,
) {
  const lazy = tools.filter((tool) => tool.lazy);
  const eager = tools.filter((tool) => !tool.lazy);
  const lazyByName = MutableHashMap.fromIterable(
    Iterable.map(lazy, (tool) => [tool.tool.name, tool] as const),
  );
  const discovered = yield* Ref.make(
    discoveredIn(history, HashSet.fromIterable(MutableHashMap.keys(lazyByName))),
  );
  const undiscovered = (seen: HashSet.HashSet<string>) =>
    lazy.filter((tool) => !HashSet.has(seen, tool.tool.name)).map((tool) => tool.tool.name);

  const discovery = runTool({
    name: discoveryToolName,
    // Sorted, so MCP servers that answer in another order leave the request's prefix as it was.
    description: `You have access to additional tools that can be discovered. Available tools: [${Arr.sort(MutableHashMap.keys(lazyByName), Order.String).join(", ")}]. Call this tool with a list of tool names to discover their full descriptions and argument schemas before using them.`,
    parameters: DiscoveryInput,
    jsonSchema: discoveryParameters,
    handler: ({ toolNames }) =>
      Ref.modify(discovered, (before) => {
        // Each name asked for is found, or fails with the tools still undiscovered at that point.
        const [, answers] = Arr.mapAccum(
          toolNames,
          HashSet.fromIterable(before),
          (seen, name): readonly [HashSet.HashSet<string>, Result.Result<Found, string>] =>
            Option.match(MutableHashMap.get(lazyByName, name), {
              onNone: () => [
                seen,
                Result.fail(
                  `Unknown tool: '${name}'. Available tools: [${undiscovered(seen).join(", ")}]`,
                ),
              ],
              onSome: (tool) => [
                HashSet.add(seen, name),
                Result.succeed({
                  name,
                  description: tool.tool.description ?? "",
                  inputSchema: toolParameters(tool.tool),
                }),
              ],
            }),
        );
        const found = Arr.getSuccesses(answers);
        const errors = Arr.getFailures(answers);
        const names = Arr.dedupe([...before, ...found.map((tool) => tool.name)]);
        const answer = {
          tools: found,
          ...optionalProperty("errors", errors.length > 0 ? errors : undefined),
        };
        return [answer, names] as const;
      }),
  });

  return {
    /**
     * The tools a step offers: eager ones, discovered ones, and discovery while some remain. With
     * `defersTools` every step offers the same: eager ones and discovery, and the lazy ones deferred.
     */
    offered: Effect.map(Ref.get(discovered), (names): OfferedTools =>
      defersTools === true && lazy.length > 0
        ? { tools: [...eager, discovery], deferredTools: lazy }
        : {
            tools: [
              ...eager,
              ...names.flatMap((name) => Option.toArray(MutableHashMap.get(lazyByName, name))),
              ...(lazy.length > names.length ? [discovery] : []),
            ],
          },
    ),

    /**
     * The tool a call by `name` runs, or none. A lazy tool called by its name opens as if
     * discovery had found it: the run already allows it, and its approval and the hooks' admission
     * checks still see the call, so refusing it would only cost the model two more steps. From the next
     * step its schema is offered, which a call with wrong arguments needs; a deferred tool's comes
     * with the refusal of its arguments instead. Discovery stays callable after everything is found.
     */
    find: (name: string): Effect.Effect<Option.Option<RunTool>> =>
      Option.match(
        Arr.findFirst(eager, (candidate) => candidate.tool.name === name).pipe(
          Option.orElse(() =>
            Option.liftPredicate(discovery, () => name === discoveryToolName && lazy.length > 0),
          ),
        ),
        {
          onSome: Effect.succeedSome,
          onNone: () =>
            Option.match(MutableHashMap.get(lazyByName, name), {
              onNone: () => Effect.succeedNone,
              onSome: (tool) =>
                Effect.as(
                  Ref.update(discovered, (names) => Arr.dedupe([...names, name])),
                  Option.some(tool),
                ),
            }),
        },
      ),
  };
});
