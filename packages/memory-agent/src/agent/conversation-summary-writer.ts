import { isTruthy } from "../truthy.ts";
import { Semaphore } from "effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Cause, Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { ActiveProvider } from "../providers/active-provider.ts";
import { AuthConnectionState, type ModelSelection } from "../providers/contracts.ts";
import { MemoryEntries } from "../memory/entries.ts";
import { GlobalSettings } from "../settings/global.ts";
import { defaultSummaryStartPercent } from "./compaction-policy.ts";
import { ApiUsage } from "./api-usage.ts";
import { fallbackLogged, logDefect } from "../runtime/logged-failures.ts";
import type { RunHook } from "../run-loop/run.ts";
import { completedOrInterrupted, RunStore } from "../run-loop/store.ts";
import {
  budgetFor,
  compactionStateEffect,
  summarizeEarlierConversation,
  summaryWriter,
  type CompactionSources,
  type SummaryResult,
} from "./compaction.ts";
import { sessionSummarizer } from "./conversation-summary.ts";

export class ConversationSummaryFailed extends Schema.TaggedError<
  ConversationSummaryFailed,
  { readonly brand: unique symbol }
>()("ConversationSummaryFailed", {
  operation: Schema.Literals(["load-messages", "load-state"]),
  cause: Schema.optional(Schema.Defect()),
}) {}

const summaryFailed =
  (operation: ConversationSummaryFailed["operation"]) =>
  <E>(cause: E) =>
    ConversationSummaryFailed.make({ operation, cause });

const make = Effect.fnUntraced(function* (automatic: boolean) {
  const scope = yield* Effect.scope;
  const memoryEntries = yield* MemoryEntries;
  const runStore = yield* RunStore;
  const active = yield* ActiveProvider;
  const usageRecords = yield* ApiUsage;
  const crypto = yield* SecureRandom.SecureRandom;
  const config = yield* GlobalSettings;
  const oneAtATime = yield* Semaphore.make(1);
  const startPercent = Effect.map(
    config.read,
    (settings) => settings.summaryStartPercent ?? defaultSummaryStartPercent,
  );

  /**
   * Writes the session's summary on up to the latest few user statements, which are always sent
   * as they are, or for `/compact` (`whole`) whatever the size. Otherwise only once what the
   * conversation sends fills the configured share of what a request may hold before it is compacted: once it has a
   * summary it keeps it, so the request prefix stays stable. A saved conversation that does not
   * match what memory recorded (an imported one, say) is left alone. The summary is made with the
   * model the caller passes, that is, the model the conversation itself runs on.
   */
  const catchUp = (
    sessionId: string,
    whole: boolean,
    selection: ModelSelection | null,
  ): Effect.Effect<SummaryResult> =>
    Effect.gen(function* () {
      if (!isTruthy(selection)) return "unavailable" as const;
      const auth = yield* active.auth(selection);
      if (!AuthConnectionState.$is("signed-in")(auth)) return "unavailable" as const;

      const messages = yield* Effect.mapError(
        runStore.thread(sessionId),
        summaryFailed("load-messages"),
      );
      const state = yield* Effect.mapError(
        compactionStateEffect({ metadata: runStore.chatMetadata, threadId: sessionId }),
        summaryFailed("load-state"),
      );
      const sources: CompactionSources = {
        toolResultIds: (toolCallIds) => memoryEntries.toolResultIds(sessionId, toolCallIds),
        memoryEntryTexts: memoryEntries.texts,
        userMessages: memoryEntries.userMessages(sessionId),
      };
      const runtime = yield* active.runtime(selection);
      const percent = yield* startPercent;
      const reached = yield* summarizeEarlierConversation({
        messages,
        state,
        sources,
        writer: summaryWriter({
          metadata: runStore.chatMetadata,
          threadId: sessionId,
          summarize: sessionSummarizer({
            services: { active, usageRecords, crypto },
            rootSessionId: sessionId,
            selection,
          }),
        }),
        threshold: Option.liftPredicate(
          (budgetFor(runtime.contextWindow(selection.model)).leaveOutAt * percent) / 100,
          () => !whole,
        ),
      });
      return reached ? ("done" as const) : ("failed" as const);
    }).pipe(
      // What was summarized before the failure is kept; the rest is tried again next time.
      fallbackLogged("Conversation summary stopped", () => "failed" as const),
      oneAtATime.withPermits(1),
    );

  // Retried after the next run; a failure here never reaches the conversation.
  const inBackground = (sessionId: string, selection: ModelSelection | null) =>
    Effect.catchDefect(catchUp(sessionId, false, selection), (defect) =>
      logDefect("Conversation summary stopped")(Cause.die(defect)),
    ).pipe(Effect.forkIn(scope), Effect.when(Effect.succeed(automatic)), Effect.asVoid);

  return {
    catchUp,

    /** The share of the size a request is compacted at, in percent, at which summarizing starts. */
    startPercent,
    /** {@link startPercent} for the summaries a run prepares as it goes, when they are automatic. */
    preparedPercent: Effect.map(
      startPercent,
      Option.liftPredicate(() => automatic),
    ),

    /**
     * Summarizes in the background once a run has finished, so the next run starts from the
     * summary. A run that failed or was cancelled starts none.
     */
    hookFor: (sessionId: string, selection: ModelSelection | null): RunHook => ({
      ended: (_scope, end) =>
        Effect.when(
          inBackground(sessionId, selection),
          Effect.succeed(completedOrInterrupted(end)),
        ).pipe(Effect.asVoid),
    }),
  };
});

/** The session's summary of its earlier conversation, written after its runs. */
export class ConversationSummaryWriter extends Context.Service<
  ConversationSummaryWriter,
  Effect.Success<ReturnType<typeof make>>
>()("memory-agent/agent/conversation-summary-writer/ConversationSummaryWriter") {
  static readonly layerNoDeps = (automatic = true) =>
    Layer.effect(ConversationSummaryWriter, make(automatic));
  static readonly layer = (automatic = true) =>
    ConversationSummaryWriter.layerNoDeps(automatic).pipe(Layer.provide(NodeCrypto.layer));
}
