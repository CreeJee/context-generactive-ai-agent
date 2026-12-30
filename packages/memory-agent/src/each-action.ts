import { Effect, Predicate, Schema, SchemaIssue } from "effect";

type ActionWith<Action extends string, Fields extends Schema.Struct.Fields> = Action extends string
  ? { readonly action: Action } & Schema.Struct.Type<Fields>
  : never;

/**
 * Actions that take the same fields. The model reads them as one shape whose `action` is an `enum`;
 * the code gets one union member per action, so `Match` can tell them apart. Put it in an
 * `actionUnion`.
 */
export const eachAction = <const Action extends string, const Fields extends Schema.Struct.Fields>({
  actions,
  fields,
}: {
  readonly actions: ReadonlyArray<Action>;
  readonly fields: Fields;
}): Schema.Codec<
  ActionWith<Action, Fields>,
  { readonly action: Action } & Schema.Struct.Encoded<Fields>,
  Schema.Struct.DecodingServices<Fields>,
  Schema.Struct.EncodingServices<Fields>
> => Schema.make(Schema.Struct({ action: Schema.Literals(actions), ...fields }).ast);

/** Whether a member was refused for its `action`: the input asked for another member. */
const isOtherAction = (issue: SchemaIssue.Issue) =>
  Predicate.isTagged(issue, "Composite") &&
  issue.issues.some((field) => Predicate.isTagged(field, "Pointer") && field.path[0] === "action");

/**
 * A union whose `action` picks the member. A refusal tells only what is wrong for the member picked:
 * Effect picks by a field of one literal, so it also tries every `eachAction` member and would list
 * the input's right fields as wrong for those.
 */
export const actionUnion = <const Members extends ReadonlyArray<Schema.Constraint>>(
  members: Members,
) =>
  Schema.Union(members).pipe(
    Schema.catchDecoding((issue) =>
      Effect.fail(
        Predicate.isTagged(issue, "AnyOf")
          ? new SchemaIssue.AnyOf(
              issue.ast,
              issue.issues.filter((member) => !isOtherAction(member)),
            )
          : issue,
      ),
    ),
  );
