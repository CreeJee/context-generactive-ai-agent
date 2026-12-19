import { type JsonSchema, Option, Schema } from "effect";
import { Tool } from "effect/ai";
import { optionalProperty } from "../optional-property.ts";

/**
 * The JSON Schema a provider gets for a tool's parameters: the closed draft 2020-12 form of the
 * tool's Effect Schema without `$schema`, and an object schema always with `properties` and
 * `required`. A tool written in JSON Schema (MCP) goes as written.
 */
export const toolParameters = (tool: Tool.Any): JsonSchema.JsonSchema =>
  Option.liftPredicate(tool, Tool.isDynamic).pipe(
    Option.flatMapNullishOr((dynamic) => dynamic.jsonSchema),
    Option.getOrElse(() => fromSchema(tool)),
  );

/** Effect writes an empty `Schema.Struct({})` as "any value but null", which has no `type`. */
const isAnyNonNull = Schema.is(
  Schema.Struct({ not: Schema.Struct({ type: Schema.Literal("null") }) }),
);

const fromSchema = (tool: Tool.Any): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(tool.parametersSchema, {
    onExcessProperty: "error",
  });
  const schema: JsonSchema.JsonSchema = {
    ...document.schema,
    ...optionalProperty(
      "$defs",
      Object.keys(document.definitions).length > 0 ? document.definitions : undefined,
    ),
  };
  const { $schema: _, ...written } = schema;
  // Anthropic refuses a tool whose input_schema has no `type` (`input_schema.type: Field required`).
  const { not: __, ...withoutNot } = written;
  const typed =
    written["type"] === undefined && isAnyNonNull(written)
      ? { ...withoutNot, type: "object", additionalProperties: false }
      : Object.hasOwn(written, "properties") && written["type"] === undefined
        ? { ...written, type: "object" }
        : written;
  const object = typed["type"] === "object";
  return {
    ...typed,
    ...optionalProperty(
      "properties",
      object && !Object.hasOwn(typed, "properties") ? {} : undefined,
    ),
    ...optionalProperty("required", object && !Object.hasOwn(typed, "required") ? [] : undefined),
  };
};
