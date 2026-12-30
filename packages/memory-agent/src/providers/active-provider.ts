import { msg } from "@lingui/core/runtime-macro";
import { isTruthy } from "../truthy.ts";
import { i18n } from "../i18n.ts";
import { Array as Arr, Context, Effect, Layer, Option, Predicate } from "effect";
import { GlobalSettings, type Settings } from "../settings/global.ts";
import {
  AuthConnectionState,
  type ModelRole,
  ModelUnavailable,
  type ModelSelection,
  type ProviderId,
  type ProviderServices,
} from "./contracts.ts";
import { ProviderRegistry } from "./registry.ts";

/** Where each role's own model is kept in the global settings. */
const roleModelKeys = {
  planner: "plannerModel",
  goalTaskAgent: "goalTaskAgentModel",
  verifier: "verifierModel",
  improvement: "improvementModel",
  skillSelection: "skillSelectionModel",
} as const satisfies Record<ModelRole, keyof Settings>;

export interface ResolvedProvider {
  readonly selection: ModelSelection;
  readonly services: ProviderServices;
}

/** An unreachable provider, shown as its login state. */
const authUnavailable = msg`제공자 로그인 상태를 확인하지 못했습니다.`;

const make = Effect.gen(function* () {
  const config = yield* GlobalSettings;
  const registry = yield* ProviderRegistry;

  const provider = Effect.map(config.read, (settings): ProviderId => settings.provider ?? "openai");
  const selected = Effect.flatMap(config.read, (settings) =>
    isTruthy(settings.provider)
      ? Effect.flatMap(registry.get(settings.provider), ({ models }) => models.selected)
      : Effect.succeed(null),
  );

  /** A role's own model, or null when the user chose none. */
  const chosenFor = (role: ModelRole) =>
    Effect.map(config.read, (settings) => settings[roleModelKeys[role]] ?? null);
  /** The model a plain chat conversation runs on: its own when set, else the engine's selected model. */
  const forConversation = (conversationModel: ModelSelection | null) =>
    Option.match(Option.fromNullishOr(conversationModel), {
      onNone: () => selected,
      onSome: Effect.succeed,
    });
  /**
   * The model a role runs on: its own when the user chose one, else `conversationModel` when
   * given (the conversation's own model), else the selected model. The skill selection model is the
   * exception: unset turns it off, so it reads `chosenFor` itself.
   */
  const selectedFor = (
    role: Exclude<ModelRole, "skillSelection">,
    conversationModel: ModelSelection | null = null,
  ) =>
    Effect.filterOrElse(chosenFor(role), Predicate.isNotNull, () =>
      forConversation(conversationModel),
    );
  /** Fails unless the selection's provider lists that model with that effort. */
  const checked = Effect.fn("ActiveProvider.checked")(function* (selection: ModelSelection) {
    const { models } = yield* registry.configurationOf(selection);
    yield* Effect.fromOption(
      Arr.findFirst(
        yield* models.list,
        (model) =>
          model.id === selection.model &&
          model.supportedReasoningEfforts.includes(selection.reasoningEffort),
      ),
      () => ModelUnavailable.make(selection),
    );
    return selection;
  });
  /**
   * Saves a role's model after checking the provider lists it with that effort. null clears it: a
   * Goal's role goes back to the selected model and the skill selection model is off. The global selection
   * is not touched.
   */
  const chooseFor = Effect.fn("ActiveProvider.chooseFor")(function* (
    role: ModelRole,
    selection: ModelSelection | null,
  ) {
    if (selection !== null) yield* checked(selection);
    yield* config.update({ [roleModelKeys[role]]: selection ?? undefined });
    return selection;
  });

  const resolve = (selection: ModelSelection) =>
    Effect.gen(function* () {
      const configuration = yield* registry.configurationOf(selection);
      const runtime = yield* registry.runtime(selection);
      return {
        selection,
        services: { ...configuration, runtime },
      } satisfies ResolvedProvider;
    });

  const authFor = (provider: ProviderId) =>
    Effect.flatMap(registry.get(provider), ({ auth }) => auth.status).pipe(
      // An unreachable provider is reported as its auth state; chat callers branch on the status.
      Effect.catchTag(["ProviderUnavailable", "ProviderOperationFailed"], () =>
        Effect.succeed(
          AuthConnectionState.error({
            provider,
            message: i18n._(authUnavailable),
          }),
        ),
      ),
    );

  return {
    provider,
    selected,
    forConversation,
    chosenFor,
    selectedFor,
    chooseFor,
    checked,
    resolve,
    models: (selection: ModelSelection) =>
      Effect.map(resolve(selection), ({ services }) => services.models),
    runtime: (selection: ModelSelection) =>
      Effect.map(resolve(selection), ({ services }) => services.runtime),
    authFor,
    auth: (selection: ModelSelection) => authFor(selection.provider),
  };
});

/** Resolves the saved provider/model pair without silently falling back to another provider. */
export class ActiveProvider extends Context.Service<ActiveProvider, Effect.Success<typeof make>>()(
  "memory-agent/providers/active-provider/ActiveProvider",
) {
  static readonly layer = Layer.effect(ActiveProvider, make);
}
