import { Function as EffectFunction } from "effect";
import { queryOptions, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { appQueryKeys } from "./keys";

export const sessionQueries = {
  runState: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.runState(projectId, sessionId),
      queryFn: () => api.sessionRunState(sessionId),
      staleTime: 0,
    }),
  queue: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.queue(projectId, sessionId),
      queryFn: () => api.queue(sessionId),
    }),
  notifications: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.notifications(projectId, sessionId),
      queryFn: () => api.waitingNotifications(sessionId),
      staleTime: 0,
    }),
  subagentStatus: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.subagentStatus(projectId, sessionId),
      queryFn: () => api.subagentStatus(sessionId),
    }),
  approvals: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.approvals(projectId, sessionId),
      queryFn: () => api.relayedApprovals(sessionId),
    }),
  trace: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.trace(projectId, sessionId),
      queryFn: () => api.workTrace(sessionId),
    }),
  traceTask: (projectId: string, sessionId: string, taskId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.traceTask(projectId, sessionId, taskId),
      queryFn: () => api.workTraceTask(sessionId, taskId),
    }),
  board: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.board(projectId, sessionId),
      queryFn: () => api.board(sessionId),
      staleTime: 0,
    }),
  decisions: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.decisions(projectId, sessionId),
      queryFn: () => api.decisions(sessionId),
      staleTime: 0,
    }),
  kanban: (projectId: string, sessionId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.kanban(projectId, sessionId),
      queryFn: () => api.kanban(sessionId),
      staleTime: 0,
    }),
  cardFolder: (projectId: string, sessionId: string, cardId: string) =>
    queryOptions({
      queryKey: appQueryKeys.session.cardFolder(projectId, sessionId, cardId),
      queryFn: () => api.cardFolder(sessionId, cardId),
      staleTime: 0,
    }),
};

const useRunStateQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.runState(projectId, sessionId));
export const useRunStateQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useRunStateQueryBody>;
} & typeof useRunStateQueryBody = EffectFunction.dual(2, useRunStateQueryBody);
const useQueueQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.queue(projectId, sessionId));
export const useQueueQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useQueueQueryBody>;
} & typeof useQueueQueryBody = EffectFunction.dual(2, useQueueQueryBody);
const useWaitingNotificationsQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.notifications(projectId, sessionId));
export const useWaitingNotificationsQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useWaitingNotificationsQueryBody>;
} & typeof useWaitingNotificationsQueryBody = EffectFunction.dual(
  2,
  useWaitingNotificationsQueryBody,
);
const useSubagentStatusQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.subagentStatus(projectId, sessionId));
export const useSubagentStatusQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useSubagentStatusQueryBody>;
} & typeof useSubagentStatusQueryBody = EffectFunction.dual(2, useSubagentStatusQueryBody);
const useApprovalsQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.approvals(projectId, sessionId));
export const useApprovalsQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useApprovalsQueryBody>;
} & typeof useApprovalsQueryBody = EffectFunction.dual(2, useApprovalsQueryBody);
const useBoardQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.board(projectId, sessionId));
export const useBoardQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useBoardQueryBody>;
} & typeof useBoardQueryBody = EffectFunction.dual(2, useBoardQueryBody);
const useDecisionsQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.decisions(projectId, sessionId));
export const useDecisionsQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useDecisionsQueryBody>;
} & typeof useDecisionsQueryBody = EffectFunction.dual(2, useDecisionsQueryBody);
const useKanbanQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.kanban(projectId, sessionId));
export const useKanbanQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useKanbanQueryBody>;
} & typeof useKanbanQueryBody = EffectFunction.dual(2, useKanbanQueryBody);
/** The open card's folder; read only while the card can have one. */
const useCardFolderQueryBody = (
  projectId: string,
  sessionId: string,
  cardId: string,
  enabled: boolean,
) => useQuery({ ...sessionQueries.cardFolder(projectId, sessionId, cardId), enabled });
export const useCardFolderQuery: {
  (
    sessionId: string,
    cardId: string,
    enabled: boolean,
  ): (projectId: string) => ReturnType<typeof useCardFolderQueryBody>;
} & typeof useCardFolderQueryBody = EffectFunction.dual(4, useCardFolderQueryBody);
const useSessionTraceQueryBody = (projectId: string, sessionId: string) =>
  useQuery(sessionQueries.trace(projectId, sessionId));
export const useSessionTraceQuery: {
  (sessionId: string): (projectId: string) => ReturnType<typeof useSessionTraceQueryBody>;
} & typeof useSessionTraceQueryBody = EffectFunction.dual(2, useSessionTraceQueryBody);
const useSessionTraceTaskQueryBody = (
  projectId: string,
  sessionId: string,
  taskId: string | null,
) =>
  useQuery({
    ...sessionQueries.traceTask(projectId, sessionId, taskId ?? ""),
    enabled: taskId !== null,
  });
export const useSessionTraceTaskQuery: {
  (
    sessionId: string,
    taskId: string | null,
  ): (projectId: string) => ReturnType<typeof useSessionTraceTaskQueryBody>;
} & typeof useSessionTraceTaskQueryBody = EffectFunction.dual(3, useSessionTraceTaskQueryBody);
/**
 * A subagent's conversation, page by page from the newest. It sits under the trace key, so a
 * trace change reads the pages again.
 */
const useSessionTraceTranscriptQueryBody = (
  projectId: string,
  sessionId: string,
  subagentId: string,
) =>
  useInfiniteQuery({
    queryKey: appQueryKeys.session.traceTranscript(projectId, sessionId, subagentId),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      api.subagentTranscript(sessionId, subagentId, pageParam),
    initialPageParam: undefined,
    getNextPageParam: (page) => page.older ?? undefined,
    retry: false,
  });
export const useSessionTraceTranscriptQuery: {
  (
    sessionId: string,
    subagentId: string,
  ): (projectId: string) => ReturnType<typeof useSessionTraceTranscriptQueryBody>;
} & typeof useSessionTraceTranscriptQueryBody = EffectFunction.dual(
  3,
  useSessionTraceTranscriptQueryBody,
);
