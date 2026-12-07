import { describe, expect, test } from "vite-plus/test";
import { appQueryKeys, invalidationKeys } from "./query-keys";

describe("hierarchical app query keys", () => {
  test("invalidates only the changed session resource", () => {
    expect(
      invalidationKeys({
        scope: "session",
        projectId: "p1",
        sessionId: "s1",
        topic: "queue",
        revision: 1,
      }),
    ).toEqual([appQueryKeys.session.queue("p1", "s1")]);
    expect(
      invalidationKeys({
        scope: "session",
        projectId: "p1",
        sessionId: "s1",
        topic: "queue",
        revision: 1,
      }),
    ).not.toContainEqual(appQueryKeys.session.queue("p1", "s2"));
  });

  test("refreshes the waiting notifications with what can add or deliver one", () => {
    const notifications = appQueryKeys.session.notifications("p1", "s1");
    const changed = (topic: "notifications" | "subagents" | "run-state") =>
      invalidationKeys({ scope: "session", projectId: "p1", sessionId: "s1", topic, revision: 1 });
    expect(changed("notifications")).toEqual([notifications]);
    expect(changed("subagents")).toEqual([
      appQueryKeys.session.subagentStatus("p1", "s1"),
      notifications,
    ]);
    expect(changed("run-state")).toContainEqual(notifications);
  });

  test("leaves every query alone while a subagent only saves steps", () => {
    expect(
      invalidationKeys({
        scope: "session",
        projectId: "p1",
        sessionId: "s1",
        topic: "subagent-progress",
        revision: 1,
      }),
    ).toEqual([]);
  });

  test("refreshes the inbox's tool approvals when a run stops or a relayed request changes", () => {
    const changed = (topic: "relayed-approvals" | "run-state") =>
      invalidationKeys({ scope: "session", projectId: "p1", sessionId: "s1", topic, revision: 1 });
    expect(changed("relayed-approvals")).toEqual([
      appQueryKeys.session.approvals("p1", "s1"),
      appQueryKeys.project.approvals("p1"),
    ]);
    expect(changed("run-state")).toContainEqual(appQueryKeys.project.approvals("p1"));
  });

  test("uses scope roots for broad invalidation", () => {
    expect(
      invalidationKeys({
        scope: "session",
        projectId: "p1",
        sessionId: "s1",
        topic: "all",
        revision: 2,
      }),
    ).toEqual([appQueryKeys.session.root("p1", "s1")]);
    expect(
      invalidationKeys({ scope: "project", projectId: "p1", topic: "all", revision: 3 }),
    ).toEqual([appQueryKeys.project.root("p1")]);
    expect(invalidationKeys({ scope: "global", topic: "all", revision: 4 })).toEqual([
      appQueryKeys.global.root,
    ]);
  });

  test("refreshes the project's board list with its sessions and with board changes", () => {
    expect(
      invalidationKeys({
        scope: "session",
        projectId: "p1",
        sessionId: "s1",
        topic: "run-state",
        revision: 1,
      }),
    ).toContainEqual(appQueryKeys.project.boards("p1"));
    expect(
      invalidationKeys({ scope: "project", projectId: "p1", topic: "sessions", revision: 1 }),
    ).toContainEqual(appQueryKeys.project.boards("p1"));
  });

  test("maps project and global resources without crossing scopes", () => {
    expect(
      invalidationKeys({ scope: "project", projectId: "p1", topic: "sessions", revision: 1 }),
    ).toEqual([
      appQueryKeys.project.sessions("p1"),
      appQueryKeys.project.boards("p1"),
      appQueryKeys.project.running("p1"),
      appQueryKeys.project.approvals("p1"),
    ]);
    expect(invalidationKeys({ scope: "global", topic: "embedding", revision: 1 })).toEqual([
      appQueryKeys.global.embedding,
    ]);
    // A model's load ending also changes where the embedding model runs on the settings page.
    expect(invalidationKeys({ scope: "global", topic: "downloads", revision: 1 })).toEqual([
      appQueryKeys.global.downloads,
      appQueryKeys.global.embedding,
    ]);
    // The order of projects changed in another window: the kanban settings are read again.
    expect(invalidationKeys({ scope: "global", topic: "kanban", revision: 1 })).toEqual([
      appQueryKeys.global.kanban,
    ]);
    // A model registered on an endpoint elsewhere: every model list and the endpoints are read again.
    expect(invalidationKeys({ scope: "global", topic: "models", revision: 1 })).toEqual([
      appQueryKeys.global.modelsRoot,
      appQueryKeys.global.accountsRoot,
    ]);
  });
});
