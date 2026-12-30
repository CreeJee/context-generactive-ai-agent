import { Effect, HashMap, Option } from "effect";
import {
  compactedRequest,
  compactionStateEffect,
  type CompactionSources,
  type ConversationMessage,
  type HistoryRequest,
} from "../agent/compaction.ts";
import type { ChatMetadata } from "../chat-store/metadata.ts";

/** Sources answered from lookups already in memory, as evaluations and fixtures have them. */
export const lookupSources = (lookups: {
  readonly toolResultId: (toolCallId: string) => string | null;
  readonly memoryEntryText: (id: string) => string | null;
}) => {
  const found = (ids: readonly string[], lookup: (id: string) => string | null) =>
    Effect.succeed(
      HashMap.fromIterable(
        ids.flatMap((id) =>
          Option.match(Option.fromNullishOr(lookup(id)), {
            onNone: () => [],
            onSome: (value) => [[id, value] as const],
          }),
        ),
      ),
    );
  // They never fail, so a model handoff's lookup takes them as well.
  return {
    toolResultIds: (ids: readonly string[]) => found(ids, lookups.toolResultId),
    memoryEntryTexts: (ids: readonly string[]) => found(ids, lookups.memoryEntryText),
  } satisfies CompactionSources;
};

/** {@link compactedRequest} from the compaction state the session has stored now. */
export const requestHistory = <M extends ConversationMessage>(
  options: Omit<HistoryRequest<M>, "state"> & {
    readonly metadata: ChatMetadata;
    readonly threadId: string;
  },
) =>
  Effect.flatMap(
    compactionStateEffect({ metadata: options.metadata, threadId: options.threadId }),
    (state) => compactedRequest({ ...options, state }),
  );
