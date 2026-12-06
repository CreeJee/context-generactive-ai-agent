import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { TraceTaskDetail, TraceTaskView } from "memory-agent";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import type { SubagentTranscript } from "memory-agent/app-api";
import { TaskDetail, TaskTree, TranscriptView } from "./work-trace-panel";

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
    const html = render(<TaskDetail projectId="project" sessionId="session" detail={detail} />);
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

const subagent = {
  id: "agent-1",
  name: "reviewer",
  status: "completed",
  lastTask: "read the notes",
  lastAnswer: "끝났습니다",
  error: null,
  createdAt: 0,
  updatedAt: 62_000,
  board: null,
} satisfies SubagentTranscript["subagent"];

const messages = [
  { id: "m1", role: "user", parts: [{ type: "text", content: "노트를 읽어 주세요" }] },
  {
    id: "m2",
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "call-1",
        name: "lookup_notes",
        arguments: '{"path":"notes.md"}',
        state: "complete",
      },
      { type: "tool-result", toolCallId: "call-1", content: "notes", state: "complete" },
      { type: "text", content: "다 읽었습니다" },
    ],
  },
] satisfies SubagentTranscript["messages"];

describe("Work Trace agent conversation", () => {
  test("shows the last answer, the messages and a way to read older ones", () => {
    const html = render(
      <TranscriptView
        subagent={subagent}
        messages={messages}
        hasOlder
        loadingOlder={false}
        onLoadOlder={() => {}}
      />,
    );
    expect(html).toContain("에이전트의 마지막 답");
    expect(html).toContain("끝났습니다");
    expect(html).toContain("lookup_notes");
    expect(html).toContain("노트를 읽어 주세요");
    expect(html).toContain("이전 대화 더 보기");
  });
  test("leaves out the answer preview and the button when there is neither", () => {
    const html = render(
      <TranscriptView
        subagent={{ ...subagent, lastAnswer: null }}
        messages={messages}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
      />,
    );
    expect(html).not.toContain("에이전트의 마지막 답");
    expect(html).not.toContain("끝났습니다");
    expect(html).not.toContain("이전 대화 더 보기");
    expect(html).toContain("노트를 읽어 주세요");
  });
});
