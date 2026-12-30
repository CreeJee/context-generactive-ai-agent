import { Effect, Function as EffectFunction, Option } from "effect";
import {
  type Budget,
  type CompactionSources,
  type ConversationMessage,
} from "../../src/agent/compaction.ts";
import { requestHistory } from "../../src/testing/compaction.ts";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { RunStore } from "../../src/run-loop/store.ts";
import { type MemoryEntry, MemoryEntries } from "../../src/memory/entries.ts";

export const noLimit = 1_000_000;

export const sourcesOf: {
  (sessionId: string): (memoryEntries: MemoryEntries["Service"]) => CompactionSources;
  (memoryEntries: MemoryEntries["Service"], sessionId: string): CompactionSources;
} = EffectFunction.dual(
  2,
  (memoryEntries: MemoryEntries["Service"], sessionId: string): CompactionSources => ({
    toolResultIds: (toolCallIds) => memoryEntries.toolResultIds(sessionId, toolCallIds),
    memoryEntryTexts: memoryEntries.texts,
  }),
);

/** What the model is sent next, under automatic compaction alone. */
export const nextRequest = Effect.fnUntraced(function* (
  messages: ReadonlyArray<ConversationMessage>,
  sessionId: string,
  budget: Budget = { leaveOutAt: noLimit, inputCeiling: noLimit },
) {
  const sent = yield* requestHistory({
    metadata: (yield* RunStore).chatMetadata,
    threadId: sessionId,
    messages,
    restored: null,
    sources: sourcesOf(yield* MemoryEntries, sessionId),
    budget,
  });
  return sent.messages;
});

/**
 * A conversation of `answers.length + 1` user statements, recorded in memory the way runs record it.
 * The first answer used a tool.
 */
interface ConversationAt {
  readonly projectId: string;
  readonly sessionId: string;
}

export const conversation: {
  (
    at: ConversationAt,
    answers: readonly string[],
  ): (memoryEntries: MemoryEntries["Service"]) => ReturnType<typeof conversationBody>;
} & typeof conversationBody = EffectFunction.dual(3, conversationBody);

function conversationBody(
  memoryEntries: MemoryEntries["Service"],
  at: ConversationAt,
  answers: readonly string[],
) {
  return Effect.gen(function* () {
    const toolOutput = "테스트 결과 ".repeat(200);
    const usedTool = Effect.andThen(
      memoryEntries.append({
        ...at,
        kind: "tool_call",
        text: 'run_shell {"command":"pnpm test"}',
        detail: { toolName: "run_shell", toolCallId: "old-1" },
      }),
      memoryEntries.append({
        ...at,
        kind: "tool_result",
        text: toolOutput,
        detail: { toolName: "run_shell", toolCallId: "old-1", ok: true },
      }),
    );
    const toolMessages: StoredMessage[] = [
      {
        role: "assistant",
        content: null,
        toolCalls: [
          {
            id: "old-1",
            type: "function",
            function: { name: "run_shell", arguments: '{"command":"pnpm test"}' },
          },
        ],
      },
      { role: "tool", toolCallId: "old-1", content: toolOutput },
    ];
    const answeredStatements = yield* Effect.forEach(
      answers,
      Effect.fnUntraced(function* (answer, index) {
        const question = `질문 ${index + 1}`;
        const userEntry = yield* memoryEntries.append({ ...at, kind: "user", text: question });
        const toolResult = yield* Effect.when(usedTool, Effect.succeed(index === 0));
        yield* memoryEntries.append({ ...at, kind: "assistant", text: answer });
        const messages: StoredMessage[] = [
          { role: "user", content: question },
          ...(Option.isSome(toolResult) ? toolMessages : []),
          { role: "assistant", content: answer },
        ];
        return { userEntry, toolResult, messages };
      }),
      { concurrency: 1 },
    );
    const last = `질문 ${answers.length + 1}`;
    const lastEntry = yield* memoryEntries.append({ ...at, kind: "user", text: last });
    const userEntries: MemoryEntry[] = [
      ...answeredStatements.map(({ userEntry }) => userEntry),
      lastEntry,
    ];
    const messages: StoredMessage[] = [
      ...answeredStatements.flatMap(({ messages }) => messages),
      { role: "user", content: last },
    ];
    const toolResult = Option.getOrThrow(
      Option.firstSomeOf(answeredStatements.map((answered) => answered.toolResult)),
    );
    return { userEntries, messages, toolOutput, toolResult };
  });
}
