import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { TraceTaskDetail, TraceTaskView } from "memory-agent";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { TaskDetail, TaskTree } from "./work-trace-panel";

const render = (node: ReactNode) =>
  renderToStaticMarkup(<I18nProvider i18n={i18n}>{node}</I18nProvider>);

const task = {
  id: "task-1",
  projectId: "project",
  originSessionId: "session",
  parentTaskId: null,
  parentRunId: "run",
  parentToolCallId: "call-1",
  // No agent, so the detail reads no conversation.
  agentId: null,
  agentName: "helper",
  status: "completed",
  title: "Read the notes",
  request: "read the notes",
  activeAttemptId: null,
  latestAttemptId: "attempt-1",
  latestAttemptStatus: "completed",
  latestAttemptNumber: 1,
  latestResumedFromAttemptId: null,
  heartbeat: { state: "idle", step: "Subagent completed", at: 62_000 },
  latestFailure: null,
  archivedAt: null,
  deleteRequestedAt: null,
  deletedAt: null,
  purgeReceiptId: null,
  createdAt: 0,
  updatedAt: 62_000,
} satisfies TraceTaskView;

const detail = {
  task,
  attempts: [
    {
      id: "attempt-1",
      invocationId: "invocation-1",
      attemptNumber: 1,
      chatRunId: "chat-run-1",
      threadId: "thread-1",
      status: "completed",
      resumedFromAttemptId: null,
      supersededByAttemptId: null,
      heartbeat: null,
      failure: null,
      startedAt: 2_000,
      finishedAt: 62_000,
      createdAt: 0,
      updatedAt: 62_000,
    },
  ],
  artifacts: [],
  events: [
    {
      cursor: 1,
      id: "event-1",
      sessionId: "session",
      taskId: "task-1",
      invocationId: "invocation-1",
      attemptId: "attempt-1",
      attemptSequence: 3,
      kind: "attempt_completed",
      visibility: "public",
      redaction: "clear",
      summary: "Subagent completed",
      payload: null,
      occurredAt: 62_000,
    },
  ],
} satisfies TraceTaskDetail;

describe("Work Trace task detail", () => {
  test("shows how long an attempt waited and ran, and its activity in the user's words", () => {
    const html = render(<TaskDetail detail={detail} />);
    expect(html).toContain("기다림 2초");
    expect(html).toContain("걸림 1분");
    expect(html).toContain("실행 완료");
    expect(html).toContain("하위 에이전트 완료");
    expect(html).not.toContain("attempt_completed");
  });
});

describe("Work Trace task tree", () => {
  test("shows a tool step in the user's words with the tool's name", () => {
    const html = render(
      <TaskTree
        tasks={[{ ...task, heartbeat: { state: "working", step: "Running read_file", at: 1 } }]}
        selectedTaskId={null}
        onSelect={() => {}}
      />,
    );
    expect(html).toContain("read_file 실행 중");
    expect(html).not.toContain("Running read_file");
  });
  test("shows the request when the heartbeat names no step", () => {
    const html = render(
      <TaskTree tasks={[{ ...task, heartbeat: null }]} selectedTaskId={null} onSelect={() => {}} />,
    );
    expect(html).toContain("read the notes");
  });
});
