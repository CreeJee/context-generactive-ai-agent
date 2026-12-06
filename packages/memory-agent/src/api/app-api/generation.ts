import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { GenerationRequest } from "../../generation/contracts.ts";
import { JsonValue } from "../../json.ts";
import { NoStore } from "../no-store.ts";
import { refusalWith, SameSite } from "../refusal.ts";
import {
  LoginRequired,
  ModelListFailed,
  ModelUnavailable,
  SelectedProviderUnavailable,
} from "./providers.ts";

/** No model was named and the app has none selected; the chat API refuses a run the same way. */
const ModelSelectionRequired = refusalWith({})(412, ["model_selection_required"]);
/** The model call failed; the provider's words stay on the server. */
const GenerationFailed = refusalWith({})(502, ["generation_failed"]);
/** The answer did not come within the app's limit. */
const GenerationTimeout = refusalWith({})(504, ["generation_timeout"]);
/**
 * The answer is not JSON, or not JSON the request's schema takes. `issues` says where and why, as
 * the JSON Schema validator does (`#/title: ...`).
 */
const OutputSchemaMismatch = refusalWith({ issues: Schema.Array(Schema.String) })(422, [
  "output_schema_mismatch",
]);

/** The refusals only this group has; the provider ones are `providersRefusals`. */
export const generationRefusals = [
  ModelSelectionRequired,
  GenerationFailed,
  GenerationTimeout,
  OutputSchemaMismatch,
];

/** One model call for an editor's text generation (`/api/generation`). */
export class GenerationGroup extends HttpApiGroup.make("generation")
  .add(
    /**
     * Asks the named model, or the app's selected one, for one answer in the shape of a JSON
     * Schema, with no tools, no memory and no conversation kept, and answers the JSON. Takes at
     * most two minutes.
     */
    HttpApiEndpoint.post("generate", "/api/generation", {
      payload: GenerationRequest,
      success: JsonValue,
      error: [
        ModelSelectionRequired,
        SelectedProviderUnavailable,
        LoginRequired,
        ModelListFailed,
        ModelUnavailable,
        GenerationFailed,
        GenerationTimeout,
        OutputSchemaMismatch,
      ],
    }),
  )
  .middleware(SameSite)
  .middleware(NoStore) {}
