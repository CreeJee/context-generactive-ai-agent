import { Schema } from "effect";

/** A value that can be represented losslessly as JSON. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export const JsonValue: Schema.Codec<JsonValue> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.Null,
    Schema.Array(JsonValue),
    Schema.Record(Schema.String, JsonValue),
  ]),
);

/** A JSON object whose values are JSON. */
export type JsonObject = { readonly [key: string]: JsonValue };

export const JsonObject: Schema.Codec<JsonObject> = Schema.Record(Schema.String, JsonValue);

/**
 * A value `JSON.stringify` writes as JSON: JSON plus the `undefined` fields and array items it
 * leaves out or writes as `null`, as a TypeScript optional field holds. Encode it with
 * `Schema.fromJsonString(JsonInput)`.
 */
export type JsonInput =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonInput[]
  | { readonly [key: string]: JsonInput };

export const JsonInput: Schema.Codec<JsonInput> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Finite,
    Schema.Boolean,
    Schema.Null,
    Schema.Undefined,
    Schema.Array(JsonInput),
    Schema.Record(Schema.String, JsonInput),
  ]),
);
