import { it } from "@effect/vitest";
import { Cause, Effect, Result } from "effect";
import { isTruthy } from "../../truthy.ts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { SessionRunState } from "memory-agent/definitions";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { allowedWorkflowActions } from "./workflow-test-fixtures";
import { api, ApiError } from "../api";
import { SessionEventScopeContext } from "../events/context";
import { createEventInvalidator } from "../events/invalidation";
import { appQueryKeys } from "../events/query-keys";
import { RunNotice } from "./run-notice";
import { useRunState } from "./use-run-state";

const sdkCall = Effect.fn("sessionHook.sdkCall")(function* <A>(
  operation: () => A | PromiseLike<A>,
) {
  return yield* Effect.tryPromise({
    try: () => Promise.resolve(operation()),
    catch: (cause) => new Cause.UnknownError(cause),
  });
});

const projectId = "project-1";
const sessionId = "session-1";
const queryKey = appQueryKeys.session.runState(projectId, sessionId);
const snapshot = (version: number): SessionRunState => ({
  actions: allowedWorkflowActions,
  uncertainRuns: [],
  background: [],
  running: { runId: "run-1" },
  lastRun: null,
  lease: { state: "mine" },
  context: {
    usedTokens: null,
    cachedTokens: null,
    cacheRatio: null,
    compactionStage: null,
    windowTokens: 258400,
    windowKnown: false,
    compactAtTokens: 64600,
  },
  workflow: {
    phase: "shaping",
    mode: "plan",
    goal: {
      version,
      statement: "Repair workflow",
      status: "active",
      outcomes: [],
      constraints: [],
      nonGoals: [],
      assumptions: [],
      openQuestions: [],
      evidence: [],
      updatedAt: "2026-09-24",
      verification: {
        status: "not_run",
        summary: "",
        evidence: [],
        recoveryPhase: null,
        updatedAt: null,
      },
    },
    plan: null,
    ledger: [],
  },
});

type Run = ReturnType<typeof useRunState>;

function Probe({ generating, onRun }: { generating: boolean; onRun?: (run: Run) => void }) {
  const run = useRunState(sessionId, "holder-1", generating, {
    waitingForApproval: false,
    answered: false,
  });
  onRun?.(run);
  return <span>{run.workflow?.goal?.version}</span>;
}

