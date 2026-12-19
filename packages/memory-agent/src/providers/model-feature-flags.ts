import { Function as EffectFunction } from "effect";
import { Context, Data, Effect, HashSet, Layer, Option, Record, Schema } from "effect";
import { failedReasons } from "./failed-checks.ts";
import {
  GlobalConfig,
  GlobalConfigFailed,
  type GlobalConfigApi,
  type ModelFeatureFlagSettings,
} from "../config/global-config.ts";
import type { ProviderId } from "./contracts.ts";

export type ModelFeatureFlagScope = Data.TaggedEnum<{
  global: {};
  provider: { readonly provider: ProviderId };
  capability: { readonly capability: string };
  model: {
    readonly provider: ProviderId;
    readonly model: string;
    readonly capability: string;
  };
  route: { readonly route: string };
}>;
export const ModelFeatureFlagScope = Data.taggedEnum<ModelFeatureFlagScope>();
export interface ModelFeatureFlagQuery {
  readonly provider: ProviderId;
  readonly capability: string;
  readonly model?: string;
  readonly route?: string;
}
export interface ModelFeatureFlagDecision {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  readonly settingsVersion: 1 | null;
}
const UnknownCapability = Schema.TaggedStruct("UnknownCapability", {});
export class UnknownModelFeatureCapability extends Schema.TaggedError<
  UnknownModelFeatureCapability,
  { readonly brand: unique symbol }
>()("UnknownModelFeatureCapability", {
  capability: Schema.String,
  reason: UnknownCapability,
}) {}
const SettingsFailed = Schema.TaggedStruct("SettingsFailed", {});
export class ModelFeatureFlagStoreFailed extends Schema.TaggedError<
  ModelFeatureFlagStoreFailed,
  { readonly brand: unique symbol }
>()("ModelFeatureFlagStoreFailed", {
  operation: Schema.Literals(["read", "write"]),
  reason: SettingsFailed,
  cause: GlobalConfigFailed,
}) {}

const emptySettings = (): ModelFeatureFlagSettings => ({
  version: 1,
  global: false,
  providers: {},
  capabilities: {},
  models: {},
  routes: {},
});
const modelKey = (provider: ProviderId, model: string) => `${provider}:${model}`;

export const decideModelFeatureFlag: {
  (
    query: ModelFeatureFlagQuery,
    known: HashSet.HashSet<string>,
  ): (
    settings: ModelFeatureFlagSettings | undefined,
  ) => ReturnType<typeof decideModelFeatureFlagBody>;
} & typeof decideModelFeatureFlagBody = EffectFunction.dual(3, decideModelFeatureFlagBody);
function decideModelFeatureFlagBody(
  settings: ModelFeatureFlagSettings | undefined,
  query: ModelFeatureFlagQuery,
  known: HashSet.HashSet<string>,
): ModelFeatureFlagDecision {
  const reasons = [
    ...failedReasons([[!HashSet.has(known, query.capability), "unknown_capability"]]),
    ...Option.match(Option.fromUndefinedOr(settings), {
      onNone: () => ["settings_missing"],
      onSome: (configured) =>
        failedReasons([
          [!configured.global, "global_disabled"],
          [!configured.providers[query.provider], "provider_disabled"],
          [!configured.capabilities[query.capability], "capability_disabled"],
          [
            query.model !== undefined &&
              Record.get(configured.models, modelKey(query.provider, query.model)).pipe(
                Option.flatMap((capabilities) => Record.get(capabilities, query.capability)),
                Option.contains(false),
              ),
            "model_disabled",
          ],
          [
            query.route !== undefined &&
              Option.contains(Record.get(configured.routes, query.route), false),
            "route_disabled",
          ],
        ]),
    }),
  ];
  return Object.freeze({
    allowed: reasons.length === 0,
    reasons: Object.freeze(reasons),
    settingsVersion: settings?.version ?? null,
  });
}

const storeFailure = (operation: "read" | "write") => (cause: GlobalConfigFailed) =>
  ModelFeatureFlagStoreFailed.make({ operation, reason: SettingsFailed.make({}), cause });
export interface ModelFeatureFlagsApi {
  readonly read: Effect.Effect<ModelFeatureFlagSettings, ModelFeatureFlagStoreFailed>;
  readonly decide: (
    query: ModelFeatureFlagQuery,
  ) => Effect.Effect<
    ModelFeatureFlagDecision,
    UnknownModelFeatureCapability | ModelFeatureFlagStoreFailed
  >;
  readonly set: (
    scope: ModelFeatureFlagScope,
    enabled: boolean,
  ) => Effect.Effect<ModelFeatureFlagSettings, ModelFeatureFlagStoreFailed>;
}
export const makeModelFeatureFlags: {
  (
    capabilities: Iterable<string>,
  ): (config: GlobalConfigApi) => ReturnType<typeof makeModelFeatureFlagsBody>;
} & typeof makeModelFeatureFlagsBody = EffectFunction.dual(2, makeModelFeatureFlagsBody);
function makeModelFeatureFlagsBody(
  config: GlobalConfigApi,
  capabilities: Iterable<string>,
): ModelFeatureFlagsApi {
  const known = HashSet.fromIterable(capabilities);
  const read = config.read.pipe(
    Effect.mapBoth({
      onSuccess: (settings) => settings.modelFeatureFlags ?? emptySettings(),
      onFailure: storeFailure("read"),
    }),
  );
  return {
    read,
    decide: (query) =>
      HashSet.has(known, query.capability)
        ? Effect.map(read, (settings) => decideModelFeatureFlag(settings, query, known))
        : Effect.fail(
            UnknownModelFeatureCapability.make({
              capability: query.capability,
              reason: UnknownCapability.make({}),
            }),
          ),
    set: (scope, enabled) =>
      Effect.flatMap(read, (current) => {
        const next = ModelFeatureFlagScope.$match(scope, {
          global: (): ModelFeatureFlagSettings => ({ ...current, global: enabled }),
          provider: (scope): ModelFeatureFlagSettings => ({
            ...current,
            providers: { ...current.providers, [scope.provider]: enabled },
          }),
          capability: (scope): ModelFeatureFlagSettings => ({
            ...current,
            capabilities: { ...current.capabilities, [scope.capability]: enabled },
          }),
          model: (scope): ModelFeatureFlagSettings => {
            const key = modelKey(scope.provider, scope.model);
            return {
              ...current,
              models: {
                ...current.models,
                [key]: { ...current.models[key], [scope.capability]: enabled },
              },
            };
          },
          route: (scope): ModelFeatureFlagSettings => ({
            ...current,
            routes: { ...current.routes, [scope.route]: enabled },
          }),
        });
        return config
          .update({ modelFeatureFlags: next })
          .pipe(Effect.as(next), Effect.mapError(storeFailure("write")));
      }),
  };
}
export class ModelFeatureFlags extends Context.Service<ModelFeatureFlags, ModelFeatureFlagsApi>()(
  "memory-agent/providers/model-feature-flags/ModelFeatureFlags",
) {
  static readonly layer = (capabilities: Iterable<string>) =>
    Layer.effect(
      ModelFeatureFlags,
      Effect.map(GlobalConfig, (config) => makeModelFeatureFlags(config, capabilities)),
    );
  static readonly layerFrom = (api: ModelFeatureFlagsApi) => Layer.succeed(ModelFeatureFlags, api);
}
