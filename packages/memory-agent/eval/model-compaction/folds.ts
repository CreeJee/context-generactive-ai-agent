/**
 * Arm B, compaction the model drives (the billion-context design): every message carries an id the
 * model can see, and the model folds ranges of them into summaries it writes with `compress`. A
 * fold stays where the range was, so what came before it is sent as before; folds can fold folds.
 * The originals stay: `decompress` reads a fold or a message back.
 */
import { Array as Arr, Data, Effect, Option, Result, Schema } from "effect";
import type { StoredMessage } from "../../src/chat-store/schema.ts";
import { estimateConversation, messageText } from "../../src/agent/compaction.ts";
import { findableOf, keywordSearch, loopTool } from "./agent.ts";

/** A message as sent, or a fold that stands in for a run of them. */
export type Item = Data.TaggedEnum<{
  Message: { readonly n: number };
  Fold: {
    readonly id: string;
    readonly first: number;
    readonly last: number;
    readonly summary: string;
  };
}>;
export const Item = Data.taggedEnum<Item>();

export interface FoldState {
  /** Every message of the session so far; message `n` is at `n - 1`. */
  readonly messages: ReadonlyArray<StoredMessage>;
  readonly items: ReadonlyArray<Item>;
  readonly folds: number;
}

export const emptyFolds: FoldState = { messages: [], items: [], folds: 0 };

export const messageId = (n: number) => `m${String(n).padStart(4, "0")}`;
const parseId = (id: string) =>
  Option.liftPredicate(Number(id.replace(/^m0*/u, "")), (n) => Number.isInteger(n) && n > 0);

export const appendMessages = ({
  state,
  added,
}: {
  readonly state: FoldState;
  readonly added: ReadonlyArray<StoredMessage>;
}): FoldState => ({
  ...state,
  messages: [...state.messages, ...added],
  items: [
    ...state.items,
    ...added.map((_, index) => Item.Message({ n: state.messages.length + index + 1 })),
  ],
});

const tagged = (message: StoredMessage, n: number): StoredMessage => {
  const tag = `[${messageId(n)}]`;
  return message.role === "assistant"
    ? { ...message, content: message.content === null ? tag : `${tag} ${messageText(message)}` }
    : { ...message, content: `${tag} ${messageText(message)}` };
};

const firstOf = Item.$match({ Message: ({ n }) => n, Fold: ({ first }) => first });
const lastOf = Item.$match({ Message: ({ n }) => n, Fold: ({ last }) => last });

/** The conversation as the model is sent it. */
export const rendered = (state: FoldState): ReadonlyArray<StoredMessage> =>
  state.items.flatMap((item): ReadonlyArray<StoredMessage> =>
    Item.$match(item, {
      Message: ({ n }) =>
        Option.toArray(
          Option.map(Option.fromNullishOr(state.messages[n - 1]), (message) => tagged(message, n)),
        ),
      Fold: ({ id, first, last, summary }) => [
        {
          role: "user" as const,
          content: `[compressed ${id}: ${messageId(first)}–${messageId(last)}; decompress("${id}") reads the originals]\n${summary}`,
        },
      ],
    }),
  );

export const renderedTokens = (state: FoldState) => estimateConversation(rendered(state));

/** The first message of the latest two user turns: folds end before it. */
export const protectedFrom = (state: FoldState) =>
  Option.getOrElse(
    Arr.get(
      state.messages
        .flatMap((message, index) => (message.role === "user" ? [index + 1] : []))
        .reverse(),
      1,
    ),
    () => 1,
  );

/** Whether anything before the latest two user turns is still sent as it was. */
export const hasCompressible = (state: FoldState) =>
  state.items.some((item) => Item.$is("Message")(item) && item.n < protectedFrom(state));

/** Folds `from`..`to` into a summary, or says why it cannot. */
export const compress = ({
  state,
  request,
}: {
  readonly state: FoldState;
  readonly request: { readonly from: string; readonly to: string; readonly summary: string };
}): Result.Result<FoldState, string> => {
  const bounds = Option.all([parseId(request.from), parseId(request.to)]);
  if (Option.isNone(bounds)) return Result.fail("from and to must be message ids such as m0012.");
  const [from, to] = bounds.value;
  const start = state.items.findIndex((item) => firstOf(item) === from);
  const end = state.items.findIndex((item) => lastOf(item) === to);
  if (start < 0 || end < start)
    return Result.fail(
      `${request.from}..${request.to} does not start and end on whole visible items: start at a message id or the first id of a compressed block, end at a message id or a block's last id.`,
    );
  if (to >= protectedFrom(state))
    return Result.fail(
      `The latest two user turns (from ${messageId(protectedFrom(state))}) stay as they are.`,
    );
  if (state.messages[from - 1]?.role === "tool")
    return Result.fail(`${request.from} is a tool result; start at the call before it.`);
  const last = state.messages[to - 1];
  if (last?.role === "assistant" && (last.toolCalls?.length ?? 0) > 0)
    return Result.fail(`${request.to} calls a tool; end after its result.`);
  if (request.summary.trim().length === 0) return Result.fail("The summary is empty.");
  const id = `b${state.folds + 1}`;
  return Result.succeed({
    ...state,
    folds: state.folds + 1,
    items: [
      ...state.items.slice(0, start),
      Item.Fold({ id, first: from, last: to, summary: request.summary.trim() }),
      ...state.items.slice(end + 1),
    ],
  });
};

