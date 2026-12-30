import { Function as EffectFunction, Schema } from "effect";
import type { Digest, SecureRandom } from "effect/crypto";
import type { ChildProcessSpawner } from "effect/process";
import { nodePlatformLayer } from "./runtime/node-platform.ts";
import { path } from "./runtime/synchronous-path.ts";
const { join } = path;
import { optionalProperty } from "./optional-property.ts";
import { Effect, Layer } from "effect";
import {
  ProviderUnavailable,
  type ModelListTarget,
  type ModelSelection,
  type ProviderId,
} from "./providers/contracts.ts";
import { AgentChat } from "./agent/chat.ts";
import { ProjectImprovement } from "./improvements/discovery.ts";
import { ApiUsage } from "./agent/api-usage.ts";
import { ContextStrategies } from "./agent/context-strategy.ts";
import { ConversationSummaryWriter } from "./agent/conversation-summary-writer.ts";
import { ReportDiagnoser } from "./problem-reports/diagnosis.ts";
import { TextGeneration } from "./text-generation/generate.ts";
import { ChatState } from "./chat-state/chat-state.ts";
import { RunStore } from "./runs/store.ts";
import { SubagentApprovalRequests } from "./approvals/subagent-requests.ts";
import { Attachments } from "./attachments/attachments.ts";
import { DrawingPreviews } from "./attachments/previews.ts";
import { GlobalSettings } from "./settings/global.ts";
import { BoardSettings } from "./settings/board-settings.ts";
import {
  persistedQueueCleanupLayer,
  persistedQueueStoreLayer,
} from "./goal-board/goal-task-queue-store.ts";
import { DeveloperDecisions } from "./goal-board/developer-decision.ts";
import { gitGoalTaskWorktreesLayer, worktreesBesideStorage } from "./goal-board/git-worktrees.ts";
import { BoardEdits } from "./goal-board/board-edits.ts";
import { GoalTaskAttempts } from "./goal-board/goal-task-attempts.ts";
import {
  goalTaskAttemptExecutionLayer,
  goalTaskQueueFactoryLayer,
  GoalTaskQueueGate,
  goalTaskQueueWorkerLayer,
  ActiveGoalTaskAgents,
} from "./goal-board/goal-task-queue.ts";
import { GoalOrchestration } from "./goal-board/goal-orchestration.ts";
import { GoalTaskApprovalReviewer } from "./goal-board/goal-task-approval.ts";
import { GoalTaskWorktreeCleanup } from "./goal-board/worktree-cleanup.ts";
import { subagentGoalTaskAgentsLayer } from "./goal-board/goal-task-agent-runner.ts";
import { GoalExecutionOrder } from "./goal-board/goal-execution-order.ts";
import { GoalMergeSettingsStore } from "./goal-board/goal-merge-settings.ts";
import { GoalOrchestrationHealth } from "./goal-board/goal-orchestration-health.ts";
import { GoalMergeQueue } from "./goal-board/goal-merge-queue.ts";
import { GoalScheduler } from "./goal-board/goal-scheduler.ts";
import { BoardTools } from "./goal-board/tools.ts";
import { durableWorkflowEngineLayer } from "./durable-workflows/engine.ts";
import { SecretStore } from "./secrets/store.ts";
import { SubscriptionQuota, SubscriptionUsage } from "./oauth/subscription-quota.ts";
import { defectReportsLayer } from "./problem-reports/defect-reports.ts";
import { ReportDelivery } from "./problem-reports/discord-webhook.ts";
import { leftoverStorageCleanup, EngineDataDirectory } from "./settings/storage-folder.ts";
import { Database } from "./db/database.ts";
import { FreePages } from "./db/free-pages.ts";
import { PlannerStatistics } from "./db/planner-statistics.ts";
import { ChangeEvents } from "./events/changes.ts";
import { Kagi } from "./kagi/kagi.ts";
import { BulkMemoryNodes } from "./conversation-imports/bulk.ts";
import { ConversationImporter } from "./conversation-imports/importer.ts";
import { EditorMcpServers } from "./mcp/editor-servers.ts";
import { McpServers } from "./mcp/servers.ts";
import { Skills } from "./skills/skills.ts";
import { ProjectSkills } from "./skills/project-skills.ts";
import { SkillReviews } from "./skills/skill-review.ts";
import { DisconnectedCallChecks } from "./agent/disconnected-call-check.ts";
import { Subagents } from "./subagents/subagents.ts";
import type { SqlClient } from "effect/sql";
import { Embedder } from "./memory/embedding/embedder.ts";
import type { VectorIndex, VectorIndexError } from "./memory/embedding/vector-index.ts";
import { ModelDownloads } from "./memory/embedding/downloads.ts";
import { Reranker } from "./memory/rerank/reranker.ts";
import { Indexer } from "./memory/embedding/indexer.ts";
import { EmbeddingSetup } from "./memory/embedding/setup.ts";
import { nativeVectorIndexLayer } from "./memory/embedding/native-vector-index.ts";
import { MemoryEdgeSearch } from "./memory/edge-search.ts";
import { Interpreter } from "./memory/interpreter.ts";
import { ProjectMemoryBatches } from "./memory/memory-batches.ts";
import { StatementInterpretations } from "./memory/interpretations.ts";
import { MemoryNodes } from "./memory/nodes.ts";
import { PlanMemoryNodes } from "./goals/plan-memory-nodes.ts";
import { LinkedSessions } from "./memory/linked-sessions.ts";
import { AgentProgressMemos } from "./memory/progress-memo.ts";
import { Recorder } from "./memory/record.ts";
import { MemorySearch, type SearchTuning } from "./memory/search.ts";
import { AutoReview } from "./approvals/auto-review.ts";
import { SecretRedactor } from "./secrets/redactor.ts";
import { StoredSecretRedaction } from "./secrets/redact-stored.ts";
import { ApprovalHooks } from "./approvals/approval.ts";
import { WorkspaceCheckpoints } from "./checkpoints/work-checkpoints.ts";
import { ApprovalDecisions } from "./approvals/reviews.ts";
import { ProjectCommands } from "./projects/commands.ts";
import { ProjectVocabulary } from "./projects/project-vocabulary.ts";
import { VocabularyEntriesWithoutEnglishName } from "./projects/vocabulary-entries.ts";
import { Projects } from "./projects/projects.ts";
import { ActiveProvider } from "./providers/active-provider.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { SubscriptionProviderRegistry } from "./providers/subscriptions.ts";
import { SubscriptionAccountClients } from "./oauth/account-bound.ts";
import { OAuthAccounts } from "./oauth/accounts.ts";
import { OAuthAccountLogins } from "./oauth/account-login.ts";
import { OAuthKeychain } from "./oauth/subscription-oauth.ts";
import { ImageGenerationSettings } from "./settings/image-generation-settings.ts";
import { ImageGeneration } from "./providers/image-generation.ts";
import { QueuedMessageDelivery } from "./queued-messages/delivery.ts";
import { QueuedMessages } from "./queued-messages/queue.ts";
import { EngineMessagesToModel } from "./sessions/model-notices.ts";
import { Sessions } from "./sessions/sessions.ts";
import { SessionForks } from "./sessions/fork.ts";
import { ApprovedTools } from "./tools/approved.ts";
import { CodeTools } from "./tools/code.ts";
import { FileTools } from "./tools/files.ts";
import { KagiTools } from "./tools/kagi.ts";
import { WebTools } from "./tools/web-page.ts";
import { SkillTools } from "./tools/skills.ts";
import { MemoryTools } from "./tools/memory.ts";
import { ProjectExternalFileTools } from "./tools/outside-project.ts";
import { AgentDelegations } from "./agent-delegations/store.ts";
import { GoalStates } from "./goals/goal-state.ts";
import { Wiki } from "./wiki/wiki.ts";
import { DomainQuestions } from "./questions/questions.ts";
import { Boards } from "./goals/board.ts";
import { ExpectedResultVerdicts } from "./goals/expected-result-verdicts.ts";
import { GoalExecutionStates } from "./goals/execution.ts";
import { RunLogSignals } from "./goals/durable-stream.ts";
import { StartingRuns } from "./goals/run-bindings.ts";
import { goalExecutionLayer } from "./goals/goal-execution.ts";
import { providerRetryLayer } from "./goals/provider-retry.ts";
import { GoalTools } from "./goals/tools.ts";
import { CompatibleEndpointSettings } from "./providers/compatible-endpoint.ts";
import { ExecutionSlots } from "./runtime/execution-slots.ts";

