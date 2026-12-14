import {
  Array as EffectArray,
  Function as EffectFunction,
  Option,
  Predicate,
  Record as EffectRecord,
  Result,
  Schema,
} from "effect";
import { JsonValue } from "../json.ts";
import { optionalProperty } from "../optional-property.ts";

/**
 * The bounds Effect moves into `allOf` when a check repeats a keyword its base already set (every
 * `Schema.Int` carries the safe-integer range), each with how two of them intersect.
 */
const BoundKeyword = Schema.Literals([
  "minimum",
  "exclusiveMinimum",
  "minLength",
  "minItems",
  "minProperties",
  "maximum",
  "exclusiveMaximum",
  "maxLength",
  "maxItems",
  "maxProperties",
]);
const isBoundKeyword = Schema.is(BoundKeyword);
const boundIntersection = {
  minimum: Math.max,
  exclusiveMinimum: Math.max,
  minLength: Math.max,
  minItems: Math.max,
  minProperties: Math.max,
  maximum: Math.min,
  exclusiveMaximum: Math.min,
  maxLength: Math.min,
  maxItems: Math.min,
  maxProperties: Math.min,
} satisfies Record<typeof BoundKeyword.Type, (left: number, right: number) => number>;
/** Annotations Effect puts in the same member when `.annotate()` follows the repeating check. */
const isAnnotationKeyword = Schema.is(Schema.Literals(["title", "description"]));
/** Keywords whose values are instance data, never schemas to normalize. */
const isDataKeyword = Schema.is(Schema.Literals(["const", "enum", "default", "examples"]));

type JsonObject = Extract<JsonValue, { readonly [key: string]: JsonValue }>;
const isJsonArray = (value: JsonValue): value is readonly JsonValue[] => Array.isArray(value);
const isJsonObject = (value: JsonValue): value is JsonObject => Predicate.isObject(value);
const isJsonRecord = (value: JsonValue): value is JsonObject =>
  !isJsonArray(value) && isJsonObject(value);
const sameJson = (left: JsonValue, right: JsonValue): boolean =>
  left === right ||
  (isJsonArray(left) &&
    isJsonArray(right) &&
    left.length === right.length &&
    left.every((item, index) =>
      Option.exists(EffectArray.get(right, index), (other) => sameJson(item, other)),
    )) ||
  (isJsonRecord(left) &&
    isJsonRecord(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, value]) =>
      Option.exists(EffectRecord.get(right, key), (other) => sameJson(value, other)),
    ));

const StringEnumProperty = Schema.Struct({
  type: Schema.Literal("string"),
  enum: Schema.Array(Schema.String),
});
const isStringEnumSchema = Schema.is(StringEnumProperty);
const isStringEnumProperty = (value: JsonValue): value is typeof StringEnumProperty.Type =>
  isStringEnumSchema(value) && Object.keys(value).length === 2 && value.enum.length > 0;

const ObjectBranchSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, JsonValue),
  required: Schema.Array(Schema.String),
});
type ObjectBranch = JsonObject & typeof ObjectBranchSchema.Type;
const isObjectBranchSchema = Schema.is(ObjectBranchSchema);
const isObjectBranch = (value: JsonValue): value is ObjectBranch =>
  isJsonRecord(value) && isObjectBranchSchema(value);

const sameBranchEnvelope = (left: ObjectBranch, right: ObjectBranch): boolean =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(
    ([key, value]) =>
      key === "properties" ||
      Option.exists(EffectRecord.get(right, key), (other) => sameJson(value, other)),
  );

const mergedObjectBranch = (left: ObjectBranch, right: ObjectBranch): Option.Option<JsonObject> => {
  const leftKeys = Object.keys(left.properties);
  if (
    !sameBranchEnvelope(left, right) ||
    leftKeys.length !== Object.keys(right.properties).length ||
    !leftKeys.every((key) => Option.isSome(EffectRecord.get(right.properties, key)))
  ) {
    return Option.none();
  }
  const differing = leftKeys.filter(
    (key) =>
      !Option.all([
        EffectRecord.get(left.properties, key),
        EffectRecord.get(right.properties, key),
      ]).pipe(Option.exists(([leftValue, rightValue]) => sameJson(leftValue, rightValue))),
  );
  if (differing.length === 0) {
    return Option.some(left);
  }
  return Option.some(differing).pipe(
    Option.filter((keys) => keys.length === 1),
    Option.flatMap(EffectArray.head),
    Option.filter((tagKey) => left.required.includes(tagKey)),
    Option.flatMap((tagKey) =>
      Option.all([
        EffectRecord.get(left.properties, tagKey).pipe(Option.filter(isStringEnumProperty)),
        EffectRecord.get(right.properties, tagKey).pipe(Option.filter(isStringEnumProperty)),
      ]).pipe(
        Option.map(([leftTag, rightTag]) => ({
          ...left,
          properties: {
            ...left.properties,
            [tagKey]: {
              type: "string",
              enum: EffectArray.dedupe(EffectArray.appendAll(leftTag.enum, rightTag.enum)),
            },
          },
        })),
      ),
    ),
  );
};

const tryMergeBranches = (left: JsonValue, right: JsonValue): Option.Option<JsonValue> =>
  isObjectBranch(left) && isObjectBranch(right)
    ? mergedObjectBranch(left, right)
    : sameJson(left, right)
      ? Option.some(left)
      : Option.none();

