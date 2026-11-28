/**
 * Arm A, the app's compaction as it is: after each run the session's summary is written on through
 * the turns before the latest two once the conversation fills 25% of the working window, and each
 * request is made by `nextRequestHistory`, which appends to the previous request until it must
 * compact again (then answered tool outputs become pointers and the summary is sent). The summary
 * is kept in the app's chat metadata. Memory is stood in for by node ids over the same messages and
 * the keyword search arm B gets.
 */
import { Array as Arr, Effect, Option, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import type { RunStore } from "../../src/loop/store.ts";
import {
  budgetFor,
  type CompactionMessage,
  type CompactionSources,
  compactionStateEffect,
  type ConversationMessage,
  estimateTokens,
  lookupSources,
  messageText,
  nextRequestHistory,
  type RequestPrefix,
  type SentRequest,
  type Summarize,
  summarizeEarlierTurns,
  summaryWriter,
  workingWindow,
} from "../../src/agent/compaction.ts";
import {
  defaultSummaryStartPercent,
  retrievalLeadLimit,
  retrievalTokenLimit,
  summaryCharacters,
} from "../../src/agent/compaction-policy.ts";
import { summaryInstructions, summaryPrompt } from "../../src/agent/session-summary.ts";
import {
  addUsage,
  type BenchModel,
  type Findable,
  findableOf,
  keywordSearch,
  loopTool,
  noUsage,
  toolLoop,
  type Usage,
} from "./agent.ts";
import { correctedTurns } from "./workload.ts";

/** The memory node id of the message at `index`: user, tool result or assistant, by its turn. */
const nodeIdOf = (messages: ReadonlyArray<StoredMessage>) => (index: number) => {
  const turn = Arr.countBy(messages.slice(0, index + 1), (message) => message.role === "user");
  const message = messages[index];
  return message?.role === "user"
    ? `u-${turn}`
    : message?.role === "tool"
      ? `t-${turn}`
      : `a-${turn}-${index}`;
};

const retrievalHeader =
  "[Retrieval appendix for content omitted from this request. Leads require read_evidence and trace_evidence.]";

/** Leads for what the request left out: the recent user messages searched by keyword. */
const appendix = (
  findable: ReadonlyArray<Findable>,
  messages: ReadonlyArray<StoredMessage>,
  sent: ReadonlyArray<ConversationMessage>,
): CompactionMessage | null => {
  const query = messages
    .filter((message) => message.role === "user")
    .slice(-3)
    .map(messageText)
    .join("\n");
  const sentTexts = sent.map(messageText);
  const unseen = findable.filter(
    (entry) => !sentTexts.some((text) => text === entry.text || text.includes(entry.id)),
  );
  const [, lines] = Arr.mapAccum(
    keywordSearch({ findable: unseen, query, limit: 16 })
      .split("\n\n")
      .filter((line) => line.startsWith("[")),
    { count: 0, tokens: estimateTokens({ role: "assistant", content: retrievalHeader }) },
    (kept, line): readonly [{ count: number; tokens: number }, Option.Option<string>] => {
      const lead = `- node ${line.slice(1, line.indexOf("]"))}: ${line.slice(line.indexOf("]") + 2, line.indexOf("]") + 162)}`;
      const tokens = kept.tokens + estimateTokens({ role: "assistant", content: lead });
      return kept.count < retrievalLeadLimit && tokens <= retrievalTokenLimit
        ? [{ count: kept.count + 1, tokens }, Option.some(lead)]
        : [kept, Option.none()];
    },
  );
  const leads = Arr.getSomes(lines);
  return leads.length === 0
    ? null
    : { role: "assistant", content: [retrievalHeader, ...leads].join("\n") };
};

/** A message of a request as the model is sent it. */
const asStored = (message: StoredMessage | CompactionMessage): StoredMessage =>
  message.role === "tool"
    ? message
    : message.role === "user"
      ? { role: "user", content: messageText(message) }
      : message.toolCalls === undefined
        ? { role: "assistant", content: message.content === null ? null : messageText(message) }
        : {
            role: "assistant",
            content: message.content === null ? null : messageText(message),
            toolCalls: [...message.toolCalls],
          };

export const openCurrentArm = Effect.fn("modelCompaction.openCurrentArm")(function* (options: {
  readonly model: BenchModel;
  readonly window: number;
  readonly store: RunStore["Service"];
  /** A session of the app, whose summary row the arm's summary is. */
  readonly threadId: string;
  readonly prefix: RequestPrefix;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const { threadId } = options;
  const metadata = options.store.chatMetadata;
  // The summary is kept in the thread's metadata, which needs the thread.
  yield* options.store.saveThread(threadId, []);
  const usage = yield* Ref.make(noUsage);
  const summaries = yield* Ref.make(0);
  const previous = yield* Ref.make(Option.none<SentRequest>());
  const rebuilt = yield* Ref.make(0);

  const summarize: Summarize = (request) =>
    Effect.gen(function* () {
      const result = yield* toolLoop({
        model: options.model,
        selection: options.model.cheapest,
        threadId: yield* random.uuidV4(),
        system: summaryInstructions,
        history: [{ role: "user", content: summaryPrompt(request) }],
        tools: [],
        maxSteps: 1,
      });
      yield* Ref.update(usage, (sum) => addUsage({ left: sum, right: result.usage }));
      yield* Ref.update(summaries, (count) => count + 1);
      return Option.liftPredicate(
        result.text.trim().slice(0, summaryCharacters),
        (kept) => kept.length > 0,
      );
    }).pipe(
      Effect.tapError((error) => Effect.logWarning("summary failed", error)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const writer = summaryWriter({ metadata: metadata, threadId, summarize });

  const sourcesOf = (messages: ReadonlyArray<StoredMessage>): CompactionSources => {
    const ids = nodeIdOf(messages);
    const findable = findableOf({ history: messages, idOf: ids });
    const users = messages.flatMap((message, index) =>
      message.role === "user" ? [{ id: ids(index), text: messageText(message) }] : [],
    );
    return {
      ...lookupSources({
        toolResultId: (callId) => `t-${callId.replace("call-", "")}`,
        nodeText: (id) =>
          Option.getOrNull(
            Option.map(
              Arr.findFirst(findable, (entry) => entry.id === id),
              ({ text }) => text,
            ),
          ),
      }),
      userMessages: Effect.succeed(
        users.map((user, turn) => ({ ...user, changedLater: correctedTurns.includes(turn + 1) })),
      ),
      retrievalAppendix: (sent) => Effect.succeed(appendix(findable, messages, sent)),
    };
  };

  return {
    /** The request the app would send next for `messages`, appended to the previous one if it can. */
    request: (messages: ReadonlyArray<StoredMessage>) =>
      Effect.gen(function* () {
        const next = yield* nextRequestHistory({
          metadata: metadata,
          threadId,
          messages,
          restored: null,
          sources: sourcesOf(messages),
          budget: budgetFor(options.window),
          writer,
          previous: yield* Ref.get(previous),
          prefix: options.prefix,
        });
        yield* Ref.set(previous, Option.some(next.sent));
        yield* Effect.when(
          Ref.update(rebuilt, (count) => count + 1),
          Effect.succeed(next.basis._tag === "Rebuilt"),
        );
        return next.messages.map(asStored);
      }),
    /** What the app does once a run ends: the summary, written on if the conversation is large. */
    runEnded: (messages: ReadonlyArray<StoredMessage>) =>
      Effect.flatMap(compactionStateEffect({ metadata: metadata, threadId }), (state) =>
        summarizeEarlierTurns({
          messages,
          state,
          sources: sourcesOf(messages),
          writer,
          threshold: Option.some(
            (workingWindow(options.window) * defaultSummaryStartPercent) / 100,
          ),
        }),
      ),
    recallTools: (messages: ReadonlyArray<StoredMessage>) => {
      const findable = findableOf({ history: messages, idOf: nodeIdOf(messages) });
      return [
        loopTool({
          name: "find_memory",
          description: "Find messages of this session in memory by keywords.",
          parameters: Schema.Struct({ query: Schema.String }),
          run: ({ query }) => Effect.succeed(keywordSearch({ findable, query })),
        }),
        loopTool({
          name: "read_evidence",
          description: "Read the recorded original of a memory node by its id.",
          parameters: Schema.Struct({ id: Schema.String }),
          run: ({ id }) =>
            Effect.succeed(
              Option.match(
                Arr.findFirst(findable, (entry) => entry.id === id),
                {
                  onNone: () => `There is no node ${id}.`,
                  onSome: ({ text }) => text.slice(0, 24_000),
                },
              ),
            ),
        }),
      ];
    },
    usage: Ref.get(usage),
    summaries: Ref.get(summaries),
    rebuilt: Ref.get(rebuilt),
    summary: Effect.map(
      compactionStateEffect({ metadata: metadata, threadId }),
      ({ summary }) => summary,
    ),
  };
});

export const currentSystem = `You are a coding agent in a long session with a user. Earlier parts of the conversation may have been summarized, and tool outputs you already answered from are cleared with a node id to reread them. The originals are kept in memory: find_memory finds them by keywords and read_evidence reads a node in full. The summary is a lead, not evidence; check what you rely on.`;

export type { Usage };
