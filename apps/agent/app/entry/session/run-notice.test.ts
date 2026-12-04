import { isTruthy } from "../../truthy.ts";
import { serverRestartedCode, type SessionRunState } from "memory-agent/definitions";
import { describe, expect, test } from "vite-plus/test";
import { allowedWorkflowActions } from "./workflow-test-fixtures";
import { WorkflowExecutionState } from "../api";
import { noticeOf, RunNotice } from "./run-notice";

const record = (
  lastRun: SessionRunState["lastRun"],
  running: SessionRunState["running"] = null,
): SessionRunState => ({
  actions: allowedWorkflowActions,
  background: [],
  running,
  lastRun,
  context: {
    usedTokens: null,
    cachedTokens: null,
    cacheRatio: null,
    compactionStage: null,
    windowTokens: 258_400,
    windowKnown: false,
    leaveOutAtTokens: 128_000,
  },
  workflow: { phase: "chat", goal: null, plan: null, ledger: [] },
});
const ended = (status: "completed" | "interrupted" | "failed" | "aborted", code?: string) =>
  record({
    runId: "run-1",
    status,
    error: isTruthy(code) || status === "failed" ? { message: "boom", code } : null,
  });
const page = { waitingForApproval: false, answered: true };

describe("run notices", () => {
  test("a finished run that looks finished says nothing", () => {
    expect(noticeOf(null, page)).toBeNull();
    expect(noticeOf(record(null), page)).toBeNull();
    expect(noticeOf(ended("completed"), page)).toBeNull();
    expect(noticeOf(ended("interrupted"), { ...page, waitingForApproval: true })).toBeNull();
  });

  test("tells apart a run still going elsewhere, one that stopped, and one that never answered", () => {
    expect(noticeOf(record(null, { runId: "run-2" }), page)).toEqual(RunNotice.detached());
    expect(noticeOf(ended("interrupted"), page)).toEqual(RunNotice.stopped());
    expect(noticeOf(ended("completed"), { ...page, answered: false })).toEqual(
      RunNotice["no-answer"](),
    );
  });

  test("reports cancels, failures and restarts, a restart whatever status it was left with", () => {
    expect(noticeOf(ended("aborted"), page)).toEqual(RunNotice.cancelled());
    expect(noticeOf(ended("failed"), page)).toEqual(
      RunNotice.failed({ detail: "boom", code: "run_failed" }),
    );
    expect(noticeOf(ended("failed", serverRestartedCode), page)).toEqual(RunNotice.restarted());
    expect(noticeOf(ended("completed", serverRestartedCode), page)).toEqual(RunNotice.restarted());
    expect(noticeOf(ended("failed", "interrupt_continuation_lost"), page)).toEqual(
      RunNotice.discarded(),
    );
  });

  test("a restart that the server continues by itself says when", () => {
    const resuming: SessionRunState = {
      ...ended("failed", serverRestartedCode),
      execution: WorkflowExecutionState.retrying({
        runId: "run-1",
        goalVersion: 1,
        planVersion: 1,
        retryAt: 9_000,
      }),
    };
    expect(noticeOf(resuming, page)).toEqual(RunNotice.resuming({ at: 9_000 }));
  });

  test("a run a failure on the way cut off says when it runs again, and its failure once it stops", () => {
    const waiting: SessionRunState = {
      ...ended("failed", "provider_failed"),
      providerRetry: { runId: "run-1", retryAt: 9_000 },
    };
    expect(noticeOf(waiting, page)).toEqual(RunNotice.retrying({ at: 9_000 }));
    expect(noticeOf({ ...waiting, providerRetry: null }, page)).toEqual(
      RunNotice.failed({ detail: "boom", code: "provider_failed" }),
    );
  });

  test("a conversation the server continues after this start says so instead of asking to resend", () => {
    const continuing: SessionRunState = {
      ...ended("failed", serverRestartedCode),
      continuing: true,
    };
    expect(noticeOf(continuing, page)).toEqual(RunNotice.continuing());
    expect(noticeOf({ ...continuing, continuing: false }, page)).toEqual(RunNotice.restarted());
  });

  test("a session the app repaired says so instead of how its last run ended", () => {
    const repaired: SessionRunState = {
      ...ended("failed", serverRestartedCode),
      execution: WorkflowExecutionState.stopped({ reason: "state_reconciled" }),
    };
    expect(noticeOf(repaired, page)).toEqual(RunNotice.reconciled());
  });
});
