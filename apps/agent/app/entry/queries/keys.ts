export type AppQueryKey = readonly unknown[];

export const appQueryKeys = {
  root: ["app"] as const,
  global: {
    root: ["app", "global"] as const,
    auth: ["app", "global", "auth"] as const,
    accountsRoot: ["app", "global", "accounts"] as const,
    accounts: (provider: string) => [...appQueryKeys.global.accountsRoot, provider] as const,
    accountQuota: (provider: string) => ["app", "global", "account-quota", provider] as const,
    imports: ["app", "global", "imports"] as const,
    embedding: ["app", "global", "embedding"] as const,
    downloads: ["app", "global", "downloads"] as const,
    interpretation: ["app", "global", "interpretation"] as const,
    imageSettings: ["app", "global", "image-settings"] as const,
    kagi: ["app", "global", "kagi"] as const,
    conversation: ["app", "global", "conversation"] as const,
    recall: ["app", "global", "recall"] as const,
    kanban: ["app", "global", "kanban"] as const,
    skillRouter: ["app", "global", "skillRouter"] as const,
    improvementModel: ["app", "global", "improvementModel"] as const,
    improvements: ["app", "global", "improvements"] as const,
    modelsRoot: ["app", "global", "models"] as const,
    models: (provider: string) => [...appQueryKeys.global.modelsRoot, provider] as const,
    /** Under the compatible `models` key, so refreshing that list refreshes each endpoint's too. */
    endpointModels: (account: string) =>
      [...appQueryKeys.global.modelsRoot, "openai-compatible", "account", account] as const,
    projects: ["app", "global", "projects"] as const,
    /** Under `projects`, so whatever refreshes the list refreshes the archive too. */
    hiddenProjects: ["app", "global", "projects", "hidden"] as const,
  },
  project: {
    root: (projectId: string) => ["app", "project", projectId] as const,
    sessions: (projectId: string) => ["app", "project", projectId, "sessions"] as const,
    mcp: (projectId: string) => ["app", "project", projectId, "mcp"] as const,
    agents: (projectId: string) => ["app", "project", projectId, "agents"] as const,
    skills: (projectId: string) => ["app", "project", projectId, "skills"] as const,
    decisions: (projectId: string) => ["app", "project", projectId, "decisions"] as const,
    boards: (projectId: string) => ["app", "project", projectId, "boards"] as const,
    approvals: (projectId: string) => ["app", "project", projectId, "approvals"] as const,
    running: (projectId: string) => ["app", "project", projectId, "running"] as const,
    kanban: (projectId: string) => ["app", "project", projectId, "kanban"] as const,
  },
  session: {
    root: (projectId: string, sessionId: string) =>
      ["app", "project", projectId, "session", sessionId] as const,
    runState: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "run-state"] as const,
    queue: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "queue"] as const,
    notifications: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "notifications"] as const,
    subagentStatus: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "subagent-status"] as const,
    approvals: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "relayed-approvals"] as const,
    trace: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "trace"] as const,
    traceTask: (projectId: string, sessionId: string, taskId: string) =>
      [...appQueryKeys.session.trace(projectId, sessionId), "task", taskId] as const,
    traceTranscript: (projectId: string, sessionId: string, subagentId: string) =>
      [...appQueryKeys.session.trace(projectId, sessionId), "transcript", subagentId] as const,
    board: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "board"] as const,
    decisions: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "decisions"] as const,
    kanban: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "kanban"] as const,
    cardFolder: (projectId: string, sessionId: string, cardId: string) =>
      [...appQueryKeys.session.kanban(projectId, sessionId), "folder", cardId] as const,
  },
};
