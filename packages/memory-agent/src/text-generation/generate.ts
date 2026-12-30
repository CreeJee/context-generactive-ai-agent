import { Array as Arr, Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { JsonValue } from "../json.ts";
import { singleAnswer } from "../model/single-call.ts";
import { ActiveProvider } from "../providers/active-provider.ts";
import { AuthConnectionState } from "../providers/contracts.ts";
import { logFailure } from "../runtime/logged-failures.ts";
import { jsonSchemaIssues } from "../tools/input-repair.ts";
import type { TextGenerationImage, TextGenerationRequest } from "./contracts.ts";

/** Standing instructions for one generation: the request is the user's message. */
const generationInstructions = (schema: TextGenerationRequest["schema"]) =>
  `You answer one request from an engine, such as writing a commit message, a pull request, a branch name or a title. The user's message is the request and the material to work from. Do not use tools, ask questions or explain.

Reply with a single JSON value that matches this JSON Schema, and nothing else: no prose and no code fence.
${JSON.stringify(schema)}`;

/** How long a generation may take, from reading the model's model list to the model's last word. */
const generationTimeout = "2 minutes";
/** The most mismatches a refusal names. */
const maxIssues = 20;

const decodeJson = Schema.decodeOption(Schema.fromJsonString(JsonValue));

/**
 * The JSON the answer holds: the whole answer, the inside of a code fence around it, or the text
 * from its first `{` to its last `}`.
 */
const answerJson = (text: string) => {
  const unfenced = text
    .trim()
    .replace(/^```(?:json)?\s*/u, "")
    .replace(/\s*```$/u, "");
  return decodeJson(unfenced).pipe(
    Option.orElse(() =>
      decodeJson(unfenced.slice(unfenced.indexOf("{"), unfenced.lastIndexOf("}") + 1)),
    ),
  );
};

/** The answer's JSON when it matches `schema`; otherwise what is wrong, as the validator says it. */
const matching = (schema: TextGenerationRequest["schema"], text: string) =>
  Option.match(answerJson(text), {
    onNone: () =>
      Effect.fail({
        error: "output_schema_mismatch",
        issues: ["#: The answer is not JSON."],
      } as const),
    onSome: (value) =>
      Option.match(jsonSchemaIssues({ schema, value }), {
        onNone: () => Effect.succeed(value),
        onSome: (issues) =>
          Effect.fail({
            error: "output_schema_mismatch",
            issues: issues.slice(0, maxIssues),
          } as const),
      }),
  });

const imagePart = ({ mimeType, data }: TextGenerationImage) => ({
  type: "image" as const,
  source: { type: "data" as const, value: data, mimeType },
});

const make = Effect.gen(function* () {
  const active = yield* ActiveProvider;
  const crypto = yield* SecureRandom.SecureRandom;

  /** The engine's selected model; refused when there is none. */
  const globalSelection = Effect.flatMap(active.selected, (selected) =>
    Effect.fromOption(
      Option.fromNullishOr(selected),
      () => ({ error: "model_selection_required" }) as const,
    ),
  );

  return {
    /**
     * One answer of the model `request` names, or of the engine's selected model, with no tools, no
     * memory and no conversation kept. The answer is decoded as JSON and checked against the
     * request's JSON Schema. Refusals are the engine API's: the provider or model cannot run, the
     * provider is signed out, its model list could not be read, the model failed, did not finish in
     * time, or answered something the schema does not take.
     */
    generate: Effect.fn("TextGeneration.generate")(
      function* (request: TextGenerationRequest) {
        const selection = yield* Option.match(Option.fromUndefinedOr(request.model), {
          onNone: () => globalSelection,
          onSome: Effect.succeed,
        });
        const { services } = yield* active.resolve(selection);
        const auth = yield* services.auth.status;
        yield* Effect.when(
          Effect.fail({ error: "login_required", auth } as const),
          Effect.succeed(!AuthConnectionState.$is("signed-in")(auth)),
        );
        // A model the caller names must be one its provider lists with that effort.
        yield* Effect.when(active.checked(selection), Effect.succeed(request.model !== undefined));
        const images = yield* Arr.match(request.images ?? [], {
          onEmpty: () => Effect.succeed([]),
          onNonEmpty: (given) =>
            Effect.map(services.models.acceptsImages(selection.model), (reads) =>
              reads ? given.map(imagePart) : [],
            ),
        });
        const threadId = yield* crypto.uuidV4();
        const answer = yield* singleAnswer({
          runtime: services.runtime,
          selection,
          threadId,
          system: generationInstructions(request.schema),
          prompt: request.prompt,
          images,
        });
        return yield* matching(request.schema, answer.text);
      },
      Effect.catchTags({
        ProviderUnavailable: ({ provider }) =>
          Effect.fail({ error: "provider_unavailable", provider } as const),
        ProviderOperationFailed: () => Effect.fail({ error: "model_list_failed" } as const),
        ModelUnavailable: ({ provider, model, reasoningEffort }) =>
          Effect.fail({
            error: "model_unavailable",
            provider,
            model,
            reasoningEffort: reasoningEffort ?? null,
          } as const),
        AiError: (failure) =>
          logFailure("Text generation failed")(failure).pipe(
            Effect.andThen(Effect.fail({ error: "text_generation_failed" } as const)),
          ),
      }),
      Effect.timeoutOrElse({
        duration: generationTimeout,
        orElse: () => Effect.fail({ error: "text_generation_timeout" } as const),
      }),
    ),
  };
});

/** One model call that answers JSON in a shape the caller gives, for editors' text generation. */
export class TextGeneration extends Context.Service<TextGeneration, Effect.Success<typeof make>>()(
  "memory-agent/text-generation/generate/TextGeneration",
) {
  static readonly layer = Layer.effect(TextGeneration, make);
}
