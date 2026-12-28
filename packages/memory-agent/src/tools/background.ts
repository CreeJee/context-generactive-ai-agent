import {
  HashMap,
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";
import { deliveryFor } from "../agent/notification-delivery.ts";
import { BackgroundKind, RunningBackgroundTask } from "../agent/run-state.ts";
import { AppEvents } from "../events/app-events.ts";
import { SecretRedactor } from "../secrets/redactor.ts";
import { MessageDelivery } from "../sessions/message-delivery.ts";
import { OrchestratorNotifications } from "../sessions/orchestrator-notifications.ts";
import { BackgroundEndedStatus } from "./background-end.ts";
import { ToolFailed } from "./failure.ts";
import { runTool, type RunTool } from "./run-tool.ts";
import { failureAnnotations, failureTags } from "../runtime/logged-failures.ts";

export interface BackgroundBinding {
  readonly sessionId: string;
  readonly runId: string;
  readonly abortSignal: AbortSignal;
}

export class BackgroundOperationFailed extends Schema.TaggedError<
  BackgroundOperationFailed,
  { readonly brand: unique symbol }
>()("BackgroundOperationFailed", { cause: Schema.Defect() }) {}

export class BackgroundStoreFailed extends Schema.TaggedError<
  BackgroundStoreFailed,
  { readonly brand: unique symbol }
>()("BackgroundStoreFailed", {
  operation: Schema.Literals(["read", "write", "decode"]),
  cause: Schema.Defect(),
}) {}

/** The model reads `message`; it is fixed and names no task data. */
export class BackgroundTaskNotFound extends Schema.TaggedError<
  BackgroundTaskNotFound,
  { readonly brand: unique symbol }
>()("BackgroundTaskNotFound", { message: Schema.String }) {}

const parentInterrupted = (signal: AbortSignal) =>
  Effect.callback<never>((resume) => {
    const interrupt = () => resume(Effect.interrupt);
    const listen = () => signal.addEventListener("abort", interrupt, { once: true });
    // An abort before the listener fires no event, so the check and the listener are one step.
    (signal.aborted ? interrupt : listen)();
    return Effect.sync(() => signal.removeEventListener("abort", interrupt));
  });

/** Interrupts the caller when `signal` is already aborted. */
const interruptIfAborted = (signal: AbortSignal) =>
  Effect.when(
    Effect.interrupt,
    Effect.sync(() => signal.aborted),
  );

const Running = Schema.Literal("running");

/** A task's saved result, once it ended. */
const EndedTask = Schema.Struct({ status: BackgroundEndedStatus, result: Schema.String });
export type BackgroundResult = typeof EndedTask.Type;
/** A task as its row stands: running without a result, or ended with one. */
const TaskRow = Schema.Union([Schema.Struct({ status: Running, result: Schema.Null }), EndedTask]);

/** The task a tool call started, as its row stands. */
const CallTaskRow = Schema.Union([
  Schema.Struct({ taskId: Schema.String, status: Running, result: Schema.Null }),
  Schema.Struct({ taskId: Schema.String, status: BackgroundEndedStatus, result: Schema.String }),
]);
export type CallTask = typeof CallTaskRow.Type;

/** The characters of a result one get_background_result call gives. */
const resultPageSize = 4000;

/** A page of an ended task's result, as get_background_result gives it to the model. */
const resultPage = (taskId: string, task: BackgroundResult, offset: number) => {
  const end = Math.min(offset + resultPageSize, task.result.length);
  return {
    taskId,
    status: task.status,
    result: task.result.slice(offset, end),
    offset,
    nextOffset: end < task.result.length ? end : null,
    length: task.result.length,
  };
};

/** The first page of the ended task a call started, as get_background_result gives it. */
export const firstResultPage = (task: CallTask & BackgroundResult) =>
  resultPage(task.taskId, task, 0);

/** A task's end that its session has not been told of yet. */
export interface BackgroundEnd {
  readonly taskId: string;
  /** The run that started the task: a chat run, or one of the kanban board's (`isBoardRun`). */
  readonly parentRunId: string;
  readonly kind: BackgroundKind;
  readonly title: string;
  readonly status: BackgroundResult["status"];
}

/** An ended task as its end is told: what the notification carries, and where and how it goes. */
const EndRow = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  parent_run_id: Schema.String,
  kind: BackgroundKind,
  title: Schema.String,
  status: BackgroundEndedStatus,
  delivery: MessageDelivery,
});
const RunningRow = Schema.Struct({
  id: Schema.String,
  kind: BackgroundKind,
  title: Schema.String,
  started_at: Schema.Finite,
});

