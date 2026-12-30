import { type Duration, Context, Effect, HashMap, Layer, Option, type Scope } from "effect";
import { NodeCrypto } from "@effect/platform-node";
import { SecureRandom } from "effect/crypto";
import type { StoredMessage } from "../chat-store/schema.ts";
import {
  type ConversationContextStrategyId,
  defaultConversationContextStrategy,
} from "../settings/contracts.ts";
import { GlobalSettings } from "../settings/global.ts";
import type { RunHook } from "../runs/run.ts";
import { RunStore } from "../runs/store.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import type { ModelSelection } from "../providers/contracts.ts";
import { fallbackLogged } from "../runtime/logged-failures.ts";
import { ApiUsage } from "./api-usage.ts";
import {
  budgetFor,
  compactByHand,
  type CompactionFailed,
  compactionHook,
  type CompactionSources,
  type LastRequests,
} from "./compaction.ts";
import type { ModelHandoffFailed } from "./model-handoff.ts";
import type { CompactionStage, CompactResult } from "./run-state.ts";
import { sessionSummarizer } from "./conversation-summary.ts";
import { ConversationSummaryWriter } from "./conversation-summary-writer.ts";

/**
 * What decides which part of a conversation its model is sent.
 * A chat, a subagent and a Goal task agent ask the same engine; none of them knows how it
 * makes a long conversation fit. The saved conversation is never changed by one.
 */

/** The conversation an engine is asked about. */
export interface ContextConversation {
  /** Whose messages they are: a session, or a subagent's own conversation. */
  readonly threadId: string;
  /** The session that model calls made for it are recorded under. */
  readonly rootSessionId: string;
  readonly selection: ModelSelection;
  /** The tokens the selected model reads at most. */
  readonly contextWindow: number;
  readonly sources: CompactionSources;
}

/** A run of the conversation, as it starts. */
export interface ContextRun extends ContextConversation {
  /** How long the provider likely caches a request after it was sent. */
  readonly promptCacheFor: Duration.Duration;
  /** Whether the provider likely let the conversation's latest request go before this run. */
  readonly promptCacheExpired: boolean;
  /** Where the conversation's latest request is kept across runs; without it, for this run only. */
  readonly lastRequests?: LastRequests["Service"];
  /** What the provider counted of the latest request beyond our estimate of its messages. */
  readonly overhead?: Option.Option<number>;
  /** The history a model handoff puts in place of the conversation, or null to keep it. */
  readonly restore: (
    messages: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<ReadonlyArray<StoredMessage> | null, ModelHandoffFailed>;
}

/** An engine at work in one run. */
export interface RunContext {
  /** Chooses the history of each request; goes last among the hooks that shape one. */
  readonly hook: RunHook<RunStore>;
  /** What the latest request went through. */
  readonly stage: Effect.Effect<CompactionStage>;
  /** Our estimate of the messages the latest request sent. */
  readonly sentEstimate: Effect.Effect<Option.Option<number>>;
}

export interface ConversationContextStrategy {
  readonly id: ConversationContextStrategyId;
  /** The size, in tokens, at which a request of a model with this window is compacted. */
  readonly compactsAt: (contextWindow: number) => number;
  readonly startRun: (run: ContextRun) => Effect.Effect<RunContext, never, Scope.Scope>;
  /** What the engine does once a run of the session ended, such as writing summaries. */
  readonly afterRun: (sessionId: string, selection: ModelSelection | null) => RunHook;
  /** `/compact`: makes this and every later request smaller now, whatever the size. */
  readonly compactNow: (
    conversation: Omit<ContextConversation, "rootSessionId" | "selection"> & {
      readonly selection: ModelSelection | null;
    },
    messages: ReadonlyArray<StoredMessage>,
  ) => Effect.Effect<CompactResult, CompactionFailed>;
}

const make = Effect.gen(function* () {
  const config = yield* GlobalSettings;
  const summaries = yield* ConversationSummaryWriter;
  const active = yield* ActiveProvider;
  const usageRecords = yield* ApiUsage;
  const crypto = yield* SecureRandom.SecureRandom;
  const { chatMetadata } = yield* RunStore;
  const compactsAt = (contextWindow: number) => budgetFor(contextWindow).leaveOutAt;

  /** Keeps a running summary of what a request leaves out, written by the conversation's model. */
  const summaryEngine: ConversationContextStrategy = {
    id: "summary",
    compactsAt,
    startRun: Effect.fn("ConversationContextStrategy.summary.startRun")(function* (run) {
      const preparedPercent = yield* summaries.preparedPercent.pipe(
        fallbackLogged("Summary start unreadable; the run prepares none", Option.none<number>),
      );
      return yield* compactionHook({
        ...run,
        budget: budgetFor(run.contextWindow),
        summarize: sessionSummarizer({
          services: { active, usageRecords, crypto },
          rootSessionId: run.rootSessionId,
          selection: run.selection,
        }),
        prepareAt: Option.map(
          preparedPercent,
          (percent) => (compactsAt(run.contextWindow) * percent) / 100,
        ),
      });
    }),
    afterRun: summaries.hookFor,
    compactNow: ({ threadId, sources, contextWindow, selection }, messages) =>
      compactByHand(chatMetadata, threadId, messages, sources, budgetFor(contextWindow), () =>
        summaries.catchUp(threadId, true, selection),
      ),
  };

  /**
   * Asks no model for a summary: the user's own words and the related memories stand in for
   * what a request leaves out, and the model reads the rest again with the memory tools. A summary
   * another engine wrote earlier still stands in for what it covers.
   */
  const memoryEngine: ConversationContextStrategy = {
    id: "memory",
    compactsAt,
    startRun: (run) => compactionHook({ ...run, budget: budgetFor(run.contextWindow) }),
    afterRun: () => ({}),
    compactNow: ({ threadId, sources, contextWindow }, messages) =>
      compactByHand(chatMetadata, threadId, messages, sources, budgetFor(contextWindow), () =>
        Effect.succeed("done"),
      ),
  };

  const engines = HashMap.make(["summary", summaryEngine], ["memory", memoryEngine]);
  const selected = Effect.map(
    config.read,
    (settings) => settings.contextStrategy ?? defaultConversationContextStrategy,
  );

  return {
    /** The engine the user chose. */
    selected,
    /** The chosen engine, read as a run starts so a run keeps one engine to its end. */
    current: Effect.map(
      selected.pipe(
        fallbackLogged(
          "Context strategy unreadable; the default one is used",
          () => defaultConversationContextStrategy,
        ),
      ),
      (id) => Option.getOrElse(HashMap.get(engines, id), () => summaryEngine),
    ),
  };
});

/** The context strategies there are, and the one in use. */
export class ContextStrategies extends Context.Service<
  ContextStrategies,
  Effect.Success<typeof make>
>()("memory-agent/agent/context-strategy/ContextStrategies") {
  static readonly layer = Layer.effect(ContextStrategies, make).pipe(
    Layer.provide(NodeCrypto.layer),
  );
}
