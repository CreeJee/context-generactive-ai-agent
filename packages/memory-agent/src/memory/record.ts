import { isTruthy } from "../truthy.ts";
import {
  Array as Arr,
  Context,
  Effect,
  HashMap,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import { SqlClient } from "effect/sql";
import { Attachments } from "../attachments/attachments.ts";
import { picturesIn } from "../attachments/previews.ts";
import type { StoredMessage, StoredToolCall } from "../chat-store/schema.ts";
import type { JsonValue } from "../json.ts";
import { type AnsweredCall, asRunFailed, type RunHook, StepEnded } from "../loop/run.ts";
import { RunEnd } from "../loop/store.ts";
import { optionalProperty } from "../optional-property.ts";
import { PermissionReviews } from "../permissions/reviews.ts";
import type { ToolFailed } from "../tools/failure.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { isDiscoveryCall } from "../tools/discovery.ts";
import { Nodes, type NodeDetail } from "./nodes.ts";
import { refsInArguments } from "./refs.ts";

export interface RunBinding {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  /**
   * The node this run answers: the user statement, or in a subagent's session the parent's node its
   * task came from. Assistant nodes get a `reply` edge to it; none gives them no edge. A Goal run
   * admits its statement after the run is prepared, so it is read when a node needs it.
   */
  readonly replyTo: Effect.Effect<Option.Option<string>>;
  /** Set when an external ACP agent answers instead of the app's model. */
  readonly externalAgent?: string;
  /** Set when a kanban board child (card agent, verifier, or conflict resolver) writes the run. */
  readonly boardRun?: boolean;
  /**
   * Where the permission review of a call is kept, when not with the run's session under its call
   * id: a subagent's reviews are kept with its parent session's, which the user answers on.
   */
  readonly reviewOf?: (toolCallId: string) => {
    readonly sessionId: string;
    readonly toolCallId: string;
  };
}

type AssistantMessage = Extract<StoredMessage, { readonly role: "assistant" }>;

/** A call of a step as the model made it, with its result if it has one. */
interface RecordedCall {
  readonly id: string;
  readonly name: string;
  /** The arguments as the model wrote them. */
  readonly written: string;
  /** None while the call waits for the user. */
  readonly result: Option.Option<{
    readonly ok: boolean;
    readonly text: string;
    /** Attachment ids of the pictures the result names. */
    readonly pictures: ReadonlyArray<string>;
  }>;
}

/**
 * A result a tool returned that reports the work did not succeed: an error it reports in place of
 * what was asked for (`{ error }`, which also covers a program that threw), a sh skill run that did
 * not exit cleanly, a ts skill or run_code program that timed out, or an external agent that did not
 * finish. Goal completion only counts results recorded as ok.
 */
const isErrorResult = Schema.is(
  Schema.Union([
    Schema.Struct({ error: Schema.String }),
    Schema.Struct({
      status: Schema.Literals(["failed", "timed_out", "cancelled"]),
      exitCode: Schema.NullOr(Schema.Finite),
      stdout: Schema.String,
    }),
    Schema.Struct({ status: Schema.Literal("timed_out"), logs: Schema.Array(Schema.String) }),
    Schema.Struct({
      agent: Schema.String,
      status: Schema.Literals(["cancelled", "failed", "disconnected", "unavailable"]),
      note: Schema.String,
    }),
  ]),
);

/** Tool results are stored as the text the model saw: strings as-is, everything else as JSON. */
const jsonText = (result: JsonValue) =>
  Predicate.isString(result) ? result : JSON.stringify(result);

/** A call that failed or was refused is recorded as its failure's message. */
const failedRecord = ({ failure }: { readonly failure: ToolFailed }) => ({
  ok: false,
  text: failure.message,
  pictures: [],
});

/** What a call's answer is recorded as: what the tool returned, or its failure. */
const recordedResult = ({ answer }: AnsweredCall) =>
  Match.valueTags(answer, {
    Returned: ({ result }) => ({
      ok: !isErrorResult(result),
      text: jsonText(result),
      pictures: picturesIn(result),
    }),
    Failed: failedRecord,
    Refused: failedRecord,
  });

/** The reason a cut answer is kept with: the run's failure, or its abort. */
const partialReason = RunEnd.$match({
  Completed: () => Option.none<string>(),
  Interrupted: () => Option.none<string>(),
  Failed: ({ message }) => Option.some(message),
  Aborted: () => Option.some("aborted"),
});

/** One run's recorder; every write goes through it. */
const recorderFor = Effect.fnUntraced(function* (binding: RunBinding) {
  const sql = yield* SqlClient.SqlClient;
  const attachments = yield* Attachments;
  const nodes = yield* Nodes;
  const reviews = yield* PermissionReviews;
  const redactor = yield* SecretRedactor;

  /**
   * Memory never keeps a secret, whoever printed it. Tool results reach here already hidden; this
   * also covers what the model says and the arguments it calls tools with, which can echo a key the
   * user pasted, and error messages, which are not results.
   */
  const hide = (text: string) =>
    Effect.map(redactor.redactText(text), (redaction) => redaction.text);

  /** The review behind an approval-required call's result, when permission review decided it. */
  // Read before a hook's check-and-append, which must not yield in between.
  const reviewOf =
    binding.reviewOf ?? ((toolCallId: string) => ({ sessionId: binding.sessionId, toolCallId }));
  const permissionOf = (toolCallId: string) => {
    const at = reviewOf(toolCallId);
    return Effect.map(reviews.latest(at.sessionId, at.toolCallId), (review) =>
      isTruthy(review)
        ? { decision: review.decision, decidedBy: review.decidedBy, reason: review.reason }
        : undefined,
    );
  };

  const base = {
    projectId: binding.projectId,
    sessionId: binding.sessionId,
    runId: binding.runId,
  };

  /** Who answered, when it was an external agent or a kanban board child. */
  const source: NodeDetail = {
    ...optionalProperty(
      "externalAgent",
      isTruthy(binding.externalAgent) ? binding.externalAgent : undefined,
    ),
    ...optionalProperty("boardRun", binding.boardRun === true ? true : undefined),
  };

  /** The text has been through `hide` already. */
  const appendAssistant = (text: string, partial?: { reason: string }) =>
    Effect.flatMap(binding.replyTo, (replyTo) =>
      nodes.append({
        ...base,
        kind: "assistant",
        text,
        detail:
          partial !== undefined ? { ...source, partial: true, reason: partial.reason } : source,
        links: Option.toArray(Option.map(replyTo, (nodeId) => ({ kind: "reply", nodeId }))),
      }),
    );

  /**
   * A step's tool calls with what the model said alongside them. Every write first hides what it
   * will write, then checks and appends in one transaction, so two writers never both decide a node
   * is still missing.
   */
  const recordStep = (text: string, calls: ReadonlyArray<RecordedCall>) =>
    Effect.gen(function* () {
      const permissions = yield* Effect.forEach(calls, ({ id }) => permissionOf(id), {
        concurrency: 1,
      });
      const [assistantText, callTexts, callRefs, resultTexts] = yield* Effect.all(
        [
          hide(text),
          Effect.forEach(calls, ({ name, written }) => hide(`${name} ${written}`), {
            concurrency: "unbounded",
          }),
          Effect.forEach(
            calls,
            ({ written }) =>
              Effect.forEach(refsInArguments(written), hide, { concurrency: "unbounded" }),
            { concurrency: "unbounded" },
          ),
          Effect.forEach(
            calls,
            ({ result }) =>
              hide(Option.match(result, { onNone: () => "", onSome: (recorded) => recorded.text })),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      );

      yield* Effect.gen(function* () {
        // A run resumed after an approval replays calls recorded by the interrupted run.
        const recorded = HashMap.fromIterable(
          (yield* Effect.forEach(
            calls,
            ({ id }) => nodes.toolNode(binding.sessionId, "tool_call", id),
            { concurrency: 1 },
          )).flatMap((node, index) => (isTruthy(node) ? [[calls[index].id, node] as const] : [])),
        );
        const needsAssistant = text.length > 0 || HashMap.size(recorded) < calls.length;
        const assistant = needsAssistant ? yield* appendAssistant(assistantText) : null;

        yield* Effect.forEach(
          calls,
          ({ id, name, result }, index) =>
            Effect.gen(function* () {
              const callNode = yield* Option.match(HashMap.get(recorded, id), {
                onSome: Effect.succeed,
                onNone: () =>
                  nodes.append({
                    ...base,
                    kind: "tool_call",
                    text: callTexts[index] ?? "",
                    detail: { toolName: name, toolCallId: id },
                    links: isTruthy(assistant) ? [{ kind: "calls", nodeId: assistant.id }] : [],
                    refs: callRefs[index] ?? [],
                  }),
              });
              // Awaiting approval, or recorded already.
              if (
                Option.isNone(result) ||
                isTruthy(yield* nodes.toolNode(binding.sessionId, "tool_result", id))
              )
                return;
              const resultNode = yield* nodes.append({
                ...base,
                // Keep the result in the run that made the call, so history shows them together.
                runId: callNode.runId ?? binding.runId,
                kind: "tool_result",
                text: resultTexts[index] ?? "",
                detail: {
                  toolName: name,
                  toolCallId: id,
                  ok: result.value.ok,
                  permission: permissions[index],
                },
                links: [{ kind: "returns", nodeId: callNode.id }],
              });
              // A drawing's picture is saved before this node exists; tying it here keeps cleanup
              // from deleting what the recorded result still points at.
              yield* attachments.linkStored(resultNode.id, result.value.pictures);
            }),
          { discard: true, concurrency: 1 },
        );
      }).pipe(sql.withTransaction);
    });

  /** The run's final answer. */
  const recordAnswer = (text: string) =>
    hide(text).pipe(
      Effect.flatMap((hidden) => appendAssistant(hidden)),
      Effect.when(Effect.succeed(text.length > 0)),
      Effect.asVoid,
    );

  /** The answer a stopped run was writing, with why it stopped. */
  const recordPartial = <E>(text: string, reason: Effect.Effect<string, E>) =>
    Effect.all([hide(text), reason], { concurrency: 1 }).pipe(
      Effect.flatMap(([hidden, why]) => appendAssistant(hidden, { reason: why })),
      Effect.when(Effect.succeed(text.length > 0)),
      Effect.asVoid,
    );

  return { hide, permissionOf, recordStep, recordAnswer, recordPartial };
});

const recordedCallOf = (call: typeof StoredToolCall.Type) => ({
  id: call.id,
  name: call.function.name,
  written: call.function.arguments,
});

/**
 * The recording of an Effect AI run. A step's calls are recorded when the step ends, with
 * the results of those that do not wait for the user; a resumed step adds the results of the calls
 * an earlier run recorded.
 */
export const makeRecordingHook = Effect.fnUntraced(function* (
  binding: RunBinding,
): Effect.fn.Return<
  RunHook,
  never,
  Attachments | Nodes | PermissionReviews | SecretRedactor | SqlClient.SqlClient
> {
  const recorder = yield* recorderFor(binding);

  const stepCalls = (message: AssistantMessage, answered: ReadonlyArray<AnsweredCall>) =>
    // Asking for a lazy tool's schema is not part of the work, so it is not remembered.
    (message.toolCalls ?? [])
      .filter((call) => !isDiscoveryCall(call.function.name))
      .map((call): RecordedCall => ({
        ...recordedCallOf(call),
        result: Option.map(
          Arr.findFirst(answered, (entry) => entry.call.id === call.id),
          recordedResult,
        ),
      }));

  return {
    // Nothing the run does next reads these nodes until it ends: a pointer to a tool result is only
    // given once its node is found, and search indexes them after the run.
    stepEnded: (scope, step) =>
      scope.inBackground(
        StepEnded.$match(step, {
          Model: ({ message, answered }) =>
            Arr.isReadonlyArrayNonEmpty(message.toolCalls ?? [])
              ? recorder.recordStep(message.content ?? "", stepCalls(message, answered))
              : recorder.recordAnswer(message.content ?? ""),
          // The message was recorded with its calls when the earlier run wrote it.
          Resume: ({ message, answered }) => recorder.recordStep("", stepCalls(message, answered)),
        }).pipe(Effect.asVoid, Effect.mapError(asRunFailed)),
      ),

    ended: (_scope, end, saved) =>
      Option.match(
        Option.all({
          reason: partialReason(end),
          partial: Option.filter(
            Arr.last(saved),
            (message): message is AssistantMessage =>
              message.role === "assistant" && message.stopReason !== undefined,
          ),
        }),
        {
          onNone: () => Effect.void,
          onSome: ({ reason, partial }) =>
            Effect.asVoid(recorder.recordPartial(partial.content ?? "", recorder.hide(reason))),
        },
      ).pipe(Effect.ignore({ log: "Warn" })),
  };
});

const make = Effect.gen(function* () {
  const context = yield* Effect.context<
    Attachments | Nodes | PermissionReviews | SecretRedactor | SqlClient.SqlClient
  >();
  return {
    /** The recording of one Effect AI run. */
    hookFor: (binding: RunBinding) => Effect.provideContext(makeRecordingHook(binding), context),
  };
});

/** Records a chat run as memory nodes. The caller appends the user statement before starting it. */
export class Recorder extends Context.Service<Recorder, Effect.Success<typeof make>>()(
  "memory-agent/memory/record/Recorder",
) {
  static readonly layer = Layer.effect(Recorder, make);
}
