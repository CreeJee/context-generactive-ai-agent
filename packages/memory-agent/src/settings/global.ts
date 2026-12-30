import { isTruthy } from "../truthy.ts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Context,
  Effect,
  FileSystem,
  HashMap,
  Layer,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
  Schema,
  SchemaTransformation,
  Semaphore,
} from "effect";
import { ModelSelection, ProviderId } from "../providers/contracts.ts";
import {
  CompatibleEndpoints,
  CompatibleEndpointConfiguration,
} from "../providers/compatible-endpoint-settings.ts";
import {
  CrossProviderImageConsentSettings,
  EmbeddingChoice,
  GpuCheck,
  GoalTaskConcurrency,
  ConversationContextStrategyId,
  SummaryStartPercent,
} from "./contracts.ts";
import { EngineDataDirectory } from "./storage-folder.ts";

/**
 * `gpuCheck` as earlier releases wrote it: up to 0.0.17 the case named under `status`, up to 0.2.0
 * under `_tag`. A settings file in either form is written back in the current form the first time
 * it is read.
 */
const LegacyGpuCheck = Schema.Union([
  Schema.Struct({ status: Schema.Literal("available"), checkedAt: Schema.String }).pipe(
    Schema.decodeTo(
      Schema.toType(GpuCheck.cases.available),
      SchemaTransformation.transform({
        decode: ({ checkedAt }) => GpuCheck.cases.available.make({ checkedAt }),
        encode: ({ checkedAt }) => ({ status: "available" as const, checkedAt }),
      }),
    ),
  ),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    checkedAt: Schema.String,
    reason: Schema.String,
  }).pipe(
    Schema.decodeTo(
      Schema.toType(GpuCheck.cases.unavailable),
      SchemaTransformation.transform({
        decode: ({ checkedAt, reason }) => GpuCheck.cases.unavailable.make({ checkedAt, reason }),
        encode: ({ checkedAt, reason }) => ({
          status: "unavailable" as const,
          checkedAt,
          reason,
        }),
      }),
    ),
  ),
  Schema.toType(GpuCheck),
]);
const legacyGpuCheck = Schema.decodeUnknownOption(LegacyGpuCheck);

/** Settings whose names releases up to 0.11.4 wrote differently, by the name they wrote. */
const renamedSettings = HashMap.make<ReadonlyArray<readonly [string, keyof Settings]>>(
  ["compatibleAccounts", "compatibleEndpoints"],
  ["contextEngine", "contextStrategy"],
  ["crossProjectRecall", "crossProjectMemorySearch"],
  ["crossProviderMediaConsent", "crossProviderImageConsent"],
  ["executorModel", "goalTaskAgentModel"],
  ["importsEnabled", "conversationImportsEnabled"],
  ["importsInterpret", "interpretImportedConversations"],
  ["kanbanConcurrency", "goalTaskConcurrency"],
  ["skillRouterModel", "skillSelectionModel"],
);

/** User-wide settings. Secrets never go here; they belong in the OS keychain. */
export const Settings = Schema.Struct({
  /** The single endpoint of releases before compatible endpoints; read via `compatibleEndpointsOf`. */
  openaiCompatible: Schema.optional(CompatibleEndpointConfiguration),
  compatibleEndpoints: Schema.optional(CompatibleEndpoints),
  /** Provider paired with the selected model. Legacy model-only settings migrate to OpenAI. */
  provider: Schema.optional(ProviderId),
  /** Model id chosen from the signed-in provider's model list. */
  model: Schema.optional(Schema.String),
  /** One of the efforts that model advertises, e.g. "low" or "high". */
  reasoningEffort: Schema.optional(Schema.NonEmptyString),
  /** The user turned Kagi Search and Extract on. The key itself is in the keychain. */
  kagiEnabled: Schema.optional(Schema.Boolean),
  /** Keep migrating other coding agents' transcripts as they grow. Default off until turned on. */
  conversationImportsEnabled: Schema.optional(Schema.Boolean),
  /** Interpret migrated statements for topics and corrections, like the ones said here. */
  interpretImportedConversations: Schema.optional(Schema.Boolean),
  /** User explicitly enabled image generation. Defaults off when absent. */
  imageGenerationEnabled: Schema.optional(Schema.Boolean),
  /** Explicit consent for sending a media request from one provider to another. */
  crossProviderImageConsent: Schema.optional(CrossProviderImageConsentSettings),
  /** Takes effect when the engine next starts; `auto` when unset. */
  embeddingDevice: Schema.optional(EmbeddingChoice),
  gpuCheck: Schema.optional(GpuCheck),
  /** `defaultSummaryStartPercent` when unset. */
  summaryStartPercent: Schema.optional(SummaryStartPercent),
  /** `defaultConversationContextStrategy` when unset. Read via `ContextStrategies`. */
  contextStrategy: Schema.optional(ConversationContextStrategyId),
  /** Half the CPU cores (1 to 4) when unset; read via `BoardSettings`. */
  goalTaskConcurrency: Schema.optional(GoalTaskConcurrency),
  /** The planner's model; the selected model when unset. Read via `ActiveProvider.selectedFor`. */
  plannerModel: Schema.optional(ModelSelection),
  /** The Goal task agent's model; the selected model when unset. */
  goalTaskAgentModel: Schema.optional(ModelSelection),
  /** The verifier's model; the selected model when unset. */
  verifierModel: Schema.optional(ModelSelection),
  /** The model that picks find_skill's results among the search's; off when unset. */
  skillSelectionModel: Schema.optional(ModelSelection),
  /** The improvement interpreter's model; the selected model when unset. */
  improvementModel: Schema.optional(ModelSelection),
  /** Also search other projects' memory (those not excluded). Off when unset. */
  crossProjectMemorySearch: Schema.optional(Schema.Boolean),
  /** Send defects to the developer's Discord webhook when one is set. On when unset. */
  defectReports: Schema.optional(Schema.Boolean),
});
export type Settings = typeof Settings.Type;

