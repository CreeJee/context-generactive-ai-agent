import { Array as Arr, Context, Effect, Layer } from "effect";
import { Attachments } from "../attachments/attachments.ts";
import { attachmentUrl } from "../attachments/urls.ts";
import type { StoredMessage } from "../chat-store/schema.ts";
import { asRunFailed, type RunHook, type RunScope } from "../run-loop/run.ts";
import { MemoryEntries } from "../memory/entries.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { QueuedMessages } from "./queue.ts";
import { queuedMessageDeliveredEvent, type QueuedMessage } from "./queue-state.ts";

export interface DeliveryBinding {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
}

const make = Effect.gen(function* () {
  const queue = yield* QueuedMessages;
  const memoryEntries = yield* MemoryEntries;
  const attachments = yield* Attachments;
  const redactor = yield* SecretRedactor;

  /** The images a queued message still has; one deleted meanwhile is left out. */
  const imagesOf = (message: QueuedMessage) =>
    Effect.map(
      Effect.forEach(message.attachmentIds, attachments.get, { concurrency: 1 }),
      (found) => found.filter((attachment) => attachment !== null),
    );

  /** The queued message as the user message the model receives. */
  const toUserMessage = (message: QueuedMessage) =>
    Effect.map(imagesOf(message), (images) => ({
      id: message.id,
      role: "user" as const,
      content: Arr.match(images, {
        onEmpty: () => message.text,
        onNonEmpty: (found) => [
          ...(message.text.length > 0 ? [{ type: "text" as const, content: message.text }] : []),
          ...found.map((image) => ({
            type: "image" as const,
            source: {
              type: "url" as const,
              value: attachmentUrl(image.id),
              mimeType: image.mimeType,
            },
          })),
        ],
      }),
    }));

  /** Every delivered message is evidence, like any user statement, and kept without a pasted key. */
  const record = (binding: DeliveryBinding, message: QueuedMessage) =>
    Effect.gen(function* () {
      const kept = yield* redactor.redactText(message.text);
      const memoryEntry = yield* memoryEntries.append({
        projectId: binding.projectId,
        sessionId: binding.sessionId,
        runId: binding.runId,
        kind: "user",
        text: kept.text,
      });
      yield* attachments.link(memoryEntry.id, yield* imagesOf(message));
    });

  /** Messages join only when the model is about to read a tool call's result. */
  const afterTool = (messages: ReadonlyArray<{ readonly role: StoredMessage["role"] }>) =>
    messages.at(-1)?.role === "tool";

  /**
   * Marks the waiting messages delivered, tells the page which, and gives them as user messages, in
   * queue order. Nothing joins when the step is not `due`. Their memory entries are written in the
   * background, after the memory entries of the step the model just ended.
   */
  const deliver = (binding: DeliveryBinding, due: boolean, scope: RunScope) =>
    Effect.flatMap(
      due ? queue.deliverable(binding.sessionId) : Effect.succeed<ReadonlyArray<QueuedMessage>>([]),
      (found) =>
        Effect.forEach(
          found,
          (message) =>
            queue
              .markDelivered(message.id, "tool_boundary", binding.runId)
              .pipe(
                Effect.andThen(
                  scope.inBackground(record(binding, message).pipe(Effect.mapError(asRunFailed))),
                ),
              ),
          { discard: true, concurrency: 1 },
        ).pipe(
          Effect.andThen(
            Effect.when(
              scope.emit({
                type: "CUSTOM",
                name: queuedMessageDeliveredEvent,
                value: { ids: found.map((message) => message.id) },
              }),
              Effect.succeed(found.length > 0),
            ),
          ),
          Effect.andThen(Effect.forEach(found, toUserMessage, { concurrency: 1 })),
        ),
    );

  return {
    toUserMessage,

    /**
     * Delivers waiting messages when a tool call returns, before the next model step: they join the
     * request the model is about to get, and the conversation, in queue order.
     */
    hookFor(binding: DeliveryBinding): RunHook {
      return {
        joining: (scope, conversation) =>
          deliver(binding, afterTool(conversation), scope).pipe(Effect.mapError(asRunFailed)),
      };
    },
  };
});

/** Gets queued follow-up messages to the agent at tool-call boundaries. */
export class QueuedMessageDelivery extends Context.Service<
  QueuedMessageDelivery,
  Effect.Success<typeof make>
>()("memory-agent/queued-messages/delivery/QueuedMessageDelivery") {
  static readonly layer = Layer.effect(QueuedMessageDelivery, make);
}
