import { Effect, Option, Predicate, Record, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { JsonValue } from "../json.ts";

/**
 * How a startup step rewrites JSON the app stored: every field of every object, at any depth. The
 * names a step moves are written in the step, apart from the schemas, which may change after it.
 */

type JsonObject = { readonly [key: string]: JsonValue };
type JsonField = readonly [key: string, value: JsonValue];
const isArray = (value: JsonValue): value is ReadonlyArray<JsonValue> => Array.isArray(value);
const isObject = (value: JsonValue): value is JsonObject =>
  Predicate.isObject(value) && !isArray(value);

/** The fields that take one field's place, in its place; none leaves it out. */
export type FieldRewrite = (field: JsonField) => ReadonlyArray<JsonField>;

const decodeJson = Schema.decodeOption(Schema.fromJsonString(JsonValue));

/**
 * The JSON text with its objects rewritten, the inner ones first. A text that is not JSON, or in
 * which nothing changes, stays as it was written, spaces included.
 */
export const rewriteObjectsInText = (rewrite: (object: JsonObject) => JsonObject) => {
  const walk = (value: JsonValue): JsonValue =>
    isArray(value) ? value.map(walk) : isObject(value) ? rewrite(Record.map(value, walk)) : value;
  return (text: string): string =>
    Option.match(decodeJson(text), {
      onNone: () => text,
      onSome: (json) => {
        const rewritten = JSON.stringify(walk(json));
        return rewritten === JSON.stringify(json) ? text : rewritten;
      },
    });
};

/** The JSON text with its fields rewritten, by `rewriteObjectsInText`. */
export const rewriteFieldsInText = (rewrite: FieldRewrite) =>
  rewriteObjectsInText((object) => Object.fromEntries(Object.entries(object).flatMap(rewrite)));

/** One stored JSON column, or only its rows whose `where.column` is `where.value`. */
export interface StoredColumn {
  readonly table: string;
  readonly column: string;
  readonly where?: { readonly column: string; readonly value: string };
}

const StoredRow = Schema.Struct({ id: Schema.Int, json: Schema.String });

/** Rewrites the column's rows that hold one of the `holding` texts; the others stay unread. */
export const rewriteStoredJson = Effect.fnUntraced(function* (options: {
  readonly stored: StoredColumn;
  readonly holding: ReadonlyArray<string>;
  readonly rewrite: (text: string) => string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { table, column, where } = options.stored;
  const found = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: StoredRow,
    execute: () => sql`SELECT rowid AS id, ${sql(column)} AS json FROM ${sql(table)}
      WHERE ${sql.and([
        ...(where === undefined ? [] : [sql`${sql(where.column)} = ${where.value}`]),
        sql.or(options.holding.map((text) => sql`instr(${sql(column)}, ${text}) > 0`)),
      ])}`,
  })();
  yield* Effect.forEach(
    found,
    ({ id, json }) => {
      const rewritten = options.rewrite(json);
      return rewritten === json
        ? Effect.void
        : Effect.asVoid(
            sql`UPDATE ${sql(table)} SET ${sql(column)} = ${rewritten} WHERE rowid = ${id}`,
          );
    },
    { discard: true, concurrency: 1 },
  );
});

/**
 * Runs `step` with the trigger lifted that keeps workflow revisions from changing. Only a step
 * that renames what their JSON holds may.
 */
export const withRevisionsOpen = <E, R>(step: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER workflow_state_revisions_no_update`;
    yield* step;
    yield* sql`CREATE TRIGGER workflow_state_revisions_no_update BEFORE UPDATE ON workflow_state_revisions
    BEGIN SELECT RAISE(ABORT, 'workflow revisions are immutable'); END`;
  });