function render(client: QueryClient, generating: boolean, onRun?: (run: Run) => void) {
  return renderToString(
    <QueryClientProvider client={client}>
      <SessionEventScopeContext value={{ projectId, sessionId }}>
        <Probe generating={generating} onRun={onRun} />
      </SessionEventScopeContext>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("server mutation results", () => {
  function mounted() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKey, snapshot(1));
    const captured: Run[] = [];
    render(client, false, (run) => captured.push(run));
    const run = captured[0];
    if (!isTruthy(run)) throw new Error("Missing hook result");
    return { client, run };
  }

  it.live.each(["move", "control"] as const)(
    "%s changes refresh artifacts and decisions together, including refusals",
    (kind) =>
      Effect.gen(function* () {
        const { client, run } = mounted();
        const fetchState = vi.spyOn(api, "sessionRunState").mockResolvedValue(snapshot(1));
        const query = client.getQueryCache().find({ queryKey });
        if (!(query !== undefined)) throw new Error("Missing query");
        const observer = new QueryObserver(client, { ...query.options, queryKey });
        const unsubscribe = observer.subscribe(() => {});
        try {
          yield* sdkCall(() => observer.refetch());
          const latest: SessionRunState = {
            ...snapshot(2),
            actions: {
              ...allowedWorkflowActions,
              moves: {
                ...allowedWorkflowActions.moves,
                run: { allowed: false, reason: "plan_outdated" },
              },
            },
          };
          fetchState.mockResolvedValue(latest);
          const move = vi.spyOn(api, "moveWorkflow").mockResolvedValue(snapshot(2).workflow);
          const control = vi.spyOn(api, "controlWorkflow").mockResolvedValue(snapshot(2).workflow);
          const mutate = () =>
            kind === "move" ? run.moveWorkflow("plan") : run.controlWorkflow("pause");
          yield* sdkCall(() => mutate());
          expect(client.getQueryData(queryKey)).toEqual(latest);
          const refusal = ApiError.make({ status: 409, code: "run_in_progress", reason: null });
          move.mockRejectedValue(refusal);
          control.mockRejectedValue(refusal);
          fetchState.mockResolvedValue(snapshot(3));
          expect(
            Result.match(yield* Effect.result(sdkCall(() => mutate())), {
              onSuccess: () => {
                throw new Error("Expected SDK refusal");
              },
              onFailure: (error) => error.cause,
            }),
          ).toBe(refusal);
          expect(client.getQueryData(queryKey)).toEqual(snapshot(3));
        } finally {
          unsubscribe();
          client.clear();
        }
      }),
  );

  it.live("cancel is submitted without local streaming and only no_running_run means idle", () =>
    Effect.gen(function* () {
      const { client, run } = mounted();
      const cancel = vi
        .spyOn(api, "cancelRun")
        .mockResolvedValue({ runId: "child-parent", stopped: true, status: null });
      try {
        expect(yield* sdkCall(() => run.cancel())).toBe("requested");
        expect(cancel).toHaveBeenCalledWith(sessionId, "holder-1");
        cancel.mockRejectedValue(
          ApiError.make({ status: 409, code: "session_in_use", reason: null }),
        );
        expect(yield* sdkCall(() => run.cancel())).toBe("failed");
        cancel.mockRejectedValue(
          ApiError.make({ status: 409, code: "no_running_run", reason: null }),
        );
        expect(yield* sdkCall(() => run.cancel())).toBe("idle");
        cancel.mockRejectedValue(new Error("offline"));
        expect(yield* sdkCall(() => run.cancel())).toBe("failed");
      } finally {
        client.clear();
      }
    }),
  );
});

describe("durable workflow refresh", () => {
  it.live.each([true, false])(
    "run-state invalidation refreshes Goal while generating=%s",
    (generating) =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        client.setQueryData(queryKey, snapshot(1));
        const fetchState = vi.spyOn(api, "sessionRunState").mockResolvedValue(snapshot(1));
        render(client, generating);
        const query = client.getQueryCache().find({ queryKey });
        if (!(query !== undefined)) throw new Error("useRunState did not register its query");
        // SSR registers the hook's real options; subscribe with them to exercise React Query's
        // active-query invalidation without requiring a browser DOM or mocking useQuery.
        const observer = new QueryObserver(client, { ...query.options, queryKey });
        const unsubscribe = observer.subscribe(() => {});
        const invalidator = createEventInvalidator(
          (key) => {
            void client.invalidateQueries({ queryKey: key });
          },
          appQueryKeys.session.root(projectId, sessionId),
          null,
        );
        try {
          yield* sdkCall(() => vi.advanceTimersByTimeAsync(0));
          fetchState.mockClear();
          fetchState.mockResolvedValue(snapshot(2));
          invalidator.changed({
            scope: "session",
            projectId,
            sessionId,
            topic: "run-state",
            revision: 1,
          });
          yield* sdkCall(() => vi.advanceTimersByTimeAsync(0));
          expect(fetchState).toHaveBeenCalledOnce();
          expect(fetchState).toHaveBeenCalledWith(sessionId, "holder-1");
          expect(client.getQueryData<SessionRunState>(queryKey)?.workflow.goal?.version).toBe(2);
          expect(client.getQueryData<SessionRunState>(queryKey)?.running).not.toBeNull();
          expect(render(client, generating)).toContain("2");
        } finally {
          unsubscribe();
          client.clear();
        }
      }),
  );

  test("streaming is not reported as detached, but an idle page still reports it", () => {
    const client = new QueryClient();
    try {
      client.setQueryData(queryKey, snapshot(2));
      const notices: Run["notice"][] = [];
      render(client, true, (run) => notices.push(run.notice));
      render(client, false, (run) => notices.push(run.notice));
      expect(notices).toEqual([null, RunNotice.detached()]);
    } finally {
      client.clear();
    }
  });
});
