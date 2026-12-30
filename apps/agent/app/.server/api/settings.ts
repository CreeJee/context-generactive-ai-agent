import { Config, Effect, Match, Option, Path } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import {
  ActiveProvider,
  ChangeEvents,
  EmbeddingSetup,
  GlobalSettings,
  GoalExecutionOrder,
  ImageGenerationSettings,
  ConversationImporter,
  Interpreter,
  Kagi,
  BoardSettings,
  ProjectImprovement,
  GoalScheduler,
  Projects,
  ContextStrategies,
  ConversationSummaryWriter,
} from "memory-agent";
import { EngineApi } from "memory-agent/engine-api";

const settingsFailed = () => Effect.fail({ error: "settings_failed" } as const);
// Storage failures are answered with a fixed code; the cause stays on the server.
const mergeSettingsStorageFailed = () =>
  Effect.fail({ error: "goal_merge_settings_storage_failed" } as const);
const storageFailed = () => Effect.fail({ error: "storage_failed" } as const);
const keychainFailed = ({ operation }: { readonly operation: string }) =>
  Effect.fail({ error: "keychain_failed", reason: operation } as const);

const memorySearchView = (settings: { readonly crossProjectMemorySearch?: boolean }) => ({
  crossProjectMemorySearch: settings.crossProjectMemorySearch === true,
});

