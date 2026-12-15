import {
  Array as Arr,
  Effect,
  HashSet,
  Iterable,
  type JsonSchema,
  MutableHashMap,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
} from "effect";
import type { StoredMessage } from "../chat-store/schema.ts";
import { toolParameters } from "../model/tool-schema.ts";
import { optionalProperty } from "../optional-property.ts";
import { runTool, type RunTool } from "./run-tool.ts";

/**
 * Lazy tools, first kept as TanStack's `LazyToolManager` kept them (docs/effect-ai-migration.md
 * step 3). A request lists a lazy tool by name only, in the discovery tool's description, until the
 * model asks for it or calls it by name; from then on, in this run or a later one of the
 * conversation, it is offered in full.
 */

/** The discovery tool's name, which stored conversations call it by. */
export const discoveryToolName = "__lazy__tool__discovery__";

/** The discovery call is how the model asks for a lazy tool; it is not part of the work. */
export const isDiscoveryCall = (name: string) => name === discoveryToolName;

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
          ? Option.match(
              decodeAnswer(
                Predicate.isString(message.content)
                  ? message.content
                  : JSON.stringify(message.content),
              ),
              {
                onNone: () => [],
                onSome: ({ tools }) =>
                  tools.filter((tool) => HashSet.has(lazy, tool.name)).map((tool) => tool.name),
              },
            )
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

/** The run's tools with TanStack's lazy discovery, seeded with what `history` discovered. */
export const lazyToolsFor = Effect.fnUntraced(function* (
  tools: ReadonlyArray<RunTool>,
  history: ReadonlyArray<StoredMessage>,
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
    description: `You have access to additional tools that can be discovered. Available tools: [${Arr.fromIterable(MutableHashMap.keys(lazyByName)).join(", ")}]. Call this tool with a list of tool names to discover their full descriptions and argument schemas before using them.`,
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
    /** The tools a step offers: eager ones, discovered ones, and discovery while some remain. */
    offered: Effect.map(Ref.get(discovered), (names): ReadonlyArray<RunTool> => [
      ...eager,
      ...names.flatMap((name) => Option.toArray(MutableHashMap.get(lazyByName, name))),
      ...(lazy.length > names.length ? [discovery] : []),
    ]),

    /**
     * The tool a call by `name` runs, or none. A lazy tool called by its name opens as if
     * discovery had found it: the run already allows it, and its approval and the hooks' admission
     * checks still see the call, so refusing it would only cost the model two more steps. From the next
     * step its schema is offered, which a call with wrong arguments needs. Discovery stays
     * callable after everything is found.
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
