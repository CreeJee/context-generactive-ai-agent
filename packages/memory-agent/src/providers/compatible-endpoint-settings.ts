import { Array as EffectArray, Effect, Function as EffectFunction, Option, Schema } from "effect";
import type { ProviderModel } from "./contracts.ts";
import { jsonTagged } from "../json-tagged-union.ts";

/** Used when the server never reports the model's real context window. */
const COMPATIBLE_ENDPOINT_DEFAULT_CONTEXT_WINDOW = 32_000;

/**
 * The `max_tokens` a request sends; `null` sends none, so the server's own limit applies. Reasoning
 * models count their reasoning against it.
 */
const CompatibleEndpointOutputBudget = Schema.NullOr(Schema.Int);

/** Tokens a request keeps free for the reply; none when the output is unlimited. */
export const reservedOutput = (outputBudget: number | null) => outputBudget ?? 0;

// Optional in the encoded payload, but always present after decoding: the key-default
// keeps `Type` required so consumers never have to re-guard a value that cannot be absent.
const CompatibleEndpointContextWindow = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(100_000_000),
).pipe(
  Schema.withDecodingDefaultTypeKey(Effect.succeed(COMPATIBLE_ENDPOINT_DEFAULT_CONTEXT_WINDOW)),
);

export const CompatibleEndpointReasoning = Schema.Struct({
  source: Schema.Literal("models"),
  model: Schema.NonEmptyString,
  options: Schema.Array(Schema.NonEmptyString),
  default: Schema.optional(Schema.NonEmptyString),
});

/**
 * Reasoning efforts the user wrote for a model: the `reasoning_effort` values the picker offers as
 * written, and the one a new conversation starts on. `default` absent starts on the server's own.
 */
export const CompatibleEndpointReasoningLevels = Schema.Struct({
  options: Schema.Array(Schema.NonEmptyString),
  default: Schema.optional(Schema.NonEmptyString),
});
export type CompatibleEndpointReasoningLevels = typeof CompatibleEndpointReasoningLevels.Type;

/** The efforts a model offers when neither the user nor the server named any. */
const standardReasoningEfforts = ["none", "low", "medium", "high"] as const;

/** Where a model's offered efforts come from: the user's list, the server's, or the standard one. */
export type ReasoningEffortsSource = NonNullable<ProviderModel["reasoningEffortsSource"]>;

/** The efforts a model offers, the one a conversation starts on, and where they come from. */
export interface OfferedReasoning extends CompatibleEndpointReasoningLevels {
  readonly source: ReasoningEffortsSource;
}

/** A model's published and user-written reasoning efforts, as accounts store them. */
interface ReasoningSettings {
  readonly reasoning?: typeof CompatibleEndpointReasoning.Type | undefined;
  readonly userReasoning?: CompatibleEndpointReasoningLevels | undefined;
}

/**
 * The efforts a model offers: the user's list, else the server's non-empty one, else the standard
 * efforts, which no one said the server accepts.
 */
export const offeredReasoning: {
  (modelId: string): (model: ReasoningSettings) => OfferedReasoning;
} & typeof offeredReasoningBody = EffectFunction.dual(2, offeredReasoningBody);
function offeredReasoningBody(model: ReasoningSettings, modelId: string): OfferedReasoning {
  return Option.fromUndefinedOr(model.userReasoning).pipe(
    Option.map((levels): OfferedReasoning => ({ source: "user", ...levels })),
    Option.orElse(() =>
      Option.fromUndefinedOr(model.reasoning).pipe(
        Option.filter((published) => published.model === modelId && published.options.length > 0),
        Option.map(({ source: _source, model: _model, ...levels }): OfferedReasoning => ({
          source: "server",
          ...levels,
        })),
      ),
    ),
    Option.getOrElse((): OfferedReasoning => ({
      source: "standard",
      options: standardReasoningEfforts,
    })),
  );
}

