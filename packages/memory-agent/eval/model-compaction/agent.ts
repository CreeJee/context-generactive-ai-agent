/**
 * The model calls the benchmark makes: a short tool loop over a history the arm built, with the
 * provider's usage added up, and the keyword search both arms recall with.
 */
import { Array as Arr, Effect, Option, Ref, Schema } from "effect";
import { type AiError, Prompt, Tool, Toolkit } from "effect/ai";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { messageText } from "../../src/agent/compaction.ts";
import { fromPrompt, toPrompt } from "../../src/model/prompt.ts";
import type { AgentModelRuntime, ModelSelection } from "../../src/providers/contracts.ts";

/** What the provider reported for some calls, added up. */
export interface Usage {
  readonly calls: number;
  readonly input: number;
  readonly cacheRead: number;
  readonly output: number;
}

export const noUsage: Usage = { calls: 0, input: 0, cacheRead: 0, output: 0 };

export const addUsage = ({
  left,
  right,
}: {
  readonly left: Usage;
  readonly right: Usage;
}): Usage => ({
  calls: left.calls + right.calls,
  input: left.input + right.input,
  cacheRead: left.cacheRead + right.cacheRead,
  output: left.output + right.output,
});

/** Input priced as uncached tokens, with cache reads at a tenth: what providers charge, roughly. */
export const effectiveInput = (usage: Usage) =>
  Math.round(usage.input - usage.cacheRead + usage.cacheRead / 10);

/** A tool as the loop lists it to the provider, which needs no services to describe it. */
type ListedTool = Tool.Tool<
  string,
  {
    readonly parameters: typeof Schema.Unknown;
    readonly success: typeof Schema.Unknown;
    readonly failure: typeof Schema.Unknown;
    readonly failureMode: Tool.FailureMode;
  },
  never
>;

/** A tool the loop offers: what the provider is told, and what a call to it returns. */
export interface LoopTool {
  readonly tool: ListedTool;
  readonly run: (argumentsJson: string) => Effect.Effect<string>;
}

/** A tool whose arguments are `parameters`; arguments that do not decode get an error back. */
export const loopTool = <P extends Schema.Top & { readonly DecodingServices: never }>(options: {
  readonly name: string;
  readonly description: string;
  readonly parameters: P;
  readonly run: (params: P["Type"]) => Effect.Effect<string>;
}): LoopTool => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(options.parameters));
  const tool: Tool.Any = Tool.make(options.name, {
    description: options.description,
    parameters: options.parameters,
    success: Schema.String,
  });
  return {
    // SAFETY: with `disableToolCallResolution` no handler runs and no arguments are encoded.
    tool: tool as ListedTool,
    run: (argumentsJson) =>
      Option.match(decode(argumentsJson), {
        onNone: () =>
          Effect.succeed(`Error: the arguments did not match ${options.name}'s parameters.`),
        onSome: options.run,
      }),
  };
};

/** A model to call, at the effort chosen and at its cheapest. */
export interface BenchModel {
  readonly name: string;
  readonly runtime: AgentModelRuntime;
  readonly selection: ModelSelection;
  readonly cheapest: ModelSelection;
}

const usageOf = (usage: {
  readonly inputTokens: {
    readonly total?: number | undefined;
    readonly cacheRead?: number | undefined;
  };
  readonly outputTokens: { readonly total?: number | undefined };
}): Usage => ({
  calls: 1,
  input: usage.inputTokens.total ?? 0,
  cacheRead: usage.inputTokens.cacheRead ?? 0,
  output: usage.outputTokens.total ?? 0,
});

/** How a model call fails: the model could not be made, or it did not answer. */
type LoopError = Effect.Error<ReturnType<AgentModelRuntime["model"]>> | AiError.AiError;

export interface LoopResult {
  readonly text: string;
  readonly usage: Usage;
  readonly toolCalls: number;
}

/**
 * Asks the model about `history` under `system` and runs the tools it calls, `maxSteps` model
 * calls at most. Calls under one `threadId` share the provider's prompt cache.
 */