const ResultInput = Schema.Struct({
  taskId: Schema.NonEmptyString,
  offset: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
});

const getBackgroundResult = {
  name: "get_background_result",
  description:
    "Retrieve one background task's saved, redacted result by taskId: a sh skill run or an external agent's (ACP) answer. Result is JSON text, paged in 4000-character chunks with nextOffset; read all required pages before relying on it. Returns running if unfinished; interrupted after restart means do not retry blindly. A notification alone is not a result.",
  parameters: ResultInput,
} as const;

const cancelBackgroundTask = {
  name: "cancel_background_task",
  description:
    "Stop one background task in this session and await its cleanup. Does not undo effects already performed.",
  parameters: ResultInput,
} as const;

/**
 * What a task still running tells the model. The server waits for it: the session's Plan holds
 * until it ends, and its notification starts the next run.
 */
const awaitedByServer =
  "Do not poll it or watch its progress: end this run when nothing else is left, and its completion notification starts your next run.";

/** What a task whose end could not be saved reads as. */
const endNotSaved: BackgroundResult = {
  status: "failed",
  result: "Result unavailable: its end could not be saved. Inspect its effects before retrying.",
};

/** What a task the previous process left running reads as. */
const restartedResult =
  "Stopped by a server restart before it finished. Inspect its effects before retrying.";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const redactor = yield* SecretRedactor;
  const events = yield* AppEvents;
  const notifications = yield* OrchestratorNotifications;
  const fibers = yield* FiberMap.make<string>();
  const dispatch = yield* Semaphore.make(1);
  /** Each running task's session, by task id. */
  const sessions = yield* Ref.make(HashMap.empty<string, string>());
  /** Each task as it ends, with its session. */
  const taskEnds = yield* PubSub.unbounded<{
    readonly taskId: string;
    readonly sessionId: string;
  }>();

  const stored =
    (operation: BackgroundStoreFailed["operation"]) =>
    <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.mapError(effect, (cause) =>
        BackgroundStoreFailed.make({
          operation: cause._tag === "SchemaError" ? "decode" : operation,
          cause,
        }),
      );

  const selectEnd = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: EndRow,
    execute: (taskId) =>
      sql`SELECT id, session_id, parent_run_id, kind, title, status, delivery
        FROM background_tasks WHERE id = ${taskId} AND finished_at IS NOT NULL`,
  });
  /**
   * Puts the ended task's end in its conversation's notifications, under the task's id, and
   * returns the task's row. The notifications keep one row per id, so the end is there once however
   * often this is called. A task that did not end, or that went with its conversation, has no end
   * to tell.
   */
  const tellEnd = (taskId: string) =>
    Effect.tap(
      stored("read")(selectEnd(taskId)),
      Option.match({
        onNone: () => Effect.void,
        onSome: (task) =>
          stored("write")(
            notifications.putOnce({
              id: task.id,
              sessionId: task.session_id,
              sender: "task",
              delivery: task.delivery,
              payload: {
                _tag: "BackgroundEnd",
                taskId: task.id,
                parentRunId: task.parent_run_id,
                kind: task.kind,
                title: task.title,
                status: task.status,
              },
            }),
          ),
      }),
    );
  /** The ended tasks whose end is not in the notifications, oldest end first. */
  const selectEndsNotPut = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String }),
    execute: () =>
      sql`SELECT b.id FROM background_tasks b
        WHERE b.finished_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM orchestrator_notifications i WHERE i.id = b.id
        )
        ORDER BY b.finished_at, b.id`,
  });

  // Tasks the previous process left running ended with it; their end is told like any other.
  yield* Effect.flatMap(
    Clock.currentTimeMillis,
    (now) =>
      sql`UPDATE background_tasks
      SET status = 'interrupted', result = ${restartedResult}, finished_at = ${now}
      WHERE status = 'running'`,
  ).pipe(stored("write"));
  // The end of a task is saved first and put in the notifications after, not in one transaction.
  // The tasks interrupted just now, and those a process saved the end of and then died, get their
  // row here.
  yield* Effect.forEach(yield* stored("read")(selectEndsNotPut()), ({ id }) => tellEnd(id), {
    discard: true,
    concurrency: 1,
  });

  const selectTask = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: Schema.String, taskId: Schema.String }),
    Result: TaskRow,
    execute: ({ sessionId, taskId }) =>
      sql`SELECT status, result FROM background_tasks
        WHERE id = ${taskId} AND session_id = ${sessionId}`,
  });
  const owned = Effect.fn("BackgroundTasks.owned")(function* (sessionId: string, taskId: string) {
    return yield* Effect.fromOption(yield* stored("read")(selectTask({ sessionId, taskId })), () =>
      BackgroundTaskNotFound.make({ message: "Background task not found in this session" }),
    );
  });
  /**
   * The task as the model reads it. One the database still has running but that runs no more in
   * this process could not save its end.
   */
  const current = Effect.fn("BackgroundTasks.current")(function* (
    sessionId: string,
    taskId: string,
  ) {
    const task = yield* owned(sessionId, taskId);
    const live = HashMap.has(yield* Ref.get(sessions), taskId);
    return task.status === "running" && !live ? endNotSaved : task;
  });
  /** The task's result once it ended. */
  const ended = (sessionId: string, taskId: string) =>
    Effect.map(current(sessionId, taskId), Option.liftPredicate(Schema.is(EndedTask)));

  const selectPrior = SqlSchema.findOneOption({
    Request: Schema.Struct({ runId: Schema.String, toolCallId: Schema.String }),
    Result: Schema.Struct({
      taskId: Schema.String,
      status: Schema.Union([Running, BackgroundEndedStatus]),
    }),
    execute: ({ runId, toolCallId }) =>
      sql`SELECT id AS taskId, status FROM background_tasks
        WHERE parent_run_id = ${runId} AND tool_call_id = ${toolCallId}`,
  });

  const selectCallTask = SqlSchema.findOneOption({
    Request: Schema.Struct({ runId: Schema.String, toolCallId: Schema.String }),
    Result: CallTaskRow,
    execute: ({ runId, toolCallId }) =>
      sql`SELECT id AS taskId, status, result FROM background_tasks
        WHERE parent_run_id = ${runId} AND tool_call_id = ${toolCallId}`,
  });

  const start = Effect.fn("BackgroundTasks.start")(function* (
    binding: BackgroundBinding,
    toolCallId: string,
    kind: BackgroundKind,
    request: string,
    /** The report the task saves when it ends; the model reads it with get_background_result. */
    operation: Effect.Effect<string, BackgroundOperationFailed>,
  ) {
    yield* interruptIfAborted(binding.abortSignal);
    const { sessionId } = binding;
    const hiddenRequest = yield* redactor.redactText(request);
    const launch = Effect.gen(function* () {
      const taskId = yield* crypto.uuidV4();
      yield* stored("write")(
        Effect.flatMap(
          Clock.currentTimeMillis,
          (now) => sql`INSERT INTO background_tasks
            (id, session_id, parent_run_id, tool_call_id, kind, title, status, started_at, delivery)
            VALUES (${taskId}, ${sessionId}, ${binding.runId}, ${toolCallId}, ${kind},
              ${hiddenRequest.text.replace(/\s+/gu, " ").slice(0, 80)}, 'running', ${now},
              ${deliveryFor(binding.runId)})`,
        ),
      );
      yield* Ref.update(sessions, HashMap.set(taskId, sessionId));
      const finish = Effect.fn("BackgroundTasks.finish")(function* (
        exit: Exit.Exit<string, BackgroundOperationFailed>,
      ) {
        const end = Exit.match(exit, {
          onSuccess: (report): BackgroundResult => ({ status: "completed", result: report }),
          onFailure: (cause): BackgroundResult =>
            Cause.hasInterrupts(cause)
              ? {
                  status: "cancelled",
                  result: "Operation stopped. Inspect its effects before retrying.",
                }
              : // Tags only: the cause can hold command output, paths or provider text.
                {
                  status: "failed",
                  result: `Operation failed (${failureTags(cause)}). Inspect its effects before retrying.`,
                },
        });
        const hidden = yield* redactor.redactText(end.result);
        const now = yield* Clock.currentTimeMillis;
        yield* stored("write")(sql`UPDATE background_tasks
          SET status = ${end.status}, result = ${hidden.text}, finished_at = ${now}
          WHERE id = ${taskId}`);
        yield* tellEnd(taskId);
      });
      const job = Effect.raceFirst(operation, parentInterrupted(binding.abortSignal)).pipe(
        Effect.onExit((exit) =>
          finish(exit).pipe(
            Effect.catch((error) =>
              Effect.logError("Background task end not recorded", {
                taskId,
                ...failureAnnotations(error),
              }),
            ),
          ),
        ),
        Effect.exit,
        // Off the running list before the wakeup, which holds the session's Plan while its
        // background work runs.
        Effect.ensuring(
          Ref.update(sessions, HashMap.remove(taskId)).pipe(
            Effect.andThen(PubSub.publish(taskEnds, { taskId, sessionId })),
            Effect.andThen(events.publishSession(sessionId, "run-state")),
          ),
        ),
        Effect.asVoid,
      );
      yield* FiberMap.run(fibers, taskId, Effect.interruptible(job));
      yield* events.publishSession(sessionId, "run-state");
      return {
        status: "running" as const,
        taskId,
        nextAction: `Continue independent work. ${awaitedByServer} Retrieve the result with get_background_result then.`,
      };
    });
    return yield* dispatch.withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* interruptIfAborted(binding.abortSignal);
          const prior = yield* stored("read")(selectPrior({ runId: binding.runId, toolCallId }));
          return yield* Option.match(prior, {
            onSome: (dispatched) =>
              Effect.succeed({
                ...dispatched,
                nextAction:
                  "This operation was already dispatched. Retrieve its result; do not resend it.",
              }),
            onNone: () => launch,
          });
        }),
      ),
    );
  });

  /** The tools' calls in `sessionId`. */
  const callsFor = (sessionId: string) => ({
    getResult: ({ taskId, offset = 0 }: typeof ResultInput.Type) =>
      Effect.map(current(sessionId, taskId), (task) => {
        if (task.status === "running")
          return { taskId, status: task.status, nextAction: awaitedByServer };
        return resultPage(taskId, task, offset);
      }),
    cancel: ({ taskId }: typeof ResultInput.Type) =>
      Effect.gen(function* () {
        // A task the session does not own is refused before anything stops, so the call changed
        // nothing and does not leave its run's outcome unknown.
        yield* owned(sessionId, taskId).pipe(
          Effect.catchTag("BackgroundTaskNotFound", (error) =>
            Effect.fail(
              ToolFailed.make({
                code: "tool_failed",
                tag: error._tag,
                detail: error.message,
                refused: true,
              }),
            ),
          ),
        );
        yield* FiberMap.remove(fibers, taskId);
        return { taskId, status: "stopped" as const };
      }),
  });

  const selectRunning = SqlSchema.findAll({
    Request: Schema.String,
    Result: RunningRow,
    execute: (sessionId) =>
      sql`SELECT id, kind, title, started_at FROM background_tasks
        WHERE session_id = ${sessionId} AND status = 'running' ORDER BY started_at, id`,
  });

  return {
    start,
    /**
     * The task the call `toolCallId` of the run `runId` started, as its row stands. `start` writes
     * the row before the task runs, so a call with no row started no task.
     */
    callTask: (call: { readonly runId: string; readonly toolCallId: string }) =>
      stored("read")(selectCallTask(call)),
    /**
     * The task's result once it ends, waiting at most `milliseconds`; null while it still runs. The
     * run that waited read the result, so the end's notification is delivered to that run at once
     * and is not told again. A task whose end could not be saved has no notification to deliver.
     */
    waitResult: Effect.fn("BackgroundTasks.waitResult")(function* (
      sessionId: string,
      taskId: string,
      milliseconds: number,
    ) {
      const waited = Effect.scoped(
        Effect.gen(function* () {
          // Subscribed before the read, so an end between the two is not missed.
          const ends = yield* PubSub.subscribe(taskEnds);
          const awaitEnd = PubSub.take(ends).pipe(
            Effect.repeat({ until: (end) => end.taskId === taskId }),
            Effect.andThen(ended(sessionId, taskId)),
          );
          return yield* Effect.flatMap(
            ended(sessionId, taskId),
            Option.match({ onSome: Effect.succeedSome, onNone: () => awaitEnd }),
          ).pipe(Effect.timeoutOption(milliseconds), Effect.map(Option.flatten));
        }),
      );
      const result = yield* milliseconds === 0 ? ended(sessionId, taskId) : waited;
      yield* Effect.when(
        // This process's `finish` may stand between saving the end and putting its notification,
        // so the row is put here first; `finish` putting it later leaves it delivered.
        Effect.flatMap(
          tellEnd(taskId),
          Option.match({
            onNone: () => Effect.void,
            onSome: (task) =>
              Effect.asVoid(
                stored("write")(notifications.deliver(sessionId, task.parent_run_id, [taskId])),
              ),
          }),
        ),
        Effect.succeed(Option.isSome(result)),
      );
      return Option.getOrNull(result);
    }),
    /** The session's tasks still going, oldest first. */
    running: (sessionId: string) =>
      Effect.map(stored("read")(selectRunning(sessionId)), (rows) =>
        rows.map((row): RunningBackgroundTask => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          startedAt: row.started_at,
        })),
      ),
    /** The session of each task as it ends. */
    completions: Stream.map(Stream.fromPubSub(taskEnds), ({ sessionId }) => sessionId),
    hasSession: (sessionId: string) =>
      Effect.map(Ref.get(sessions), (running) => HashMap.some(running, (id) => id === sessionId)),
    stopSession: Effect.fn("BackgroundTasks.stopSession")(function* (sessionId: string) {
      yield* (yield* Ref.get(sessions)).pipe(
        HashMap.filter((id) => id === sessionId),
        HashMap.keys,
        Effect.forEach((taskId) => FiberMap.remove(fibers, taskId), {
          concurrency: "unbounded",
          discard: true,
        }),
      );
    }),
    /** The tools run on the loop's fiber, so their spans join the run's trace. */
    toolsFor: (sessionId: string): RunTool[] => {
      const calls = callsFor(sessionId);
      return [
        runTool({ ...getBackgroundResult, lazy: true, handler: calls.getResult }),
        runTool({ ...cancelBackgroundTask, lazy: true, handler: calls.cancel }),
      ];
    },
  };
});

export class BackgroundTasks extends Context.Service<
  BackgroundTasks,
  Effect.Success<typeof make>
>()("memory-agent/tools/background/BackgroundTasks") {
  static readonly layer = Layer.effect(BackgroundTasks, make);
}