const insertBranch = (branches: readonly JsonValue[], incoming: JsonValue): readonly JsonValue[] =>
  EffectArray.matchLeft(branches, {
    onEmpty: () => [incoming],
    onNonEmpty: (head, tail) =>
      Option.match(tryMergeBranches(head, incoming), {
        onSome: (merged) => [merged, ...tail],
        onNone: () => [head, ...insertBranch(tail, incoming)],
      }),
  });

/**
 * Merges `anyOf` object branches whose envelope and non-tag fields match, collapsing identical
 * tagged actions (such as `add_item` and `remove_item`) into one `enum` list.
 */
const foldAnyOf = (members: readonly JsonValue[]): readonly JsonValue[] =>
  EffectArray.reduce(members, EffectArray.empty<JsonValue>(), insertBranch);
// Synchronous codec where requests read tool parameters; Effect's document is JSON by construction.
const toJsonObject = EffectFunction.flow(
  Schema.decodeUnknownResult(Schema.Record(Schema.String, JsonValue)),
  Result.getOrThrow,
);

type Fold = (node: JsonObject) => JsonObject;
/**
 * How one keyword of an `allOf` member folds into its node: a bound intersects the node's, and the
 * member's annotation, the more specific one, replaces the node's. Other keywords do not fold.
 */
const keywordFold = (key: string, value: JsonValue): Option.Option<Fold> =>
  Option.zipWith(
    Option.liftPredicate(key, isBoundKeyword),
    Option.liftPredicate(value, Predicate.isNumber),
    (bound, limit): Fold =>
      (node) => {
        const current = node[bound];
        return {
          ...node,
          [bound]: Predicate.isNumber(current) ? boundIntersection[bound](current, limit) : limit,
        };
      },
  ).pipe(
    Option.orElse(() =>
      Option.zipWith(
        Option.liftPredicate(key, isAnnotationKeyword),
        Option.liftPredicate(value, Predicate.isString),
        (annotation, text): Fold =>
          (node) => ({ ...node, [annotation]: text }),
      ),
    ),
  );
/** How an `allOf` member folds into its node, when every keyword it has folds. */
const memberFold = (member: JsonValue): Option.Option<Fold> =>
  Option.liftPredicate(isJsonObject)(member).pipe(
    Option.flatMap((fields) =>
      Option.all(Object.entries(fields).map(([key, value]) => keywordFold(key, value))),
    ),
    Option.map((folds) => (node) => folds.reduce((out, fold) => fold(out), node)),
  );

const foldValue = (value: JsonValue): JsonValue =>
  isJsonArray(value) ? value.map(foldValue) : isJsonObject(value) ? foldNode(value) : value;

/**
 * Folds the `allOf` members that only bound and annotate into their node, so the same instances
 * pass. OpenAI strict tools reject `allOf`; an unfolded bound sends the tool non-strict.
 */
const foldNode = (node: JsonObject): JsonObject => {
  const { allOf, ...rest } = EffectRecord.map(node, (child, key) =>
    key === "anyOf" && isJsonArray(child)
      ? foldAnyOf(child.map(foldValue))
      : isDataKeyword(key)
        ? child
        : foldValue(child),
  );
  const withAllOf = Option.fromNullishOr(allOf).pipe(
    Option.filter(isJsonArray),
    Option.match({
      onNone: () => rest,
      onSome: (members) => {
        const [folds, kept] = EffectArray.partition(members, (member) =>
          Option.match(memberFold(member), {
            onNone: () => Result.fail(member),
            onSome: Result.succeed,
          }),
        );
        const folded = folds.reduce((out, fold) => fold(out), rest);
        return kept.length === 0 ? folded : { ...folded, allOf: kept };
      },
    }),
  );
  return Option.fromNullishOr(withAllOf.anyOf).pipe(
    Option.filter(isJsonArray),
    Option.filter(
      (merged) =>
        merged.length === 1 &&
        Object.keys(withAllOf).every((key) => key === "anyOf" || isAnnotationKeyword(key)),
    ),
    Option.flatMap(EffectArray.head),
    Option.filter(isJsonRecord),
    Option.match({
      onNone: () => withAllOf,
      onSome: (only) => ({ ...only, ...EffectRecord.remove(withAllOf, "anyOf") }),
    }),
  );
};

/** Normalizes a JSON Schema object emitted by Effect (folds safe `allOf` bounds and `anyOf` tags). */
export const foldJsonSchema = EffectFunction.flow(toJsonObject, foldNode);

/**
 * A tool's parameters as Effect writes them (`Tool.getJsonSchemaFromSchema`): draft 2020-12 with
 * definitions under `$defs`, which Anthropic validates `input_schema` against (a draft-07 tuple's
 * array `items` is refused there). Objects are closed, which OpenAI strict tools require (an open
 * one sends the tool non-strict). Decoding still drops unmodeled properties instead of rejecting
 * them.
 */
export const toolParametersJsonSchema = (schema: Schema.Constraint): JsonObject => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  return foldNode(
    toJsonObject({
      ...document.schema,
      ...optionalProperty(
        "$defs",
        Object.keys(document.definitions).length > 0 ? document.definitions : undefined,
      ),
    }),
  );
};
