import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { TextGenerationRequest } from "../../text-generation/contracts.ts";
import { JsonValue } from "../../json.ts";
import { NoStore } from "../no-store.ts";
import { refusalWith, SameSite } from "../refusal.ts";
import {
  LoginRequired,
  ModelListFailed,
  ModelUnavailable,
  SelectedProviderUnavailable,
} from "./providers.ts";

/** No model was named and the engine has none selected; the chat API refuses a run the same way. */
const ModelSelectionRequired = refusalWith({})(412, ["model_selection_required"]);
/** The model call failed; the provider's words stay on the server. */
const TextGenerationFailed = refusalWith({})(502, ["text_generation_failed"]);
/** The answer did not come within the engine's limit. */
const TextGenerationTimeout = refusalWith({})(504, ["text_generation_timeout"]);
/**
 * The answer is not JSON, or not JSON the request's schema takes. `issues` says where and why, as
 * the JSON Schema validator does (`#/title: ...`).
 */
const OutputSchemaMismatch = refusalWith({ issues: Schema.Array(Schema.String) })(422, [
  "output_schema_mismatch",
]);

/** One model call for an editor's text generation (`/api/text-generation`). */
export class TextGenerationGroup extends HttpApiGroup.make("textGeneration")
  .add(
    /**
     * Asks the named model, or the engine's selected one, for one answer in the shape of a JSON
     * Schema, with no tools, no memory and no conversation kept, and answers the JSON. Takes at
     * most two minutes.
     */
    HttpApiEndpoint.post("generate", "/api/text-generation", {
      payload: TextGenerationRequest,
      success: JsonValue,
      error: [
        ModelSelectionRequired,
        SelectedProviderUnavailable,
        LoginRequired,
        ModelListFailed,
        ModelUnavailable,
        TextGenerationFailed,
        TextGenerationTimeout,
        OutputSchemaMismatch,
      ],
    }),
  )
  .middleware(SameSite)
  .middleware(NoStore) {}
