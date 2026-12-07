import { uiPromise } from "../shared/ui-effect";
import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  Array as Arr,
  Data,
  Effect,
  Fiber,
  Function as EffectFunction,
  Option,
  Order,
  Record as EffectRecord,
} from "effect";
import { useQueryClient } from "@tanstack/react-query";
import type { TraceTaskView } from "memory-agent";
import { useEffect, useState } from "react";
import { api } from "../api";
import { useProjectScope } from "../events/context";
import { sessionQueries, useSessionTraceQuery } from "../queries/session";

export type TraceConnection = "connecting" | "live" | "reconnecting";

/** Statuses of a task that has not ended: it runs, waits to, or waits on someone. */
export const activeTaskStatuses: readonly TraceTaskView["status"][] = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "resuming",
];

/** Tasks still going, that nobody asked to archive or delete. */
export const runningTasks = (tasks: readonly TraceTaskView[]) =>
  tasks.filter(
    (task) =>
      activeTaskStatuses.includes(task.status) &&
      task.archivedAt === null &&
      task.deleteRequestedAt === null,
  );

const lastChangedFirst = Order.mapInput(
  Order.flip(Order.Number),
  (task: TraceTaskView) => task.updatedAt,
);

/**
 * Tasks that stopped or ended, that nobody archived or asked to delete, the last changed first:
 * interrupted, resumable, completed, failed and cancelled ones.
 */
export const endedTasks = (tasks: readonly TraceTaskView[]) =>
  Arr.sort(
    tasks.filter(
      (task) =>
        !activeTaskStatuses.includes(task.status) &&
        task.status !== "archived" &&
        task.status !== "deleted" &&
        task.archivedAt === null &&
        task.deleteRequestedAt === null,
    ),
    lastChangedFirst,
  );

/** A task's step as the page shows it: a known server step in the user's words, or the step itself. */
export type StepLabel = Data.TaggedEnum<{
  Known: { readonly descriptor: MessageDescriptor };
  Raw: { readonly text: string };
}>;
export const StepLabel = Data.taggedEnum<StepLabel>();

/** The steps the server records word for word. Changing one there needs it changed here. */
const exactSteps = {
  Queued: msg({ message: "대기 중", comment: "Step of a task in Work Trace: waiting to start" }),
  "Queued for retry": msg({
    message: "다시 시도를 기다리는 중",
    comment: "Step of a task in Work Trace: waiting to run again",
  }),
  "Stopped by a server restart": msg({
    message: "서버가 다시 시작돼 멈춤",
    comment: "Step of a task in Work Trace",
  }),
  "Stopped responding": msg({
    message: "응답이 끊겨 멈춤",
    comment: "Step of a task in Work Trace: the agent stopped sending heartbeats",
  }),
  "Subagent started": msg({
    message: "하위 에이전트 시작",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent completed": msg({
    message: "하위 에이전트 완료",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent cancelled": msg({
    message: "하위 에이전트 취소",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent stopped by the user": msg({
    message: "사용자가 멈춤",
    comment: "Step of a task in Work Trace: the user's stop of the chat stopped this subagent",
  }),
  "Subagent failed": msg({
    message: "하위 에이전트 실패",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent crashed": msg({
    message: "하위 에이전트가 비정상 종료됨",
    comment: "Step of a task in Work Trace",
  }),
  "Queued subagent cancelled": msg({
    message: "시작 전에 취소됨",
    comment: "Step of a task in Work Trace: a queued subagent was cancelled before it ran",
  }),
  "Subagent no longer exists": msg({
    message: "하위 에이전트가 더는 없음",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent not started": msg({
    message: "하위 에이전트가 시작되지 않음",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent stopped before it ran again": msg({
    message: "다시 돌기 전에 멈춤",
    comment: "Step of a task in Work Trace: the user stopped a subagent waiting to run again",
  }),
  "Subagent not continued after a server restart": msg({
    message: "서버가 다시 시작된 뒤 이어 가지 못함",
    comment: "Step of a task in Work Trace",
  }),
  "Subagent not run again after a provider failure": msg({
    message: "모델 제공자 오류 뒤 다시 돌지 못함",
    comment: "Step of a task in Work Trace",
  }),
} satisfies Record<string, MessageDescriptor>;

