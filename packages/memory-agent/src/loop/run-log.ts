import {
  Array as Arr,
  Chunk,
  Clock,
  Duration,
  Effect,
  HashMap,
  Match,
  Number as Num,
  Option,
  Schedule,
  Schema,
  Stream,
  SubscriptionRef,
  SynchronizedRef,
} from "effect";
import { replacedOutputs, type ToldOutputs } from "./call-output.ts";
import { AgUiEvent } from "./chunks.ts";

/**
 * A run's log (docs/effect-ai-migration.md "SSE와 재접속"): the run fills it with its events whether
 * or not a page reads them, and pages read it from the start or after the offset they last read.
 */

/** One event of a run's log, with the offset a reader resumes after. */
export interface RunLogEntry {
  readonly offset: string;
  readonly event: AgUiEvent;
}

export class RunLogFailed extends Schema.TaggedError<
  RunLogFailed,
  { readonly brand: unique symbol }
>()("RunLogFailed", {
  reason: Schema.Literals([
    "binding_denied",
    "invalid_offset",
    "unknown_offset",
    "unknown_run",
    "closed",
    "run_mismatch",
    "session_mismatch",
    "storage",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface RunLog {
  /** Keeps the event before any reader gets it. A closed log refuses it. */
  readonly append: (event: AgUiEvent) => Effect.Effect<void, RunLogFailed>;
  /**
   * Keeps the events in order, as `append` one after another would, in one write when the log can:
   * a run hands over the events that piled up while the last write ran.
   */
  readonly appendAll: (
    events: Arr.NonEmptyReadonlyArray<AgUiEvent>,
  ) => Effect.Effect<void, RunLogFailed>;
  /** The events after `offset` (`-1`: all of them), then those to come until the log closes. */
  readonly read: (offset: string) => Stream.Stream<RunLogEntry, RunLogFailed>;
  /** Ends the log; its readers end once they have read it all. A second close does nothing. */
  readonly close: Effect.Effect<void, RunLogFailed>;
}

/** Opens every run's log, so a page that joins from the start finds an entry at once. */
export const runAcceptedEvent = "run.accepted";

/** How long a finished run's log stays readable, for a page that reconnects late. */
export const finishedLogTtl = Duration.minutes(5);
/** At most this many logs are kept; the oldest finished ones go first. Running logs always stay. */
const maxLogs = 1024;

/** An event that adds text to a message or a call's arguments. */
type DeltaEvent = Extract<AgUiEvent, { readonly delta: string }>;
const isDelta: (event: AgUiEvent) => event is DeltaEvent = AgUiEvent.isAnyOf([
  "TEXT_MESSAGE_CONTENT",
  "REASONING_MESSAGE_CONTENT",
  "TOOL_CALL_ARGS",
]);
/** The message or call a delta adds to. */
const writtenInto = (event: DeltaEvent) =>
  event.type === "TOOL_CALL_ARGS" ? event.toolCallId : event.messageId;

/** Whether `next` goes on writing what `before` wrote. */
const goesOn = (before: AgUiEvent, next: AgUiEvent) =>
  isDelta(before) &&
  isDelta(next) &&
  before.type === next.type &&
  writtenInto(before) === writtenInto(next);

/**
 * One event of a log, or deltas in a row that wrote one message or call, joined into one event. A
 * delta kept as an event of its own took 200 to 400 bytes, and a card agent's run writes tens of
 * thousands of them.
 */
interface Stretch {
  /** Empty once a later `callOutputEvent` of the same call replaced this one. */
  readonly event: Option.Option<AgUiEvent>;
  /** How many events the log had when the stretch ended: its last event's seq. */
  readonly through: number;
  /** The length of the joined text after each delta; empty for one event. */
  readonly ends: ReadonlyArray<number>;
}

/** `events`, which go on from each other, as one stretch that ends at `through`. */
const stretchOf = (events: Arr.NonEmptyReadonlyArray<AgUiEvent>, through: number): Stretch => {
  const [first] = events;
  const deltas = events.filter(isDelta).map(({ delta }) => delta);
  return events.length > 1 && isDelta(first)
    ? {
        event: Option.some({ ...first, delta: deltas.join("") }),
        through,
        ends: Arr.mapAccum(deltas, 0, (length, delta) => [
          length + delta.length,
          length + delta.length,
        ])[1],
      }
    : { event: Option.some(first), through, ends: [] };
};

/** What a reader that read the log's first `read` events has yet to read of the stretch. */
const unreadOf = (event: AgUiEvent, { through, ends }: Stretch, read: number): AgUiEvent =>
  Option.match(Arr.get(ends, read - (through - ends.length) - 1), {
    onNone: () => event,
    onSome: (from) => (isDelta(event) ? { ...event, delta: event.delta.slice(from) } : event),
  });

interface LogState {
  /** Appended only, so a reader takes the ones after those it passed. */
  readonly stretches: Chunk.Chunk<Stretch>;
  /** The newest events, which the next one may go on from. */
  readonly open: Chunk.Chunk<AgUiEvent>;
  readonly told: ToldOutputs;
  /** When the log closed. A closed log refuses appends. */
  readonly closedAt: Option.Option<number>;
}

const emptyLog: LogState = {
  stretches: Chunk.empty(),
  open: Chunk.empty(),
  told: HashMap.empty(),
  closedAt: Option.none(),
};

/** How many of the log's events its stretches hold. */
const stretched = ({ stretches }: LogState) =>
  Option.match(Chunk.last(stretches), { onNone: () => 0, onSome: ({ through }) => through });

/** How many events the log has. */
const eventCount = (log: LogState) => stretched(log) + Chunk.size(log.open);

const withEvent = (log: LogState, event: AgUiEvent): LogState =>
  Option.exists(Chunk.last(log.open), (before) => goesOn(before, event))
    ? { ...log, open: Chunk.append(log.open, event) }
    : {
        ...log,
        stretches: Arr.match(Chunk.toReadonlyArray(log.open), {
          onEmpty: () => log.stretches,
          onNonEmpty: (open) => Chunk.append(log.stretches, stretchOf(open, eventCount(log))),
        }),
        open: Chunk.of(event),
      };

/** Where a reader is in a log: the events it read and the stretches it passed. */
interface ReaderPlace {
  readonly read: number;
  readonly passed: number;
}

type MemoryLog = SubscriptionRef.SubscriptionRef<LogState>;

const memoryOffset = (runId: string, seq: number) =>
  `memory:v1:${encodeURIComponent(runId)}:${seq}`;

/** The entry an offset of the run's in-memory log names; `-1` and `now` name none. */
const memorySeq = (runId: string, offset: string): Option.Option<number> => {
  const prefix = memoryOffset(runId, 0).slice(0, -1);
  const seq = Number(offset.slice(prefix.length));
  return offset.startsWith(prefix) && Number.isSafeInteger(seq) && seq >= 1
    ? Option.some(seq)
    : Option.none();
};

/**
 * The logs of the runs this process produces, in memory. A run's log is gone with the process; a
 * page that rejoins after a restart reads the run's saved transcript instead.
 */
export const memoryRunLogs = Effect.gen(function* () {
  const logs = yield* SynchronizedRef.make(HashMap.empty<string, MemoryLog>());

  /** Drops finished logs past their time, then the oldest finished ones over the limit. */
  const sweep = Effect.fnUntraced(function* (all: HashMap.HashMap<string, MemoryLog>) {
    const now = yield* Clock.currentTimeMillis;
    const finished = Arr.getSomes(
      yield* Effect.forEach(
        all,
        ([runId, log]) =>
          Effect.map(SubscriptionRef.get(log), ({ closedAt }) =>
            Option.map(closedAt, (at) => ({ runId, closedAt: at })),
          ),
        { concurrency: 1 },
      ),
    );
    const expired = finished.filter(
      ({ closedAt }) => now - closedAt > Duration.toMillis(finishedLogTtl),
    );
    const kept = finished
      .filter((entry) => !expired.includes(entry))
      .toSorted((left, right) => left.closedAt - right.closedAt);
    const over = Math.max(0, HashMap.size(all) - expired.length - maxLogs);
    return HashMap.removeMany(
      all,
      [...expired, ...kept.slice(0, over)].map(({ runId }) => runId),
    );
  });

  // A finished log goes in time even when no run opens another one.
  yield* logs.pipe(
    SynchronizedRef.updateEffect(sweep),
    Effect.repeat(Schedule.spaced(finishedLogTtl)),
    Effect.forkScoped,
  );

  // Looked up when it runs: a log's `close` is made before its first append makes the log.
  const logOf = (runId: string) =>
    SynchronizedRef.modifyEffect(logs, (all) =>
      Option.match(HashMap.get(all, runId), {
        onSome: (log) => Effect.succeed([log, all] as const),
        onNone: () =>
          Effect.gen(function* () {
            const log = yield* SubscriptionRef.make(emptyLog);
            return [log, HashMap.set(yield* sweep(all), runId, log)] as const;
          }),
      }),
    );

  /** How many entries a reader from `offset` skips. */
  const skipped = (runId: string, offset: string, count: number) =>
    Match.value(offset).pipe(
      Match.when("-1", () => Effect.succeed(0)),
      Match.when("now", () => Effect.succeed(count)),
      Match.orElse(() =>
        Option.match(memorySeq(runId, offset), {
          onNone: () => Effect.fail(RunLogFailed.make({ reason: "invalid_offset" })),
          onSome: (seq) =>
            seq <= count
              ? Effect.succeed(seq)
              : Effect.fail(RunLogFailed.make({ reason: "unknown_offset" })),
        }),
      ),
    );

  const appended = (runId: string, events: Arr.NonEmptyReadonlyArray<AgUiEvent>) =>
    Effect.flatMap(logOf(runId), (log) =>
      SubscriptionRef.updateEffect(log, (state) =>
        Option.isSome(state.closedAt)
          ? Effect.fail(RunLogFailed.make({ reason: "closed" }))
          : Effect.sync(() => {
              const count = eventCount(state);
              const { told, replaced } = replacedOutputs({
                told: state.told,
                written: events.map((event, index) => ({ event, at: count + index })),
              });
              const replacedThrough = replaced.map(Num.increment);
              const next = events.reduce(withEvent, { ...state, told });
              return replacedThrough.length === 0
                ? next
                : {
                    ...next,
                    stretches: Chunk.map(next.stretches, (stretch) =>
                      replacedThrough.includes(stretch.through)
                        ? { ...stretch, event: Option.none() }
                        : stretch,
                    ),
                  };
            }),
      ),
    );

  /** What a reader at `place` has yet to read of the log, and its place once it read that. */
  const unread = (
    runId: string,
    { read, passed }: ReaderPlace,
    log: LogState,
  ): readonly [ReaderPlace, ReadonlyArray<RunLogEntry>] => {
    const inStretches = stretched(log);
    const readOpen = Math.max(0, read - inStretches);
    return [
      { read: Math.max(read, eventCount(log)), passed: Chunk.size(log.stretches) },
      [
        ...Chunk.toReadonlyArray(Chunk.drop(log.stretches, passed))
          .filter(({ through }) => through > read)
          .flatMap((stretch) =>
            Option.toArray(
              Option.map(stretch.event, (event) => ({
                offset: memoryOffset(runId, stretch.through),
                event: unreadOf(event, stretch, read),
              })),
            ),
          ),
        ...Chunk.toReadonlyArray(Chunk.drop(log.open, readOpen)).map((event, index) => ({
          offset: memoryOffset(runId, inStretches + readOpen + index + 1),
          event,
        })),
      ],
    ];
  };

  /** The run's log. Appending or closing makes it; reading a log this process never made fails. */
  const of = (runId: string): RunLog => ({
    append: (event) => appended(runId, [event]),
    appendAll: (events) => appended(runId, events),
    read: (offset) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const log = yield* Effect.flatMap(SynchronizedRef.get(logs), (all) =>
            Effect.fromOption(HashMap.get(all, runId)),
          ).pipe(Effect.mapError(() => RunLogFailed.make({ reason: "unknown_run" })));
          const after = yield* skipped(runId, offset, eventCount(yield* SubscriptionRef.get(log)));
          // The current state comes first, then each change; the closing one is read too.
          return SubscriptionRef.changes(log).pipe(
            Stream.takeUntil(({ closedAt }) => Option.isSome(closedAt)),
            Stream.mapAccum(
              (): ReaderPlace => ({ read: after, passed: 0 }),
              (place, state) => unread(runId, place, state),
            ),
          );
        }),
      ),
    close: Effect.flatMap(logOf(runId), (log) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        SubscriptionRef.update(log, (state) => ({
          ...state,
          closedAt: Option.orElseSome(state.closedAt, () => now),
        })),
      ),
    ),
  });

  return {
    of,
    /** Makes the run's log as the run starts, so a page that joins at once finds it. */
    open: (runId: string) => Effect.as(logOf(runId), of(runId)),
    /** The run's log for a page that follows it after `offset`, once the offset can be the run's. */
    follow: (runId: string, offset: string) =>
      offset === "-1" || offset === "now" || Option.isSome(memorySeq(runId, offset))
        ? Effect.succeed(of(runId))
        : Effect.fail(RunLogFailed.make({ reason: "invalid_offset" })),
  };
});

export type MemoryRunLogs = Effect.Success<typeof memoryRunLogs>;
