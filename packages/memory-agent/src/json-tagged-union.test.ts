import { it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { describe, expect } from "vite-plus/test";
import { jsonLabeled, JsonTaggedUnion } from "./json-tagged-union.ts";

const Hold = JsonTaggedUnion({
  Stopped: { reason: Schema.String },
  Waiting: {},
});
const HoldJson = Schema.fromJsonString(Hold);
const Label = Schema.TaggedStruct("GoalChanged", { toVersion: Schema.Int }).pipe(jsonLabeled);
const LabelJson = Schema.fromJsonString(Label);

describe("JSON of a tagged union", () => {
  it.effect("names the case under type in its place, and reads only that form", () =>
    Effect.gen(function* () {
      const stopped = Hold.cases.Stopped.make({ reason: "no_target" });
      expect(yield* Schema.encodeEffect(HoldJson)(stopped)).toBe(
        '{"type":"Stopped","reason":"no_target"}',
      );
      expect(yield* Schema.decodeEffect(HoldJson)('{"type":"Waiting"}')).toEqual(
        Hold.cases.Waiting.make({}),
      );
      expect(
        Exit.isFailure(yield* Effect.exit(Schema.decodeEffect(HoldJson)('{"_tag":"Waiting"}'))),
      ).toBe(true);
    }),
  );

  it.effect("leaves a lone struct's tag out and fills it in when reading", () =>
    Effect.gen(function* () {
      const hold = Label.make({ toVersion: 2 });
      expect(yield* Schema.encodeEffect(LabelJson)(hold)).toBe('{"toVersion":2}');
      expect(yield* Schema.decodeEffect(LabelJson)('{"toVersion":2}')).toEqual(hold);
    }),
  );
});