/** The steps the server records as a fixed start and a tool's name. */
const toolSteps: readonly {
  readonly prefix: string;
  readonly label: (name: string) => MessageDescriptor;
}[] = [
  {
    prefix: "Running ",
    label: (name) =>
      msg({ message: `${name} 실행 중`, comment: "Step of a task in Work Trace: a tool runs" }),
  },
  {
    prefix: "Finished ",
    label: (name) =>
      msg({ message: `${name} 끝남`, comment: "Step of a task in Work Trace: a tool finished" }),
  },
  {
    prefix: "Waiting for approval: ",
    label: (name) =>
      msg({
        message: `${name} 승인 대기`,
        comment: "Step of a task in Work Trace: a tool call waits for the user's approval",
      }),
  },
  {
    prefix: "Approved: ",
    label: (name) =>
      msg({ message: `${name} 승인됨`, comment: "Step of a task in Work Trace: a tool call" }),
  },
  {
    prefix: "Denied: ",
    label: (name) =>
      msg({ message: `${name} 거부됨`, comment: "Step of a task in Work Trace: a tool call" }),
  },
];

/** The server's step in the user's words; a step this table does not know is shown as it is. */
export const stepLabel = (step: string): StepLabel =>
  Option.match(EffectRecord.get<string, MessageDescriptor>(exactSteps, step), {
    onSome: (descriptor) => StepLabel.Known({ descriptor }),
    onNone: () =>
      Option.match(
        Arr.findFirst(toolSteps, ({ prefix }) => step.startsWith(prefix)),
        {
          onSome: ({ prefix, label }) =>
            StepLabel.Known({ descriptor: label(step.slice(prefix.length)) }),
          onNone: () => StepLabel.Raw({ text: step }),
        },
      ),
  });

/** Match a call to its latest durable task, including after a resumed attempt. */
const taskForToolCallBody = (tasks: readonly TraceTaskView[], toolCallId: string) =>
  tasks.findLast((task) => task.parentToolCallId === toolCallId);
export const taskForToolCall: {
  (toolCallId: string): (tasks: readonly TraceTaskView[]) => ReturnType<typeof taskForToolCallBody>;
} & typeof taskForToolCallBody = EffectFunction.dual(2, taskForToolCallBody);

/** One session-level subscription shared by every in-conversation task card. */
export function useWorkTrace(sessionId: string) {
  const projectId = useProjectScope("work_trace");
  const queryClient = useQueryClient();
  const options = sessionQueries.trace(projectId, sessionId);
  const query = useSessionTraceQuery(projectId, sessionId);
  const [connection, setConnection] = useState<TraceConnection>("connecting");

  useEffect(() => {
    let active = true;
    let refreshing = false;
    let dirty = false;
    let source: EventSource | null = null;
    let refreshFiber: Fiber.Fiber<void> | null = null;
    const refresh = () => {
      dirty = true;
      if (refreshing) return;
      refreshing = true;
      // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
      refreshFiber = Effect.runFork(
        Effect.gen(function* () {
          while (active && dirty) {
            dirty = false;
            yield* uiPromise(() => queryClient.invalidateQueries({ queryKey: options.queryKey }));
          }
        }).pipe(
          Effect.catchTag("UnknownError", () =>
            Effect.sync(() => {
              if (active) setConnection("reconnecting");
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              refreshing = false;
            }),
          ),
        ),
      );
    };
    const connect = () => {
      if (!active || document.hidden || source !== null) return;
      const cursor = queryClient.getQueryData<typeof query.data>(options.queryKey)?.cursor ?? 0;
      source = new EventSource(api.workTraceStreamUrl(sessionId, cursor));
      source.addEventListener("open", () => setConnection("live"));
      source.addEventListener("snapshot", refresh);
      source.addEventListener("trace", refresh);
      source.addEventListener("progress", refresh);
      source.addEventListener("error", () => setConnection("reconnecting"));
    };
    const visibilityChanged = () => {
      if (document.hidden) {
        source?.close();
        source = null;
        setConnection("connecting");
      } else {
        void queryClient.invalidateQueries({ queryKey: options.queryKey }).finally(connect);
      }
    };
    window.addEventListener("work-trace:changed", refresh);
    document.addEventListener("visibilitychange", visibilityChanged);
    visibilityChanged();
    return () => {
      active = false;
      if (refreshFiber !== null) Effect.runFork(Fiber.interrupt(refreshFiber));
      window.removeEventListener("work-trace:changed", refresh);
      document.removeEventListener("visibilitychange", visibilityChanged);
      source?.close();
    };
  }, [projectId, sessionId, queryClient]);

  const tasks = query.data?.tasks ?? [];
  return { tasks, connection, failed: query.isError };
}