const connectionFields = {
  baseUrl: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  contextWindow: CompatibleEndpointContextWindow,
  outputBudget: CompatibleEndpointOutputBudget,
  toolCalling: Schema.Boolean,
};

/** How a model's image input setting was set: the server's model list, or the user. */
const CompatibleEndpointImageInputSource = Schema.Literals(["models", "user"]);
const imageInputFields = {
  /** The model accepts image parts. The server's model list suggested it or the user turned it on. */
  imageInput: Schema.optionalKey(Schema.Boolean),
  /** Where the stored `imageInput` came from; a list-derived one is updated by the next list read. */
  imageInputSource: Schema.optionalKey(CompatibleEndpointImageInputSource),
};
const reasoningFields = {
  /** Reasoning efforts the endpoint's model list published, or its known server accepts, for this model. */
  reasoning: Schema.optional(CompatibleEndpointReasoning),
  /** Reasoning efforts the user wrote; they replace the published ones, and model list reads keep them. */
  userReasoning: Schema.optionalKey(CompatibleEndpointReasoningLevels),
};
/**
 * One endpoint and one of its models, as a run or test uses them. Also the shape of
 * the single endpoint stored before compatible endpoints.
 */
export const CompatibleEndpointConfiguration = Schema.Struct({
  ...connectionFields,
  ...imageInputFields,
  ...reasoningFields,
});
export type CompatibleEndpointConfiguration = typeof CompatibleEndpointConfiguration.Type;

/** A model the user registered on an endpoint. The server may not report any of these limits. */
export const CompatibleEndpointModel = Schema.Struct({
  id: Schema.NonEmptyString,
  contextWindow: CompatibleEndpointContextWindow,
  outputBudget: CompatibleEndpointOutputBudget,
  toolCalling: Schema.Boolean,
  ...imageInputFields,
  ...reasoningFields,
});
export type CompatibleEndpointModel = typeof CompatibleEndpointModel.Type;
export const CompatibleEndpointModelInput = Schema.Struct({
  id: Schema.String,
  contextWindow: Schema.Int,
  outputBudget: CompatibleEndpointOutputBudget,
  toolCalling: Schema.Boolean,
  // Absent leaves the choice unset, so the model list may still suggest it; the UI always
  // sends it when the user touched the setting.
  imageInput: Schema.optionalKey(Schema.Boolean),
  // Absent keeps the user's list; null removes it, so the published or standard efforts apply.
  userReasoning: Schema.optionalKey(Schema.NullOr(CompatibleEndpointReasoningLevels)),
});
export type CompatibleEndpointModelInput = typeof CompatibleEndpointModelInput.Type;

/** Where an endpoint is and how to authenticate. `apiKey` absent keeps the stored key. */
export const CompatibleEndpointConnectionInput = Schema.Struct({
  baseUrl: Schema.String,
  apiKey: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CompatibleEndpointConnectionInput = typeof CompatibleEndpointConnectionInput.Type;

/** The endpoint read from the single pre-account configuration keeps this ID and keychain entry. */
export const LEGACY_COMPATIBLE_ENDPOINT_ID = "default";
export const LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY = "openai-compatible-api-key";

/**
 * One compatible endpoint registered like a subscription account: a name and a credential. Its
 * models are a model list under it, the way a subscription account has a vendor model list.
 */
export const CompatibleEndpoint = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  baseUrl: Schema.NonEmptyString,
  /** Keychain entry holding the key; secrets never go in the config file. */
  credentialEntry: Schema.NonEmptyString,
  models: Schema.Array(CompatibleEndpointModel),
});
export type CompatibleEndpoint = typeof CompatibleEndpoint.Type;
export const CompatibleEndpoints = Schema.Struct({
  /** The endpoint new compatible runs use; absent until an endpoint is added. */
  selected: Schema.optional(Schema.NonEmptyString),
  accounts: Schema.Array(CompatibleEndpoint),
});
export type CompatibleEndpoints = typeof CompatibleEndpoints.Type;