export const toolLoop = Effect.fn("modelCompaction.toolLoop")(function* (options: {
  readonly model: BenchModel;
  readonly selection?: ModelSelection;
  readonly threadId: string;
  readonly system: string;
  readonly history: ReadonlyArray<StoredMessage>;
  readonly tools: ReadonlyArray<LoopTool>;
  readonly maxSteps: number;
}) {
  const selection = options.selection ?? options.model.selection;
  const toolkit = Toolkit.make(...options.tools.map(({ tool }) => tool));
  const usage = yield* Ref.make(noUsage);
  const calls = yield* Ref.make(0);
  const step = (
    history: ReadonlyArray<StoredMessage>,
    left: number,
  ): Effect.Effect<string, LoopError> =>
    Effect.gen(function* () {
      const response = yield* Effect.scoped(
        Effect.flatMap(
          options.model.runtime.model(selection, {
            threadId: options.threadId,
            runId: options.threadId,
            cacheRetention: "short",
          }),
          ({ model }) =>
            model.generateText({
              prompt: toPrompt(history, [options.system]),
              toolkit,
              disableToolCallResolution: true,
              toolCallValidation: "deferred",
            }),
        ),
      );
      yield* Ref.update(usage, (sum) => addUsage({ left: sum, right: usageOf(response.usage) }));
      const answer = Arr.findFirst(
        fromPrompt(Prompt.fromResponseParts(response.content)).history,
        (message) => message.role === "assistant",
      );
      const toolCalls = Option.match(answer, {
        onNone: () => [],
        onSome: (message) => (message.role === "assistant" ? (message.toolCalls ?? []) : []),
      });
      if (toolCalls.length === 0 || left <= 1) return response.text;
      yield* Ref.update(calls, (count) => count + toolCalls.length);
      const results = yield* Effect.forEach(toolCalls, (call) =>
        Effect.map(
          Option.match(
            Arr.findFirst(options.tools, (entry) => entry.tool.name === call.function.name),
            {
              onNone: () => Effect.succeed(`Error: there is no tool ${call.function.name}.`),
              onSome: (entry) => entry.run(call.function.arguments),
            },
          ),
          (content): StoredMessage => ({ role: "tool", toolCallId: call.id, content }),
        ),
      );
      return yield* step([...history, ...Option.toArray(answer), ...results], left - 1);
    });
  const text = yield* step(options.history, options.maxSteps);
  return {
    text,
    usage: yield* Ref.get(usage),
    toolCalls: yield* Ref.get(calls),
  } satisfies LoopResult;
});

/** A message both arms can find again, with the id each arm reads it back by. */
export interface Findable {
  readonly id: string;
  readonly text: string;
}

const terms = (query: string) =>
  Arr.dedupe(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}_./:-]+/u)
      .filter((term) => term.length >= 2),
  );

/**
 * The `limit` messages that hold the most of the query's terms, each as a snippet around its
 * first hit: a plain stand-in for the app's search, the same for both arms.
 */
export const keywordSearch = ({
  findable,
  query,
  limit = 5,
}: {
  readonly findable: ReadonlyArray<Findable>;
  readonly query: string;
  readonly limit?: number;
}): string => {
  const wanted = terms(query);
  const ranked = findable
    .map((entry) => {
      const lower = entry.text.toLowerCase();
      return { entry, lower, score: Arr.countBy(wanted, (term) => lower.includes(term)) };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);
  if (ranked.length === 0) return "No matches.";
  return ranked
    .map(({ entry, lower }) => {
      const hit = Math.max(
        0,
        Math.min(...wanted.map((term) => lower.indexOf(term)).filter((at) => at >= 0)),
      );
      const from = Math.max(0, hit - 150);
      return `[${entry.id}] …${entry.text.slice(from, from + 400)}…`;
    })
    .join("\n\n");
};

/** Every message of `history` with text, under the id `idOf` gives it. */
export const findableOf = ({
  history,
  idOf,
}: {
  readonly history: ReadonlyArray<StoredMessage>;
  readonly idOf: (index: number) => string;
}): ReadonlyArray<Findable> =>
  history.flatMap((message, index) => {
    const calls = message.role === "assistant" ? (message.toolCalls ?? []) : [];
    const text = [
      messageText(message),
      ...calls.map((call) => `${call.function.name} ${call.function.arguments}`),
    ].join("\n");
    return text.trim().length > 0 ? [{ id: idOf(index), text }] : [];
  });