export interface MemoryAgentLayerOptions {
  readonly openDatabase?: Parameters<typeof Database.layer>[1];
  /** Defaults to the OS keychain; tests keep OAuth credentials in memory. */
  readonly oauthKeychain?: Layer.Layer<OAuthKeychain>;
  /** Isolated evaluation transport; production uses its endpoint-bound keyring. */
  readonly compatibleEndpointSettings?: typeof CompatibleEndpointSettings.layer;
  /** Defaults to the native worker/turbovec index; tests can use an in-memory index. */
  readonly vectorIndex?: Layer.Layer<
    VectorIndex,
    VectorIndexError,
    SqlClient.SqlClient | Embedder | EngineDataDirectory
  >;
  /** Defaults to the local embedding model; tests pass a deterministic one. */
  readonly embedder?: Layer.Layer<Embedder, never, EngineDataDirectory | GlobalSettings>;
  /** Defaults to the local reranker where the local embedder runs on the GPU. */
  readonly reranker?: Layer.Layer<Reranker, never, Embedder | EngineDataDirectory>;
  /** Provider-neutral registry override for tests. Production uses subscription providers. */
  readonly providerRegistry?: Layer.Layer<
    ProviderRegistry,
    never,
    | GlobalSettings
    | OAuthKeychain
    | OAuthAccounts
    | SecureRandom.SecureRandom
    | Digest.Digest
    | ChildProcessSpawner.ChildProcessSpawner
  >;
  /** Interpret statements in the background after each run and import. Default true; tests turn it off. */
  readonly interpretAutomatically?: boolean;
  /** Summarize earlier statements in the background after each run. Default true; tests turn it off. */
  readonly summarizeAutomatically?: boolean;
  /** Defaults to the OS keychain; tests keep secrets in memory. */
  readonly secrets?: Layer.Layer<SecretStore>;
  /** Defaults to Kagi's API server; tests point it at a local one. */
  readonly kagiBaseUrl?: string;
  /** Home directory whose `.agents/skills` holds global skills; tests use a temporary one. */
  readonly skillsHome?: string;
  /** Directory of the engine's own skills; tests use an empty one so only what they write is listed. */
  readonly skillsBuiltin?: string;
  /**
   * Home directory holding other coding agents' transcripts (`.claude`, `.codex`), and whether to
   * keep following them in the background. Default: the real home, following. Tests set both.
   */
  readonly importsHome?: string;
  readonly watchConversationImports?: boolean;
  /** Search fusion settings override; defaults to {@link searchTuning}. Evaluations vary it. */
  readonly searchTuning?: Partial<SearchTuning>;
  /**
   * Sweep secrets out of text stored before they were hidden on the way in, in the background at
   * start. Default true; tests run the sweep themselves.
   */
  readonly redactStoredSecrets?: boolean;
  /** Folder holding Goal task worktrees; beside the storage folder unless given. */
  readonly goalTaskWorktreesBase?: string;
}

