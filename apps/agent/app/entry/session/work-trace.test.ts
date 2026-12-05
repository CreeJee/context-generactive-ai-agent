import { i18n } from "@lingui/core";
import type { TraceTaskView } from "memory-agent";
import { describe, expect, test } from "vite-plus/test";
import { endedTasks, StepLabel, stepLabel } from "./work-trace";

const task = (id: string, overrides: Partial<TraceTaskView>): TraceTaskView => ({
  id,
  projectId: "project",
  originSessionId: "session",
  parentTaskId: null,
  parentRunId: "run",
  parentToolCallId: `call-${id}`,
  agentId: null,
  agentName: "helper",
  status: "completed",
  title: id,
  request: `do ${id}`,
  activeAttemptId: null,
  latestAttemptId: null,
  latestAttemptStatus: null,
  latestAttemptNumber: null,
  latestResumedFromAttemptId: null,
  heartbeat: null,
  latestFailure: null,
  archivedAt: null,
  deleteRequestedAt: null,
  deletedAt: null,
  purgeReceiptId: null,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

/** What the page shows for a step: the translated words, or the step itself. */
const shown = (step: string) =>
  StepLabel.$match(stepLabel(step), {
    Known: ({ descriptor }) => ({ known: i18n._(descriptor) }),
    Raw: ({ text }) => ({ raw: text }),
  });

describe("endedTasks", () => {
  test("keeps stopped and ended tasks nobody archived or deleted, the last changed first", () => {
    const tasks = [
      task("running", { status: "running", updatedAt: 90 }),
      task("queued", { status: "queued", updatedAt: 91 }),
      task("completed", { status: "completed", updatedAt: 10 }),
      task("resumable", { status: "resumable", updatedAt: 30 }),
      task("interrupted", { status: "interrupted", updatedAt: 20 }),
      task("archived-status", { status: "archived", updatedAt: 80 }),
      task("deleted-status", { status: "deleted", updatedAt: 81 }),
      task("archived-at", { status: "failed", archivedAt: 5, updatedAt: 82 }),
      task("delete-requested", { status: "cancelled", deleteRequestedAt: 5, updatedAt: 83 }),
    ];
    expect(endedTasks(tasks).map(({ id }) => id)).toEqual([
      "resumable",
      "interrupted",
      "completed",
    ]);
    expect(tasks[2]?.id).toBe("completed");
  });
});

describe("stepLabel", () => {
  test("puts a step the server records word for word in the user's words", () => {
    expect(stepLabel("Stopped responding")._tag).toBe("Known");
    expect(shown("Stopped responding")).toEqual({ known: "응답이 끊겨 멈춤" });
  });
  test("keeps the tool's name of a step that starts with a fixed prefix", () => {
    expect(shown("Running read_file")).toEqual({ known: "read_file 실행 중" });
    expect(shown("Waiting for approval: write_file")).toEqual({ known: "write_file 승인 대기" });
  });
  test("shows a step it does not know as it is", () => {
    expect(shown("Doing something new")).toEqual({ raw: "Doing something new" });
  });
});
