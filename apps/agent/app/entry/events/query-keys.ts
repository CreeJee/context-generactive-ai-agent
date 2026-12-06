import type { AppChangedEvent } from "memory-agent/app-api";

import { appQueryKeys, type AppQueryKey } from "../queries/keys";
export { appQueryKeys, type AppQueryKey } from "../queries/keys";

export function invalidationKeys(event: AppChangedEvent): readonly AppQueryKey[] {
  if (event.scope === "global") {
    if (event.topic === "all") return [appQueryKeys.global.root];
    // Sign-in state decides which accounts exist and which one is used.
    if (event.topic === "auth") return [appQueryKeys.global.auth, appQueryKeys.global.accountsRoot];
    // A load's end also changes where the embedding model runs.
    if (event.topic === "downloads")
      return [appQueryKeys.global.downloads, appQueryKeys.global.embedding];
    // Each endpoint's and profile's models, and the endpoints and profiles that list them.
    if (event.topic === "models")
      return [appQueryKeys.global.modelsRoot, appQueryKeys.global.accountsRoot];
    return [appQueryKeys.global[event.topic]];
  }
  if (event.scope === "project") {
    if (event.topic === "all") return [appQueryKeys.project.root(event.projectId)];
    // The board list names conversations and leaves out archived ones, so it follows them. So do
    // the inbox's approvals: an archived conversation's approvals leave it, a restored one's return.
    return [
      appQueryKeys.project.sessions(event.projectId),
      appQueryKeys.project.boards(event.projectId),
      appQueryKeys.project.running(event.projectId),
      appQueryKeys.project.approvals(event.projectId),
    ];
  }
  if (event.topic === "all") return [appQueryKeys.session.root(event.projectId, event.sessionId)];
  // Board changes are saved Plan changes, so they arrive as run-state too. Card decisions move
  // cards, so the board's and the project inbox's decisions follow them, as does the board list.
  // A run's start and end are run-state too, so the sidebar's answering list follows them. A run
  // stops on a tool approval and starts again from its answer, so the inbox's approvals follow too.
  if (event.topic === "run-state")
    return [
      appQueryKeys.project.running(event.projectId),
      appQueryKeys.session.runState(event.projectId, event.sessionId),
      appQueryKeys.session.board(event.projectId, event.sessionId),
      appQueryKeys.session.decisions(event.projectId, event.sessionId),
      appQueryKeys.project.decisions(event.projectId),
      appQueryKeys.project.boards(event.projectId),
      appQueryKeys.project.approvals(event.projectId),
      appQueryKeys.session.kanban(event.projectId, event.sessionId),
      appQueryKeys.session.notifications(event.projectId, event.sessionId),
    ];
  if (event.topic === "queue")
    return [appQueryKeys.session.queue(event.projectId, event.sessionId)];
  // A subagent task's status change waits as a notification.
  if (event.topic === "subagents")
    return [
      appQueryKeys.session.subagentStatus(event.projectId, event.sessionId),
      appQueryKeys.session.notifications(event.projectId, event.sessionId),
    ];
  if (event.topic === "notifications")
    return [appQueryKeys.session.notifications(event.projectId, event.sessionId)];
  // A running subagent's saved steps; this page reads a subagent's conversation when it opens it.
  if (event.topic === "subagent-progress") return [];
  return [
    appQueryKeys.session.approvals(event.projectId, event.sessionId),
    appQueryKeys.project.approvals(event.projectId),
  ];
}
