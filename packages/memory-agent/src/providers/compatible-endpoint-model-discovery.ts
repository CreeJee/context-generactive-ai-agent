import { Function as EffectFunction } from "effect";
import { Array as EffectArray, Option, Schema } from "effect";
import { optionalProperty } from "../optional-property.ts";
import { CompatibleEndpointReasoning } from "./compatible-endpoint-settings.ts";

const ReasoningMetadata = Schema.Struct({
  allowed_options: Schema.Array(Schema.NonEmptyString),
  default: Schema.optional(Schema.NonEmptyString),
});
export const CompatibleEndpointModelPage = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      owned_by: Schema.optional(Schema.Unknown),
      supported_parameters: Schema.optional(Schema.Unknown),
      capabilities: Schema.optional(Schema.Unknown),
      /** The input kinds the endpoint advertises, as llama.cpp and OpenRouter publish them. */
      architecture: Schema.optional(
        Schema.Struct({
          input_modalities: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
      /** The longest request vLLM serves for the model. */
      max_model_len: Schema.optional(Schema.Unknown),
      /** llama.cpp's server details; `n_ctx` is the context one request slot serves. */
      meta: Schema.optional(Schema.Unknown),
      /** The model's context length, as OpenRouter publishes it. */
      context_length: Schema.optional(Schema.Unknown),
    }),
  ),
});
type CompatibleEndpointModelEntry = (typeof CompatibleEndpointModelPage.Type)["data"][number];
type ReasoningLevels = Omit<typeof CompatibleEndpointReasoning.Type, "source" | "model">;

const ChatReasoningEffort = Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh"]);
const isChatReasoningEffort = Schema.is(ChatReasoningEffort);

/**
 * Servers that name themselves in `owned_by` without publishing levels, and the levels their own
 * source accepts for every model they run. Strata: `serve/frontend.py`
 * `EFFORT` of Niko1221/Strata.
 */
const KnownServer = Schema.Literals(["strata"]);
const knownServerEfforts = {
  strata: ["none", "low", "medium", "high"],
} satisfies Record<typeof KnownServer.Type, readonly (typeof ChatReasoningEffort.Type)[]>;

const decodeCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({ reasoning: ReasoningMetadata }),
);
const decodeKnownServer = Schema.decodeUnknownOption(KnownServer);
const decodeParameters = Schema.decodeUnknownOption(Schema.Array(Schema.String));

/** The levels the model list publishes for the model. */
const publishedLevels = (entry: CompatibleEndpointModelEntry): Option.Option<ReasoningLevels> =>
  Option.map(decodeCapabilities(entry.capabilities), ({ reasoning }) => ({
    options: EffectArray.dedupe(reasoning.allowed_options.filter(isChatReasoningEffort)),
    ...optionalProperty("default", reasoning.default),
  }));

/** The levels a known server's own source fixes, when the model list names that server. */
const knownServerLevels = (entry: CompatibleEndpointModelEntry): Option.Option<ReasoningLevels> =>
  Option.map(decodeKnownServer(entry.owned_by), (server) => ({
    options: knownServerEfforts[server],
  }));

/** Parameter support does not enumerate valid levels or establish their wire mapping. */
const parameterSupport = (entry: CompatibleEndpointModelEntry): Option.Option<ReasoningLevels> =>
  decodeParameters(entry.supported_parameters).pipe(
    Option.filter((parameters) =>
      parameters.some((parameter) => parameter === "reasoning" || parameter === "reasoning_effort"),
    ),
    Option.as({ options: [] }),
  );

/** Only explicit model-list extensions or a known server's levels establish reasoning controls. */
export const readCompatibleEndpointReasoning: {
  (
    page: typeof CompatibleEndpointModelPage.Type,
  ): (model: string) => ReturnType<typeof readCompatibleEndpointReasoningBody>;
} & typeof readCompatibleEndpointReasoningBody = EffectFunction.dual(
  2,
  readCompatibleEndpointReasoningBody,
);
function readCompatibleEndpointReasoningBody(
  model: string,
  page: typeof CompatibleEndpointModelPage.Type,
): typeof CompatibleEndpointReasoning.Type | undefined {
  return Option.fromNullishOr(page.data.find((candidate) => candidate.id === model)).pipe(
    Option.flatMap((entry) =>
      publishedLevels(entry).pipe(
        Option.orElse(() => knownServerLevels(entry)),
        Option.orElse(() => parameterSupport(entry)),
      ),
    ),
    Option.map((levels) => ({ source: "models" as const, model, ...levels })),
    Option.getOrUndefined,
  );
}

/**
 * Whether the model list advertises image input for the model: `architecture.input_modalities`
 * containing `"image"` (llama.cpp, OpenRouter). A list without the field reports nothing.
 */
export const readCompatibleEndpointImageInput =
  (page: typeof CompatibleEndpointModelPage.Type) =>
  (model: string): boolean | undefined =>
    Option.fromNullishOr(page.data.find((candidate) => candidate.id === model)).pipe(
      Option.flatMap((entry) => Option.fromNullishOr(entry.architecture?.input_modalities)),
      Option.map((modalities: ReadonlyArray<string>) =>
        modalities.some((modality) => modality === "image" || modality === "vision"),
      ),
      Option.getOrUndefined,
    );

/** A context window a model can be registered with; a value outside it says nothing. */
const ListedContextWindow = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThanOrEqualTo(1024), Schema.isLessThanOrEqualTo(10_000_000)),
);
const decodeContextWindow = Schema.decodeUnknownOption(ListedContextWindow);
const decodeLlamaCppMeta = Schema.decodeUnknownOption(
  Schema.Struct({ n_ctx: ListedContextWindow }),
);

/**
 * The context window the model list publishes for an entry: vLLM's `max_model_len`, llama.cpp's
 * `meta.n_ctx` (not `n_ctx_train`, which the server may not serve), or OpenRouter's
 * `context_length`. An entry without these fields reports nothing.
 */
export const readCompatibleEndpointContextWindow = (
  entry: CompatibleEndpointModelEntry,
): number | undefined =>
  decodeContextWindow(entry.max_model_len).pipe(
    Option.orElse(() => Option.map(decodeLlamaCppMeta(entry.meta), ({ n_ctx }) => n_ctx)),
    Option.orElse(() => decodeContextWindow(entry.context_length)),
    Option.getOrUndefined,
  );