/** The settings group of `EngineApi` (`/api/settings/*`). */
export const SettingsApiHandlers = HttpApiBuilder.group(
  EngineApi,
  "settings",
  Effect.fn(function* (handlers) {
    const summaries = yield* ConversationSummaryWriter;
    const contextStrategies = yield* ContextStrategies;
    const config = yield* GlobalSettings;
    const goalTaskConcurrency = yield* BoardSettings;
    const active = yield* ActiveProvider;
    const goalExecutionOrder = yield* GoalExecutionOrder;
    const projects = yield* Projects;
    const scheduler = yield* GoalScheduler;
    const events = yield* ChangeEvents;
    const kagi = yield* Kagi;
    const embedding = yield* EmbeddingSetup;
    const image = yield* ImageGenerationSettings;
    const conversationImporter = yield* ConversationImporter;
    const improvement = yield* ProjectImprovement;
    const interpreter = yield* Interpreter;
    // The importer's and the embedding setup's methods still ask for these per call.
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;

    const interpretationOverview = Effect.orDie(
      Effect.map(interpreter.failedCount, (failed) => ({ failed })),
    );

    const boardSettings = Effect.gen(function* () {
      const concurrency = yield* goalTaskConcurrency.concurrency;
      const projectOrder = yield* goalExecutionOrder.projects;
      const roleModels = yield* Effect.all(
        {
          planner: active.chosenFor("planner"),
          goalTaskAgent: active.chosenFor("goalTaskAgent"),
          verifier: active.chosenFor("verifier"),
        },
        { concurrency: 1 },
      );
      return {
        configured: Option.getOrNull(concurrency.configured),
        effective: concurrency.effective,
        projectOrder,
        roleModels,
      };
    });

    const conversationSettings = Effect.all(
      { contextStrategy: contextStrategies.selected, summaryStartPercent: summaries.startPercent },
      { concurrency: "unbounded" },
    );

    return handlers.handleAll({
      version: () =>
        Config.String("CONTEXT_AGENT_RELEASE").pipe(
          Config.withDefault("0.0.0-dev"),
          Effect.catchTag("ConfigError", () => Effect.succeed("unknown")),
          Effect.map((release) => ({ release })),
        ),
      conversation: () =>
        conversationSettings.pipe(Effect.catchTag("GlobalSettingsFailed", settingsFailed)),
      setConversation: ({ payload }) =>
        config
          .update(payload)
          .pipe(
            Effect.andThen(conversationSettings),
            Effect.catchTag("GlobalSettingsFailed", settingsFailed),
          ),
      memorySearch: () =>
        config.read.pipe(
          Effect.map(memorySearchView),
          Effect.catchTag("GlobalSettingsFailed", settingsFailed),
        ),
      setMemorySearch: ({ payload }) =>
        config
          .update(payload)
          .pipe(
            Effect.map(memorySearchView),
            Effect.catchTag("GlobalSettingsFailed", settingsFailed),
          ),
      boardSettings: () =>
        boardSettings.pipe(
          Effect.catchTags({
            GlobalSettingsFailed: settingsFailed,
            GoalMergeSettingsStorageFailed: mergeSettingsStorageFailed,
          }),
        ),
      setBoardSettings: ({ payload }) =>
        Match.valueTags(payload, {
          SetConcurrency: ({ concurrency }) =>
            concurrency === null
              ? goalTaskConcurrency.resetConcurrency
              : goalTaskConcurrency.setConcurrency(concurrency),
          MoveProject: ({ projectId, before }) =>
            Effect.gen(function* () {
              yield* projects.get(projectId);
              if (before !== null) yield* projects.get(before);
              yield* scheduler.moveProject(projectId, before);
            }),
          SetRoleModel: ({ role, selection }) => active.chooseFor(role, selection),
        }).pipe(
          // Other windows' board settings show both values, so they read them again.
          Effect.andThen(events.publishGlobal("boardSettings")),
          Effect.andThen(boardSettings),
          Effect.catchTags({
            GlobalSettingsFailed: settingsFailed,
            BoardSettingsRefused: () => Effect.fail({ error: "invalid_board_settings" } as const),
            // A model the provider does not list, or a provider that cannot list its models now.
            ModelUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderOperationFailed: () =>
              Effect.fail({ error: "role_model_unavailable" } as const),
            ProjectNotFound: () => Effect.fail({ error: "project_not_found" } as const),
            GoalMergeSettingsStorageFailed: mergeSettingsStorageFailed,
            BoardStorageFailed: () => Effect.fail({ error: "board_storage_failed" } as const),
            SqlError: storageFailed,
            SchemaError: storageFailed,
          }),
        ),
      skillSelection: () =>
        active.chosenFor("skillSelection").pipe(
          Effect.map((model) => ({ model })),
          Effect.catchTag("GlobalSettingsFailed", settingsFailed),
        ),
      setSkillSelection: ({ payload }) =>
        active.chooseFor("skillSelection", payload.model).pipe(
          Effect.map((model) => ({ model })),
          // Other windows' skill settings show the model, so they read it again.
          Effect.tap(() => events.publishGlobal("skillSelection")),
          Effect.catchTags({
            GlobalSettingsFailed: settingsFailed,
            // A model the provider does not list, or a provider that cannot list its models now.
            ModelUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderOperationFailed: () =>
              Effect.fail({ error: "role_model_unavailable" } as const),
          }),
        ),
      improvementModel: () =>
        active.chosenFor("improvement").pipe(
          Effect.map((model) => ({ model })),
          Effect.catchTag("GlobalSettingsFailed", settingsFailed),
        ),
      setImprovementModel: ({ payload }) =>
        active.chooseFor("improvement", payload.model).pipe(
          Effect.map((model) => ({ model })),
          // Other windows' improvement settings show the model, so they read it again.
          Effect.tap(() => events.publishGlobal("improvementModel")),
          Effect.catchTags({
            GlobalSettingsFailed: settingsFailed,
            // A model the provider does not list, or a provider that cannot list its models now.
            ModelUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderUnavailable: () => Effect.fail({ error: "role_model_unavailable" } as const),
            ProviderOperationFailed: () =>
              Effect.fail({ error: "role_model_unavailable" } as const),
          }),
        ),
      kagi: () =>
        kagi.status.pipe(
          Effect.catchTags({
            SecretStoreFailed: keychainFailed,
            GlobalSettingsFailed: settingsFailed,
          }),
        ),
      kagiAction: ({ payload }) =>
        Match.valueTags(payload, {
          register: ({ key }) => kagi.registerKey(key).pipe(Effect.andThen(kagi.status)),
          remove: () => kagi.removeKey.pipe(Effect.andThen(kagi.status)),
          enable: () => kagi.setEnabled(true),
          disable: () => kagi.setEnabled(false),
        }).pipe(
          Effect.catchTags({
            SecretStoreFailed: keychainFailed,
            GlobalSettingsFailed: settingsFailed,
            KagiKeyMissing: () => Effect.fail({ error: "kagi_key_required" } as const),
          }),
        ),
      // These routes declared no refusals; a failure stays a 500, as before.
      embedding: () => Effect.orDie(embedding.overview),
      embeddingAction: ({ payload }) =>
        Match.valueTags(payload, {
          choose: ({ choice }) => embedding.choose(choice),
          check: () => embedding.recheck,
        }).pipe(Effect.orDie, Effect.provideService(Path.Path, path)),
      modelDownloads: () => embedding.downloads,
      retryModelDownload: ({ payload }) =>
        embedding.retryDownload(payload.purpose).pipe(Effect.provideService(Path.Path, path)),
      // Like the embedding routes, these declare no refusals; a storage failure stays a 500.
      interpretation: () => interpretationOverview,
      retryInterpretation: () =>
        Effect.andThen(Effect.orDie(interpreter.retryFailed), interpretationOverview),
      image: () => Effect.orDie(image.read),
      imageAction: ({ payload }) =>
        Match.valueTags(payload, {
          image_generation: ({ enabled }) => image.setEnabled(enabled),
          cross_provider_image: ({ mode }) => image.setClaudeConsent(mode),
        }).pipe(Effect.andThen(image.read), Effect.orDie),
      conversationImports: () =>
        conversationImporter.overview.pipe(
          Effect.orDie,
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      editConversationImports: ({ payload }) =>
        Match.valueTags(payload, {
          // Answered at once; the page follows the pass through `activity`.
          run: () => conversationImporter.start,
          restart: () => conversationImporter.restart,
          enable: () => conversationImporter.setEnabled(true),
          disable: () => conversationImporter.setEnabled(false),
          interpret: ({ interpret }) => conversationImporter.setInterpret(interpret),
        }).pipe(
          Effect.andThen(conversationImporter.overview),
          Effect.orDie,
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      improvements: () =>
        improvement.status.pipe(
          Effect.map(({ state, scan }) => ({ state, scan: Option.getOrNull(scan) })),
          Effect.catchTag("DiscoveryFailed", ({ reason }) =>
            Effect.fail({ error: "improvement_failed", reason } as const),
          ),
        ),
      improvementScan: ({ payload }) =>
        Match.valueTags(payload, {
          start: () => improvement.start,
          stop: () => improvement.stop,
        }).pipe(Effect.map((state) => ({ state }))),
    });
  }),
);