/** Composition root: every memory-agent service backed by one storage directory. */
export const memoryAgentLayer: {
  (
    options: MemoryAgentLayerOptions,
  ): (storageFolder: string) => ReturnType<typeof memoryAgentLayerBody>;
  (storageFolder: string): ReturnType<typeof memoryAgentLayerBody>;
  (
    storageFolder: string,
    options: MemoryAgentLayerOptions,
  ): ReturnType<typeof memoryAgentLayerBody>;
} = EffectFunction.dual((args) => Schema.is(Schema.String)(args[0]), memoryAgentLayerBody);
function memoryAgentLayerBody(storageFolder: string, options: MemoryAgentLayerOptions = {}) {
  // Each tier only depends on the tiers below it.
  // The settings are read by services in every tier above, the embedder among them.
  // Defects anywhere above are reported through the webhook the report page uses, when one is set.
  const defectReports = defectReportsLayer.pipe(
    Layer.provide(Layer.merge(ReportDelivery.layer(), SecretRedactor.layer)),
  );
  const foundation = OAuthAccounts.layer.pipe(
    Layer.provideMerge(options.oauthKeychain ?? OAuthKeychain.keychain),
    Layer.provideMerge(defectReports),
    Layer.provideMerge(
      GlobalSettings.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            EngineDataDirectory.layer(storageFolder),
            Database.layer(join(storageFolder, "agent.db"), options.openDatabase),
            ExecutionSlots.layer(),
            // Below the local models' workers, which report their downloads to it.
            ModelDownloads.layer,
          ),
        ),
        Layer.provideMerge(nodePlatformLayer),
      ),
    ),
  );
  const compatibleEndpointSettings = (
    options.compatibleEndpointSettings ?? CompatibleEndpointSettings.layer
  ).pipe(Layer.provide(foundation));
  const providerRegistry =
    options.providerRegistry ??
    Layer.effect(
      ProviderRegistry,
      Effect.gen(function* () {
        const subscriptions = yield* ProviderRegistry;
        const settings = yield* CompatibleEndpointSettings;
        const compatible = settings.services;
        return {
          ...subscriptions,
          providers: [...subscriptions.providers, compatible.provider],
          get: (provider: ProviderId) =>
            provider === compatible.provider
              ? Effect.succeed(compatible)
              : subscriptions.get(provider),
          configurationOf: (target: ModelListTarget) =>
            target.provider === "openai-compatible"
              ? Effect.succeed(settings.configurationOf(target))
              : subscriptions.configurationOf(target),
          runtime: (selection: ModelSelection) =>
            selection.provider === "openai-compatible"
              ? settings
                  .runtimeOf(selection)
                  .pipe(
                    Effect.mapError(() =>
                      ProviderUnavailable.make({ provider: selection.provider }),
                    ),
                  )
              : subscriptions.runtime(selection),
        };
      }),
    ).pipe(Layer.provide(SubscriptionProviderRegistry), Layer.provide(compatibleEndpointSettings));
  // One store per owner: the cleanup schedule shares it with the Goal task queue.
  const persistedQueueStore = persistedQueueStoreLayer();
  const goalBoard = Layer.mergeAll(
    persistedQueueStore,
    persistedQueueCleanupLayer().pipe(Layer.provide(persistedQueueStore)),
    BoardSettings.layer(),
    gitGoalTaskWorktreesLayer(
      options.goalTaskWorktreesBase ?? worktreesBesideStorage(storageFolder),
    ),
    DeveloperDecisions.layer,
  );
  const stores = Layer.mergeAll(
    goalBoard,
    ChangeEvents.layer,
    ApiUsage.layer,
    Projects.layer,
    ProjectCommands.layer,
    VocabularyEntriesWithoutEnglishName.layer,
    Wiki.layer,
    DomainQuestions.layer,
    MemoryNodes.layer,
    ApprovalDecisions.layer,
    Attachments.layer,
    FreePages.layer,
    PlannerStatistics.layer,
    QueuedMessages.layer,
    EngineMessagesToModel.layer,
    StatementInterpretations.layer,
    SubagentApprovalRequests.layer,
    BulkMemoryNodes.layer,
    SecretRedactor.layer,
    GoalStates.layer,
    Boards.layer.pipe(Layer.provide([GoalExecutionOrder.layer, ExpectedResultVerdicts.layer])),
    ExpectedResultVerdicts.layer,
    GoalExecutionStates.layer,
    goalExecutionLayer,
    providerRetryLayer,
    RunLogSignals.layer,
    StartingRuns.layer,
    AgentDelegations.layer,
    OAuthAccountLogins.layer,
    SubscriptionQuota.layer.pipe(
      Layer.provide(SubscriptionUsage.layer.pipe(Layer.provide(SubscriptionAccountClients.layer))),
    ),
    ImageGenerationSettings.layer,
    options.embedder ?? Embedder.local,
    options.secrets ?? SecretStore.keychain,
  );
  const memory = Layer.mergeAll(
    Sessions.layer,
    ProjectVocabulary.layer,
    PlanMemoryNodes.layer,
    AgentProgressMemos.layer,
    LinkedSessions.layer,
    Recorder.layer,
    DrawingPreviews.layer,
    MemoryEdgeSearch.layer,
    options.vectorIndex ?? nativeVectorIndexLayer,
    ChatState.layer,
    RunStore.layer,
    // Above the stores: the webhook URL is read from the keychain right before each send.
    ReportDelivery.layer(),
    Kagi.layer(options.kagiBaseUrl === undefined ? {} : { baseUrl: options.kagiBaseUrl }),
    // The servers an editor attached to a conversation, which `McpServers` serves to its runs.
    McpServers.layer.pipe(Layer.provideMerge(EditorMcpServers.layer)),
    ProjectSkills.layer.pipe(
      Layer.provideMerge(
        Skills.layer({
          ...optionalProperty("home", options.skillsHome),
          ...optionalProperty("builtin", options.skillsBuiltin),
        }),
      ),
    ),
  );
  const providers = Layer.mergeAll(
    compatibleEndpointSettings,
    ActiveProvider.layer.pipe(Layer.provideMerge(providerRegistry)),
    ImageGeneration.layer,
  );
  const retrieval = Layer.mergeAll(
    Indexer.layer,
    (options.searchTuning === undefined
      ? MemorySearch.layer
      : MemorySearch.tuned(options.searchTuning)
    ).pipe(Layer.provideMerge(options.reranker ?? Reranker.local)),
    AutoReview.layer,
    SkillReviews.layer,
    QueuedMessageDelivery.layer,
    ContextStrategies.layer.pipe(
      Layer.provideMerge(ConversationSummaryWriter.layer(options.summarizeAutomatically)),
    ),
    ReportDiagnoser.layer,
    TextGeneration.layer,
    ProjectImprovement.layer,
  ).pipe(Layer.provideMerge(providers));
  // Goal boards run their Goal tasks as session subagents, so they sit above the tools.
  const boardRuntime = BoardTools.layer.pipe(
    Layer.provideMerge(BoardEdits.layer),
    Layer.provideMerge(GoalOrchestration.layer()),
    Layer.provideMerge(GoalTaskApprovalReviewer.layer),
    Layer.provideMerge(GoalMergeQueue.layer),
    Layer.provideMerge(GoalOrchestrationHealth.layer),
    Layer.provideMerge(GoalScheduler.layer),
    Layer.provideMerge(Layer.mergeAll(goalTaskQueueWorkerLayer, goalTaskAttemptExecutionLayer)),
    Layer.provideMerge(subagentGoalTaskAgentsLayer),
    Layer.provideMerge(goalTaskQueueFactoryLayer),
    // Below the Goal task queue workers and the boards: its sweep runs before either starts.
    Layer.provideMerge(GoalTaskWorktreeCleanup.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        GoalTaskQueueGate.layer,
        GoalTaskAttempts.layer,
        ActiveGoalTaskAgents.layer,
        GoalExecutionOrder.layer,
        GoalMergeSettingsStore.layer,
        durableWorkflowEngineLayer,
      ),
    ),
  );
  return AgentChat.layer.pipe(
    // Above the board runtime, so approving a spec reaches the Goal Merge queue.
    Layer.provideMerge(GoalTools.layer),
    // Above Interpreter, Indexer, Embedder, and Wiki for project batch jobs.
    Layer.provideMerge(ProjectMemoryBatches.layer),
    Layer.provideMerge(boardRuntime),
    Layer.provideMerge(
      Layer.mergeAll(
        MemoryTools.layer,
        // The outside tools run a path in the project as the file tools do.
        Layer.mergeAll(ProjectExternalFileTools.layer, ApprovedTools.layer).pipe(
          Layer.provideMerge(FileTools.layer),
        ),
        KagiTools.layer,
        WebTools.layer,
        SkillTools.layer,
        Subagents.layer,
        ApprovalHooks.layer,
        WorkspaceCheckpoints.layer,
        // Above retrieval: migrating a transcript hands its memory nodes straight to the indexer, then to
        // the interpreter.
        Layer.unwrap(
          Effect.map(Interpreter, ({ automatic, runPending }) =>
            ConversationImporter.layer(
              options.watchConversationImports,
              options.importsHome,
              automatic ? runPending : Effect.void,
            ),
          ),
        ).pipe(Layer.provideMerge(Interpreter.layer(options.interpretAutomatically))),
        EmbeddingSetup.layer,
        leftoverStorageCleanup,
        // Above retrieval too: a swept memory node's vector and terms are dropped and made again.
        StoredSecretRedaction.layer(options.redactStoredSecrets),
      ),
    ),
    Layer.provideMerge(retrieval),
    Layer.provideMerge(
      Layer.mergeAll(
        CodeTools.layer,
        DisconnectedCallChecks.layer,
        // Above memory: a fork copies a conversation with the run store and reads its memory nodes.
        SessionForks.layer,
      ),
    ),
    Layer.provideMerge(memory),
    Layer.provideMerge(stores),
    Layer.provideMerge(foundation),
  );
}