export const GlobalSettingsFailedReason = Schema.TaggedUnion({
  MissingFile: {},
  ReadFailed: {},
  WriteFailed: {},
  InvalidSettings: {},
});

export class GlobalSettingsFailed extends Schema.TaggedError<
  GlobalSettingsFailed,
  { readonly brand: unique symbol }
>()("GlobalSettingsFailed", {
  operation: Schema.Literals(["read", "write"]),
  reason: GlobalSettingsFailedReason,
  cause: Schema.Defect(),
}) {}

const make = Effect.gen(function* () {
  const storage = yield* EngineDataDirectory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(storage.path, "config.json");

  const updates = Semaphore.makeUnsafe(1);
  const jsonSettings = Schema.fromJsonString(Settings, { space: 2 });
  const storedFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
  const invalidSettings = (cause: Schema.SchemaError) =>
    GlobalSettingsFailed.make({
      operation: "read",
      reason: GlobalSettingsFailedReason.cases.InvalidSettings.make({}),
      cause,
    });
  const write = (settings: Settings) =>
    Effect.gen(function* () {
      const json = yield* Schema.encodeEffect(jsonSettings)(settings).pipe(
        Effect.mapError((cause) =>
          GlobalSettingsFailed.make({
            operation: "write",
            reason: GlobalSettingsFailedReason.cases.InvalidSettings.make({}),
            cause,
          }),
        ),
      );
      const temporary = `${file}.${process.pid}.tmp`;
      yield* Effect.acquireUseRelease(
        fs.makeDirectory(storage.path, { recursive: true, mode: 0o700 }),
        () =>
          fs
            .writeFileString(temporary, `${json}\n`, { mode: 0o600 })
            .pipe(Effect.andThen(fs.rename(temporary, file))),
        () => fs.remove(temporary, { force: true }),
      ).pipe(
        Effect.uninterruptible,
        Effect.mapError((cause) =>
          GlobalSettingsFailed.make({
            operation: "write",
            reason: GlobalSettingsFailedReason.cases.WriteFailed.make({}),
            cause,
          }),
        ),
      );
      return settings;
    });
  const read = Effect.gen(function* () {
    const json = yield* fs.readFileString(file).pipe(
      Effect.mapError((cause) =>
        GlobalSettingsFailed.make({
          operation: "read",
          reason: Predicate.isTagged(cause.reason, "NotFound")
            ? GlobalSettingsFailedReason.cases.MissingFile.make({})
            : GlobalSettingsFailedReason.cases.ReadFailed.make({}),
          cause,
        }),
      ),
      Effect.catchReason("GlobalSettingsFailed", "MissingFile", () => Effect.succeed(null)),
    );
    if (json === null) return {};
    const inFile = yield* Schema.decodeEffect(storedFile)(json).pipe(
      Effect.mapError(invalidSettings),
    );
    const underOldNames = EffectRecord.filter(inFile, (_, name) =>
      HashMap.has(renamedSettings, name),
    );
    const stored = {
      ...EffectRecord.mapKeys(underOldNames, (name) =>
        Option.getOrElse(HashMap.get(renamedSettings, name), () => name),
      ),
      ...inFile,
    };
    const migratedGpuCheck = legacyGpuCheck(inFile.gpuCheck);
    const settings = yield* Option.match(migratedGpuCheck, {
      onNone: () => Effect.succeed(stored),
      onSome: (gpuCheck) =>
        Effect.map(Schema.encodeEffect(GpuCheck)(gpuCheck), (encoded) => ({
          ...stored,
          gpuCheck: encoded,
        })),
    }).pipe(Effect.flatMap(Schema.decodeEffect(Settings)), Effect.mapError(invalidSettings));
    // A model with an effort but no provider is a setting of releases before providers: OpenAI's.
    const legacyProvider =
      isTruthy(settings.model) &&
      isTruthy(settings.reasoningEffort) &&
      settings.provider === undefined;
    // An older file is written back once, so later reads take the current form only.
    return !EffectRecord.isEmptyRecord(underOldNames) ||
      Option.isSome(migratedGpuCheck) ||
      legacyProvider
      ? yield* write(legacyProvider ? { ...settings, provider: "openai" } : settings)
      : settings;
  });
  return {
    read: updates.withPermit(read),
    /** Merges and writes atomically, so a crash never leaves half a config file. */
    update: (patch: Partial<Settings>) =>
      updates.withPermit(
        Effect.gen(function* () {
          const current = yield* read;
          return yield* write({ ...current, ...patch });
        }),
      ),
  };
});

export type GlobalSettingsApi = Effect.Success<typeof make>;

/** `<storage>/config.json`. */
export class GlobalSettings extends Context.Service<GlobalSettings, GlobalSettingsApi>()(
  "memory-agent/settings/global/GlobalSettings",
) {
  static readonly layer = Layer.effect(GlobalSettings, make).pipe(
    Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
  );
}
