import { Schema } from "effect";

type ActionWith<Action extends string, Fields extends Schema.Struct.Fields> = Action extends string
  ? { readonly action: Action } & Schema.Struct.Type<Fields>
  : never;

/**
 * Actions that take the same fields. The model reads them as one shape whose `action` is an `enum`;
 * the code gets one union member per action, so `Match` can tell them apart.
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
