import { Context, Effect, FileSystem, Layer, Option, Schema, Semaphore } from "effect";
import type { PlatformError } from "effect/PlatformError";

const ScalarAttribute = Schema.Union([Schema.Finite, Schema.Boolean]);
const isScalarAttribute = Schema.is(ScalarAttribute);

/** One finished span: the line both collectors append and `summarize` reads. */
export const SpanRecord = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  name: Schema.String,
  startUnixMs: Schema.Finite,
  durationMs: Schema.Finite,
  outcome: Schema.Literals(["ok", "error", "interrupted"]),
  /** Numbers and booleans only: string values can carry prompts, paths or provider errors. */
  attributes: Schema.Record(Schema.String, ScalarAttribute),
  /**
   * The SQL a statement span ran (`db.query.text`). Effect names every statement span the same,
   * so this is what tells them apart; it holds the statement as the code wrote it, with
   * placeholders where the values go.
   */
  query: Schema.optionalKey(Schema.String),
});
export type SpanRecord = typeof SpanRecord.Type;

export const SpanLine = Schema.fromJsonString(SpanRecord);

export const scalarAttributes = (entries: Iterable<readonly [string, unknown]>) =>
  Object.fromEntries(
    Array.from(entries).flatMap(([key, value]) =>
      isScalarAttribute(value) ? [[key, value] as const] : [],
    ),
  );

/** The one string attribute the collectors keep: Effect sets it on every SQL statement span. */
export const queryTextAttribute = "db.query.text";

/** The record's `query` field, present only when the span carried its SQL. */
export const queryField = (query: Option.Option<string>): { readonly query?: string } =>
  Option.match(query, { onNone: () => ({}), onSome: (text) => ({ query: text }) });

export const nanosToMillis = (nanos: bigint) => Number(nanos / 1_000n) / 1_000;

/** Appends records to one NDJSON file; one write at a time so concurrent batches never interleave. */
export class SpanWriter extends Context.Service<
  SpanWriter,
  {
    readonly file: string;
    readonly write: (
      records: ReadonlyArray<SpanRecord>,
    ) => Effect.Effect<void, PlatformError | Schema.SchemaError>;
  }
>()("context-generactive-agent/tools/profile/span-record/SpanWriter") {
  static readonly layer = (file: string) =>
    Layer.effect(
      SpanWriter,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const oneWrite = yield* Semaphore.make(1);
        const encode = Schema.encodeEffect(SpanLine);
        const write = Effect.fnUntraced(function* (records: ReadonlyArray<SpanRecord>) {
          if (records.length === 0) return;
          const lines = yield* Effect.forEach(records, (record) => encode(record), {
            concurrency: 1,
          });
          yield* oneWrite.withPermit(
            fs.writeFileString(file, `${lines.join("\n")}\n`, { flag: "a" }),
          );
        });
        return SpanWriter.of({ file, write });
      }),
    );
}
