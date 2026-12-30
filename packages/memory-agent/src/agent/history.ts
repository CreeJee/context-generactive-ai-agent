import {
  Array as EffectArray,
  DateTime,
  Function as EffectFunction,
  HashSet,
  Iterable,
  Option,
  Schema,
  String as EffectString,
} from "effect";
import type { Attachment } from "../attachments/attachments.ts";
import { attachmentUrl } from "../attachments/urls.ts";
import type { StoredMessage, StoredToolCall, StoredUserMessage } from "../chat-store/schema.ts";
import type { MemoryEntry } from "../memory/entries.ts";
import { optionalProperty } from "../optional-property.ts";

/** The memory entry kinds a conversation shows; the rest are memory the conversation left. */
const isConversation = Schema.is(
  Schema.Literals(["user", "assistant", "tool_call", "tool_result"]),
);

/**
 * Rebuilds the stored thread of a session from its memory entries: one user message per user statement (its
 * text, then its images in attachment order), and for each run its answer split at each tool
 * result, every part followed by the result that ended it. A user statement with neither text nor
 * images has nothing to keep and is left out.
 */
export const sessionMessages: {
  (
    attachmentsOf: (memoryEntryId: string) => readonly Attachment[],
  ): (memoryEntries: readonly MemoryEntry[]) => ReturnType<typeof sessionMessagesBody>;
} & typeof sessionMessagesBody = EffectFunction.dual(2, sessionMessagesBody);
function sessionMessagesBody(
  memoryEntries: readonly MemoryEntry[],
  attachmentsOf: (memoryEntryId: string) => readonly Attachment[],
): StoredMessage[] {
  // A user statement is one memory entry; a run is the memory entries of one run id between user statements.
  // Iterable's groupWith reads the memory entries once; Array's copies the rest of them for every group.
  return EffectArray.fromIterable(
    Iterable.groupWith(
      memoryEntries.filter((memoryEntry) => isConversation(memoryEntry.kind)),
      (first, memoryEntry) =>
        first.kind !== "user" && memoryEntry.kind !== "user" && memoryEntry.runId === first.runId,
    ),
  ).flatMap((group) =>
    group[0].kind === "user"
      ? userMessage(group[0], attachmentsOf(group[0].id))
      : runMessages(group),
  );
}

const createdAt = (memoryEntry: MemoryEntry) =>
  DateTime.formatIso(DateTime.makeUnsafe(memoryEntry.createdAt));

function userMessage(
  memoryEntry: MemoryEntry,
  attachments: readonly Attachment[],
): StoredMessage[] {
  const images = attachments.map((attachment) => ({
    type: "image" as const,
    source: {
      type: "url" as const,
      value: attachmentUrl(attachment.id),
      mimeType: attachment.mimeType,
    },
  }));
  const text = Option.liftPredicate(memoryEntry.text, EffectString.isNonEmpty);
  // Text alone is kept as a string, as the user sent it.
  const content: Option.Option<typeof StoredUserMessage.Type.content> =
    EffectArray.isReadonlyArrayNonEmpty(images)
      ? Option.some([
          ...Option.toArray(Option.map(text, (content) => ({ type: "text" as const, content }))),
          ...images,
        ])
      : text;
  return Option.toArray(
    Option.map(content, (content) => ({
      id: memoryEntry.id,
      role: "user" as const,
      content,
      createdAt: createdAt(memoryEntry),
    })),
  );
}

const resultCallId = (memoryEntry: MemoryEntry) => memoryEntry.detail.toolCallId ?? memoryEntry.id;

function runMessages(
  run: EffectArray.NonEmptyReadonlyArray<MemoryEntry>,
): ReadonlyArray<StoredMessage> {
  // Every part of the answer has the run's first memory entry's id and time.
  const identity = { id: run[0].id, createdAt: createdAt(run[0]) };
  /**
   * The segment (the run's answer between two tool results) as an assistant message, unless it is
   * empty and not `forced`.
   */
  const answer = (segment: ReadonlyArray<MemoryEntry>, forced: boolean): StoredMessage[] => {
    const texts = segment
      .filter((memoryEntry) => memoryEntry.kind === "assistant" && memoryEntry.text.length > 0)
      .map((memoryEntry) => memoryEntry.text);
    const toolCalls = segment
      .filter((memoryEntry) => memoryEntry.kind === "tool_call")
      .map(toolCall);
    const content = texts.length === 0 ? null : texts.join("");
    return forced || content !== null || toolCalls.length > 0
      ? [
          {
            ...identity,
            role: "assistant",
            content,
            ...optionalProperty(
              "toolCalls",
              EffectArray.isReadonlyArrayNonEmpty(toolCalls) ? toolCalls : undefined,
            ),
          },
        ]
      : [];
  };
  const results = run.flatMap((memoryEntry, index) =>
    memoryEntry.kind === "tool_result" ? [{ memoryEntry, index }] : [],
  );
  // A call keeps its first result; a later one still ends the segment before it.
  const firstResults = HashSet.fromIterable(
    Iterable.map(
      Object.values(
        EffectArray.groupBy(
          results.map(({ memoryEntry }) => memoryEntry),
          resultCallId,
        ),
      ),
      (sameCall) => sameCall[0].id,
    ),
  );
  // A result ends the segment before it; the run's first result keeps an empty one, so the
  // answer starts before it. The memory entries after the last result are the final segment.
  const messages = [
    ...results.flatMap(({ memoryEntry, index }, nth): StoredMessage[] => [
      ...answer(run.slice((results[nth - 1]?.index ?? -1) + 1, index), nth === 0),
      ...(HashSet.has(firstResults, memoryEntry.id)
        ? [
            {
              role: "tool" as const,
              content: memoryEntry.text,
              toolCallId: resultCallId(memoryEntry),
            },
          ]
        : []),
    ]),
    ...answer(run.slice((results.at(-1)?.index ?? -1) + 1), false),
  ];
  // A run that said nothing still answered the user's statement.
  return messages.length === 0 ? [{ ...identity, role: "assistant", content: null }] : messages;
}

function toolCall(memoryEntry: MemoryEntry): typeof StoredToolCall.Type {
  const name = memoryEntry.detail.toolName ?? "";
  // The memory entry's text is the call as the log shows it: the tool's name, then its arguments.
  const prefix = `${name} `;
  return {
    id: memoryEntry.detail.toolCallId ?? memoryEntry.id,
    type: "function",
    function: {
      name,
      arguments: memoryEntry.text.startsWith(prefix)
        ? memoryEntry.text.slice(prefix.length)
        : memoryEntry.text,
    },
  };
}
