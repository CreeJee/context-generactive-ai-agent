import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { msg } from "@lingui/core/runtime-macro";
import { Match, Option } from "effect";
import { i18n } from "../i18n.ts";
import { optionalProperty } from "../optional-property.ts";
import type { ModelCatalog, SessionModel } from "./app-api.ts";

/**
 * The ids of the config options the bridge offers. The effort option is not the t3code fork's
 * `effort`: that fork sets the model itself over the app's HTTP API, and would otherwise send its
 * own effort choice here too.
 */
export const modelOptionId = "model";
export const effortOptionId = "reasoning_effort";

const compatibleProvider = "openai-compatible";

/** One model a conversation may run on, as an editor's model picker offers it. */
export interface OfferedModel {
  /**
   * The picker's value: the model's id, after its endpoint's for a compatible one, as the t3code
   * fork names the app's models.
   */
  readonly value: string;
  readonly name: string;
  readonly provider: string;
  /** The compatible endpoint the model is registered on; none for a subscription's model. */
  readonly account: string | undefined;
  readonly model: string;
  readonly defaultEffort: string;
  readonly efforts: ReadonlyArray<string>;
}

/**
 * A catalog's models as the picker offers them. A compatible endpoint's models carry the endpoint
 * in their value and its label in their name, since two endpoints can list the same model.
 */
export const offeredModels = (options: {
  readonly catalog: ModelCatalog;
  readonly endpoint: Option.Option<{ readonly id: string; readonly label: string }>;
}): ReadonlyArray<OfferedModel> =>
  options.catalog.models.map((model) => {
    const endpoint = Option.getOrUndefined(options.endpoint);
    return {
      value: endpoint === undefined ? model.id : `${endpoint.id}:${model.id}`,
      name: endpoint === undefined ? model.displayName : `${model.displayName} (${endpoint.label})`,
      provider: model.provider,
      account: endpoint?.id,
      model: model.id,
      defaultEffort: model.defaultReasoningEffort,
      efforts: model.supportedReasoningEfforts,
    };
  });

const offers = (offered: OfferedModel, model: SessionModel) =>
  offered.provider === model.provider &&
  offered.model === model.model &&
  (offered.account === undefined || offered.account === model.account);

const effortName = (effort: string, compatible: boolean) =>
  compatible && effort === "default"
    ? i18n._(
        msg({
          message: "서버 기본값",
          comment: "Reasoning effort option: whatever the endpoint server uses by default",
        }),
      )
    : i18n._(
        msg({
          message: `추론 ${effort}`,
          comment: "Reasoning effort option; effort is the level id, such as low or high",
        }),
      );

/**
 * The model and effort pickers of a conversation that runs on `current`: none without a current
 * model. A current model no catalog listed is offered too, so the picker shows what runs. The
 * effort picker shows only for a model with more than one effort.
 */
export const modelOptions = (options: {
  readonly models: ReadonlyArray<OfferedModel>;
  readonly current: Option.Option<SessionModel>;
}): Array<SessionConfigOption> =>
  Option.match(options.current, {
    onNone: () => [],
    onSome: (current) => {
      const listed = options.models.find((offered) => offers(offered, current));
      const shown: OfferedModel = listed ?? {
        value:
          current.provider === compatibleProvider && current.account !== undefined
            ? `${current.account}:${current.model}`
            : current.model,
        name: current.model,
        provider: current.provider,
        account: current.account,
        model: current.model,
        defaultEffort: current.reasoningEffort,
        efforts: [current.reasoningEffort],
      };
      const efforts = shown.efforts.includes(current.reasoningEffort)
        ? shown.efforts
        : [...shown.efforts, current.reasoningEffort];
      const compatible = shown.provider === compatibleProvider;
      return [
        {
          id: modelOptionId,
          name: i18n._(
            msg({ message: "모델", comment: "Name of the model picker an editor shows" }),
          ),
          category: "model",
          type: "select",
          currentValue: shown.value,
          options: (listed === undefined ? [...options.models, shown] : options.models).map(
            ({ value, name }) => ({ value, name }),
          ),
        },
        ...(efforts.length > 1
          ? [
              {
                id: effortOptionId,
                name: i18n._(
                  msg({ message: "추론 강도", comment: "Picker of the model's reasoning effort" }),
                ),
                category: "thought_level",
                type: "select",
                currentValue: current.reasoningEffort,
                options: efforts.map((effort) => ({
                  value: effort,
                  name: effortName(effort, compatible),
                })),
              } satisfies SessionConfigOption,
            ]
          : []),
      ];
    },
  });

/**
 * The model a picked value runs the conversation on, from the one it runs on now: another model
 * starts on its default effort. None for an option or value the pickers did not offer.
 */
export const pickedModel = (options: {
  readonly configId: string;
  readonly value: string;
  readonly models: ReadonlyArray<OfferedModel>;
  readonly current: Option.Option<SessionModel>;
}): Option.Option<SessionModel> => {
  const { value, models, current } = options;
  return Match.value(options.configId).pipe(
    Match.when(modelOptionId, () =>
      Option.map(
        Option.fromNullishOr(models.find((offered) => offered.value === value)),
        (offered): SessionModel => ({
          provider: offered.provider,
          ...optionalProperty("account", offered.account),
          model: offered.model,
          reasoningEffort: Option.getOrElse(
            Option.map(
              Option.filter(current, (now) => offers(offered, now)),
              (now) => now.reasoningEffort,
            ),
            () => offered.defaultEffort,
          ),
        }),
      ),
    ),
    Match.when(effortOptionId, () =>
      Option.map(
        Option.filter(current, (now) => {
          const listed = models.find((offered) => offers(offered, now));
          return listed === undefined || listed.efforts.includes(value);
        }),
        (now): SessionModel => ({ ...now, reasoningEffort: value }),
      ),
    ),
    Match.orElse(() => Option.none<SessionModel>()),
  );
};
