import {
  Array as Arr,
  Clock,
  Context,
  Data,
  Effect,
  HashMap,
  HashSet,
  Iterable,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import {
  type ChatMetadata,
  ChatMetadataFailed,
  SessionSummary,
  SummaryEnd,
} from "../chat-store/metadata.ts";
import { interruptContinuationLostCode, type RunStatus } from "../agent/run-state.ts";
import { cutFromOutside } from "../runtime/shown-failure.ts";
import {
  StoredInterruptPayload,
  StoredInterruptResponse,
  StoredMessage,
  StoredRunStatus,
  StoredUsage,
} from "../chat-store/schema.ts";
import { firstChange, threadMessages } from "../chat-store/thread-messages.ts";
import { displayMessages } from "../chat-state/display-messages.ts";
import { HistoryPageReader } from "../chat-state/history-pages.ts";
import { JsonValue } from "../json.ts";
import { isEmptyUserText } from "../messages/empty-user.ts";
import { optionalProperty } from "../optional-property.ts";

/**
 * A run's chat rows on the app's SqlClient (docs/effect-ai-migration.md step 4): the thread and its
 * messages, the run record, its interrupts and the chat metadata, with the stored shapes of
 * `chat-store/schema.ts`. Each save rewrites the thread's shown messages from its first change on.
 */

/** A thread's messages from their rows' JSON texts, in order. */
const Thread = Schema.Array(Schema.fromJsonString(StoredMessage));
const Usage = Schema.fromJsonString(StoredUsage);
const Payload = Schema.fromJsonString(StoredInterruptPayload);
const Response = Schema.fromJsonString(StoredInterruptResponse);
const Value = Schema.fromJsonString(JsonValue);

/** Threads nothing holds that a store still remembers: the last it read or saved. */
const idleThreads = 4;

/** A thread's messages at one revision. The revision names them, so they hold while it does. */
interface RememberedThread {
  readonly threadId: string;
  readonly revision: number;
  readonly messages: ReadonlyArray<StoredMessage>;
}

/** One holder of a thread's messages; two holders of the same thread are told apart. */
interface ThreadHold {
  readonly threadId: string;
}

/** What a store remembers. */
interface Remembered {
  readonly holds: ReadonlyArray<ThreadHold>;
  /** The last read or saved first. */
  readonly threads: ReadonlyArray<RememberedThread>;
}

/** Forgets the threads nothing holds, but for the newest {@link idleThreads}. */
const withoutOldIdle = ({ holds, threads }: Remembered): Remembered => {
  const held = HashSet.fromIterable(Iterable.map(holds, ({ threadId }) => threadId));
  const isHeld = ({ threadId }: RememberedThread) => HashSet.has(held, threadId);
  const newest = threads.filter((entry) => !isHeld(entry)).slice(0, idleThreads);
  return { holds, threads: threads.filter((entry) => isHeld(entry) || newest.includes(entry)) };
};

/** How a run ended, or that it waits for the user. */
export type RunEnd = Data.TaggedEnum<{
  Completed: {};
  /** Waits for the user; not terminal, so it has no finish time. */
  Interrupted: {};
  Failed: { readonly message: string; readonly code: Option.Option<string> };
  Aborted: {};
}>;
export const RunEnd = Data.taggedEnum<RunEnd>();

/** The run finished or waits for the user, as TanStack's `onFinish` saw it: it neither failed nor was cancelled. */
export const finishedRun = (end: RunEnd) =>
  RunEnd.$is("Completed")(end) || RunEnd.$is("Interrupted")(end);

/** An answer to one pending interrupt, as the resume run commits it. */
export type InterruptAnswer = Data.TaggedEnum<{
  Resolved: {
    readonly interruptId: string;
    readonly response: typeof StoredInterruptResponse.Type;
  };
  Cancelled: { readonly interruptId: string };
}>;
export const InterruptAnswer = Data.taggedEnum<InterruptAnswer>();

export interface PendingInterrupt {
  readonly interruptId: string;
  readonly runId: string;
  readonly payload: StoredInterruptPayload;
}

/** An interrupt batch commit the stored interrupts refuse; nothing of the batch is written. */
export class InterruptCommitRejected extends Schema.TaggedError<
  InterruptCommitRejected,
  { readonly brand: unique symbol }
>()("InterruptCommitRejected", {
  reason: Schema.Literals(["duplicate-interrupt", "missing-interrupt", "interrupt-not-pending"]),
  interruptId: Schema.String,
}) {}

/**
 * A run's record: its thread, how it stands, and why it failed. `savedSteps` is how many steps it
 * saved at their end; `continuesCut` says the server started it to go on with a cut run.
 * `finishedAt` is when it ended, in milliseconds; null while it runs.
 */
export interface StoredRun {
  readonly runId: string;
  readonly threadId: string;
  readonly status: RunStatus;
  readonly error: { readonly message: string; readonly code?: string } | null;
  readonly savedSteps: number;
  readonly continuesCut: boolean;
  readonly finishedAt: number | null;
}

/** Whether something outside the run cut it off: a restart, or a failure on the way. */
export const cutOutside = (run: StoredRun) =>
  run.status === "failed" && cutFromOutside(run.error?.code);

/**
 * Whether the run got somewhere: a run that went on with a cut run did only when it saved a step.
 * A run that did not is not run again, so the retries stop where they no longer get anywhere
 * (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다", 2026-12-04).
 */
export const madeProgress = (run: StoredRun) => !run.continuesCut || run.savedSteps > 0;

/** Whether the server runs a run cut off from outside again. */
export const retriedAfter = (run: StoredRun) => cutOutside(run) && madeProgress(run);

const RunRow = Schema.Struct({
  run_id: Schema.String,
  thread_id: Schema.String,
  status: StoredRunStatus,
  error: Schema.NullOr(Schema.String),
  error_code: Schema.NullOr(Schema.String),
  saved_steps: Schema.Int,
  continues_cut: Schema.Int,
  finished_at: Schema.NullOr(Schema.Finite),
});
const storedRun = (row: typeof RunRow.Type): StoredRun => ({
  runId: row.run_id,
  threadId: row.thread_id,
  status: row.status,
  error:
    row.error === null
      ? null
      : { message: row.error, ...optionalProperty("code", row.error_code ?? undefined) },
  savedSteps: row.saved_steps,
  continuesCut: row.continues_cut === 1,
  finishedAt: row.finished_at,
});

const RunUsage = Schema.Struct({ usage: Schema.NullOr(Usage) });
const InterruptRow = Schema.Struct({
  interrupt_id: Schema.String,
  run_id: Schema.String,
  payload: Payload,
});
const InterruptStatus = Schema.Struct({
  status: Schema.Literals(["pending", "resolved", "cancelled"]),
});

/** A tool call of a step that was cut before it was saved, as the thread's next run tells it. */
export const CutCall = Schema.Struct({
  /** The run that started the call. */
  runId: Schema.String,
  toolCallId: Schema.String,
  name: Schema.String,
  /** The arguments as the model wrote them, or as the tool's plan rewrote them. */
  arguments: Schema.String,
  /** How the call ended and what its model would have read; none when no end was written. */
  end: Schema.Option(
    Schema.Struct({ outcome: Schema.Literals(["returned", "failed"]), result: Schema.String }),
  ),
});
export type CutCall = typeof CutCall.Type;

/**
 * What the server saw of a cut call that left no end, when the next run tells it. It only reads
 * records and files; it never runs the call again. A file check says what the file holds now, not
 * that the call succeeded.
 */
export type CutCallCheck = Data.TaggedEnum<{
  /** Nothing the server can check; the call is told as unknown. */
  NotChecked: {};
  /** The server has no record of the call starting. */
  NotStarted: {};
  /** The call finished after the cut; `result` is what its model would have read. */
  Finished: { readonly result: string };
  /** The server restart stopped the call while it ran. */
  StoppedByRestart: {};
  /** The file now has the content the call meant to write, or is gone if it meant to delete it. */
  FileHasIntended: {};
  /** The file still has its old content. */
  FileUnchanged: {};
  /** The file matches neither its old content nor what the call meant to write. */
  FileOther: {};
}>;
export const CutCallCheck = Data.taggedEnum<CutCallCheck>();

/** A cut call with what the server saw of it. */
export interface CheckedCutCall {
  readonly call: CutCall;
  readonly check: CutCallCheck;
}

/** A `run_tool_calls` row: its outcome and result are written together, or neither is. */
const CutCallRow = Schema.Union([
  Schema.Struct({
    run_id: Schema.String,
    tool_call_id: Schema.String,
    name: Schema.String,
    arguments: Schema.String,
    outcome: Schema.Literals(["returned", "failed"]),
    result: Schema.String,
  }),
  Schema.Struct({
    run_id: Schema.String,
    tool_call_id: Schema.String,
    name: Schema.String,
    arguments: Schema.String,
    outcome: Schema.Null,
    result: Schema.Null,
  }),
]);
const cutCall = (row: typeof CutCallRow.Type): CutCall => ({
  runId: row.run_id,
  toolCallId: row.tool_call_id,
  name: row.name,
  arguments: row.arguments,
  end:
    row.outcome === null
      ? Option.none()
      : Option.some({ outcome: row.outcome, result: row.result }),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const display = yield* displayMessages;
  const rows = yield* threadMessages;
  const decodeThread = Schema.decodeEffect(Thread);
  const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(StoredMessage));
  const remembered = yield* Ref.make<Remembered>({ holds: [], threads: [] });

  /**
   * Keeps the thread's messages remembered until the scope closes, however many threads are in use.
   * A run saves its thread every second while it writes: were the thread forgotten in between, each
   * save would read and decode the whole of it again.
   */
  const holdThread = (threadId: string) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const hold: ThreadHold = { threadId };
        return Effect.as(
          Ref.update(remembered, ({ holds, threads }) => ({ holds: [...holds, hold], threads })),
          hold,
        );
      }),
      (hold) =>
        Ref.update(remembered, ({ holds, threads }) =>
          withoutOldIdle({ holds: holds.filter((other) => other !== hold), threads }),
        ),
    ).pipe(Effect.asVoid);

  /**
   * Remembers the thread's messages at a revision once the transaction that read or wrote them
   * commits. A rolled-back transaction leaves nothing: its revision is given again to the next
   * change. A revision remembered at or after this one stays, so messages already handed out keep
   * matching by reference.
   */
  const remember = (entry: RememberedThread) =>
    sql.afterCommit(
      Ref.update(remembered, (current) =>
        Arr.some(
          current.threads,
          (other) => other.threadId === entry.threadId && other.revision >= entry.revision,
        )
          ? current
          : withoutOldIdle({
              holds: current.holds,
              threads: Arr.prepend(
                Arr.filter(current.threads, (other) => other.threadId !== entry.threadId),
                entry,
              ),
            }),
      ),
    );

  const revisionOf = (threadId: string) =>
    sql`SELECT revision FROM chat_threads WHERE thread_id = ${threadId}`;
  const RevisionRow = Schema.Struct({ revision: Schema.Int });

  /** The revision the thread's last change gave it. */
  const threadRevision = SqlSchema.findOne({
    Request: Schema.String,
    Result: RevisionRow,
    execute: revisionOf,
  });
  const savedRevision = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: RevisionRow,
    execute: revisionOf,
  });

  /** The thread's messages as its rows hold them, remembered at the revision they were read at. */
  const readThread = (threadId: string) =>
    Effect.flatMap(
      rows.stored(threadId),
      Option.match({
        onNone: () => Effect.succeed<ReadonlyArray<StoredMessage>>([]),
        onSome: (stored) =>
          Effect.tap(decodeThread(stored.messages), (messages) =>
            remember({ threadId, revision: stored.revision, messages }),
          ),
      }),
    );

  /**
   * The thread's messages; a thread never saved is empty. `ChatState` writes the threads of
   * sessions recorded before chat state at startup, so a missing thread is a new one: rebuilding
   * it from nodes would repeat the user node `AgentChat` records just before a first run.
   * Remembered messages are given while the thread is still at their revision; otherwise its rows
   * are read.
   */
  const thread = (threadId: string) =>
    Effect.flatMap(
      Effect.zip(savedRevision(threadId), Ref.get(remembered)),
      ([saved, { threads }]) =>
        Option.match(
          Option.flatMap(saved, ({ revision }) =>
            Arr.findFirst(
              threads,
              (entry) => entry.threadId === threadId && entry.revision === revision,
            ),
          ),
          {
            onNone: () => readThread(threadId),
            onSome: (entry) => Effect.succeed(entry.messages),
          },
        ),
    ).pipe(Effect.withSpan("RunStore.thread"));

  const threadRow = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ present: Schema.Literals([0, 1]) }),
    execute: (threadId) =>
      sql`SELECT EXISTS(SELECT 1 FROM chat_threads WHERE thread_id = ${threadId}) AS present`,
  });

  /** Whether the thread was ever saved. */
  const threadSaved = (threadId: string) =>
    Effect.map(threadRow(threadId), ({ present }) => present === 1);

  const runningRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ run_id: Schema.String }),
    execute: (threadId) => sql`
      SELECT run_id FROM chat_runs WHERE thread_id = ${threadId} AND status = 'running'
      ORDER BY started_at DESC LIMIT 1`,
  });

  /** The thread's run that is still going. */
  const activeRun = (threadId: string) =>
    Effect.map(
      runningRow(threadId),
      Option.map((row) => row.run_id),
    );

  /** A page of the thread's shown messages. */
  const history = yield* HistoryPageReader;

  /**
   * Replaces the thread and its shown messages together. Empty user text is never kept. Only the
   * messages from the first one that differs from the stored thread are written again, and the
   * shown messages from the one that holds it: a run saves its conversation after each step with
   * the earlier messages unchanged.
   */
  const saveThread = Effect.fn("RunStore.saveThread")(function* (
    threadId: string,
    messages: ReadonlyArray<StoredMessage>,
  ) {
    const kept = messages.filter((message) => !isEmptyUserText(message));
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO chat_threads (thread_id, updated_at) VALUES (${threadId}, ${updatedAt})
          ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`;
        // Compared with the thread as stored, which other writers also change.
        const stored = yield* thread(threadId);
        const shownCurrent = yield* display.isCurrent(threadId);
        const from = firstChange(stored, kept);
        yield* Effect.when(rows.removeFrom(threadId, from), Effect.succeed(from < stored.length));
        const written = yield* rows.insertFrom(threadId, from, kept.slice(from));
        const { revision } = yield* threadRevision(threadId);
        // Remembered as a read decodes them: the earlier messages as stored, the new ones from the
        // text written for them.
        yield* remember({
          threadId,
          revision,
          messages: [
            ...stored.slice(0, from),
            ...(yield* Effect.forEach(written, (text) => decodeMessage(text), { concurrency: 1 })),
          ],
        });
        // Shown messages another writer left behind are made again from the first message.
        yield* Effect.when(
          display.rewrite(threadId, kept, shownCurrent ? from : 0),
          Effect.succeed(!shownCurrent || from < Math.max(stored.length, kept.length)),
        );
      }),
    );
  });

  /**
   * Writes a call just before its tool runs. A resume run runs a call under the id an earlier run
   * gave it, so a row already there becomes this run's, with no end.
   */
  const callStarted = Effect.fn("RunStore.callStarted")(function* (call: {
    readonly threadId: string;
    readonly runId: string;
    readonly toolCallId: string;
    readonly name: string;
    readonly arguments: string;
  }) {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO run_tool_calls (thread_id, tool_call_id, run_id, name, arguments, started_at)
      VALUES (${call.threadId}, ${call.toolCallId}, ${call.runId}, ${call.name},
        ${call.arguments}, ${startedAt})
      ON CONFLICT(thread_id, tool_call_id) DO UPDATE SET run_id = excluded.run_id,
        name = excluded.name, arguments = excluded.arguments, started_at = excluded.started_at,
        ended_at = NULL, outcome = NULL, result = NULL`;
  });

  /** Writes how a started call ended and what its model reads; a call never written stays so. */
  const callEnded = Effect.fn("RunStore.callEnded")(function* (end: {
    readonly threadId: string;
    readonly toolCallId: string;
    readonly outcome: "returned" | "failed";
    readonly result: string;
  }) {
    const endedAt = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE run_tool_calls
      SET ended_at = ${endedAt}, outcome = ${end.outcome}, result = ${end.result}
      WHERE thread_id = ${end.threadId} AND tool_call_id = ${end.toolCallId}`;
  });

  const cutCallRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: Schema.String, runId: Schema.String }),
    Result: CutCallRow,
    execute: ({ threadId, runId }) => sql`
      SELECT run_id, tool_call_id, name, arguments, outcome, result FROM run_tool_calls
      WHERE thread_id = ${threadId} AND run_id != ${runId}
      ORDER BY started_at, rowid`,
  });

  /**
   * The thread's calls that a run other than `runId` started in a step it never saved, in the
   * order they started.
   */
  const cutCalls = (threadId: string, runId: string) =>
    Effect.map(cutCallRows({ threadId, runId }), Arr.map(cutCall));

  /**
   * Moves the calls the earlier threads were cut with to `threadId`, so its first run tells them.
   * A call `threadId` already holds under the same id stays, and the earlier one is dropped.
   */
  const inheritCutCalls = Effect.fn("RunStore.inheritCutCalls")(function* (
    threadId: string,
    earlier: ReadonlyArray<string>,
  ) {
    yield* Effect.when(
      sql.withTransaction(
        Effect.andThen(
          sql`
            UPDATE OR IGNORE run_tool_calls SET thread_id = ${threadId}
            WHERE thread_id IN ${sql.in(earlier)}`,
          sql`DELETE FROM run_tool_calls WHERE thread_id IN ${sql.in(earlier)}`,
        ),
      ),
      Effect.succeed(earlier.length > 0),
    );
  });

  /**
   * Saves the thread as {@link saveThread} does and deletes these calls with it: once a step is
   * saved, the conversation holds its calls.
   */
  const saveStep = Effect.fn("RunStore.saveStep")(function* (
    threadId: string,
    messages: ReadonlyArray<StoredMessage>,
    toolCallIds: ReadonlyArray<string>,
  ) {
    yield* sql.withTransaction(savingStep(threadId, messages, toolCallIds));
  });
  const savingStep = (
    threadId: string,
    messages: ReadonlyArray<StoredMessage>,
    toolCallIds: ReadonlyArray<string>,
  ) =>
    Effect.andThen(
      saveThread(threadId, messages),
      Effect.when(
        sql`
          DELETE FROM run_tool_calls
          WHERE thread_id = ${threadId} AND tool_call_id IN ${sql.in(toolCallIds)}`,
        Effect.succeed(toolCallIds.length > 0),
      ),
    );

  /**
   * Saves a step at its end as {@link saveStep} does, and counts it as the run's progress in the
   * same transaction.
   */
  const saveEndedStep = Effect.fn("RunStore.saveEndedStep")(function* (
    run: { readonly runId: string; readonly threadId: string },
    messages: ReadonlyArray<StoredMessage>,
    toolCallIds: ReadonlyArray<string>,
  ) {
    yield* sql.withTransaction(
      Effect.andThen(
        savingStep(run.threadId, messages, toolCallIds),
        sql`UPDATE chat_runs SET saved_steps = saved_steps + 1 WHERE run_id = ${run.runId}`,
      ),
    );
  });

  const runUsage = SqlSchema.findOne({
    Request: Schema.String,
    Result: RunUsage,
    execute: (runId) => sql`SELECT usage FROM chat_runs WHERE run_id = ${runId}`,
  });

  /**
   * Starts the run, or continues the stored one; gives the usage it already counted. A run the
   * server started to go on with a cut run is marked so as it starts.
   */
  const startRun = Effect.fn("RunStore.startRun")(function* (run: {
    readonly runId: string;
    readonly threadId: string;
    readonly continuesCut: boolean;
  }) {
    const startedAt = yield* Clock.currentTimeMillis;
    const stored = yield* sql.withTransaction(
      sql`
        INSERT INTO chat_runs (run_id, thread_id, status, started_at, continues_cut)
        VALUES (${run.runId}, ${run.threadId}, 'running', ${startedAt},
          ${run.continuesCut ? 1 : 0})
        ON CONFLICT(run_id) DO NOTHING`.pipe(Effect.andThen(runUsage(run.runId))),
    );
    return Option.fromNullishOr(stored.usage);
  });

  /** Records how the run ended, with the usage it counted. */
  const endRun = Effect.fn("RunStore.endRun")(function* (
    runId: string,
    end: RunEnd,
    usage: Option.Option<StoredUsage>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const finished = { finished_at: now, detached_since: null };
    const columns = RunEnd.$match(end, {
      Completed: () => ({ status: "completed", ...finished }),
      Interrupted: () => ({ status: "interrupted" }),
      Failed: ({ message, code }) => ({
        status: "failed",
        ...finished,
        error: message,
        error_code: Option.getOrNull(code),
      }),
      Aborted: () => ({ status: "aborted", ...finished }),
    });
    const counted = yield* Effect.transposeOption(Option.map(usage, Schema.encodeEffect(Usage)));
    yield* sql`UPDATE chat_runs SET ${sql.update({
      ...columns,
      ...Option.match(counted, { onNone: () => ({}), onSome: (text) => ({ usage: text }) }),
    })} WHERE run_id = ${runId}`;
  });

  const runRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: RunRow,
    execute: (runId) => sql`
      SELECT run_id, thread_id, status, error, error_code, saved_steps, continues_cut, finished_at
      FROM chat_runs WHERE run_id = ${runId}`,
  });

  /** The run's record. Run ids are unique across threads. */
  const run = (runId: string) => Effect.map(runRow(runId), Option.map(storedRun));

  const lastRunRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: RunRow,
    execute: (threadId) => sql`
      SELECT run_id, thread_id, status, error, error_code, saved_steps, continues_cut, finished_at
      FROM chat_runs
      WHERE thread_id = ${threadId} ORDER BY started_at DESC, run_id DESC LIMIT 1`,
  });

  /** The thread's newest run. */
  const lastRun = (threadId: string) => Effect.map(lastRunRow(threadId), Option.map(storedRun));

  const pendingRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: InterruptRow,
    execute: (threadId) => sql`
      SELECT interrupt_id, run_id, payload FROM chat_interrupts
      WHERE thread_id = ${threadId} AND status = 'pending'
      ORDER BY requested_at, seq`,
  });

  /** The thread's interrupts that wait for an answer, in the order they were asked. */
  const pendingInterrupts = (threadId: string) =>
    Effect.map(pendingRows(threadId), (rows) =>
      rows.map((row): PendingInterrupt => ({
        interruptId: row.interrupt_id,
        runId: row.run_id,
        payload: row.payload,
      })),
    );

  const pendingRowsOfRun = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: Schema.String, runId: Schema.String }),
    Result: InterruptRow,
    execute: ({ threadId, runId }) => sql`
      SELECT interrupt_id, run_id, payload FROM chat_interrupts
      WHERE thread_id = ${threadId} AND run_id = ${runId} AND status = 'pending'
      ORDER BY requested_at, seq`,
  });

  /** The run's interrupts that wait for an answer, in the order they were asked. */
  const pendingInterruptsOfRun = (threadId: string, runId: string) =>
    Effect.map(pendingRowsOfRun({ threadId, runId }), (rows) =>
      rows.map((row): PendingInterrupt => ({
        interruptId: row.interrupt_id,
        runId: row.run_id,
        payload: row.payload,
      })),
    );

  const anyPending = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ pending: Schema.BooleanFromBit }),
    execute: (threadId) => sql`SELECT EXISTS (SELECT 1 FROM chat_interrupts
      WHERE thread_id = ${threadId} AND status = 'pending') AS "pending"`,
  });

  /** Whether an interrupt of the thread waits for an answer. */
  const hasPendingInterrupts = (threadId: string) =>
    Effect.map(anyPending(threadId), (row) => row.pending);

  const waitingRunRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: Schema.Struct({
      threadId: Schema.String,
      runId: Schema.String,
      requestedAt: Schema.Finite,
      toolNames: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
    execute: (threadIds) => sql`
      SELECT thread_id AS "threadId", run_id AS "runId", min(requested_at) AS "requestedAt",
        json_group_array(CASE json_extract(payload, '$.reason')
            WHEN 'tool_call' THEN json_extract(payload, '$.metadata.toolName')
            ELSE json_extract(payload, '$.metadata.payload.toolName') END
          ORDER BY requested_at, seq) AS "toolNames"
      FROM chat_interrupts
      WHERE thread_id IN ${sql.in(threadIds)} AND status = 'pending'
      GROUP BY thread_id, run_id
      ORDER BY min(requested_at)`,
  });

  /**
   * The runs of these threads that wait for the user's answers: when the first was asked and the
   * tools each answer is for, in the order they were asked.
   */
  const waitingRunsOf = (threadIds: ReadonlyArray<string>) =>
    Arr.isReadonlyArrayNonEmpty(threadIds) ? waitingRunRows(threadIds) : Effect.succeed([]);

  /** Asks the user: one pending row per interrupt of the run. */
  const createInterrupts = Effect.fn("RunStore.createInterrupts")(function* (
    run: { readonly runId: string; readonly threadId: string },
    interrupts: ReadonlyArray<StoredInterruptPayload>,
  ) {
    const requestedAt = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      interrupts,
      (interrupt) =>
        Effect.flatMap(
          Schema.encodeEffect(Payload)(interrupt),
          (payload) => sql`
            INSERT INTO chat_interrupts (interrupt_id, run_id, thread_id, status, requested_at, payload)
            VALUES (${interrupt.id}, ${run.runId}, ${run.threadId}, 'pending', ${requestedAt}, ${payload})
            ON CONFLICT(interrupt_id) DO NOTHING`,
        ),
      { discard: true, concurrency: 1 },
    );
  });

  const rejected = (reason: InterruptCommitRejected["reason"], interruptId: string) =>
    InterruptCommitRejected.make({ reason, interruptId });

  /** The asked interrupts that do not wait; a missing one has no status. */
  const notPendingAmong = SqlSchema.findAll({
    Request: Schema.fromJsonString(Schema.Array(Schema.String)),
    Result: Schema.Struct({
      interruptId: Schema.String,
      status: Schema.NullOr(InterruptStatus.fields.status),
    }),
    execute: (interruptIds) => sql`
      SELECT asked.value AS "interruptId", interrupt.status
      FROM json_each(${interruptIds}) asked
      LEFT JOIN chat_interrupts interrupt ON interrupt.interrupt_id = asked.value
      WHERE interrupt.status IS NULL OR interrupt.status != 'pending'`,
  });

  const answered = (resolvedAt: number) =>
    InterruptAnswer.$match({
      Resolved: ({ interruptId, response }) =>
        Effect.flatMap(
          Schema.encodeEffect(Response)(response),
          (text) => sql`
            UPDATE chat_interrupts SET status = 'resolved', resolved_at = ${resolvedAt}, response = ${text}
            WHERE interrupt_id = ${interruptId}`,
        ),
      Cancelled: ({ interruptId }) => sql`
        UPDATE chat_interrupts SET status = 'cancelled', resolved_at = ${resolvedAt}
        WHERE interrupt_id = ${interruptId}`,
    });

  /** Answers a batch of interrupts at once, or none of them. */
  const commitInterrupts = Effect.fn("RunStore.commitInterrupts")(function* (
    answers: ReadonlyArray<InterruptAnswer>,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Every answer is checked before any is written; the first failing one, in order, names it.
        const notPending = HashMap.fromIterable(
          Iterable.map(
            yield* notPendingAmong(answers.map((answer) => answer.interruptId)),
            (interrupt) => [interrupt.interruptId, interrupt.status] as const,
          ),
        );
        yield* Effect.reduce(answers, HashSet.empty<string>, (seen, { interruptId }) =>
          HashSet.has(seen, interruptId)
            ? Effect.fail(rejected("duplicate-interrupt", interruptId))
            : Option.match(HashMap.get(notPending, interruptId), {
                onNone: () => Effect.succeed(HashSet.add(seen, interruptId)),
                onSome: (status) =>
                  Effect.fail(
                    rejected(
                      status === null ? "missing-interrupt" : "interrupt-not-pending",
                      interruptId,
                    ),
                  ),
              }),
        );
        yield* Effect.forEach(answers, answered(yield* Clock.currentTimeMillis), {
          discard: true,
          concurrency: 1,
        });
      }),
    );
  });

  /**
   * Retires the approvals a page can still show after their continuation was lost. The
   * approval-required tool never runs: the interrupts are cancelled and their run fails, so the
   * thread can take a new run. Gives how many interrupts it cancelled.
   */
  const discardPendingInterrupts = Effect.fn("RunStore.discardPendingInterrupts")(function* (
    threadId: string,
  ) {
    const discardedAt = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const discarded = yield* sql`
          UPDATE chat_interrupts SET status = 'cancelled', resolved_at = ${discardedAt}
          WHERE thread_id = ${threadId} AND status = 'pending'
          RETURNING interrupt_id`;
        yield* Effect.when(
          sql`
            UPDATE chat_runs
            SET status = 'failed', finished_at = ${discardedAt},
                error = 'The approval continuation was no longer available, so the request was discarded.',
                error_code = ${interruptContinuationLostCode}
            WHERE thread_id = ${threadId} AND status IN ('running', 'interrupted')`,
          Effect.succeed(discarded.length > 0),
        );
        return discarded.length;
      }),
    );
  });

  const metadataRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ namespace: Schema.String, key: Schema.String }),
    Result: Schema.Struct({ value: Value }),
    execute: ({ namespace, key }) =>
      sql`SELECT value FROM chat_metadata WHERE namespace = ${namespace} AND key = ${key}`,
  });

  const metadata = {
    get: (namespace: string, key: string) =>
      Effect.map(
        metadataRow({ namespace, key }),
        Option.map((row) => row.value),
      ),
    set: Effect.fn("RunStore.metadata.set")(function* (
      namespace: string,
      key: string,
      value: JsonValue,
    ) {
      const text = yield* Schema.encodeEffect(Value)(value);
      yield* sql`
        INSERT INTO chat_metadata VALUES (${namespace}, ${key}, ${text})
        ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value`;
    }),
    delete: (namespace: string, key: string) =>
      Effect.asVoid(sql`DELETE FROM chat_metadata WHERE namespace = ${namespace} AND key = ${key}`),
  };

  /** A `session_summaries` row: it ends at a user statement or at a step, never both. */
  const SummaryRow = Schema.Union([
    Schema.Struct({
      text: Schema.String,
      nextStatement: Schema.Int,
      nextStatementNodeId: Schema.String,
      nextCallId: Schema.Null,
    }),
    Schema.Struct({
      text: Schema.String,
      nextStatement: Schema.Null,
      nextStatementNodeId: Schema.Null,
      nextCallId: Schema.String,
    }),
  ]);
  const summaryRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: SummaryRow,
    execute: (sessionId) => sql`SELECT text, next_turn AS nextStatement,
        next_turn_node_id AS nextStatementNodeId, next_call_id AS nextCallId
      FROM session_summaries WHERE session_id = ${sessionId}`,
  });
  const summaryOf = (row: typeof SummaryRow.Type): SessionSummary => ({
    text: row.text,
    end:
      row.nextCallId === null
        ? SummaryEnd.cases.Statement.make({
            statement: row.nextStatement,
            nodeId: row.nextStatementNodeId,
          })
        : SummaryEnd.cases.Step.make({ callId: row.nextCallId }),
  });
  const storedSummary = (sessionId: string) =>
    Effect.map(summaryRow(sessionId), Option.map(summaryOf));
  const sameSummary = Option.makeEquivalence(Schema.toEquivalence(SessionSummary));
  const metadataFailed = <C>(cause: C) => ChatMetadataFailed.make({ cause });

  /** The same rows as compaction, model handoff and context usage use them. */
  const chatMetadata: ChatMetadata = {
    get: (namespace, key) =>
      metadata.get(namespace, key).pipe(
        Effect.mapBoth({
          onSuccess: Option.getOrUndefined,
          onFailure: metadataFailed,
        }),
      ),
    set: (namespace, key, value) =>
      Effect.mapError(metadata.set(namespace, key, value), metadataFailed),
    summary: (sessionId) => Effect.mapError(storedSummary(sessionId), metadataFailed),
    replaceSummary: (sessionId, from, next) =>
      Effect.gen(function* () {
        const current = yield* storedSummary(sessionId);
        if (!sameSummary(current, from)) return false;
        const [statement, callId] = SummaryEnd.match(next.end, {
          Statement: ({ statement, nodeId }) => [{ statement, nodeId }, null] as const,
          Step: ({ callId }) => [null, callId] as const,
        });
        yield* sql`INSERT INTO session_summaries
            (session_id, text, next_turn, next_turn_node_id, next_call_id)
          VALUES (${sessionId}, ${next.text}, ${statement?.statement ?? null}, ${statement?.nodeId ?? null},
            ${callId})
          ON CONFLICT(session_id) DO UPDATE SET text = excluded.text,
            next_turn = excluded.next_turn, next_turn_node_id = excluded.next_turn_node_id,
            next_call_id = excluded.next_call_id`;
        return true;
      }).pipe(sql.withTransaction, Effect.mapError(metadataFailed)),
  };

  return {
    thread,
    threadSaved,
    historyPage: history.read,
    activeRun,
    saveThread,
    callStarted,
    callEnded,
    cutCalls,
    inheritCutCalls,
    saveStep,
    saveEndedStep,
    holdThread,
    startRun,
    endRun,
    run,
    lastRun,
    pendingInterrupts,
    pendingInterruptsOfRun,
    hasPendingInterrupts,
    waitingRunsOf,
    createInterrupts,
    commitInterrupts,
    discardPendingInterrupts,
    metadata,
    chatMetadata,
  };
});

/** Chat rows of the Effect AI loop, which the app reads too. */
export class RunStore extends Context.Service<RunStore, Effect.Success<typeof make>>()(
  "memory-agent/loop/store/RunStore",
) {
  static readonly layer = Layer.effect(RunStore, make).pipe(Layer.provide(HistoryPageReader.layer));
}
