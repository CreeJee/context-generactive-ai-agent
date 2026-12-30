import { Array as Arr, Option, Schema, SchemaAST } from "effect";
import { HttpApiMiddleware, HttpApiSchema } from "effect/http-api";

/**
 * What the engine's HTTP APIs refuse with, shared by `ChatApi` and `EngineApi`: the code under `error`,
 * any fields the code carries, and the status it is answered with. This module imports no server
 * code, so the browser bundle can use it.
 */

/** Refusals that carry `fields` beside the code: one of `codes` under `error`, answered `status`. */
export const refusalWith =
  <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  <const Codes extends readonly [string, ...Array<string>]>(status: number, codes: Codes) =>
    Schema.Struct({ error: Schema.Literals(codes), ...fields }).pipe(HttpApiSchema.status(status));

/** What an engine API refusal carries beside its code: for some codes a reason the page shows. */
export const engineRefusalFields = { reason: Schema.optionalKey(Schema.String) };

const ownStatus = SchemaAST.resolveAt<number>("httpApiStatus");

/**
 * The status `HttpApiSchema.status` gave a schema. It is kept as a key annotation unless the
 * schema already has an ordinary `httpApiStatus`, which then comes first, as the server reads it.
 */
const annotatedStatus = (schema: Schema.Top) =>
  Option.fromNullishOr(ownStatus(schema.ast)).pipe(
    Option.orElse(() => Option.fromNullishOr(Schema.resolveAnnotationsKey(schema)?.httpApiStatus)),
  );

/** The HTTP status a refusal of `refusals` is answered with, or 500 when none matches. */
export const refusalStatusIn =
  (refusals: ReadonlyArray<Schema.Top>) =>
  (refused: { readonly error: string }): number =>
    Arr.findFirst(refusals, (schema) => Schema.is(schema)(refused)).pipe(
      Option.flatMap(annotatedStatus),
      Option.getOrElse(() => 500),
    );

/** What `SameSite` refuses another site's request with. */
const SameSiteRefusal = refusalWith({})(403, ["cross_site_request", "invalid_origin"]);

/** Refuses a request that changes something when another site sent it (PRD R14). */
export class SameSite extends HttpApiMiddleware.Service<SameSite>()(
  "memory-agent/api/refusal/SameSite",
  { error: SameSiteRefusal },
) {}
