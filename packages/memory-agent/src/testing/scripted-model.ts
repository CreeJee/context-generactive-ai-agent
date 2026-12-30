import {
  Array as Arr,
  Cause,
  Effect,
  HashMap,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
  String as Str,
  Struct,
} from "effect";
import { AiError, LanguageModel, type Response } from "effect/ai";
import type { StoredMessage } from "../chat-store/schema.ts";
import { fromPrompt, optionsKey } from "../model/prompt.ts";
import { collectResponse } from "../model/response.ts";
import { shownReason } from "../model/shown-failure.ts";
import type { ModelRun, ShownFailure } from "../providers/contracts.ts";
import { readDeferredToolsName } from "../tools/deferred.ts";
import { isTruthy } from "../truthy.ts";

/**
 * Provider-free Effect AI model for tests: the agent loop, tools and persistence still run; only
 * the model's responses are scripted.
 */

export interface ScriptedToolCall {
  readonly id: string;
  readonly name: string;
  /** Sent exactly as a provider would stream tool arguments; text that does not parse stays text. */
  readonly arguments: string;
}

export interface ScriptedResponse {
  readonly text?: string;
  readonly toolCalls?: ReadonlyArray<ScriptedToolCall>;
  /** Wait before emitting this response. Useful for cancellation and concurrency tests. */
  readonly delayMs?: number;
  /** Wait for a test-controlled release; interrupting the step ends the wait. */
  readonly waitFor?: Effect.Effect<void, Cause.UnknownError>;
  /** Stream `text`, then fail the model call with this description. */
  readonly failAfterText?: string;
  /** Stream `text`, then fail the model call for this reason, as a provider would. */
  readonly failWith?: AiError.AiErrorReason;
  /** Provider usage for usage and context-meter tests. */
  readonly usage?: typeof Response.Usage.Encoded;
}

/** The run a scripted model answers. */
export type ScriptedRun = Pick<ModelRun, "threadId" | "runId">;

/** One step the model was asked for, with its prompt as stored messages. */
export interface ScriptedInvocation {
  readonly index: number;
  readonly run: ScriptedRun;
  readonly system: ReadonlyArray<string>;
  readonly history: ReadonlyArray<StoredMessage>;
  readonly toolNames: ReadonlyArray<string>;
}

export type ScriptedResponder = (
  invocation: ScriptedInvocation,
) => ScriptedResponse | Effect.Effect<ScriptedResponse, Cause.UnknownError>;

type Part = Response.StreamPartEncoded;

const model = "scripted-1";
const textId = "text-0";

/** The run a model answers when the test names none. */
const defaultRun: ScriptedRun = { threadId: "scripted-thread", runId: "scripted-run" };

/** What a scripted model's messages are written as. */
export const scriptedSource = { provider: "scripted", api: "text", model };

/** Ids of the read_deferred_tools calls the model makes for a responder. */
const ownDeferredToolsRead = "scripted-deferred-";

const failed = (description: string) =>
  AiError.make({
    module: "ScriptedLanguageModel",
    method: "streamText",
    reason: AiError.UnknownError.make({ description }),
  });

/** A scripted failure as the user sees it: the text the response was scripted to fail with. */
export const shownScriptedFailure = (error: AiError.AiError): ShownFailure =>
  Predicate.isTagged(error.reason, "UnknownError") && error.reason.description !== undefined
    ? { message: error.reason.description }
    : shownReason(error);

const decodeArguments = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
/** The parameters of scripted arguments; arguments that do not parse stay text for the caller. */
const paramsOf = (serialized: string) =>
  Option.getOrElse(decodeArguments(serialized === "" ? "{}" : serialized), () => serialized);

const callParts = (call: ScriptedToolCall): Array<Part> => [
  { type: "tool-params-start", id: call.id, name: call.name },
  { type: "tool-params-delta", id: call.id, delta: call.arguments },
  { type: "tool-params-end", id: call.id },
  {
    type: "tool-call",
    id: call.id,
    name: call.name,
    params: paramsOf(call.arguments),
    metadata: { [optionsKey]: { arguments: call.arguments } },
  },
];

/** The parts a response streams: its text, then its calls and finish, or the failure after its text. */
const responseStream = (response: ScriptedResponse): Stream.Stream<Part, AiError.AiError> => {
  const opened = Stream.fromIterable<Part>([
    { type: "response-metadata", modelId: model },
    ...(response.text === undefined
      ? []
      : [
          { type: "text-start", id: textId } as const,
          { type: "text-delta", id: textId, delta: response.text } as const,
          { type: "text-end", id: textId } as const,
        ]),
  ]);
  const calls = response.toolCalls ?? [];
  const failure = Option.orElse(
    Option.map(Option.fromNullishOr(response.failAfterText), failed),
    () =>
      Option.map(Option.fromNullishOr(response.failWith), (reason) =>
        AiError.make({ module: "ScriptedLanguageModel", method: "streamText", reason }),
      ),
  );
  return Stream.concat(
    opened,
    Option.match(failure, {
      onNone: () =>
        Stream.fromIterable<Part>([
          ...calls.flatMap(callParts),
          {
            type: "finish",
            reason: calls.length > 0 ? "tool-calls" : "stop",
            usage: response.usage ?? { inputTokens: {}, outputTokens: {} },
          },
        ]),
      onSome: (error) => Stream.fail(error),
    }),
  );
};

/** The tools a request lists by name only, in read_deferred_tools' description. */
const deferredToolNames = (request: LanguageModel.ProviderOptions): ReadonlyArray<string> =>
  Arr.findFirst(request.tools, (tool) => tool.name === readDeferredToolsName).pipe(
    Option.flatMapNullishOr(
      (readDeferredTools) =>
        /Available tools: \[([^\]]*)\]/.exec(readDeferredTools.description ?? "")?.[1],
    ),
    Option.filter((listed) => listed !== ""),
    Option.match({ onNone: () => [], onSome: Str.split(", ") }),
  );