/** What is in context now: its size, and the turns and folds that could be compressed. */
export const status = ({
  state,
  window,
}: {
  readonly state: FoldState;
  readonly window: number;
}) => {
  const used = renderedTokens(state);
  const limit = protectedFrom(state);
  const lines = state.items.flatMap((item) =>
    Item.$match(item, {
      Message: ({ n }) => {
        const message = state.messages[n - 1];
        if (message?.role !== "user" || n >= limit) return [];
        const next = state.items.findIndex(
          (other, at) =>
            at > state.items.indexOf(item) &&
            (Item.$is("Fold")(other) || state.messages[firstOf(other) - 1]?.role === "user"),
        );
        const turnItems = state.items.slice(state.items.indexOf(item), next < 0 ? undefined : next);
        const lastN = lastOf(turnItems.at(-1) ?? item);
        const tokens = estimateConversation(
          turnItems.flatMap((entry) =>
            Item.$is("Message")(entry)
              ? Option.toArray(Option.fromNullishOr(state.messages[entry.n - 1]))
              : [],
          ),
        );
        return [`- ${messageId(n)}–${messageId(lastN)} user turn, about ${tokens} tokens`];
      },
      Fold: ({ id, first, last, summary }) => [
        `- ${id} (${messageId(first)}–${messageId(last)}) compressed, ${summary.length} characters`,
      ],
    }),
  );
  return [
    `[context status] ${used} of ${window} tokens in use (${Math.round((used / window) * 100)}%).`,
    `The latest two user turns (from ${messageId(limit)}) stay raw. Compressible:`,
    ...lines,
  ].join("\n");
};

/** Reads a fold's originals, or one message, back. */
export const decompress = ({
  state,
  id,
  characters = 24_000,
}: {
  readonly state: FoldState;
  readonly id: string;
  readonly characters?: number;
}) => {
  const fold = Arr.findFirst(
    state.items,
    (item): item is Extract<Item, { _tag: "Fold" }> => Item.$is("Fold")(item) && item.id === id,
  );
  const span = Option.match(fold, {
    onSome: ({ first, last }) => Option.some([first, last] as const),
    onNone: () => Option.map(parseId(id), (n) => [n, n] as const),
  });
  return Option.match(span, {
    onNone: () => `There is no block or message ${id}.`,
    onSome: ([first, last]) => {
      const text = state.messages
        .slice(first - 1, last)
        .map((message, index) => {
          const calls = message.role === "assistant" ? (message.toolCalls ?? []) : [];
          return [
            `[${messageId(first + index)} ${message.role}]`,
            messageText(message),
            ...calls.map((call) => `call ${call.function.name} ${call.function.arguments}`),
          ].join("\n");
        })
        .join("\n\n");
      return text.length > characters
        ? `${text.slice(0, characters)}\n… (${text.length - characters} more characters; decompress single message ids for the rest)`
        : text;
    },
  });
};

export const searchFolds = ({
  state,
  query,
}: {
  readonly state: FoldState;
  readonly query: string;
}) =>
  keywordSearch({
    findable: findableOf({ history: state.messages, idOf: (index) => messageId(index + 1) }),
    query,
  });

/** Instructions the model works under in arm B, before the session's messages. */
export const foldSystem = `You are a coding agent in a long session with a user. Your context window is small, so you manage it yourself.

Every message carries an id like [m0012]. Older work can be folded with the compress tool: give a contiguous range (from, to) and a summary that replaces it in place. A range must start and end on whole visible items: a message id, or a compressed block's first and last ids. You may compress over earlier blocks to merge them. The latest two user turns always stay raw.

Write each summary so the work can go on without the originals: the user's requests and decisions, and any later change of mind (state the current value, and that it replaced the old one); exact identifiers, file paths, values, error messages and test names; what was tried and failed and why; what is still open. Prefer several summaries of separate topics over one. The originals stay available: decompress reads a block or a message back, and search_context finds messages by keyword.`;

/** The compress tool, applying folds to `apply`. */
export const compressTool = (
  apply: (request: {
    readonly from: string;
    readonly to: string;
    readonly summary: string;
  }) => Effect.Effect<string>,
) =>
  loopTool({
    name: "compress",
    description:
      "Fold the messages from `from` to `to` (inclusive message ids) into `summary`, which replaces them in place.",
    parameters: Schema.Struct({ from: Schema.String, to: Schema.String, summary: Schema.String }),
    run: apply,
  });

export const recallTools = (state: FoldState) => [
  loopTool({
    name: "decompress",
    description:
      "Read the original messages of a compressed block (id like b3) or one message (id like m0012).",
    parameters: Schema.Struct({ id: Schema.String }),
    run: ({ id }) => Effect.succeed(decompress({ state, id })),
  }),
  loopTool({
    name: "search_context",
    description: "Find messages of this session, compressed or not, by keywords.",
    parameters: Schema.Struct({ query: Schema.String }),
    run: ({ query }) => Effect.succeed(searchFolds({ state, query })),
  }),
];
