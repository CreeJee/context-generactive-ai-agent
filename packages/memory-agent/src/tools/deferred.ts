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
 * Deferred tools. A request lists a deferred tool by name only, in read_deferred_tools' description, until
 * the model asks for it or calls it by name; from then on, in this run or a later one of the
 * conversation, it is offered in full.
 *
 * A provider that defers tools gets every deferred one in full from the start and holds it back until a
 * read_deferred_tools answer names it, so opening one leaves what the provider cached as it was.
 */

/** The name of the tool that reads deferred ones, which stored conversations call it by. */
export const readDeferredToolsName = "read_deferred_tools";

/** The read_deferred_tools call is how the model asks for a deferred tool; it is not part of the work. */
export const isReadDeferredToolsCall = (name: string) => name === readDeferredToolsName;

/** Whether the provider holds a tool back until a read_deferred_tools answer names it. */
export const DeferredTool = Context.Reference<boolean>("memory-agent/tools/DeferredTool", {
  defaultValue: () => false,
});

const ReadDeferredToolsInput = Schema.Struct({
  toolNames: Schema.Array(Schema.String).annotate({
    description: "List of tool names to read. Each name must match one of the available tools.",
  }),
});

/** The part of a read_deferred_tools call's stored result that says what it found. */
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  ),
);

/** The tools a read_deferred_tools call's stored answer found. */
export const foundDeferredTools = (content: StoredContent): ReadonlyArray<string> =>
  Option.match(decodeAnswer(Predicate.isString(content) ? content : JSON.stringify(content)), {
    onNone: () => [],
    onSome: ({ tools }) => tools.map(({ name }) => name),
  });

/** The deferred tools a conversation read or called by name, in the order it did. */
const foundDeferredToolsIn = (
  history: ReadonlyArray<StoredMessage>,
  deferred: HashSet.HashSet<string>,
) => {
  const calls = HashSet.fromIterable(
    Iterable.flatMap(history, (message) =>
      message.role === "assistant"
        ? (message.toolCalls ?? [])
            .filter((call) => call.function.name === readDeferredToolsName)
            .map((call) => call.id)
        : [],
    ),
  );
  return Arr.dedupe(
    history.flatMap((message) =>
      message.role === "assistant"
        ? (message.toolCalls ?? [])
            .filter((call) => HashSet.has(deferred, call.function.name))
            .map((call) => call.function.name)
        : message.role === "tool" && HashSet.has(calls, message.toolCallId)
          ? foundDeferredTools(message.content).filter((name) => HashSet.has(deferred, name))
          : [],
    ),
  );
};

/** A deferred tool a read_deferred_tools call found, as its answer describes it. */
interface Found {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema.JsonSchema;
}

/** What a step offers the model. */
export interface OfferedTools {
  /** The tools the request lists before the conversation. */
  readonly tools: ReadonlyArray<RunTool>;
  /** The deferred tools sent beside them to a provider that defers tools; absent for the others. */
  readonly deferredTools?: ReadonlyArray<RunTool>;
}

/**
 * The run's tools with the tool that reads its deferred ones, seeded with what `history` read.
 * `defersTools` is the model's (`RunModel.defersTools`).
 */
export const deferredToolsFor = Effect.fnUntraced(function* (
  tools: ReadonlyArray<RunTool>,
  history: ReadonlyArray<StoredMessage>,
  defersTools?: boolean,
) {
  const deferred = tools.filter((tool) => tool.deferred);
  const eager = tools.filter((tool) => !tool.deferred);
  const deferredByName = MutableHashMap.fromIterable(
    Iterable.map(deferred, (tool) => [tool.tool.name, tool] as const),
  );
  const known = yield* Ref.make(
    foundDeferredToolsIn(history, HashSet.fromIterable(MutableHashMap.keys(deferredByName))),
  );
  const stillDeferred = (seen: HashSet.HashSet<string>) =>
    deferred.filter((tool) => !HashSet.has(seen, tool.tool.name)).map((tool) => tool.tool.name);

  const readDeferredTools = runTool({
    name: readDeferredToolsName,
    // Sorted, so MCP servers that answer in another order leave the request's prefix as it was.
    description: `You have access to additional tools, listed here by name only. Available tools: [${Arr.sort(MutableHashMap.keys(deferredByName), Order.String).join(", ")}]. Call this tool with a list of tool names to read their full descriptions and argument schemas before using them.`,
    parameters: ReadDeferredToolsInput,
    handler: ({ toolNames }) =>
      Ref.modify(known, (before) => {
        // Each name asked for is found, or fails with the tools still deferred at that point.
        const [, answers] = Arr.mapAccum(
          toolNames,
          HashSet.fromIterable(before),
          (seen, name): readonly [HashSet.HashSet<string>, Result.Result<Found, string>] =>
            Option.match(MutableHashMap.get(deferredByName, name), {
              onNone: () => [
                seen,
                Result.fail(
                  `Unknown tool: '${name}'. Available tools: [${stillDeferred(seen).join(", ")}]`,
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
     * The tools a step offers: eager ones, deferred ones read so far, and read_deferred_tools while some remain. With
     * `defersTools` every step offers the same: eager ones and read_deferred_tools, and the deferred ones deferred.
     */
    offered: Effect.map(Ref.get(known), (names): OfferedTools =>
      defersTools === true && deferred.length > 0
        ? { tools: [...eager, readDeferredTools], deferredTools: deferred }
        : {
            tools: [
              ...eager,
              ...names.flatMap((name) => Option.toArray(MutableHashMap.get(deferredByName, name))),
              ...(deferred.length > names.length ? [readDeferredTools] : []),
            ],
          },
    ),

    /**
     * The tool a call by `name` runs, or none. A deferred tool called by its name opens as if
     * read_deferred_tools had found it: the run already allows it, and its approval and the hooks' admission
     * checks still see the call, so refusing it would only cost the model two more steps. From the next
     * step its schema is offered, which a call with wrong arguments needs; a deferred tool's comes
     * with the refusal of its arguments instead. read_deferred_tools stays callable after everything is found.
     */
    find: (name: string): Effect.Effect<Option.Option<RunTool>> =>
      Option.match(
        Arr.findFirst(eager, (candidate) => candidate.tool.name === name).pipe(
          Option.orElse(() =>
            Option.liftPredicate(
              readDeferredTools,
              () => name === readDeferredToolsName && deferred.length > 0,
            ),
          ),
        ),
        {
          onSome: Effect.succeedSome,
          onNone: () =>
            Option.match(MutableHashMap.get(deferredByName, name), {
              onNone: () => Effect.succeedNone,
              onSome: (tool) =>
                Effect.as(
                  Ref.update(known, (names) => Arr.dedupe([...names, name])),
                  Option.some(tool),
                ),
            }),
        },
      ),
  };
});