export const compatibleEndpointHostLabel = (baseUrl: string) =>
  URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;

/**
 * Registered endpoints. A config written before accounts holds one `openaiCompatible` endpoint,
 * read here as the selected account with its one model until the next account write replaces it.
 */
export function compatibleEndpointsOf(settings: {
  readonly openaiCompatible?: CompatibleEndpointConfiguration | undefined;
  readonly compatibleEndpoints?: CompatibleEndpoints | undefined;
}): CompatibleEndpoints {
  if (settings.compatibleEndpoints !== undefined) return settings.compatibleEndpoints;
  const legacy = settings.openaiCompatible;
  if (legacy === undefined) return { accounts: [] };
  const { baseUrl, model, ...limits } = legacy;
  return {
    selected: LEGACY_COMPATIBLE_ENDPOINT_ID,
    accounts: [
      {
        id: LEGACY_COMPATIBLE_ENDPOINT_ID,
        label: compatibleEndpointHostLabel(baseUrl),
        baseUrl,
        credentialEntry: LEGACY_COMPATIBLE_ENDPOINT_CREDENTIAL_ENTRY,
        models: [{ id: model, ...limits }],
      },
    ],
  };
}
export const selectedCompatibleEndpoint = (accounts: CompatibleEndpoints) =>
  accounts.accounts.find((account) => account.id === accounts.selected) ?? null;

/** The account and model a compatible choice names. */
export interface CompatibleEndpointChoice {
  readonly account: string;
  readonly model: string;
}

/** Whether the chosen endpoint registered the chosen model with tool calling on. */
export const compatibleEndpointToolCalling: {
  (
    choice: CompatibleEndpointChoice,
  ): (settings: Parameters<typeof compatibleEndpointsOf>[0]) => boolean;
} & typeof compatibleEndpointToolCallingBody = EffectFunction.dual(
  2,
  compatibleEndpointToolCallingBody,
);
function compatibleEndpointToolCallingBody(
  settings: Parameters<typeof compatibleEndpointsOf>[0],
  choice: CompatibleEndpointChoice,
) {
  return (
    compatibleEndpointsOf(settings)
      .accounts.find((account) => account.id === choice.account)
      ?.models.find((model) => model.id === choice.model)?.toolCalling === true
  );
}

/** An endpoint's model joined with its connection, or null when it is not registered there. */
export const compatibleEndpointModel: {
  (modelId: string): (account: CompatibleEndpoint) => CompatibleEndpointConfiguration | null;
} & typeof compatibleEndpointModelBody = EffectFunction.dual(2, compatibleEndpointModelBody);
function compatibleEndpointModelBody(
  account: CompatibleEndpoint,
  modelId: string,
): CompatibleEndpointConfiguration | null {
  return Option.getOrNull(
    Option.map(
      EffectArray.findFirst(account.models, (model) => model.id === modelId),
      ({ id, imageInputSource: _source, ...limits }) => ({
        ...limits,
        baseUrl: account.baseUrl,
        model: id,
      }),
    ),
  );
}

export const CompatibleEndpointStatus = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  baseUrl: Schema.String,
  models: Schema.Array(CompatibleEndpointModel),
  hasApiKey: Schema.Boolean,
  selected: Schema.Boolean,
});
export type CompatibleEndpointStatus = typeof CompatibleEndpointStatus.Type;
export const CompatibleEndpointStatuses = Schema.Struct({
  accounts: Schema.Array(CompatibleEndpointStatus),
});
export type CompatibleEndpointStatuses = typeof CompatibleEndpointStatuses.Type;

/** `/api/accounts` for the compatible provider: its endpoints, tagged by connection kind. */
export const CompatibleEndpointsView = Schema.TaggedStruct(
  "compatible-endpoint",
  CompatibleEndpointStatuses.fields,
).pipe(jsonTagged);
export type CompatibleEndpointsView = typeof CompatibleEndpointsView.Type;
