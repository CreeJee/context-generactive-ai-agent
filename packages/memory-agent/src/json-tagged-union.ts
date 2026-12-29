import { Effect, Schema } from "effect";

/**
 * What the app stores and what its HTTP API sends and receives names a case under `type`, never
 * `_tag`. In the app the value keeps `_tag`, so constructors, `guards`, `isAnyOf` and `match` stay
 * Effect's.
 */

type JsonTagged<Tag extends string, Fields extends Schema.Struct.Fields> = Schema.encodeKeys<
  Schema.TaggedStruct<Tag, Fields>,
  { readonly _tag: "type" }
>;

/** The cases of a `JsonTaggedUnion`. */
export type JsonTaggedCases<CasesByTag extends Record<string, Schema.Struct.Fields>> = {
  readonly [Tag in keyof CasesByTag & string]: JsonTagged<Tag, CasesByTag[Tag]>;
};

/** A `Schema.TaggedStruct` whose JSON names it under `type`. */
export const jsonTagged = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  struct: Schema.TaggedStruct<Tag, Fields>,
): JsonTagged<Tag, Fields> => struct.pipe(Schema.encodeKeys({ _tag: "type" }));

/** The tag of a case the code names `tag` and its JSON still names `released`, as releases do. */
export const releasedTag = <const Tag extends string, const Released extends string>({
  tag,
  released,
}: {
  readonly tag: Tag;
  readonly released: Released;
}) =>
  Schema.Literal(released)
    .transform(tag)
    .pipe(Schema.withConstructorDefault(Effect.succeed(tag)));

/** A `Schema.TaggedUnion` whose JSON names the case under `type`. */
export const JsonTaggedUnion = <const CasesByTag extends Record<string, Schema.Struct.Fields>>(
  casesByTag: CasesByTag,
): Schema.TaggedUnion<JsonTaggedCases<CasesByTag>> => {
  const union = Schema.Union(
    Object.entries(casesByTag).map(([tag, fields]) => jsonTagged(Schema.TaggedStruct(tag, fields))),
  ).pipe(Schema.toTaggedUnion("_tag"));
  const { tag, cases, isAnyOf, guards, match, matchOrElse } = union;
  return Schema.make(union.ast, { tag, cases, isAnyOf, guards, match, matchOrElse });
};

/**
 * A `Schema.TaggedStruct` that is no union's case. Its JSON leaves the tag out; reading fills it in.
 */
export const jsonLabeled = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  struct: Schema.TaggedStruct<Tag, Fields>,
) => {
  const { _tag, ...fields } = struct.fields;
  return Schema.Struct({ _tag: Schema.tagDefaultOmit(_tag.schema.literal), ...fields });
};
