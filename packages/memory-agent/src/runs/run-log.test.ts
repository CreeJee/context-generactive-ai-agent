import { it } from "@effect/vitest";
import { Array as Arr, Duration, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { callOutputEvent } from "./call-output.ts";
import type { AgUiEvent } from "./chunks.ts";
import { finishedLogTtl, memoryRunLogs, type RunLog } from "./run-log.ts";

const text = (messageId: string, delta: string): AgUiEvent => ({
  type: "TEXT_MESSAGE_CONTENT",
  messageId,
  delta,
});
const args = (toolCallId: string, delta: string): AgUiEvent => ({
  type: "TOOL_CALL_ARGS",
  toolCallId,
  delta,
});

/** A run's events: two messages and two calls one right after the other, the last one still open. */
const events: Arr.NonEmptyReadonlyArray<AgUiEvent> = [
  { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" },
  text("a", "읽"),
  text("a", "는 "),
  text("a", "중"),
  { type: "TEXT_MESSAGE_END", messageId: "a" },
  args("one", '{"pa'),
  args("one", 'th":1}'),
  args("two", "{"),
  args("two", "}"),
  text("b", "끝"),
  text("b", "났다"),
];

/** What an event writes into, and the text it adds. */
const written = (event: AgUiEvent) =>
  event.type === "TEXT_MESSAGE_CONTENT"
    ? { into: `text ${event.messageId}`, delta: event.delta }
    : event.type === "TOOL_CALL_ARGS"
      ? { into: `args ${event.toolCallId}`, delta: event.delta }
      : { into: event.type, delta: "" };

/** The text that the first of these in a row add to `into`. */
const textFrom = (rest: ReadonlyArray<ReturnType<typeof written>>, into: string) =>
  Arr.takeWhile(rest, (next) => next.into === into)
    .map(({ delta }) => delta)
    .join("");

/** What the events say, one entry per message or call, however their deltas are cut. */
const said = (read: ReadonlyArray<AgUiEvent>) =>
  read
    .map(written)
    .flatMap(({ into }, index, all) =>
      all[index - 1]?.into === into ? [] : [{ into, text: textFrom(all.slice(index), into) }],
    );

const readAll = (log: RunLog, offset: string) =>
  Effect.map(Stream.runCollect(log.read(offset)), Arr.fromIterable);

it.effect("a page that comes back anywhere in a finished run reads exactly the rest", () =>
  Effect.gen(function* () {
    const logs = yield* memoryRunLogs;
    const log = yield* logs.open("run");
    const following = yield* Effect.forkScoped(readAll(log, "-1"));
    yield* Effect.forEach(events, (event) => Effect.andThen(Effect.yieldNow, log.append(event)), {
      discard: true,
      concurrency: 1,
    });
    yield* log.close;
    expect(said((yield* Fiber.join(following)).map(({ event }) => event))).toEqual(said(events));

    const whole = yield* readAll(log, "-1");
    expect(said(whole.map(({ event }) => event))).toEqual(said(events));
    // The offsets a page that read along got: one per event.
    const places = Arr.range(1, events.length);
    const rests = yield* Effect.forEach(places, (read) => readAll(log, `memory:v1:run:${read}`), {
      concurrency: 1,
    });
    expect(rests.map((rest) => said(rest.map(({ event }) => event)))).toEqual(
      places.map((read) => said(events.slice(read))),
    );
    expect(whole.at(-1)?.offset).toBe(`memory:v1:run:${events.length}`);
  }).pipe(Effect.scoped),
);

it.effect("drops earlier live output of the same call while keeping offsets and deltas", () =>
  Effect.gen(function* () {
    const logs = yield* memoryRunLogs;
    const log = yield* logs.open("run");
    const output = (toolCallId: string, text: string): AgUiEvent => ({
      type: "CUSTOM",
      name: callOutputEvent,
      value: { toolCallId, text },
    });
    yield* log.appendAll([
      text("a", "앞"),
      text("a", "말"),
      output("one", "v1"),
      output("two", "other"),
    ]);
    yield* log.appendAll([output("one", "v2"), output("one", "v3"), text("a", "뒤")]);
    yield* log.close;

    const whole = yield* readAll(log, "-1");
    expect(whole).toEqual([
      { offset: "memory:v1:run:2", event: text("a", "앞말") },
      { offset: "memory:v1:run:4", event: output("two", "other") },
      { offset: "memory:v1:run:6", event: output("one", "v3") },
      { offset: "memory:v1:run:7", event: text("a", "뒤") },
    ]);
    expect(yield* readAll(log, "memory:v1:run:1")).toEqual([
      { offset: "memory:v1:run:2", event: text("a", "말") },
      { offset: "memory:v1:run:4", event: output("two", "other") },
      { offset: "memory:v1:run:6", event: output("one", "v3") },
      { offset: "memory:v1:run:7", event: text("a", "뒤") },
    ]);
    expect(yield* readAll(log, "memory:v1:run:5")).toEqual([
      { offset: "memory:v1:run:6", event: output("one", "v3") },
      { offset: "memory:v1:run:7", event: text("a", "뒤") },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("lets a finished run's log go though no other run opens one", () =>
  Effect.gen(function* () {
    const logs = yield* memoryRunLogs;
    const log = yield* logs.open("run");
    yield* log.append(text("a", "끝"));
    yield* log.close;
    expect(yield* readAll(log, "-1")).toHaveLength(1);

    yield* TestClock.adjust(Duration.times(finishedLogTtl, 3));
    expect(yield* Effect.flip(readAll(log, "-1"))).toMatchObject({ reason: "unknown_run" });
  }).pipe(Effect.scoped),
);