/** The conversation as the responder wrote it, without the read_deferred_tools calls made for it. */
const withoutOwnDeferredToolsReads = (history: ReadonlyArray<StoredMessage>) =>
  history.flatMap(
    Match.type<StoredMessage>().pipe(
      Match.discriminatorsExhaustive("role")({
        user: (user): ReadonlyArray<StoredMessage> => [user],
        assistant: (assistant) => {
          const calls = assistant.toolCalls ?? [];
          const kept = calls.filter((call) => !call.id.startsWith(ownDeferredToolsRead));
          const rest = Struct.omit(assistant, ["toolCalls"]);
          return Arr.isReadonlyArrayNonEmpty(kept)
            ? [{ ...rest, toolCalls: kept }]
            : Arr.filter([rest], () => calls.length === 0 || isTruthy(assistant.content));
        },
        tool: (tool) => Arr.filter([tool], () => !tool.toolCallId.startsWith(ownDeferredToolsRead)),
      }),
    ),
  );

/**
 * A model that answers each step with the next of `responses`, or with what they respond, and
 * records every step it was asked for in `invocations`. `forRun` makes the model a run asks; the
 * runs share the responses, the record and the calls waiting for their deferred tools.
 */
export const scriptedModel = Effect.fnUntraced(function* (
  responses: Arr.NonEmptyReadonlyArray<ScriptedResponse> | ScriptedResponder,
) {
  const invocations = yield* Ref.make<ReadonlyArray<ScriptedInvocation>>([]);
  /** Responses that call deferred tools, by the read_deferred_tools call made for them. */
  const afterDeferredToolsRead = yield* Ref.make(HashMap.empty<string, ScriptedResponse>());
  const respond: ScriptedResponder = Predicate.isFunction(responses)
    ? responses
    : (invocation) =>
        Effect.fromOption(Arr.get(responses, invocation.index)).pipe(
          Effect.mapError(
            () =>
              new Cause.UnknownError(
                undefined,
                `scripted model ran out of responses at index ${invocation.index}`,
              ),
          ),
        );
  /**
   * Like a model, the response first asks for the deferred tools among its calls, then makes the calls
   * once their schemas are sent.
   */
  const deferredToolsReadFor = (
    scripted: ScriptedResponse,
    request: LanguageModel.ProviderOptions,
    id: string,
  ): Effect.Effect<ScriptedResponse> => {
    const deferred = deferredToolNames(request);
    const toolNames = (scripted.toolCalls ?? [])
      .filter(
        (call) =>
          deferred.includes(call.name) && !request.tools.some((tool) => tool.name === call.name),
      )
      .map((call) => call.name);
    return Arr.isReadonlyArrayNonEmpty(toolNames)
      ? Effect.as(Ref.update(afterDeferredToolsRead, HashMap.set(id, scripted)), {
          toolCalls: [
            { id, name: readDeferredToolsName, arguments: JSON.stringify({ toolNames }) },
          ],
        })
      : Effect.succeed(scripted);
  };
  const streamText = (run: ScriptedRun) => (request: LanguageModel.ProviderOptions) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const prompt = fromPrompt(request.prompt);
        const answered = Option.flatMap(Arr.last(prompt.history), (message) =>
          message.role === "tool" ? Option.some(message.toolCallId) : Option.none(),
        );
        const waiting = yield* Option.match(answered, {
          onNone: () => Effect.succeedNone,
          onSome: (id) =>
            Ref.modify(
              afterDeferredToolsRead,
              (
                held,
              ): [Option.Option<ScriptedResponse>, HashMap.HashMap<string, ScriptedResponse>] => [
                HashMap.get(held, id),
                HashMap.remove(held, id),
              ],
            ),
        });
        return yield* Option.match(waiting, {
          // The response waited once already, when the responder gave it.
          onSome: (scripted) => Effect.succeed(responseStream(scripted)),
          onNone: () =>
            Effect.gen(function* () {
              const invocation = yield* Ref.modify(
                invocations,
                (recorded): [ScriptedInvocation, ReadonlyArray<ScriptedInvocation>] => {
                  const made = {
                    index: recorded.length,
                    run,
                    system: prompt.system,
                    history: withoutOwnDeferredToolsReads(prompt.history),
                    toolNames: request.tools.map((tool) => tool.name),
                  };
                  return [made, [...recorded, made]];
                },
              );
              const response = respond(invocation);
              const scripted = yield* Effect.isEffect(response)
                ? response
                : Effect.succeed(response);
              const sent = yield* deferredToolsReadFor(
                scripted,
                request,
                // Unique across runs, as the run's stored conversation keeps it.
                `${ownDeferredToolsRead}${run.runId}-${invocation.index}`,
              );
              yield* Effect.when(
                Effect.andThen(
                  sent.waitFor ?? Effect.void,
                  sent.delayMs === undefined ? Effect.void : Effect.sleep(sent.delayMs),
                ),
                Effect.succeed(sent === scripted),
              );
              return responseStream(sent);
            }),
        });
      }).pipe(
        Effect.catchTag("UnknownError", (error) =>
          Effect.fail(failed(Predicate.isError(error.cause) ? error.cause.message : error.message)),
        ),
      ),
    );
  const forRun = (run: ScriptedRun) =>
    LanguageModel.make({
      streamText: streamText(run),
      generateText: (request) => collectResponse(streamText(run)(request)),
    });
  return { model: yield* forRun(defaultRun), forRun, invocations: Ref.get(invocations) };
});
