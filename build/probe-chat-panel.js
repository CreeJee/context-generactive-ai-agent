import { createHotContext as __vite__createHotContext } from "/@vite/client";import.meta.hot = __vite__createHotContext("/app/entry/chat/chat-panel.tsx");const useEffect = __vite__cjsImport12_react["useEffect"]; const useEffectEvent = __vite__cjsImport12_react["useEffectEvent"]; const useRef = __vite__cjsImport12_react["useRef"]; const useState = __vite__cjsImport12_react["useState"];const _jsxDEV = __vite__cjsImport46_react_jsxDevRuntime["jsxDEV"]; const _Fragment = __vite__cjsImport46_react_jsxDevRuntime["Fragment"];import RefreshRuntime from "/@id/__x00__virtual:react-router/hmr-runtime";const inWebWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;let prevRefreshReg;let prevRefreshSig;if (import.meta.hot && !inWebWorker) {  if (!window.__vite_plugin_react_preamble_installed__) {    throw new Error(      "React Router Vite plugin can't detect preamble. Something is wrong."    );  }  prevRefreshReg = window.$RefreshReg$;  prevRefreshSig = window.$RefreshSig$;  window.$RefreshReg$ = (type, id) => {    RefreshRuntime.register(type, "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-panel.tsx" + " " + id)  };  window.$RefreshSig$ = RefreshRuntime.createSignatureFunctionForTransform;}var _s = $RefreshSig$(),
  _s2 = $RefreshSig$();
import { Effect, Fiber } from "/node_modules/.vite/deps/effect.js?v=7823a338";
import { runUiEffect, uiPromise } from "/app/entry/shared/ui-effect.ts";
import { isTruthy } from "/app/truthy.ts";
import { fetchServerSentEvents, useChat } from "/node_modules/.vite/deps/@tanstack_ai-react.js?v=7823a338";
import { useQueryClient } from "/node_modules/.vite/deps/@tanstack_react-query.js?v=7823a338";
import { approvalToolDefinitions, attachmentUrl, contextUsageEvent, permissionReviewInterrupt, queueDeliveredEvent, sessionHolderHeader } from "/@fs/Users/creejee/etc/context-generactive-agent/packages/memory-agent/src/tools/definitions.ts";
import { cn } from "/node_modules/.vite/deps/cn.js?v=7823a338";
import { Option } from "/node_modules/.vite/deps/effect.js?v=7823a338";
import { useAtom } from "/node_modules/.vite/deps/jotai.js?v=7823a338";
import { parseAsBoolean, parseAsString, useQueryStates } from "/node_modules/.vite/deps/nuqs.js?v=7823a338";
import __vite__cjsImport12_react from "/node_modules/.vite/deps/react.js?v=7823a338";
import { useLoading } from "/node_modules/.vite/deps/react-simplikit.js?v=7823a338";
import { Alert, AlertDescription, AlertTitle } from "/app/components/ui/alert.tsx";
import { RunFailureText } from "/app/entry/chat/run-failure.tsx";
import { Marker, MarkerContent, MarkerIcon } from "/app/components/ui/marker.tsx";
import { Spinner } from "/app/components/ui/spinner.tsx";
import { renumberReferences, useDraftImages } from "/app/entry/chat/draft-images.ts";
import { missingDeliveredMessages } from "/app/entry/chat/delivered-messages.ts";
import { interruptContinuationState } from "/app/entry/session/interrupt-recovery.ts";
import { isApiError, chatFetch, compactErrorMessage, refusalOf, eventDecoders } from "/app/entry/api.ts";
import { ChatApprovals } from "/app/entry/chat/chat-approvals.tsx";
import { UncertainRuns } from "/app/entry/chat/uncertain-runs.tsx";
import { ChatComposer } from "/app/entry/chat/chat-composer.tsx";
import { ChatHistory } from "/app/entry/chat/chat-history.tsx";
import { ContextMeter } from "/app/entry/chat/context-meter.tsx";
import "/app/entry/chat/composer-status.tsx";
import { DeliveredMessageView, MessageView } from "/app/entry/chat/message.tsx";
import { isTakenIn, useMessageQueue } from "/app/entry/session/message-queue.ts";
import { SubagentPanel } from "/app/entry/chat/subagent-panel.tsx";
import { ReadOnlyBar } from "/app/entry/chat/read-only-bar.tsx";
import { toPendingApproval } from "/app/entry/chat/pending-approval.ts";
import { RunNoticeView } from "/app/entry/session/run-state.tsx";
import { sessionDraftsAtom } from "/app/entry/session/session-drafts.ts";
import { useSessionLease } from "/app/entry/session/session-lease.ts";
import { useWorkTrace } from "/app/entry/session/work-trace.ts";
import { useBackendRestartRequired } from "/app/entry/shared/use-backend-restart.ts";
import { useImageGeneration } from "/app/entry/media/use-image-generation.ts";
import { useRunState } from "/app/entry/session/use-run-state.ts";
import { useProjectScope } from "/app/entry/events/context.ts";
import { sessionQueries } from "/app/entry/queries/session.ts";
import { useArchiveTraceTaskMutation, useCompactSessionMutation, useDeleteTraceTaskMutation, useResumeTraceTaskMutation } from "/app/entry/queries/mutations/session.ts";
import { WorkflowBoard } from "/app/entry/chat/board-panel.tsx";
import { WorkflowArtifactPanel, phaseLabels, workflowModeLabel, goalStatusLabels, planStatusLabels } from "/app/entry/chat/workflow-panel.tsx";
import { parseSlash, promptOf } from "/app/entry/chat/slash-commands.ts";
var _jsxFileName = "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-panel.tsx";
import __vite__cjsImport46_react_jsxDevRuntime from "/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=7823a338";
// Stable references: useChat treats a new array as changed options on every render.
const approvalInterrupts = [permissionReviewInterrupt];
const imageFiles = files => Array.from(files ?? []).filter(file => file.type.startsWith("image/"));
/** Unsaved edit text is stored after typing pauses this long. */
const editDraftSaveMs = 400;
const problem = text => ({
  tone: "problem",
  text
});
const done = text => ({
  tone: "done",
  text
});
function workflowStatus(state) {
  if (!(state !== null)) return problem("워크플로 상태를 아직 불러오지 못했어요.");
  const goal = isTruthy(state.goal) ? `Goal v${state.goal.version} · ${goalStatusLabels[state.goal.status]}` : "Goal 없음";
  const plan = isTruthy(state.plan) ? `Plan v${state.plan.version} · ${planStatusLabels[state.plan.status]}${isTruthy(state.goal) && state.plan.goalVersion !== state.goal.version ? " · Goal 변경으로 오래됨" : ""}` : "Plan 없음";
  const mode = workflowModeLabel(state);
  return done(`${mode}${mode === "완료" ? "" : " 모드"} · ${goal} · ${plan}`);
}
const tokenCount = new Intl.NumberFormat("ko-KR", {
  notation: "compact",
  maximumFractionDigits: 1
});
/** What `/compact` did, in one or two sentences. */
function compacted(result) {
  const {
    cleared,
    summarizedTurns,
    summaryFailed,
    tokensBefore,
    tokensAfter
  } = result;
  // One sentence per change, so each noun keeps its own particle.
  const done = [...(cleared > 0 ? [`지난 도구 출력 ${cleared}개를 비웠어요.`] : []), ...(summarizedTurns > 0 ? [`앞 대화 ${summarizedTurns}턴은 요약으로 보내요.`] : [])];
  const failed = summaryFailed ? ["앞 대화는 요약하지 못했어요."] : [];
  if (done.length === 0) return {
    tone: summaryFailed ? "problem" : "done",
    text: ["더 줄일 내용이 없어요. 최근 대화는 그대로 보내요.", ...failed].join(" ")
  };
  const size = `다음 질문부터 대화가 약 ${tokenCount.format(tokensBefore)} 토큰에서 ${tokenCount.format(tokensAfter)} 토큰으로 줄어요.`;
  return {
    tone: "done",
    text: [...done, ...failed, size].join(" ")
  };
}
/** A user turn from text and uploaded images, as the chat endpoint expects it. */
const contentOf = (text, attachmentIds) => ({
  content: [...(text.length > 0 ? [{
    type: "text",
    content: text
  }] : []), ...attachmentIds.map(id => ({
    type: "image",
    source: {
      type: "url",
      value: attachmentUrl(id)
    }
  }))]
});
/** The queued message that goes next, if the one at the front is simply waiting. */
const isEditable = message => {
  switch (message.state.kind) {
    case "waiting":
    case "editing":
    case "held":
      return true;
    case "delivered":
    case "failed":
      return false;
  }
};
/**
* One session: follows who may change it, and remounts the conversation of a read-only page when
* the owning page starts or finishes a run, so the reader sees it live.
*/
export function SessionView({
  sessionId,
  imagesSupported,
  slash,
  sendingEnabled
}) {
  _s();
  const {
    holder,
    lease,
    revision,
    refused,
    continueHere
  } = useSessionLease(sessionId);
  const [syncRevision, setSyncRevision] = useState(0);
  const reading = lease.state === "other" || lease.state === "free";
  return /* @__PURE__ */_jsxDEV(ChatPanel, {
    sessionId,
    holder,
    lease,
    refused,
    onContinue: () => void continueHere(),
    onResync: () => setSyncRevision(current => current + 1),
    imagesSupported,
    slash,
    sendingEnabled
  }, `${reading ? `read:${revision}` : "write"}:sync:${syncRevision}`, false, {
    fileName: _jsxFileName,
    lineNumber: 197,
    columnNumber: 5
  }, this);
}
/**
* One session's live conversation. The server owns the transcript: on mount the chat hydrates it by
* session id, together with any approval still waiting, so a reload shows the same card again.
*/
_s(SessionView, "8d2HCj2/yvFmud9zkmno6Rc4QdM=", false, function () {
  return [useSessionLease];
});
_c = SessionView;
function ChatPanel({
  sessionId,
  holder,
  lease,
  refused,
  onContinue,
  onResync,
  imagesSupported,
  slash,
  sendingEnabled
}) {
  _s2();
  const queryClient = useQueryClient();
  const projectId = useProjectScope("chat");
  // The inbox leads here with the card to open the board on. Closing only the card peek
  // keeps the board, so the summary holding it stays mounted.
  const [boardLocation] = useQueryStates({
    board: parseAsBoolean,
    card: parseAsString
  });
  const boardOpen = boardLocation.board === true || boardLocation.card !== null;
  const resumeTraceMutation = useResumeTraceTaskMutation(projectId, sessionId, holder);
  const archiveTraceMutation = useArchiveTraceTaskMutation(projectId, sessionId, holder);
  const deleteTraceMutation = useDeleteTraceTaskMutation(projectId, sessionId, holder);
  const compactMutation = useCompactSessionMutation(projectId, sessionId, holder);
  const readOnly = lease.state !== "mine";
  const backendRestartRequired = useBackendRestartRequired();
  const mutationBlocked = readOnly || backendRestartRequired || !sendingEnabled;
  const workTrace = useWorkTrace(sessionId);
  const [composer, setComposer] = useState({
    kind: "compose"
  });
  const [sessionDrafts, setSessionDrafts] = useAtom(sessionDraftsAtom);
  const composeDraft = sessionDrafts[sessionId] ?? "";
  const draft = composer.kind === "editing" ? composer.draft : composeDraft;
  const setDraft = next => {
    if (composer.kind === "editing") {
      setComposer(current => current.kind === "editing" ? {
        ...current,
        draft: next
      } : current);
      return;
    }
    setSessionDrafts(current => {
      if (next.length > 0) return {
        ...current,
        [sessionId]: next
      };
      const remaining = {
        ...current
      };
      delete remaining[sessionId];
      return remaining;
    });
  };
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState(null);
  const media = useImageGeneration(message => setNotice(problem(message)));
  // What the run in progress reports; the server's record covers the time before and after it.
  const [liveContext, setLiveContext] = useState(null);
  const [placements, setPlacements] = useState({});
  // Set while the conversation is read again after a run, so taken-in messages do not blink out.
  const [catchingUp, setCatchingUp] = useState(false);
  const place = (ids, placement) => setPlacements(current => ({
    ...current,
    ...Object.fromEntries(ids.map(id => [id, placement]))
  }));
  const draftImages = useDraftImages();
  const composerInput = useRef(null);
  const {
    messages,
    setMessages,
    hasOlderMessages,
    loadOlderMessages,
    sendMessage,
    stop,
    isLoading,
    sessionGenerating,
    error,
    status,
    interrupts,
    interruptErrors,
    resuming,
    resolveInterrupts,
    retryInterrupts
  } = useChat({
    connection: fetchServerSentEvents(`/api/chat?session=${encodeURIComponent(sessionId)}`, {
      // The server refuses sends and approval answers from a page that does not hold the session.
      headers: {
        [sessionHolderHeader]: holder
      },
      fetchClient: chatFetch
    }),
    threadId: sessionId,
    persistence: true,
    // Enables TanStack's server-authoritative delta protocol: hydrated and completed message ids are
    // remembered, so the next turn sends only messages the server has not persisted already.
    // Keep first delivery bounded; earlier turns remain available via loadOlderMessages.
    history: {
      pageSize: 20
    },
    // The same definitions the server uses, so approval requests can be matched and answered:
    // tool approvals in `ask` mode, permission reviews in `auto` mode.
    tools: approvalToolDefinitions,
    interrupts: approvalInterrupts,
    onCustomEvent: (eventType, data) => {
      switch (eventType) {
        case contextUsageEvent:
          {
            const view = Option.getOrNull(eventDecoders.context(data));
            if (isTruthy(view)) setLiveContext(view);
            return;
          }
        case queueDeliveredEvent:
          {
            // Taken in at a tool call: after the message that made it, before the answer that follows.
            const last = messages.at(-1);
            const delivered = Option.getOrNull(eventDecoders.delivered(data));
            if (isTruthy(last) && delivered !== null) place(delivered.ids, {
              side: "after",
              messageId: last.id
            });
            void queue.refresh();
            return;
          }
      }
    }
  });
  const approvals = interrupts.flatMap(interrupt => toPendingApproval(interrupt) ?? []);
  const approvalBatchKey = approvals.map(approval => approval.id).join("\0");
  const waitingForApproval = interrupts.length > 0;
  const awaitingApproval = approvals.map(approval => approval.toolCallId);
  const incompleteApprovalBatch = approvals.length !== interrupts.length;
  const staleApprovalBatch = interruptErrors.some(interruptError => ["incomplete-batch", "unknown-interrupt", "stale", "conflict", "expired"].includes(interruptError.code));
  const retryableApprovalBatch = interruptErrors.some(interruptError => interruptError.retryable);
  const approvalErrorMessage = interruptErrors.at(-1)?.message;
  const continuation = interruptContinuationState(error?.message, interrupts.length);
  const continuationStartFailed = continuation === "lost";
  const continuationReachedNextApproval = continuation === "continued";
  // A run rejoined after a reload streams without a local request, so both count as busy.
  const generating = isLoading || sessionGenerating;
  // What the conversation ends with: text means an answer, a tool call means work in between.
  const lastPart = messages.at(-1)?.parts.filter(part => part.type === "text" || part.type === "tool-call").at(-1);
  const endsWithText = messages.at(-1)?.role === "assistant" && lastPart?.type === "text" && lastPart.content.trim().length > 0;
  const run = useRunState(sessionId, holder, generating, {
    waitingForApproval,
    answered: endsWithText
  });
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const changeWorkflowPhase = phase => runUiEffect(Effect.gen(function* () {
    const state = yield* uiPromise(() => run.setWorkflowPhase(phase));
    setNotice(done(`${phaseLabels[state.phase]} 모드로 바꿨어요.`));
    return state;
  }).pipe(Effect.catchTag("UnknownError", rejected => Effect.sync(() => {
    const failure = rejected.cause;
    const message = isApiError(failure) && (failure.code === "plan_not_ready" || failure.code === "plan_outdated") ? "실행하려면 먼저 준비된 Plan이 필요해요." : isApiError(failure) && failure.code === "run_in_progress" ? "답변이 끝난 뒤 모드를 바꿀 수 있어요." : "워크플로 모드를 바꾸지 못했어요.";
    setNotice(problem(message));
    return null;
  }))));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const revisePlan = () => runUiEffect(Effect.gen(function* () {
    if (run.workflow?.phase !== "plan" && !isTruthy(yield* uiPromise(() => changeWorkflowPhase("plan")))) return;
    composerInput.current?.focus();
    setNotice(done("바꾸고 싶은 내용을 입력해 주세요."));
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const executePlan = () => runUiEffect(Effect.gen(function* () {
    const retryingFailedVerification = run.workflow?.plan?.status === "executing" && run.workflow.plan.verification.status === "failed";
    // Even a continuation rechecks the current server policy before dispatching another turn.
    if (!isTruthy(yield* uiPromise(() => changeWorkflowPhase("execute")))) return;
    setNotice(null);
    void sendMessage(contentOf(retryingFailedVerification ? "저장된 검증 실패 evidence를 바탕으로 구현 결함을 수정하고 다시 검증해 줘." : "승인한 Plan을 첫 번째 미완료 단계부터 실행하고 결과를 검증하며, 검증된 결과를 확인 하고 단계가 완료될때까지 반복하여 플랜을 완결성있게 마무리해줘", []));
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const controlGoal = action => runUiEffect(Effect.gen(function* () {
    yield* uiPromise(() => run.controlWorkflow(action));
    if (action === "pause" || action === "stop") {
      if (generating) stop();
      setNotice(done(action === "pause" ? "Goal을 일시 중지했어요." : "Goal을 중단했어요."));
      return;
    }
    setNotice(null);
    void sendMessage(contentOf("일시 중지한 Goal을 현재 상태에서 이어서 진행해 줘.", []));
  }).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => {
    setNotice(problem("Goal 상태를 바꾸지 못했어요."));
  }))));
  // The server's view is read again once the run stops, and from then on it is the latest.
  useEffect(() => setLiveContext(null), [run.context]);
  const context = liveContext ?? run.context;
  const queue = useMessageQueue(sessionId, holder, generating);
  const [submitting, trackSubmission] = useLoading();
  // Messages the run took in, shown in the conversation until it is read again with them.
  const inFlight = generating || waitingForApproval || catchingUp ? missingDeliveredMessages(queue.items.filter(isTakenIn), messages) : [];
  const takenIn = (side, messageId) => inFlight.filter(taken => {
    const placement = placements[taken.id];
    return placement?.side === side && placement.messageId === messageId;
  });
  const unplaced = inFlight.filter(taken => {
    const placement = placements[taken.id];
    return !isTruthy(placement) || !messages.some(message => message.id === placement.messageId);
  });
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const cancel = () => runUiEffect(Effect.gen(function* () {
    // Stopping only the local stream would leave the run going on the server, so ask it first.
    const result = yield* uiPromise(() => run.cancel());
    if (result !== "failed") stop();
    if (result === "idle") setNotice(problem("멈출 답변이 없어요."));
    if (result === "failed") setNotice(problem("명령을 실행하지 못했어요."));
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const resumeTask = (task, confirmUncertain) => runUiEffect(Effect.gen(function* () {
    const attemptId = task.latestAttemptId;
    if (!isTruthy(attemptId)) return {
      status: "failed"
    };
    return yield* Effect.gen(function* () {
      const result = yield* uiPromise(() => resumeTraceMutation.mutateAsync({
        taskId: task.id,
        attemptId,
        confirmUncertain
      }));
      if (result.status === "queued") {
        setNotice(done("재개 요청을 저장했어요. 다음 실행 연결에서 새 attempt로 이어가요."));
        return {
          status: "queued"
        };
      }
      if (result.reason !== "uncertain_side_effect") setNotice(problem(result.reason === "stale_attempt" ? "작업 상태가 바뀌었어요. 최신 Work Trace를 확인해 주세요." : result.reason === "attempt_alive" ? "이미 실행 중인 attempt가 있어요." : "이 작업은 현재 안전하게 재개할 수 없어요."));
      return result;
    }).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => {
      setNotice(problem("재개 요청을 저장하지 못했어요."));
      return {
        status: "failed"
      };
    })));
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const archiveTask = task => runUiEffect(Effect.gen(function* () {
    const result = yield* uiPromise(() => archiveTraceMutation.mutateAsync(task.id));
    if (result.status === "completed") {
      setNotice(done("작업을 보관했어요. Work Trace 기록과 project provenance는 유지돼요."));
      return {
        status: "archived"
      };
    }
    setNotice(problem("작업 중단을 기다리고 있어요. 완료 후 다시 확인해 주세요."));
    return result.status === "blocked" ? {
      status: "blocked",
      reason: result.blocker
    } : {
      status: "failed"
    };
  }).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => {
    setNotice(problem("작업을 보관하지 못했어요."));
    return {
      status: "failed"
    };
  }))));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const deleteTask = task => runUiEffect(Effect.gen(function* () {
    const result = yield* uiPromise(() => deleteTraceMutation.mutateAsync(task.id));
    if (result.status === "completed") {
      setNotice(done("작업 원본을 삭제했어요. 채택된 project memory와 provenance는 유지돼요."));
      return {
        status: "deleted"
      };
    }
    setNotice(problem("작업 중단을 기다리고 있어요. 완료 후 다시 확인해 주세요."));
    return result.status === "blocked" ? {
      status: "blocked",
      reason: result.blocker
    } : {
      status: "failed"
    };
  }).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => {
    setNotice(problem("작업 원본을 삭제하지 못했어요."));
    return {
      status: "failed"
    };
  }))));
  const ready = draftImages.images.flatMap(image => image.status === "ready" ? [image] : []);
  const uploading = draftImages.images.some(image => image.status === "uploading");
  const failed = draftImages.images.some(image => image.status === "failed");
  const shownNotice = notice ?? (failed ? problem("올리지 못한 이미지가 있어요. 빼고 보내 주세요.") : null);
  const editing = composer.kind === "editing" ? composer : null;
  const composerMode = editing !== null ? {
    kind: "editing"
  } : waitingForApproval ? {
    kind: "approval"
  } : generating ? {
    kind: "generating"
  } : {
    kind: "idle"
  };
  const canSend = (draft.trim().length > 0 || ready.length > 0) && !uploading && !failed && !submitting && !waitingForApproval && !mutationBlocked;
  const pendingQueuedStart = useRef(false);
  /** The snapshot only hints when to start; the server selects the current queued turn. */
  const sendNextQueued = snapshot => {
    if (snapshot.nextDelivery.kind !== "ready") return;
    if (mutationBlocked) {
      pendingQueuedStart.current = true;
      return;
    }
    pendingQueuedStart.current = false;
    // A content-less placeholder is replaced by the server's current queued turn.
    void sendMessage(contentOf("", []), {
      body: {
        queuedNext: true
      }
    });
  };
  // When this page's run stops: catch up with messages the run took in along the way, then, after
  // a normal finish, send what is waiting as the next turn (R03). Not after a cancel or failure.
  const wasGenerating = useRef(generating);
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const handleRunSettled = useEffectEvent(() => runUiEffect(Effect.gen(function* () {
    setCatchingUp(true);
    return yield* Effect.gen(function* () {
      const [snapshot, state] = yield* uiPromise(() => Promise.all([queue.refresh(), run.refresh()]));
      if (!isTruthy(snapshot) || !isTruthy(state) || isTruthy(state.running) || state.lastRun?.status === "interrupted") return;
      if (snapshot.items.some(isTakenIn)) setMessages((yield* uiPromise(() => queryClient.fetchQuery(sessionQueries.transcript(projectId, sessionId)))).messages);
      if (state.lastRun?.status === "completed" && snapshot.nextDelivery.kind === "ready") sendNextQueued(snapshot);
    }).pipe(Effect.ensuring(Effect.sync(() => {
      setCatchingUp(false);
      setPlacements({});
    })));
  })));
  useEffect(() => {
    const settled = wasGenerating.current && !generating;
    wasGenerating.current = generating;
    if (!settled || readOnly) return;
    void handleRunSettled();
  }, [generating, readOnly]);
  useEffect(() => {
    if (!pendingQueuedStart.current || mutationBlocked || generating || waitingForApproval) return;
    pendingQueuedStart.current = false;
    // Read current server run/queue state again; do not dispatch an old snapshot
    // when provider readiness or ownership returns after the run finished.
    void handleRunSettled();
  }, [mutationBlocked, generating, waitingForApproval]);
  // Unsaved edit text is stored as it is typed, so a restart restores it as a draft.
  const saveEditDraft = useEffectEvent((id, text) => queue.change(id, {
    action: "edit",
    draft: text
  }));
  useEffect(() => {
    if (!(editing !== null)) return;
    const task = Effect.runFork(Effect.sleep(editDraftSaveMs).pipe(Effect.andThen(Effect.sync(() => void saveEditDraft(editing.id, draft)))));
    return () => {
      void Effect.runFork(Fiber.interrupt(task));
    };
  }, [draft, editing?.id]);
  const startEdit = message => {
    if (editing !== null || readOnly) return;
    const text = message.state.kind === "editing" ? message.state.draft : message.state.kind === "held" && message.state.draft !== null ? message.state.draft : message.text;
    setComposer({
      kind: "editing",
      id: message.id,
      draft: text
    });
    setNotice(null);
    void queue.change(message.id, {
      action: "edit",
      draft: text
    });
  };
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const finishEdit = outcome => runUiEffect(Effect.gen(function* () {
    if (!(editing !== null)) return;
    setComposer({
      kind: "compose"
    });
    const text = draft.trim();
    const snapshot = yield* uiPromise(() => queue.change(editing.id, outcome === "save" && text.length > 0 ? {
      action: "save",
      text
    } : {
      action: "remove"
    }));
    // Saved while nothing runs: the queue may be free to go now.
    if (isTruthy(snapshot) && !generating && !waitingForApproval) sendNextQueued(snapshot);
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const confirmQueued = message => runUiEffect(Effect.gen(function* () {
    const snapshot = yield* uiPromise(() => queue.change(message.id, {
      action: "confirm"
    }));
    if (isTruthy(snapshot) && !generating && !waitingForApproval) sendNextQueued(snapshot);
  }));
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const removeQueued = message => runUiEffect(Effect.gen(function* () {
    if (editing?.id === message.id) return yield* uiPromise(() => finishEdit("remove"));
    yield* uiPromise(() => queue.change(message.id, {
      action: "remove"
    }));
  }));
  /** Alt+↑ picks the last message still waiting, Alt+↓ the first. */
  const pickQueued = direction => {
    if (editing !== null) {
      setNotice(problem("Enter로 저장하거나 Esc로 지운 뒤 다른 메시지를 고를 수 있어요."));
      return;
    }
    const editable = queue.items.filter(isEditable);
    const message = direction === "up" ? editable.at(-1) : editable[0];
    if (isTruthy(message)) startEdit(message);
  };
  const attach = files => {
    if (files.length === 0) return;
    if (!imagesSupported) {
      setNotice(problem("선택한 모델은 이미지를 읽지 못해요. 이미지를 지원하는 모델을 고르세요."));
      return;
    }
    setNotice(null);
    draftImages.add(files);
  };
  /**
  * Enter. While nothing runs it sends a turn. While a run answers it queues the message for the
  * next tool-call boundary. `steer` (Ctrl/⌘+Shift+Enter) cuts the answer being written, unless it
  * has begun a tool call, and the server sends the message next, even if this page is closed.
  */
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const submit = mode => runUiEffect(Effect.gen(function* () {
    if (editing !== null) {
      if (mode === "steer") setNotice(problem("편집을 끝낸 뒤 스티어링할 수 있어요."));else yield* uiPromise(() => finishEdit("save"));
      return;
    }
    if (!canSend) return;
    let text = renumberReferences(draft.trim(), ready.map(image => image.number));
    // A slash command runs instead of being sent; `skill` and `recall` become a message.
    const parsed = ready.length === 0 ? parseSlash(text, slash.context) : {
      kind: "not_command"
    };
    switch (parsed.kind) {
      case "not_command":
        break;
      case "incomplete":
        return setNotice(problem(parsed.reason));
      case "command":
        {
          const command = parsed.command;
          switch (command.kind) {
            case "skill":
            case "recall":
              text = promptOf(command);
              break;
            case "workflow_status":
              setDraft("");
              return setNotice(workflowStatus(run.workflow));
            case "workflow":
              {
                const state = yield* uiPromise(() => changeWorkflowPhase(command.phase));
                if (!isTruthy(state)) return;
                const request = command.request || (command.phase === "plan" ? "요청에서 목표를 정리하고 실행 가능한 Plan을 읽기 전용으로 조사해 기록해 줘." : command.phase === "execute" ? "승인한 Plan을 첫 번째 미완료 단계부터 실행해 줘." : "");
                if (!(request.length > 0)) {
                  setDraft("");
                  return;
                }
                text = request;
                break;
              }
            case "cancel":
              setDraft("");
              setNotice(null);
              void cancel();
              return;
            case "compact":
              setDraft("");
              setNotice(null);
              return yield* uiPromise(() => compactMutation.mutateAsync()).pipe(Effect.map(result => setNotice(compacted(result))), Effect.catchTag("UnknownError", failure => Effect.sync(() => {
                setNotice(problem(compactErrorMessage(refusalOf(failure.cause))));
              })));
            case "new":
            case "agent":
            case "mode":
            case "model":
            case "settings":
            case "report":
              setDraft("");
              setNotice(null);
              return yield* uiPromise(() => slash.run(command)).pipe(Effect.catchTag("UnknownError", () => Effect.sync(() => setNotice(problem("명령을 실행하지 못했어요.")))));
          }
        }
    }
    const attachmentIds = ready.map(image => image.attachment.id);
    const clearDraft = () => {
      setDraft("");
      draftImages.clear();
      media.clearIntent();
      setNotice(null);
    };
    const sendTurn = () => {
      clearDraft();
      void sendMessage(contentOf(text, attachmentIds));
    };
    if (!generating && media.intent) {
      if (attachmentIds.length > 0) return setNotice(problem("첫 버전의 이미지 생성은 텍스트 프롬프트만 지원해요."));
      if (!window.confirm("이미지 생성은 별도 유료 미디어 모델을 호출할 수 있어요. 실행할까요?")) return;
      if (yield* uiPromise(() => media.generate(text))) clearDraft();
      return;
    }
    if (!generating) return sendTurn();
    if (media.intent) return setNotice(problem("이미지 생성 요청은 답변이 끝난 뒤 별도 요청으로 보내 주세요."));
    const outcome = yield* uiPromise(() => trackSubmission(queue.add(text, attachmentIds, mode)));
    switch (outcome.kind) {
      case "queued":
        return clearDraft();
      case "not-running":
        return sendTurn();
      case "failed":
        return setNotice(problem("메시지를 넣지 못했어요. 다시 시도해 주세요."));
    }
  }));
  return /* @__PURE__ */_jsxDEV("div", {
    className: "relative flex h-full min-h-0 flex-col",
    onDragOver: event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave: event => {
      // Moving onto a child also fires dragleave; only leaving the panel ends the drag.
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      setDragging(false);
    },
    onDrop: event => {
      event.preventDefault();
      setDragging(false);
      attach(imageFiles(event.dataTransfer.files));
    },
    children: [dragging && /* @__PURE__ */_jsxDEV("div", {
      className: "pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/80 text-sm font-medium",
      children: imagesSupported ? "이미지를 놓으면 첨부돼요" : "선택한 모델은 이미지를 읽지 못해요"
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 883,
      columnNumber: 9
    }, this), /* @__PURE__ */_jsxDEV(ChatHistory, {
      messages,
      hasOlderMessages,
      loadOlderMessages,
      renderMessage: (message, index) => /* @__PURE__ */_jsxDEV(_Fragment, {
        children: [takenIn("before", message.id).map(taken => /* @__PURE__ */_jsxDEV(DeliveredMessageView, {
          message: taken
        }, taken.id, false, {
          fileName: _jsxFileName,
          lineNumber: 894,
          columnNumber: 15
        }, this)), /* @__PURE__ */_jsxDEV(MessageView, {
          message,
          streaming: generating && index === messages.length - 1,
          awaitingApproval,
          tasks: workTrace.tasks,
          traceConnection: workTrace.connection,
          readOnly,
          onResumeTask: resumeTask,
          onArchiveTask: archiveTask,
          onDeleteTask: deleteTask
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 896,
          columnNumber: 13
        }, this), takenIn("after", message.id).map(taken => /* @__PURE__ */_jsxDEV(DeliveredMessageView, {
          message: taken
        }, taken.id, false, {
          fileName: _jsxFileName,
          lineNumber: 908,
          columnNumber: 15
        }, this))]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 892,
        columnNumber: 11
      }, this),
      children: [unplaced.map(taken => /* @__PURE__ */_jsxDEV(DeliveredMessageView, {
        message: taken
      }, taken.id, false, {
        fileName: _jsxFileName,
        lineNumber: 914,
        columnNumber: 11
      }, this)), /* @__PURE__ */_jsxDEV(WorkflowArtifactPanel, {
        state: run.workflow,
        execution: run.execution,
        providerRetry: run.providerRetry,
        actions: run.actions,
        busy: generating,
        disabled: mutationBlocked,
        controlling: run.controlling,
        onPause: () => void controlGoal("pause"),
        onResume: () => void controlGoal("resume"),
        onStop: () => void controlGoal("stop"),
        onRevise: () => void revisePlan(),
        onExecute: () => void executePlan(),
        boardOpen,
        board: /* @__PURE__ */_jsxDEV(WorkflowBoard, {
          projectId,
          sessionId,
          holder,
          // Board edits need the session lease, not a signed-in model.
          disabled: readOnly || backendRestartRequired
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 931,
          columnNumber: 13
        }, this)
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 916,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV(ChatApprovals, {
        sessionId,
        holder,
        approvals,
        incomplete: incompleteApprovalBatch,
        stale: staleApprovalBatch,
        retryable: retryableApprovalBatch,
        continuationLost: continuationStartFailed,
        errorCount: interruptErrors.length,
        errorMessage: approvalErrorMessage ?? null,
        readOnly,
        resuming,
        onResolve: decisions => resolveInterrupts(interrupt => {
          const pending = toPendingApproval(interrupt);
          const decision = decisions[interrupt.id];
          if (pending !== null && decision !== undefined) pending.answer(decision);
        }),
        onRetry: retryInterrupts,
        onResync,
        onProblem: message => setNotice(problem(message))
      }, approvalBatchKey, false, {
        fileName: _jsxFileName,
        lineNumber: 940,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV(UncertainRuns, {
        sessionId,
        holder,
        runs: run.uncertainRuns,
        readOnly,
        onContinued: () => void run.refresh(),
        onProblem: message => setNotice(problem(message))
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 964,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV(SubagentPanel, {
        sessionId,
        holder,
        generating,
        readOnly
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 972,
        columnNumber: 9
      }, this), status === "submitted" && /* @__PURE__ */_jsxDEV(Marker, {
        role: "status",
        children: [/* @__PURE__ */_jsxDEV(MarkerIcon, {
          children: /* @__PURE__ */_jsxDEV(Spinner, {}, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 981,
            columnNumber: 15
          }, this)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 980,
          columnNumber: 13
        }, this), /* @__PURE__ */_jsxDEV(MarkerContent, {
          children: "생각하는 중…"
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 983,
          columnNumber: 13
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 979,
        columnNumber: 11
      }, this), generating && status !== "submitted" && !waitingForApproval && !endsWithText && /* @__PURE__ */_jsxDEV(Marker, {
        role: "status",
        children: [/* @__PURE__ */_jsxDEV(MarkerIcon, {
          children: /* @__PURE__ */_jsxDEV(Spinner, {}, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 990,
            columnNumber: 15
          }, this)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 989,
          columnNumber: 13
        }, this), /* @__PURE__ */_jsxDEV(MarkerContent, {
          children: "작업 중…"
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 992,
          columnNumber: 13
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 988,
        columnNumber: 11
      }, this), error && !continuationStartFailed && !continuationReachedNextApproval && run.notice === null && /* @__PURE__ */_jsxDEV(Alert, {
        variant: "destructive",
        children: [/* @__PURE__ */_jsxDEV(AlertTitle, {
          children: "응답을 받지 못했어요"
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1e3,
          columnNumber: 15
        }, this), /* @__PURE__ */_jsxDEV(AlertDescription, {
          children: isApiError(error) && error.code === "provider_auth_unavailable" ? "인증 상태를 확인할 수 없어요. 잠시 후 다시 시도해 주세요." : isApiError(error) && error.code === "provider_unavailable" ? "선택한 제공자를 사용할 수 없어요. 제공자 설정을 확인해 주세요." : isApiError(error) ? error.message : /* @__PURE__ */_jsxDEV(RunFailureText, {
            error
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 1009,
            columnNumber: 19
          }, this)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1001,
          columnNumber: 15
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 999,
        columnNumber: 13
      }, this), !generating && !waitingForApproval && run.notice && /* @__PURE__ */_jsxDEV(RunNoticeView, {
        notice: run.notice
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 1014,
        columnNumber: 62
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 887,
      columnNumber: 7
    }, this), /* @__PURE__ */_jsxDEV("div", {
      className: "bg-background px-6 pt-2 pb-4",
      children: /* @__PURE__ */_jsxDEV("div", {
        className: "mx-auto max-w-3xl",
        children: [shownNotice && /* @__PURE__ */_jsxDEV("p", {
          className: cn("px-1 pb-1.5 text-xs", shownNotice.tone === "problem" ? "text-destructive" : "text-muted-foreground"),
          children: shownNotice.text
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1020,
          columnNumber: 13
        }, this), lease.state === "other" || lease.state === "free" ? /* @__PURE__ */_jsxDEV(ReadOnlyBar, {
          lease,
          refused,
          onContinue
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1030,
          columnNumber: 13
        }, this) : /* @__PURE__ */_jsxDEV(ChatComposer, {
          ref: composerInput,
          draft,
          onDraftChange: setDraft,
          editingId: editing?.id ?? null,
          slashContext: slash.context,
          draftImages,
          queueItems: queue.items,
          imageSettings: media.settings,
          imageIntent: media.intent,
          onToggleImageIntent: media.toggleIntent,
          generatingImage: media.generating,
          generatedImage: media.asset,
          imagesSupported,
          mutationBlocked,
          generating,
          waitingForApproval,
          canSend,
          composerMode,
          run,
          onSubmit: mode => void submit(mode),
          onAttach: attach,
          onEditQueued: startEdit,
          onRemoveQueued: message => void removeQueued(message),
          onConfirmQueued: message => void confirmQueued(message),
          onFinishEdit: () => void finishEdit("remove"),
          onPickQueued: pickQueued,
          onCancel: () => void cancel(),
          onClear: () => {
            setDraft("");
            draftImages.clear();
            media.clearIntent();
            setNotice(null);
          },
          onWorkflowPhase: phase => void changeWorkflowPhase(phase)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1032,
          columnNumber: 13
        }, this), context && /* @__PURE__ */_jsxDEV("div", {
          className: "flex justify-end px-1 pt-1.5",
          children: /* @__PURE__ */_jsxDEV(ContextMeter, {
            context
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 1071,
            columnNumber: 15
          }, this)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 1070,
          columnNumber: 13
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 1018,
        columnNumber: 9
      }, this)
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 1017,
      columnNumber: 7
    }, this)]
  }, void 0, true, {
    fileName: _jsxFileName,
    lineNumber: 863,
    columnNumber: 5
  }, this);
}
_s2(ChatPanel, "Jtw1SpjLb2vjNWd8IX2S7+XG1QQ=", false, function () {
  return [useQueryClient, useProjectScope, useQueryStates, useResumeTraceTaskMutation, useArchiveTraceTaskMutation, useDeleteTraceTaskMutation, useCompactSessionMutation, useBackendRestartRequired, useWorkTrace, useAtom, useImageGeneration, useDraftImages, useChat, useRunState, useMessageQueue, useLoading, useEffectEvent, useEffectEvent];
});
_c2 = ChatPanel;
var _c, _c2;
$RefreshReg$(_c, "SessionView");
$RefreshReg$(_c2, "ChatPanel");
if (import.meta.hot && !inWebWorker) {
  window.$RefreshReg$ = prevRefreshReg;
  window.$RefreshSig$ = prevRefreshSig;
  RefreshRuntime.__hmr_import(import.meta.url).then((currentExports) => {
    RefreshRuntime.registerExportsForReactRefresh("/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/chat-panel.tsx", currentExports);
    import.meta.hot.accept((nextExports) => {
      if (!nextExports) return;
      undefined && window.__reactRouterRouteModuleUpdates.set(undefined, nextExports);
      const invalidateMessage = RefreshRuntime.validateRefreshBoundaryAndEnqueueUpdate(currentExports, nextExports, []);
      if (invalidateMessage) import.meta.hot.invalidate(invalidateMessage);
    });
  });
}
//# sourceMappingURL=data:application/json;base64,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ZTtZQUNieFAsUUFBQSxDQUFTLEVBQUU7WUFDWG1CLFdBQUEsQ0FBWXVKLEtBQUEsQ0FBTTtZQUNsQm5LLEtBQUEsQ0FBTW9LLFdBQUEsQ0FBWTtZQUNsQnJLLFNBQUEsQ0FBVSxJQUFJO1VBQ2hCO1VBQ0FtUCxlQUFBLEVBQWtCbEssS0FBQSxJQUFVLEtBQUtELG1CQUFBLENBQW9CQyxLQUFLO1FBQzNEOzs7O2tCQUVGdEMsT0FBQSxJQUNDLGVBQUE1RSxPQUFBLENBQUMsT0FBRDtVQUFLNE0sU0FBQSxFQUFVO29CQUNiLGVBQUE1TSxPQUFBLENBQUM1RixZQUFBLEVBQUQ7WUFBdUJ3SztVQUFVOzs7OztRQUM5Qjs7Ozs7Ozs7OztJQUdOOzs7Ozs7Ozs7O0FBR1g7QUFBQXRFLEdBQUEsQ0E5MUJTTCxTQUFBO0VBQUEsUUFxQmFwSSxjQUFBLEVBQ0ZzRCxlQUFBLEVBR00xQyxjQUFBLEVBRUkrQywwQkFBQSxFQUNDSCwyQkFBQSxFQUNERSwwQkFBQSxFQUNKRCx5QkFBQSxFQUVPTix5QkFBQSxFQUViRCxZQUFBLEVBRXdCekMsT0FBQSxFQW1CNUIyQyxrQkFBQSxFQVdNekIsY0FBQSxFQWtCaEI1QixPQUFBLEVBNkRRc0QsV0FBQSxFQXVGRVYsZUFBQSxFQUN3QjFCLFVBQUEsRUEwSmJILGNBQUEsRUFpREhBLGNBQUE7QUFBQTtBQUFBMFksR0FBQSxHQXBiZnBSLFNBQUE7QUFBQSxJQUFBSSxFQUFBLEVBQUFnUixHQUFBO0FBQUFDLFlBQUEsQ0FBQWpSLEVBQUE7QUFBQWlSLFlBQUEsQ0FBQUQsR0FBQSIsIm5hbWVzIjpbIkVmZmVjdCIsIkZpYmVyIiwicnVuVWlFZmZlY3QiLCJ1aVByb21pc2UiLCJpc1RydXRoeSIsImZldGNoU2VydmVyU2VudEV2ZW50cyIsInVzZUNoYXQiLCJ1c2VRdWVyeUNsaWVudCIsImFwcHJvdmFsVG9vbERlZmluaXRpb25zIiwiYXR0YWNobWVudFVybCIsImNvbnRleHRVc2FnZUV2ZW50IiwicGVybWlzc2lvblJldmlld0ludGVycnVwdCIsInF1ZXVlRGVsaXZlcmVkRXZlbnQiLCJzZXNzaW9uSG9sZGVySGVhZGVyIiwiY24iLCJPcHRpb24iLCJ1c2VBdG9tIiwicGFyc2VBc0Jvb2xlYW4iLCJwYXJzZUFzU3RyaW5nIiwidXNlUXVlcnlTdGF0ZXMiLCJ1c2VFZmZlY3QiLCJ1c2VFZmZlY3RFdmVudCIsInVzZVJlZiIsInVzZVN0YXRlIiwidXNlTG9hZGluZyIsIkFsZXJ0IiwiQWxlcnREZXNjcmlwdGlvbiIsIkFsZXJ0VGl0bGUiLCJSdW5GYWlsdXJlVGV4dCIsIk1hcmtlciIsIk1hcmtlckNvbnRlbnQiLCJNYXJrZXJJY29uIiwiU3Bpbm5lciIsInJlbnVtYmVyUmVmZXJlbmNlcyIsInVzZURyYWZ0SW1hZ2VzIiwibWlzc2luZ0RlbGl2ZXJlZE1lc3NhZ2VzIiwiaW50ZXJydXB0Q29udGludWF0aW9uU3RhdGUiLCJpc0FwaUVycm9yIiwiY2hhdEZldGNoIiwiY29tcGFjdEVycm9yTWVzc2FnZSIsInJlZnVzYWxPZiIsImV2ZW50RGVjb2RlcnMiLCJDaGF0QXBwcm92YWxzIiwiVW5jZXJ0YWluUnVucyIsIkNoYXRDb21wb3NlciIsIkNoYXRIaXN0b3J5IiwiQ29udGV4dE1ldGVyIiwiRGVsaXZlcmVkTWVzc2FnZVZpZXciLCJNZXNzYWdlVmlldyIsImlzVGFrZW5JbiIsInVzZU1lc3NhZ2VRdWV1ZSIsIlN1YmFnZW50UGFuZWwiLCJSZWFkT25seUJhciIsInRvUGVuZGluZ0FwcHJvdmFsIiwiUnVuTm90aWNlVmlldyIsInNlc3Npb25EcmFmdHNBdG9tIiwidXNlU2Vzc2lvbkxlYXNlIiwidXNlV29ya1RyYWNlIiwidXNlQmFja2VuZFJlc3RhcnRSZXF1aXJlZCIsInVzZUltYWdlR2VuZXJhdGlvbiIsInVzZVJ1blN0YXRlIiwidXNlUHJvamVjdFNjb3BlIiwic2Vzc2lvblF1ZXJpZXMiLCJ1c2VBcmNoaXZlVHJhY2VUYXNrTXV0YXRpb24iLCJ1c2VDb21wYWN0U2Vzc2lvbk11dGF0aW9uIiwidXNlRGVsZXRlVHJhY2VUYXNrTXV0YXRpb24iLCJ1c2VSZXN1bWVUcmFjZVRhc2tNdXRhdGlvbiIsIldvcmtmbG93Qm9hcmQiLCJXb3JrZmxvd0FydGlmYWN0UGFuZWwiLCJwaGFzZUxhYmVscyIsIndvcmtmbG93TW9kZUxhYmVsIiwiZ29hbFN0YXR1c0xhYmVscyIsInBsYW5TdGF0dXNMYWJlbHMiLCJwYXJzZVNsYXNoIiwicHJvbXB0T2YiLCJhcHByb3ZhbEludGVycnVwdHMiLCJpbWFnZUZpbGVzIiwiZmlsZXMiLCJBcnJheSIsImZyb20iLCJmaWx0ZXIiLCJmaWxlIiwidHlwZSIsInN0YXJ0c1dpdGgiLCJlZGl0RHJhZnRTYXZlTXMiLCJwcm9ibGVtIiwidGV4dCIsInRvbmUiLCJkb25lIiwid29ya2Zsb3dTdGF0dXMiLCJzdGF0ZSIsImdvYWwiLCJ2ZXJzaW9uIiwic3RhdHVzIiwicGxhbiIsImdvYWxWZXJzaW9uIiwibW9kZSIsInRva2VuQ291bnQiLCJJbnRsIiwiTnVtYmVyRm9ybWF0Iiwibm90YXRpb24iLCJtYXhpbXVtRnJhY3Rpb25EaWdpdHMiLCJjb21wYWN0ZWQiLCJyZXN1bHQiLCJjbGVhcmVkIiwic3VtbWFyaXplZFR1cm5zIiwic3VtbWFyeUZhaWxlZCIsInRva2Vuc0JlZm9yZSIsInRva2Vuc0FmdGVyIiwiZmFpbGVkIiwibGVuZ3RoIiwiam9pbiIsInNpemUiLCJmb3JtYXQiLCJjb250ZW50T2YiLCJhdHRhY2htZW50SWRzIiwiY29udGVudCIsIm1hcCIsImlkIiwic291cmNlIiwidmFsdWUiLCJpc0VkaXRhYmxlIiwibWVzc2FnZSIsImtpbmQiLCJTZXNzaW9uVmlldyIsInNlc3Npb25JZCIsImltYWdlc1N1cHBvcnRlZCIsInNsYXNoIiwic2VuZGluZ0VuYWJsZWQiLCJfcyIsImhvbGRlciIsImxlYXNlIiwicmV2aXNpb24iLCJyZWZ1c2VkIiwiY29udGludWVIZXJlIiwic3luY1JldmlzaW9uIiwic2V0U3luY1JldmlzaW9uIiwicmVhZGluZyIsIl9qc3hERVYiLCJDaGF0UGFuZWwiLCJvbkNvbnRpbnVlIiwib25SZXN5bmMiLCJjdXJyZW50IiwiX2MiLCJfczIiLCJxdWVyeUNsaWVudCIsInByb2plY3RJZCIsImJvYXJkTG9jYXRpb24iLCJib2FyZCIsImNhcmQiLCJib2FyZE9wZW4iLCJyZXN1bWVUcmFjZU11dGF0aW9uIiwiYXJjaGl2ZVRyYWNlTXV0YXRpb24iLCJkZWxldGVUcmFjZU11dGF0aW9uIiwiY29tcGFjdE11dGF0aW9uIiwicmVhZE9ubHkiLCJiYWNrZW5kUmVzdGFydFJlcXVpcmVkIiwibXV0YXRpb25CbG9ja2VkIiwid29ya1RyYWNlIiwiY29tcG9zZXIiLCJzZXRDb21wb3NlciIsInNlc3Npb25EcmFmdHMiLCJzZXRTZXNzaW9uRHJhZnRzIiwiY29tcG9zZURyYWZ0IiwiZHJhZnQiLCJzZXREcmFmdCIsIm5leHQiLCJyZW1haW5pbmciLCJkcmFnZ2luZyIsInNldERyYWdnaW5nIiwibm90aWNlIiwic2V0Tm90aWNlIiwibWVkaWEiLCJsaXZlQ29udGV4dCIsInNldExpdmVDb250ZXh0IiwicGxhY2VtZW50cyIsInNldFBsYWNlbWVudHMiLCJjYXRjaGluZ1VwIiwic2V0Q2F0Y2hpbmdVcCIsInBsYWNlIiwiaWRzIiwicGxhY2VtZW50IiwiT2JqZWN0IiwiZnJvbUVudHJpZXMiLCJkcmFmdEltYWdlcyIsImNvbXBvc2VySW5wdXQiLCJtZXNzYWdlcyIsInNldE1lc3NhZ2VzIiwiaGFzT2xkZXJNZXNzYWdlcyIsImxvYWRPbGRlck1lc3NhZ2VzIiwic2VuZE1lc3NhZ2UiLCJzdG9wIiwiaXNMb2FkaW5nIiwic2Vzc2lvbkdlbmVyYXRpbmciLCJlcnJvciIsImludGVycnVwdHMiLCJpbnRlcnJ1cHRFcnJvcnMiLCJyZXN1bWluZyIsInJlc29sdmVJbnRlcnJ1cHRzIiwicmV0cnlJbnRlcnJ1cHRzIiwiY29ubmVjdGlvbiIsImVuY29kZVVSSUNvbXBvbmVudCIsImhlYWRlcnMiLCJmZXRjaENsaWVudCIsInRocmVhZElkIiwicGVyc2lzdGVuY2UiLCJoaXN0b3J5IiwicGFnZVNpemUiLCJ0b29scyIsIm9uQ3VzdG9tRXZlbnQiLCJldmVudFR5cGUiLCJkYXRhIiwidmlldyIsImdldE9yTnVsbCIsImNvbnRleHQiLCJsYXN0IiwiYXQiLCJkZWxpdmVyZWQiLCJzaWRlIiwibWVzc2FnZUlkIiwicXVldWUiLCJyZWZyZXNoIiwiYXBwcm92YWxzIiwiZmxhdE1hcCIsImludGVycnVwdCIsImFwcHJvdmFsQmF0Y2hLZXkiLCJhcHByb3ZhbCIsIndhaXRpbmdGb3JBcHByb3ZhbCIsImF3YWl0aW5nQXBwcm92YWwiLCJ0b29sQ2FsbElkIiwiaW5jb21wbGV0ZUFwcHJvdmFsQmF0Y2giLCJzdGFsZUFwcHJvdmFsQmF0Y2giLCJzb21lIiwiaW50ZXJydXB0RXJyb3IiLCJpbmNsdWRlcyIsImNvZGUiLCJyZXRyeWFibGVBcHByb3ZhbEJhdGNoIiwicmV0cnlhYmxlIiwiYXBwcm92YWxFcnJvck1lc3NhZ2UiLCJjb250aW51YXRpb24iLCJjb250aW51YXRpb25TdGFydEZhaWxlZCIsImNvbnRpbnVhdGlvblJlYWNoZWROZXh0QXBwcm92YWwiLCJnZW5lcmF0aW5nIiwibGFzdFBhcnQiLCJwYXJ0cyIsInBhcnQiLCJlbmRzV2l0aFRleHQiLCJyb2xlIiwidHJpbSIsInJ1biIsImFuc3dlcmVkIiwiY2hhbmdlV29ya2Zsb3dQaGFzZSIsInBoYXNlIiwiZ2VuIiwic2V0V29ya2Zsb3dQaGFzZSIsInBpcGUiLCJjYXRjaFRhZyIsInJlamVjdGVkIiwic3luYyIsImZhaWx1cmUiLCJjYXVzZSIsInJldmlzZVBsYW4iLCJ3b3JrZmxvdyIsImZvY3VzIiwiZXhlY3V0ZVBsYW4iLCJyZXRyeWluZ0ZhaWxlZFZlcmlmaWNhdGlvbiIsInZlcmlmaWNhdGlvbiIsImNvbnRyb2xHb2FsIiwiYWN0aW9uIiwiY29udHJvbFdvcmtmbG93Iiwic3VibWl0dGluZyIsInRyYWNrU3VibWlzc2lvbiIsImluRmxpZ2h0IiwiaXRlbXMiLCJ0YWtlbkluIiwidGFrZW4iLCJ1bnBsYWNlZCIsImNhbmNlbCIsInJlc3VtZVRhc2siLCJ0YXNrIiwiY29uZmlybVVuY2VydGFpbiIsImF0dGVtcHRJZCIsImxhdGVzdEF0dGVtcHRJZCIsIm11dGF0ZUFzeW5jIiwidGFza0lkIiwicmVhc29uIiwiYXJjaGl2ZVRhc2siLCJibG9ja2VyIiwiZGVsZXRlVGFzayIsInJlYWR5IiwiaW1hZ2VzIiwiaW1hZ2UiLCJ1cGxvYWRpbmciLCJzaG93bk5vdGljZSIsImVkaXRpbmciLCJjb21wb3Nlck1vZGUiLCJjYW5TZW5kIiwicGVuZGluZ1F1ZXVlZFN0YXJ0Iiwic2VuZE5leHRRdWV1ZWQiLCJzbmFwc2hvdCIsIm5leHREZWxpdmVyeSIsImJvZHkiLCJxdWV1ZWROZXh0Iiwid2FzR2VuZXJhdGluZyIsImhhbmRsZVJ1blNldHRsZWQiLCJQcm9taXNlIiwiYWxsIiwicnVubmluZyIsImxhc3RSdW4iLCJmZXRjaFF1ZXJ5IiwidHJhbnNjcmlwdCIsImVuc3VyaW5nIiwic2V0dGxlZCIsInNhdmVFZGl0RHJhZnQiLCJjaGFuZ2UiLCJydW5Gb3JrIiwic2xlZXAiLCJhbmRUaGVuIiwic3RhcnRFZGl0IiwiZmluaXNoRWRpdCIsIm91dGNvbWUiLCJjb25maXJtUXVldWVkIiwicmVtb3ZlUXVldWVkIiwicGlja1F1ZXVlZCIsImRpcmVjdGlvbiIsImVkaXRhYmxlIiwiYXR0YWNoIiwiYWRkIiwic3VibWl0IiwibnVtYmVyIiwicGFyc2VkIiwiY29tbWFuZCIsInJlcXVlc3QiLCJhdHRhY2htZW50IiwiY2xlYXJEcmFmdCIsImNsZWFyIiwiY2xlYXJJbnRlbnQiLCJzZW5kVHVybiIsImludGVudCIsIndpbmRvdyIsImNvbmZpcm0iLCJnZW5lcmF0ZSIsImNsYXNzTmFtZSIsIm9uRHJhZ092ZXIiLCJldmVudCIsImRhdGFUcmFuc2ZlciIsInR5cGVzIiwicHJldmVudERlZmF1bHQiLCJvbkRyYWdMZWF2ZSIsInJlbGF0ZWRUYXJnZXQiLCJOb2RlIiwiY3VycmVudFRhcmdldCIsImNvbnRhaW5zIiwib25Ecm9wIiwicmVuZGVyTWVzc2FnZSIsImluZGV4IiwiX0ZyYWdtZW50IiwiY2hpbGRyZW4iLCJzdHJlYW1pbmciLCJ0YXNrcyIsInRyYWNlQ29ubmVjdGlvbiIsIm9uUmVzdW1lVGFzayIsIm9uQXJjaGl2ZVRhc2siLCJvbkRlbGV0ZVRhc2siLCJleGVjdXRpb24iLCJwcm92aWRlclJldHJ5IiwiYWN0aW9ucyIsImJ1c3kiLCJkaXNhYmxlZCIsImNvbnRyb2xsaW5nIiwib25QYXVzZSIsIm9uUmVzdW1lIiwib25TdG9wIiwib25SZXZpc2UiLCJvbkV4ZWN1dGUiLCJpbmNvbXBsZXRlIiwic3RhbGUiLCJjb250aW51YXRpb25Mb3N0IiwiZXJyb3JDb3VudCIsImVycm9yTWVzc2FnZSIsIm9uUmVzb2x2ZSIsImRlY2lzaW9ucyIsInBlbmRpbmciLCJkZWNpc2lvbiIsInVuZGVmaW5lZCIsImFuc3dlciIsIm9uUmV0cnkiLCJvblByb2JsZW0iLCJydW5zIiwidW5jZXJ0YWluUnVucyIsIm9uQ29udGludWVkIiwidmFyaWFudCIsInJlZiIsIm9uRHJhZnRDaGFuZ2UiLCJlZGl0aW5nSWQiLCJzbGFzaENvbnRleHQiLCJxdWV1ZUl0ZW1zIiwiaW1hZ2VTZXR0aW5ncyIsInNldHRpbmdzIiwiaW1hZ2VJbnRlbnQiLCJvblRvZ2dsZUltYWdlSW50ZW50IiwidG9nZ2xlSW50ZW50IiwiZ2VuZXJhdGluZ0ltYWdlIiwiZ2VuZXJhdGVkSW1hZ2UiLCJhc3NldCIsIm9uU3VibWl0Iiwib25BdHRhY2giLCJvbkVkaXRRdWV1ZWQiLCJvblJlbW92ZVF1ZXVlZCIsIm9uQ29uZmlybVF1ZXVlZCIsIm9uRmluaXNoRWRpdCIsIm9uUGlja1F1ZXVlZCIsIm9uQ2FuY2VsIiwib25DbGVhciIsIm9uV29ya2Zsb3dQaGFzZSIsIl9jMiIsIiRSZWZyZXNoUmVnJCJdLCJpZ25vcmVMaXN0IjpbXSwic291cmNlcyI6WyJjaGF0LXBhbmVsLnRzeCJdLCJzb3VyY2VzQ29udGVudCI6WyJpbXBvcnQgeyBFZmZlY3QsIEZpYmVyIH0gZnJvbSBcImVmZmVjdFwiO1xuaW1wb3J0IHsgcnVuVWlFZmZlY3QsIHVpUHJvbWlzZSB9IGZyb20gXCIuLi9zaGFyZWQvdWktZWZmZWN0XCI7XG5pbXBvcnQgeyBpc1RydXRoeSB9IGZyb20gXCIuLi8uLi90cnV0aHkudHNcIjtcbmltcG9ydCB7IGZldGNoU2VydmVyU2VudEV2ZW50cywgdXNlQ2hhdCB9IGZyb20gXCJAdGFuc3RhY2svYWktcmVhY3RcIjtcbmltcG9ydCB7IHVzZVF1ZXJ5Q2xpZW50IH0gZnJvbSBcIkB0YW5zdGFjay9yZWFjdC1xdWVyeVwiO1xuaW1wb3J0IHtcbiAgYXBwcm92YWxUb29sRGVmaW5pdGlvbnMsXG4gIGF0dGFjaG1lbnRVcmwsXG4gIGNvbnRleHRVc2FnZUV2ZW50LFxuICBwZXJtaXNzaW9uUmV2aWV3SW50ZXJydXB0LFxuICBxdWV1ZURlbGl2ZXJlZEV2ZW50LFxuICBzZXNzaW9uSG9sZGVySGVhZGVyLFxufSBmcm9tIFwibWVtb3J5LWFnZW50L2RlZmluaXRpb25zXCI7XG5pbXBvcnQgeyBjbiB9IGZyb20gXCJjblwiO1xuaW1wb3J0IHR5cGUgeyBUcmFjZVRhc2tWaWV3IH0gZnJvbSBcIm1lbW9yeS1hZ2VudFwiO1xuaW1wb3J0IHsgT3B0aW9uIH0gZnJvbSBcImVmZmVjdFwiO1xuaW1wb3J0IHsgdXNlQXRvbSB9IGZyb20gXCJqb3RhaVwiO1xuaW1wb3J0IHsgcGFyc2VBc0Jvb2xlYW4sIHBhcnNlQXNTdHJpbmcsIHVzZVF1ZXJ5U3RhdGVzIH0gZnJvbSBcIm51cXNcIjtcbmltcG9ydCB7IHVzZUVmZmVjdCwgdXNlRWZmZWN0RXZlbnQsIHVzZVJlZiwgdXNlU3RhdGUgfSBmcm9tIFwicmVhY3RcIjtcbmltcG9ydCB7IHVzZUxvYWRpbmcgfSBmcm9tIFwicmVhY3Qtc2ltcGxpa2l0XCI7XG5pbXBvcnQgeyBBbGVydCwgQWxlcnREZXNjcmlwdGlvbiwgQWxlcnRUaXRsZSB9IGZyb20gXCJ+L2NvbXBvbmVudHMvdWkvYWxlcnRcIjtcbmltcG9ydCB7IFJ1bkZhaWx1cmVUZXh0IH0gZnJvbSBcIi4vcnVuLWZhaWx1cmVcIjtcbmltcG9ydCB7IE1hcmtlciwgTWFya2VyQ29udGVudCwgTWFya2VySWNvbiB9IGZyb20gXCJ+L2NvbXBvbmVudHMvdWkvbWFya2VyXCI7XG5pbXBvcnQgeyBTcGlubmVyIH0gZnJvbSBcIn4vY29tcG9uZW50cy91aS9zcGlubmVyXCI7XG5pbXBvcnQgeyByZW51bWJlclJlZmVyZW5jZXMsIHVzZURyYWZ0SW1hZ2VzIH0gZnJvbSBcIi4vZHJhZnQtaW1hZ2VzXCI7XG5pbXBvcnQgeyBtaXNzaW5nRGVsaXZlcmVkTWVzc2FnZXMgfSBmcm9tIFwiLi9kZWxpdmVyZWQtbWVzc2FnZXNcIjtcbmltcG9ydCB7IGludGVycnVwdENvbnRpbnVhdGlvblN0YXRlIH0gZnJvbSBcIi4uL3Nlc3Npb24vaW50ZXJydXB0LXJlY292ZXJ5XCI7XG5pbXBvcnQge1xuICBpc0FwaUVycm9yLFxuICBjaGF0RmV0Y2gsXG4gIGNvbXBhY3RFcnJvck1lc3NhZ2UsXG4gIHJlZnVzYWxPZixcbiAgZXZlbnREZWNvZGVycyxcbiAgdHlwZSBDb21wYWN0UmVzdWx0LFxuICB0eXBlIENvbnRleHRWaWV3LFxuICB0eXBlIFF1ZXVlZE1lc3NhZ2UsXG4gIHR5cGUgUXVldWVTbmFwc2hvdCxcbiAgdHlwZSBXb3JrZmxvd1BoYXNlLFxuICB0eXBlIFdvcmtmbG93U3RhdGUsXG59IGZyb20gXCIuLi9hcGlcIjtcbmltcG9ydCB7IENoYXRBcHByb3ZhbHMgfSBmcm9tIFwiLi9jaGF0LWFwcHJvdmFsc1wiO1xuaW1wb3J0IHsgVW5jZXJ0YWluUnVucyB9IGZyb20gXCIuL3VuY2VydGFpbi1ydW5zXCI7XG5pbXBvcnQgeyBDaGF0Q29tcG9zZXIsIHR5cGUgQ2hhdENvbXBvc2VySGFuZGxlIH0gZnJvbSBcIi4vY2hhdC1jb21wb3NlclwiO1xuaW1wb3J0IHsgQ2hhdEhpc3RvcnkgfSBmcm9tIFwiLi9jaGF0LWhpc3RvcnlcIjtcbmltcG9ydCB7IENvbnRleHRNZXRlciB9IGZyb20gXCIuL2NvbnRleHQtbWV0ZXJcIjtcbmltcG9ydCB7IHR5cGUgQ29tcG9zZXJNb2RlIH0gZnJvbSBcIi4vY29tcG9zZXItc3RhdHVzXCI7XG5pbXBvcnQgeyBEZWxpdmVyZWRNZXNzYWdlVmlldywgTWVzc2FnZVZpZXcgfSBmcm9tIFwiLi9tZXNzYWdlXCI7XG5pbXBvcnQgeyBpc1Rha2VuSW4sIHVzZU1lc3NhZ2VRdWV1ZSB9IGZyb20gXCIuLi9zZXNzaW9uL21lc3NhZ2UtcXVldWVcIjtcbmltcG9ydCB7IFN1YmFnZW50UGFuZWwgfSBmcm9tIFwiLi9zdWJhZ2VudC1wYW5lbFwiO1xuaW1wb3J0IHsgUmVhZE9ubHlCYXIgfSBmcm9tIFwiLi9yZWFkLW9ubHktYmFyXCI7XG5pbXBvcnQgeyB0b1BlbmRpbmdBcHByb3ZhbCwgdHlwZSBBcHByb3ZhbEludGVycnVwdHMsIHR5cGUgQXBwcm92YWxUb29scyB9IGZyb20gXCIuL3BlbmRpbmctYXBwcm92YWxcIjtcbmltcG9ydCB7IFJ1bk5vdGljZVZpZXcgfSBmcm9tIFwiLi4vc2Vzc2lvbi9ydW4tc3RhdGVcIjtcbmltcG9ydCB7IHNlc3Npb25EcmFmdHNBdG9tIH0gZnJvbSBcIi4uL3Nlc3Npb24vc2Vzc2lvbi1kcmFmdHNcIjtcbmltcG9ydCB7IHVzZVNlc3Npb25MZWFzZSwgdHlwZSBQYWdlTGVhc2UgfSBmcm9tIFwiLi4vc2Vzc2lvbi9zZXNzaW9uLWxlYXNlXCI7XG5pbXBvcnQgeyB1c2VXb3JrVHJhY2UgfSBmcm9tIFwiLi4vc2Vzc2lvbi93b3JrLXRyYWNlXCI7XG5pbXBvcnQgeyB1c2VCYWNrZW5kUmVzdGFydFJlcXVpcmVkIH0gZnJvbSBcIi4uL3NoYXJlZC91c2UtYmFja2VuZC1yZXN0YXJ0XCI7XG5pbXBvcnQgeyB1c2VJbWFnZUdlbmVyYXRpb24gfSBmcm9tIFwiLi4vbWVkaWEvdXNlLWltYWdlLWdlbmVyYXRpb25cIjtcbmltcG9ydCB7IHVzZVJ1blN0YXRlIH0gZnJvbSBcIi4uL3Nlc3Npb24vdXNlLXJ1bi1zdGF0ZVwiO1xuaW1wb3J0IHsgdXNlUHJvamVjdFNjb3BlIH0gZnJvbSBcIi4uL2V2ZW50cy9jb250ZXh0XCI7XG5pbXBvcnQgeyBzZXNzaW9uUXVlcmllcyB9IGZyb20gXCIuLi9xdWVyaWVzL3Nlc3Npb25cIjtcbmltcG9ydCB7XG4gIHVzZUFyY2hpdmVUcmFjZVRhc2tNdXRhdGlvbixcbiAgdXNlQ29tcGFjdFNlc3Npb25NdXRhdGlvbixcbiAgdXNlRGVsZXRlVHJhY2VUYXNrTXV0YXRpb24sXG4gIHVzZVJlc3VtZVRyYWNlVGFza011dGF0aW9uLFxufSBmcm9tIFwiLi4vcXVlcmllcy9tdXRhdGlvbnMvc2Vzc2lvblwiO1xuaW1wb3J0IHsgV29ya2Zsb3dCb2FyZCB9IGZyb20gXCIuL2JvYXJkLXBhbmVsXCI7XG5pbXBvcnQge1xuICBXb3JrZmxvd0FydGlmYWN0UGFuZWwsXG4gIHBoYXNlTGFiZWxzLFxuICB3b3JrZmxvd01vZGVMYWJlbCxcbiAgZ29hbFN0YXR1c0xhYmVscyxcbiAgcGxhblN0YXR1c0xhYmVscyxcbn0gZnJvbSBcIi4vd29ya2Zsb3ctcGFuZWxcIjtcbmltcG9ydCB7IHBhcnNlU2xhc2gsIHByb21wdE9mLCB0eXBlIFNsYXNoQ29tbWFuZCwgdHlwZSBTbGFzaENvbnRleHQgfSBmcm9tIFwiLi9zbGFzaC1jb21tYW5kc1wiO1xuXG4vKiogU2xhc2ggY29tbWFuZHM6IHdoYXQgdGhleSBjYW4gb2ZmZXIsIGFuZCBob3cgdGhlIGFwcCBydW5zIHRoZSBvbmVzIG91dHNpZGUgdGhpcyBwYW5lbC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2xhc2hTdXBwb3J0IHtcbiAgcmVhZG9ubHkgY29udGV4dDogU2xhc2hDb250ZXh0O1xuICByZWFkb25seSBydW46IChcbiAgICBjb21tYW5kOiBFeHRyYWN0PFxuICAgICAgU2xhc2hDb21tYW5kLFxuICAgICAgeyBraW5kOiBcIm5ld1wiIHwgXCJhZ2VudFwiIHwgXCJtb2RlXCIgfCBcIm1vZGVsXCIgfCBcInNldHRpbmdzXCIgfCBcInJlcG9ydFwiIH1cbiAgICA+LFxuICApID0+IFByb21pc2U8dm9pZD47XG59XG5cbi8vIFN0YWJsZSByZWZlcmVuY2VzOiB1c2VDaGF0IHRyZWF0cyBhIG5ldyBhcnJheSBhcyBjaGFuZ2VkIG9wdGlvbnMgb24gZXZlcnkgcmVuZGVyLlxuY29uc3QgYXBwcm92YWxJbnRlcnJ1cHRzOiBBcHByb3ZhbEludGVycnVwdHMgPSBbcGVybWlzc2lvblJldmlld0ludGVycnVwdF07XG5cbmNvbnN0IGltYWdlRmlsZXMgPSAoZmlsZXM6IEZpbGVMaXN0IHwgbnVsbCkgPT5cbiAgQXJyYXkuZnJvbShmaWxlcyA/PyBbXSkuZmlsdGVyKChmaWxlKSA9PiBmaWxlLnR5cGUuc3RhcnRzV2l0aChcImltYWdlL1wiKSk7XG5cbi8qKiBUaGUgaW5wdXQgYm94IGVpdGhlciB3cml0ZXMgYSBuZXcgbWVzc2FnZSBvciBlZGl0cyBvbmUgdGhhdCBpcyB3YWl0aW5nIGluIHRoZSBxdWV1ZS4gKi9cbnR5cGUgQ29tcG9zZXIgPVxuICB8IHsgcmVhZG9ubHkga2luZDogXCJjb21wb3NlXCIgfVxuICB8IHsgcmVhZG9ubHkga2luZDogXCJlZGl0aW5nXCI7IHJlYWRvbmx5IGlkOiBzdHJpbmc7IHJlYWRvbmx5IGRyYWZ0OiBzdHJpbmcgfTtcblxuLyoqXG4gKiBXaGVyZSBhIG1lc3NhZ2UgdGhlIHJ1bm5pbmcgYW5zd2VyIHRvb2sgaW4gc2hvd3MsIG5leHQgdG8gYSBtZXNzYWdlIG9mIHRoZSBjb252ZXJzYXRpb24sIHVudGlsXG4gKiB0aGUgc2F2ZWQgY29udmVyc2F0aW9uIChyZWFkIGFnYWluIHdoZW4gdGhlIHJ1biBlbmRzKSBoYXMgaXQgaW4gcGxhY2UuXG4gKi9cbmludGVyZmFjZSBQbGFjZW1lbnQge1xuICByZWFkb25seSBzaWRlOiBcImJlZm9yZVwiIHwgXCJhZnRlclwiO1xuICByZWFkb25seSBtZXNzYWdlSWQ6IHN0cmluZztcbn1cblxuLyoqIFVuc2F2ZWQgZWRpdCB0ZXh0IGlzIHN0b3JlZCBhZnRlciB0eXBpbmcgcGF1c2VzIHRoaXMgbG9uZy4gKi9cbmNvbnN0IGVkaXREcmFmdFNhdmVNcyA9IDQwMDtcblxuLyoqIFRoZSBsaW5lIGFib3ZlIHRoZSBpbnB1dCBib3g6IHdoeSBzb21ldGhpbmcgZGlkIG5vdCBoYXBwZW4sIG9yIHdoYXQgYSBjb21tYW5kIGRpZC4gKi9cbmludGVyZmFjZSBOb3RpY2Uge1xuICByZWFkb25seSB0b25lOiBcInByb2JsZW1cIiB8IFwiZG9uZVwiO1xuICByZWFkb25seSB0ZXh0OiBzdHJpbmc7XG59XG5jb25zdCBwcm9ibGVtID0gKHRleHQ6IHN0cmluZyk6IE5vdGljZSA9PiAoeyB0b25lOiBcInByb2JsZW1cIiwgdGV4dCB9KTtcbmNvbnN0IGRvbmUgPSAodGV4dDogc3RyaW5nKTogTm90aWNlID0+ICh7IHRvbmU6IFwiZG9uZVwiLCB0ZXh0IH0pO1xuXG5mdW5jdGlvbiB3b3JrZmxvd1N0YXR1cyhzdGF0ZTogV29ya2Zsb3dTdGF0ZSB8IG51bGwpOiBOb3RpY2Uge1xuICBpZiAoIShzdGF0ZSAhPT0gbnVsbCkpIHJldHVybiBwcm9ibGVtKFwi7JuM7YGs7ZSM66GcIOyDge2DnOulvCDslYTsp4Eg67aI65+s7Jik7KeAIOuqu+2WiOyWtOyalC5cIik7XG4gIGNvbnN0IGdvYWwgPSBpc1RydXRoeShzdGF0ZS5nb2FsKVxuICAgID8gYEdvYWwgdiR7c3RhdGUuZ29hbC52ZXJzaW9ufSDCtyAke2dvYWxTdGF0dXNMYWJlbHNbc3RhdGUuZ29hbC5zdGF0dXNdfWBcbiAgICA6IFwiR29hbCDsl4bsnYxcIjtcbiAgY29uc3QgcGxhbiA9IGlzVHJ1dGh5KHN0YXRlLnBsYW4pXG4gICAgPyBgUGxhbiB2JHtzdGF0ZS5wbGFuLnZlcnNpb259IMK3ICR7cGxhblN0YXR1c0xhYmVsc1tzdGF0ZS5wbGFuLnN0YXR1c119JHtpc1RydXRoeShzdGF0ZS5nb2FsKSAmJiBzdGF0ZS5wbGFuLmdvYWxWZXJzaW9uICE9PSBzdGF0ZS5nb2FsLnZlcnNpb24gPyBcIiDCtyBHb2FsIOuzgOqyveycvOuhnCDsmKTrnpjrkKhcIiA6IFwiXCJ9YFxuICAgIDogXCJQbGFuIOyXhuydjFwiO1xuICBjb25zdCBtb2RlID0gd29ya2Zsb3dNb2RlTGFiZWwoc3RhdGUpO1xuICByZXR1cm4gZG9uZShgJHttb2RlfSR7bW9kZSA9PT0gXCLsmYTro4xcIiA/IFwiXCIgOiBcIiDrqqjrk5xcIn0gwrcgJHtnb2FsfSDCtyAke3BsYW59YCk7XG59XG5cbmNvbnN0IHRva2VuQ291bnQgPSBuZXcgSW50bC5OdW1iZXJGb3JtYXQoXCJrby1LUlwiLCB7XG4gIG5vdGF0aW9uOiBcImNvbXBhY3RcIixcbiAgbWF4aW11bUZyYWN0aW9uRGlnaXRzOiAxLFxufSk7XG5cbi8qKiBXaGF0IGAvY29tcGFjdGAgZGlkLCBpbiBvbmUgb3IgdHdvIHNlbnRlbmNlcy4gKi9cbmZ1bmN0aW9uIGNvbXBhY3RlZChyZXN1bHQ6IENvbXBhY3RSZXN1bHQpOiBOb3RpY2Uge1xuICBjb25zdCB7IGNsZWFyZWQsIHN1bW1hcml6ZWRUdXJucywgc3VtbWFyeUZhaWxlZCwgdG9rZW5zQmVmb3JlLCB0b2tlbnNBZnRlciB9ID0gcmVzdWx0O1xuICAvLyBPbmUgc2VudGVuY2UgcGVyIGNoYW5nZSwgc28gZWFjaCBub3VuIGtlZXBzIGl0cyBvd24gcGFydGljbGUuXG4gIGNvbnN0IGRvbmUgPSBbXG4gICAgLi4uKGNsZWFyZWQgPiAwID8gW2Dsp4Drgpwg64+E6rWsIOy2nOugpSAke2NsZWFyZWR96rCc66W8IOu5hOyboOyWtOyalC5gXSA6IFtdKSxcbiAgICAuLi4oc3VtbWFyaXplZFR1cm5zID4gMCA/IFtg7JWeIOuMgO2ZlCAke3N1bW1hcml6ZWRUdXJuc33thLTsnYAg7JqU7JW97Jy866GcIOuztOuCtOyalC5gXSA6IFtdKSxcbiAgXTtcbiAgY29uc3QgZmFpbGVkID0gc3VtbWFyeUZhaWxlZCA/IFtcIuyVniDrjIDtmZTripQg7JqU7JW97ZWY7KeAIOuqu+2WiOyWtOyalC5cIl0gOiBbXTtcbiAgaWYgKGRvbmUubGVuZ3RoID09PSAwKVxuICAgIHJldHVybiB7XG4gICAgICB0b25lOiBzdW1tYXJ5RmFpbGVkID8gXCJwcm9ibGVtXCIgOiBcImRvbmVcIixcbiAgICAgIHRleHQ6IFtcIuuNlCDspITsnbwg64K07Jqp7J20IOyXhuyWtOyalC4g7LWc6re8IOuMgO2ZlOuKlCDqt7jrjIDroZwg67O064K07JqULlwiLCAuLi5mYWlsZWRdLmpvaW4oXCIgXCIpLFxuICAgIH07XG4gIGNvbnN0IHNpemUgPSBg64uk7J2MIOyniOusuOu2gO2EsCDrjIDtmZTqsIAg7JW9ICR7dG9rZW5Db3VudC5mb3JtYXQodG9rZW5zQmVmb3JlKX0g7Yag7YGw7JeQ7IScICR7dG9rZW5Db3VudC5mb3JtYXQodG9rZW5zQWZ0ZXIpfSDthqDtgbDsnLzroZwg7KSE7Ja07JqULmA7XG4gIHJldHVybiB7IHRvbmU6IFwiZG9uZVwiLCB0ZXh0OiBbLi4uZG9uZSwgLi4uZmFpbGVkLCBzaXplXS5qb2luKFwiIFwiKSB9O1xufVxuXG4vKiogQSB1c2VyIHR1cm4gZnJvbSB0ZXh0IGFuZCB1cGxvYWRlZCBpbWFnZXMsIGFzIHRoZSBjaGF0IGVuZHBvaW50IGV4cGVjdHMgaXQuICovXG5jb25zdCBjb250ZW50T2YgPSAodGV4dDogc3RyaW5nLCBhdHRhY2htZW50SWRzOiByZWFkb25seSBzdHJpbmdbXSkgPT4gKHtcbiAgY29udGVudDogW1xuICAgIC4uLih0ZXh0Lmxlbmd0aCA+IDAgPyBbeyB0eXBlOiBcInRleHRcIiBhcyBjb25zdCwgY29udGVudDogdGV4dCB9XSA6IFtdKSxcbiAgICAuLi5hdHRhY2htZW50SWRzLm1hcCgoaWQpID0+ICh7XG4gICAgICB0eXBlOiBcImltYWdlXCIgYXMgY29uc3QsXG4gICAgICBzb3VyY2U6IHsgdHlwZTogXCJ1cmxcIiBhcyBjb25zdCwgdmFsdWU6IGF0dGFjaG1lbnRVcmwoaWQpIH0sXG4gICAgfSkpLFxuICBdLFxufSk7XG5cbi8qKiBUaGUgcXVldWVkIG1lc3NhZ2UgdGhhdCBnb2VzIG5leHQsIGlmIHRoZSBvbmUgYXQgdGhlIGZyb250IGlzIHNpbXBseSB3YWl0aW5nLiAqL1xuY29uc3QgaXNFZGl0YWJsZSA9IChtZXNzYWdlOiBRdWV1ZWRNZXNzYWdlKSA9PiB7XG4gIHN3aXRjaCAobWVzc2FnZS5zdGF0ZS5raW5kKSB7XG4gICAgY2FzZSBcIndhaXRpbmdcIjpcbiAgICBjYXNlIFwiZWRpdGluZ1wiOlxuICAgIGNhc2UgXCJoZWxkXCI6XG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICBjYXNlIFwiZGVsaXZlcmVkXCI6XG4gICAgY2FzZSBcImZhaWxlZFwiOlxuICAgICAgcmV0dXJuIGZhbHNlO1xuICB9XG59O1xuXG4vKipcbiAqIE9uZSBzZXNzaW9uOiBmb2xsb3dzIHdobyBtYXkgY2hhbmdlIGl0LCBhbmQgcmVtb3VudHMgdGhlIGNvbnZlcnNhdGlvbiBvZiBhIHJlYWQtb25seSBwYWdlIHdoZW5cbiAqIHRoZSBvd25pbmcgcGFnZSBzdGFydHMgb3IgZmluaXNoZXMgYSBydW4sIHNvIHRoZSByZWFkZXIgc2VlcyBpdCBsaXZlLlxuICovXG5leHBvcnQgZnVuY3Rpb24gU2Vzc2lvblZpZXcoe1xuICBzZXNzaW9uSWQsXG4gIGltYWdlc1N1cHBvcnRlZCxcbiAgc2xhc2gsXG4gIHNlbmRpbmdFbmFibGVkLFxufToge1xuICBzZXNzaW9uSWQ6IHN0cmluZztcbiAgaW1hZ2VzU3VwcG9ydGVkOiBib29sZWFuO1xuICBzbGFzaDogU2xhc2hTdXBwb3J0O1xuICBzZW5kaW5nRW5hYmxlZDogYm9vbGVhbjtcbn0pIHtcbiAgY29uc3QgeyBob2xkZXIsIGxlYXNlLCByZXZpc2lvbiwgcmVmdXNlZCwgY29udGludWVIZXJlIH0gPSB1c2VTZXNzaW9uTGVhc2Uoc2Vzc2lvbklkKTtcbiAgY29uc3QgW3N5bmNSZXZpc2lvbiwgc2V0U3luY1JldmlzaW9uXSA9IHVzZVN0YXRlKDApO1xuICBjb25zdCByZWFkaW5nID0gbGVhc2Uuc3RhdGUgPT09IFwib3RoZXJcIiB8fCBsZWFzZS5zdGF0ZSA9PT0gXCJmcmVlXCI7XG4gIHJldHVybiAoXG4gICAgPENoYXRQYW5lbFxuICAgICAga2V5PXtgJHtyZWFkaW5nID8gYHJlYWQ6JHtyZXZpc2lvbn1gIDogXCJ3cml0ZVwifTpzeW5jOiR7c3luY1JldmlzaW9ufWB9XG4gICAgICBzZXNzaW9uSWQ9e3Nlc3Npb25JZH1cbiAgICAgIGhvbGRlcj17aG9sZGVyfVxuICAgICAgbGVhc2U9e2xlYXNlfVxuICAgICAgcmVmdXNlZD17cmVmdXNlZH1cbiAgICAgIG9uQ29udGludWU9eygpID0+IHZvaWQgY29udGludWVIZXJlKCl9XG4gICAgICBvblJlc3luYz17KCkgPT4gc2V0U3luY1JldmlzaW9uKChjdXJyZW50KSA9PiBjdXJyZW50ICsgMSl9XG4gICAgICBpbWFnZXNTdXBwb3J0ZWQ9e2ltYWdlc1N1cHBvcnRlZH1cbiAgICAgIHNsYXNoPXtzbGFzaH1cbiAgICAgIHNlbmRpbmdFbmFibGVkPXtzZW5kaW5nRW5hYmxlZH1cbiAgICAvPlxuICApO1xufVxuXG4vKipcbiAqIE9uZSBzZXNzaW9uJ3MgbGl2ZSBjb252ZXJzYXRpb24uIFRoZSBzZXJ2ZXIgb3ducyB0aGUgdHJhbnNjcmlwdDogb24gbW91bnQgdGhlIGNoYXQgaHlkcmF0ZXMgaXQgYnlcbiAqIHNlc3Npb24gaWQsIHRvZ2V0aGVyIHdpdGggYW55IGFwcHJvdmFsIHN0aWxsIHdhaXRpbmcsIHNvIGEgcmVsb2FkIHNob3dzIHRoZSBzYW1lIGNhcmQgYWdhaW4uXG4gKi9cbmZ1bmN0aW9uIENoYXRQYW5lbCh7XG4gIHNlc3Npb25JZCxcbiAgaG9sZGVyLFxuICBsZWFzZSxcbiAgcmVmdXNlZCxcbiAgb25Db250aW51ZSxcbiAgb25SZXN5bmMsXG4gIGltYWdlc1N1cHBvcnRlZCxcbiAgc2xhc2gsXG4gIHNlbmRpbmdFbmFibGVkLFxufToge1xuICBzZXNzaW9uSWQ6IHN0cmluZztcbiAgaG9sZGVyOiBzdHJpbmc7XG4gIGxlYXNlOiBQYWdlTGVhc2U7XG4gIHJlZnVzZWQ6IGJvb2xlYW47XG4gIG9uQ29udGludWU6ICgpID0+IHZvaWQ7XG4gIG9uUmVzeW5jOiAoKSA9PiB2b2lkO1xuICBpbWFnZXNTdXBwb3J0ZWQ6IGJvb2xlYW47XG4gIHNsYXNoOiBTbGFzaFN1cHBvcnQ7XG4gIHNlbmRpbmdFbmFibGVkOiBib29sZWFuO1xufSkge1xuICBjb25zdCBxdWVyeUNsaWVudCA9IHVzZVF1ZXJ5Q2xpZW50KCk7XG4gIGNvbnN0IHByb2plY3RJZCA9IHVzZVByb2plY3RTY29wZShcImNoYXRcIik7XG4gIC8vIFRoZSBpbmJveCBsZWFkcyBoZXJlIHdpdGggdGhlIGNhcmQgdG8gb3BlbiB0aGUgYm9hcmQgb24uIENsb3Npbmcgb25seSB0aGUgY2FyZCBwZWVrXG4gIC8vIGtlZXBzIHRoZSBib2FyZCwgc28gdGhlIHN1bW1hcnkgaG9sZGluZyBpdCBzdGF5cyBtb3VudGVkLlxuICBjb25zdCBbYm9hcmRMb2NhdGlvbl0gPSB1c2VRdWVyeVN0YXRlcyh7IGJvYXJkOiBwYXJzZUFzQm9vbGVhbiwgY2FyZDogcGFyc2VBc1N0cmluZyB9KTtcbiAgY29uc3QgYm9hcmRPcGVuID0gYm9hcmRMb2NhdGlvbi5ib2FyZCA9PT0gdHJ1ZSB8fCBib2FyZExvY2F0aW9uLmNhcmQgIT09IG51bGw7XG4gIGNvbnN0IHJlc3VtZVRyYWNlTXV0YXRpb24gPSB1c2VSZXN1bWVUcmFjZVRhc2tNdXRhdGlvbihwcm9qZWN0SWQsIHNlc3Npb25JZCwgaG9sZGVyKTtcbiAgY29uc3QgYXJjaGl2ZVRyYWNlTXV0YXRpb24gPSB1c2VBcmNoaXZlVHJhY2VUYXNrTXV0YXRpb24ocHJvamVjdElkLCBzZXNzaW9uSWQsIGhvbGRlcik7XG4gIGNvbnN0IGRlbGV0ZVRyYWNlTXV0YXRpb24gPSB1c2VEZWxldGVUcmFjZVRhc2tNdXRhdGlvbihwcm9qZWN0SWQsIHNlc3Npb25JZCwgaG9sZGVyKTtcbiAgY29uc3QgY29tcGFjdE11dGF0aW9uID0gdXNlQ29tcGFjdFNlc3Npb25NdXRhdGlvbihwcm9qZWN0SWQsIHNlc3Npb25JZCwgaG9sZGVyKTtcbiAgY29uc3QgcmVhZE9ubHkgPSBsZWFzZS5zdGF0ZSAhPT0gXCJtaW5lXCI7XG4gIGNvbnN0IGJhY2tlbmRSZXN0YXJ0UmVxdWlyZWQgPSB1c2VCYWNrZW5kUmVzdGFydFJlcXVpcmVkKCk7XG4gIGNvbnN0IG11dGF0aW9uQmxvY2tlZCA9IHJlYWRPbmx5IHx8IGJhY2tlbmRSZXN0YXJ0UmVxdWlyZWQgfHwgIXNlbmRpbmdFbmFibGVkO1xuICBjb25zdCB3b3JrVHJhY2UgPSB1c2VXb3JrVHJhY2Uoc2Vzc2lvbklkKTtcbiAgY29uc3QgW2NvbXBvc2VyLCBzZXRDb21wb3Nlcl0gPSB1c2VTdGF0ZTxDb21wb3Nlcj4oeyBraW5kOiBcImNvbXBvc2VcIiB9KTtcbiAgY29uc3QgW3Nlc3Npb25EcmFmdHMsIHNldFNlc3Npb25EcmFmdHNdID0gdXNlQXRvbShzZXNzaW9uRHJhZnRzQXRvbSk7XG4gIGNvbnN0IGNvbXBvc2VEcmFmdCA9IHNlc3Npb25EcmFmdHNbc2Vzc2lvbklkXSA/PyBcIlwiO1xuICBjb25zdCBkcmFmdCA9IGNvbXBvc2VyLmtpbmQgPT09IFwiZWRpdGluZ1wiID8gY29tcG9zZXIuZHJhZnQgOiBjb21wb3NlRHJhZnQ7XG4gIGNvbnN0IHNldERyYWZ0ID0gKG5leHQ6IHN0cmluZykgPT4ge1xuICAgIGlmIChjb21wb3Nlci5raW5kID09PSBcImVkaXRpbmdcIikge1xuICAgICAgc2V0Q29tcG9zZXIoKGN1cnJlbnQpID0+XG4gICAgICAgIGN1cnJlbnQua2luZCA9PT0gXCJlZGl0aW5nXCIgPyB7IC4uLmN1cnJlbnQsIGRyYWZ0OiBuZXh0IH0gOiBjdXJyZW50LFxuICAgICAgKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc2V0U2Vzc2lvbkRyYWZ0cygoY3VycmVudCkgPT4ge1xuICAgICAgaWYgKG5leHQubGVuZ3RoID4gMCkgcmV0dXJuIHsgLi4uY3VycmVudCwgW3Nlc3Npb25JZF06IG5leHQgfTtcbiAgICAgIGNvbnN0IHJlbWFpbmluZyA9IHsgLi4uY3VycmVudCB9O1xuICAgICAgZGVsZXRlIHJlbWFpbmluZ1tzZXNzaW9uSWRdO1xuICAgICAgcmV0dXJuIHJlbWFpbmluZztcbiAgICB9KTtcbiAgfTtcbiAgY29uc3QgW2RyYWdnaW5nLCBzZXREcmFnZ2luZ10gPSB1c2VTdGF0ZShmYWxzZSk7XG4gIGNvbnN0IFtub3RpY2UsIHNldE5vdGljZV0gPSB1c2VTdGF0ZTxOb3RpY2UgfCBudWxsPihudWxsKTtcbiAgY29uc3QgbWVkaWEgPSB1c2VJbWFnZUdlbmVyYXRpb24oKG1lc3NhZ2UpID0+IHNldE5vdGljZShwcm9ibGVtKG1lc3NhZ2UpKSk7XG4gIC8vIFdoYXQgdGhlIHJ1biBpbiBwcm9ncmVzcyByZXBvcnRzOyB0aGUgc2VydmVyJ3MgcmVjb3JkIGNvdmVycyB0aGUgdGltZSBiZWZvcmUgYW5kIGFmdGVyIGl0LlxuICBjb25zdCBbbGl2ZUNvbnRleHQsIHNldExpdmVDb250ZXh0XSA9IHVzZVN0YXRlPENvbnRleHRWaWV3IHwgbnVsbD4obnVsbCk7XG4gIGNvbnN0IFtwbGFjZW1lbnRzLCBzZXRQbGFjZW1lbnRzXSA9IHVzZVN0YXRlPFJlYWRvbmx5PFJlY29yZDxzdHJpbmcsIFBsYWNlbWVudD4+Pih7fSk7XG4gIC8vIFNldCB3aGlsZSB0aGUgY29udmVyc2F0aW9uIGlzIHJlYWQgYWdhaW4gYWZ0ZXIgYSBydW4sIHNvIHRha2VuLWluIG1lc3NhZ2VzIGRvIG5vdCBibGluayBvdXQuXG4gIGNvbnN0IFtjYXRjaGluZ1VwLCBzZXRDYXRjaGluZ1VwXSA9IHVzZVN0YXRlKGZhbHNlKTtcbiAgY29uc3QgcGxhY2UgPSAoaWRzOiByZWFkb25seSBzdHJpbmdbXSwgcGxhY2VtZW50OiBQbGFjZW1lbnQpID0+XG4gICAgc2V0UGxhY2VtZW50cygoY3VycmVudCkgPT4gKHtcbiAgICAgIC4uLmN1cnJlbnQsXG4gICAgICAuLi5PYmplY3QuZnJvbUVudHJpZXMoaWRzLm1hcCgoaWQpID0+IFtpZCwgcGxhY2VtZW50XSkpLFxuICAgIH0pKTtcbiAgY29uc3QgZHJhZnRJbWFnZXMgPSB1c2VEcmFmdEltYWdlcygpO1xuICBjb25zdCBjb21wb3NlcklucHV0ID0gdXNlUmVmPENoYXRDb21wb3NlckhhbmRsZT4obnVsbCk7XG4gIGNvbnN0IHtcbiAgICBtZXNzYWdlcyxcbiAgICBzZXRNZXNzYWdlcyxcbiAgICBoYXNPbGRlck1lc3NhZ2VzLFxuICAgIGxvYWRPbGRlck1lc3NhZ2VzLFxuICAgIHNlbmRNZXNzYWdlLFxuICAgIHN0b3AsXG4gICAgaXNMb2FkaW5nLFxuICAgIHNlc3Npb25HZW5lcmF0aW5nLFxuICAgIGVycm9yLFxuICAgIHN0YXR1cyxcbiAgICBpbnRlcnJ1cHRzLFxuICAgIGludGVycnVwdEVycm9ycyxcbiAgICByZXN1bWluZyxcbiAgICByZXNvbHZlSW50ZXJydXB0cyxcbiAgICByZXRyeUludGVycnVwdHMsXG4gIH0gPSB1c2VDaGF0PEFwcHJvdmFsVG9vbHMsIHVuZGVmaW5lZCwgdW5rbm93biwgQXBwcm92YWxJbnRlcnJ1cHRzPih7XG4gICAgY29ubmVjdGlvbjogZmV0Y2hTZXJ2ZXJTZW50RXZlbnRzKGAvYXBpL2NoYXQ/c2Vzc2lvbj0ke2VuY29kZVVSSUNvbXBvbmVudChzZXNzaW9uSWQpfWAsIHtcbiAgICAgIC8vIFRoZSBzZXJ2ZXIgcmVmdXNlcyBzZW5kcyBhbmQgYXBwcm92YWwgYW5zd2VycyBmcm9tIGEgcGFnZSB0aGF0IGRvZXMgbm90IGhvbGQgdGhlIHNlc3Npb24uXG4gICAgICBoZWFkZXJzOiB7IFtzZXNzaW9uSG9sZGVySGVhZGVyXTogaG9sZGVyIH0sXG4gICAgICBmZXRjaENsaWVudDogY2hhdEZldGNoLFxuICAgIH0pLFxuICAgIHRocmVhZElkOiBzZXNzaW9uSWQsXG4gICAgcGVyc2lzdGVuY2U6IHRydWUsXG4gICAgLy8gRW5hYmxlcyBUYW5TdGFjaydzIHNlcnZlci1hdXRob3JpdGF0aXZlIGRlbHRhIHByb3RvY29sOiBoeWRyYXRlZCBhbmQgY29tcGxldGVkIG1lc3NhZ2UgaWRzIGFyZVxuICAgIC8vIHJlbWVtYmVyZWQsIHNvIHRoZSBuZXh0IHR1cm4gc2VuZHMgb25seSBtZXNzYWdlcyB0aGUgc2VydmVyIGhhcyBub3QgcGVyc2lzdGVkIGFscmVhZHkuXG4gICAgLy8gS2VlcCBmaXJzdCBkZWxpdmVyeSBib3VuZGVkOyBlYXJsaWVyIHR1cm5zIHJlbWFpbiBhdmFpbGFibGUgdmlhIGxvYWRPbGRlck1lc3NhZ2VzLlxuICAgIGhpc3Rvcnk6IHsgcGFnZVNpemU6IDIwIH0sXG4gICAgLy8gVGhlIHNhbWUgZGVmaW5pdGlvbnMgdGhlIHNlcnZlciB1c2VzLCBzbyBhcHByb3ZhbCByZXF1ZXN0cyBjYW4gYmUgbWF0Y2hlZCBhbmQgYW5zd2VyZWQ6XG4gICAgLy8gdG9vbCBhcHByb3ZhbHMgaW4gYGFza2AgbW9kZSwgcGVybWlzc2lvbiByZXZpZXdzIGluIGBhdXRvYCBtb2RlLlxuICAgIHRvb2xzOiBhcHByb3ZhbFRvb2xEZWZpbml0aW9ucyxcbiAgICBpbnRlcnJ1cHRzOiBhcHByb3ZhbEludGVycnVwdHMsXG4gICAgb25DdXN0b21FdmVudDogKGV2ZW50VHlwZSwgZGF0YSkgPT4ge1xuICAgICAgc3dpdGNoIChldmVudFR5cGUpIHtcbiAgICAgICAgY2FzZSBjb250ZXh0VXNhZ2VFdmVudDoge1xuICAgICAgICAgIGNvbnN0IHZpZXcgPSBPcHRpb24uZ2V0T3JOdWxsKGV2ZW50RGVjb2RlcnMuY29udGV4dChkYXRhKSk7XG4gICAgICAgICAgaWYgKGlzVHJ1dGh5KHZpZXcpKSBzZXRMaXZlQ29udGV4dCh2aWV3KTtcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIH1cbiAgICAgICAgY2FzZSBxdWV1ZURlbGl2ZXJlZEV2ZW50OiB7XG4gICAgICAgICAgLy8gVGFrZW4gaW4gYXQgYSB0b29sIGNhbGw6IGFmdGVyIHRoZSBtZXNzYWdlIHRoYXQgbWFkZSBpdCwgYmVmb3JlIHRoZSBhbnN3ZXIgdGhhdCBmb2xsb3dzLlxuICAgICAgICAgIGNvbnN0IGxhc3QgPSBtZXNzYWdlcy5hdCgtMSk7XG4gICAgICAgICAgY29uc3QgZGVsaXZlcmVkID0gT3B0aW9uLmdldE9yTnVsbChldmVudERlY29kZXJzLmRlbGl2ZXJlZChkYXRhKSk7XG4gICAgICAgICAgaWYgKGlzVHJ1dGh5KGxhc3QpICYmIGRlbGl2ZXJlZCAhPT0gbnVsbClcbiAgICAgICAgICAgIHBsYWNlKGRlbGl2ZXJlZC5pZHMsIHsgc2lkZTogXCJhZnRlclwiLCBtZXNzYWdlSWQ6IGxhc3QuaWQgfSk7XG4gICAgICAgICAgdm9pZCBxdWV1ZS5yZWZyZXNoKCk7XG4gICAgICAgICAgcmV0dXJuO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfSxcbiAgfSk7XG4gIGNvbnN0IGFwcHJvdmFscyA9IGludGVycnVwdHMuZmxhdE1hcCgoaW50ZXJydXB0KSA9PiB0b1BlbmRpbmdBcHByb3ZhbChpbnRlcnJ1cHQpID8/IFtdKTtcbiAgY29uc3QgYXBwcm92YWxCYXRjaEtleSA9IGFwcHJvdmFscy5tYXAoKGFwcHJvdmFsKSA9PiBhcHByb3ZhbC5pZCkuam9pbihcIlxcdTAwMDBcIik7XG4gIGNvbnN0IHdhaXRpbmdGb3JBcHByb3ZhbCA9IGludGVycnVwdHMubGVuZ3RoID4gMDtcbiAgY29uc3QgYXdhaXRpbmdBcHByb3ZhbCA9IGFwcHJvdmFscy5tYXAoKGFwcHJvdmFsKSA9PiBhcHByb3ZhbC50b29sQ2FsbElkKTtcbiAgY29uc3QgaW5jb21wbGV0ZUFwcHJvdmFsQmF0Y2ggPSBhcHByb3ZhbHMubGVuZ3RoICE9PSBpbnRlcnJ1cHRzLmxlbmd0aDtcbiAgY29uc3Qgc3RhbGVBcHByb3ZhbEJhdGNoID0gaW50ZXJydXB0RXJyb3JzLnNvbWUoKGludGVycnVwdEVycm9yKSA9PlxuICAgIFtcImluY29tcGxldGUtYmF0Y2hcIiwgXCJ1bmtub3duLWludGVycnVwdFwiLCBcInN0YWxlXCIsIFwiY29uZmxpY3RcIiwgXCJleHBpcmVkXCJdLmluY2x1ZGVzKFxuICAgICAgaW50ZXJydXB0RXJyb3IuY29kZSxcbiAgICApLFxuICApO1xuICBjb25zdCByZXRyeWFibGVBcHByb3ZhbEJhdGNoID0gaW50ZXJydXB0RXJyb3JzLnNvbWUoKGludGVycnVwdEVycm9yKSA9PiBpbnRlcnJ1cHRFcnJvci5yZXRyeWFibGUpO1xuICBjb25zdCBhcHByb3ZhbEVycm9yTWVzc2FnZSA9IGludGVycnVwdEVycm9ycy5hdCgtMSk/Lm1lc3NhZ2U7XG4gIGNvbnN0IGNvbnRpbnVhdGlvbiA9IGludGVycnVwdENvbnRpbnVhdGlvblN0YXRlKGVycm9yPy5tZXNzYWdlLCBpbnRlcnJ1cHRzLmxlbmd0aCk7XG4gIGNvbnN0IGNvbnRpbnVhdGlvblN0YXJ0RmFpbGVkID0gY29udGludWF0aW9uID09PSBcImxvc3RcIjtcbiAgY29uc3QgY29udGludWF0aW9uUmVhY2hlZE5leHRBcHByb3ZhbCA9IGNvbnRpbnVhdGlvbiA9PT0gXCJjb250aW51ZWRcIjtcbiAgLy8gQSBydW4gcmVqb2luZWQgYWZ0ZXIgYSByZWxvYWQgc3RyZWFtcyB3aXRob3V0IGEgbG9jYWwgcmVxdWVzdCwgc28gYm90aCBjb3VudCBhcyBidXN5LlxuICBjb25zdCBnZW5lcmF0aW5nID0gaXNMb2FkaW5nIHx8IHNlc3Npb25HZW5lcmF0aW5nO1xuICAvLyBXaGF0IHRoZSBjb252ZXJzYXRpb24gZW5kcyB3aXRoOiB0ZXh0IG1lYW5zIGFuIGFuc3dlciwgYSB0b29sIGNhbGwgbWVhbnMgd29yayBpbiBiZXR3ZWVuLlxuICBjb25zdCBsYXN0UGFydCA9IG1lc3NhZ2VzXG4gICAgLmF0KC0xKVxuICAgID8ucGFydHMuZmlsdGVyKChwYXJ0KSA9PiBwYXJ0LnR5cGUgPT09IFwidGV4dFwiIHx8IHBhcnQudHlwZSA9PT0gXCJ0b29sLWNhbGxcIilcbiAgICAuYXQoLTEpO1xuICBjb25zdCBlbmRzV2l0aFRleHQgPVxuICAgIG1lc3NhZ2VzLmF0KC0xKT8ucm9sZSA9PT0gXCJhc3Npc3RhbnRcIiAmJlxuICAgIGxhc3RQYXJ0Py50eXBlID09PSBcInRleHRcIiAmJlxuICAgIGxhc3RQYXJ0LmNvbnRlbnQudHJpbSgpLmxlbmd0aCA+IDA7XG4gIGNvbnN0IHJ1biA9IHVzZVJ1blN0YXRlKHNlc3Npb25JZCwgaG9sZGVyLCBnZW5lcmF0aW5nLCB7XG4gICAgd2FpdGluZ0ZvckFwcHJvdmFsLFxuICAgIGFuc3dlcmVkOiBlbmRzV2l0aFRleHQsXG4gIH0pO1xuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IGNoYW5nZVdvcmtmbG93UGhhc2UgPSAocGhhc2U6IFdvcmtmbG93UGhhc2UpID0+XG4gICAgcnVuVWlFZmZlY3QoXG4gICAgICBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgIGNvbnN0IHN0YXRlID0geWllbGQqIHVpUHJvbWlzZSgoKSA9PiBydW4uc2V0V29ya2Zsb3dQaGFzZShwaGFzZSkpO1xuICAgICAgICBzZXROb3RpY2UoZG9uZShgJHtwaGFzZUxhYmVsc1tzdGF0ZS5waGFzZV19IOuqqOuTnOuhnCDrsJTqv6jslrTsmpQuYCkpO1xuICAgICAgICByZXR1cm4gc3RhdGU7XG4gICAgICB9KS5waXBlKFxuICAgICAgICBFZmZlY3QuY2F0Y2hUYWcoXCJVbmtub3duRXJyb3JcIiwgKHJlamVjdGVkKSA9PlxuICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGZhaWx1cmUgPSByZWplY3RlZC5jYXVzZTtcbiAgICAgICAgICAgIGNvbnN0IG1lc3NhZ2UgPVxuICAgICAgICAgICAgICBpc0FwaUVycm9yKGZhaWx1cmUpICYmXG4gICAgICAgICAgICAgIChmYWlsdXJlLmNvZGUgPT09IFwicGxhbl9ub3RfcmVhZHlcIiB8fCBmYWlsdXJlLmNvZGUgPT09IFwicGxhbl9vdXRkYXRlZFwiKVxuICAgICAgICAgICAgICAgID8gXCLsi6TtlontlZjroKTrqbQg66i87KCAIOykgOu5hOuQnCBQbGFu7J20IO2VhOyalO2VtOyalC5cIlxuICAgICAgICAgICAgICAgIDogaXNBcGlFcnJvcihmYWlsdXJlKSAmJiBmYWlsdXJlLmNvZGUgPT09IFwicnVuX2luX3Byb2dyZXNzXCJcbiAgICAgICAgICAgICAgICAgID8gXCLri7Xrs4DsnbQg64Gd64KcIOuSpCDrqqjrk5zrpbwg67CU6r+AIOyImCDsnojslrTsmpQuXCJcbiAgICAgICAgICAgICAgICAgIDogXCLsm4ztgaztlIzroZwg66qo65Oc66W8IOuwlOq+uOyngCDrqrvtlojslrTsmpQuXCI7XG4gICAgICAgICAgICBzZXROb3RpY2UocHJvYmxlbShtZXNzYWdlKSk7XG4gICAgICAgICAgICByZXR1cm4gbnVsbDtcbiAgICAgICAgICB9KSxcbiAgICAgICAgKSxcbiAgICAgICksXG4gICAgKTtcblxuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IHJldmlzZVBsYW4gPSAoKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICBpZiAoXG4gICAgICAgICAgcnVuLndvcmtmbG93Py5waGFzZSAhPT0gXCJwbGFuXCIgJiZcbiAgICAgICAgICAhaXNUcnV0aHkoeWllbGQqIHVpUHJvbWlzZSgoKSA9PiBjaGFuZ2VXb3JrZmxvd1BoYXNlKFwicGxhblwiKSkpXG4gICAgICAgIClcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIGNvbXBvc2VySW5wdXQuY3VycmVudD8uZm9jdXMoKTtcbiAgICAgICAgc2V0Tm90aWNlKGRvbmUoXCLrsJTqvrjqs6Ag7Iu27J2AIOuCtOyaqeydhCDsnoXroKXtlbQg7KO87IS47JqULlwiKSk7XG4gICAgICB9KSxcbiAgICApO1xuXG4gIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgY29uc3QgZXhlY3V0ZVBsYW4gPSAoKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICBjb25zdCByZXRyeWluZ0ZhaWxlZFZlcmlmaWNhdGlvbiA9XG4gICAgICAgICAgcnVuLndvcmtmbG93Py5wbGFuPy5zdGF0dXMgPT09IFwiZXhlY3V0aW5nXCIgJiZcbiAgICAgICAgICBydW4ud29ya2Zsb3cucGxhbi52ZXJpZmljYXRpb24uc3RhdHVzID09PSBcImZhaWxlZFwiO1xuICAgICAgICAvLyBFdmVuIGEgY29udGludWF0aW9uIHJlY2hlY2tzIHRoZSBjdXJyZW50IHNlcnZlciBwb2xpY3kgYmVmb3JlIGRpc3BhdGNoaW5nIGFub3RoZXIgdHVybi5cbiAgICAgICAgaWYgKCFpc1RydXRoeSh5aWVsZCogdWlQcm9taXNlKCgpID0+IGNoYW5nZVdvcmtmbG93UGhhc2UoXCJleGVjdXRlXCIpKSkpIHJldHVybjtcbiAgICAgICAgc2V0Tm90aWNlKG51bGwpO1xuICAgICAgICB2b2lkIHNlbmRNZXNzYWdlKFxuICAgICAgICAgIGNvbnRlbnRPZihcbiAgICAgICAgICAgIHJldHJ5aW5nRmFpbGVkVmVyaWZpY2F0aW9uXG4gICAgICAgICAgICAgID8gXCLsoIDsnqXrkJwg6rKA7KadIOyLpO2MqCBldmlkZW5jZeulvCDrsJTtg5XsnLzroZwg6rWs7ZiEIOqysO2VqOydhCDsiJjsoJXtlZjqs6Ag64uk7IucIOqygOymne2VtCDspJguXCJcbiAgICAgICAgICAgICAgOiBcIuyKueyduO2VnCBQbGFu7J2EIOyyqyDrsojsp7gg66+47JmE66OMIOuLqOqzhOu2gO2EsCDsi6TtlontlZjqs6Ag6rKw6rO866W8IOqygOymne2VmOupsCwg6rKA7Kad65CcIOqysOqzvOulvCDtmZXsnbgg7ZWY6rOgIOuLqOqzhOqwgCDsmYTro4zrkKDrlYzquYzsp4Ag67CY67O17ZWY7JesIO2UjOuenOydhCDsmYTqsrDshLHsnojqsowg66eI66y066as7ZW07KSYXCIsXG4gICAgICAgICAgICBbXSxcbiAgICAgICAgICApLFxuICAgICAgICApO1xuICAgICAgfSksXG4gICAgKTtcblxuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IGNvbnRyb2xHb2FsID0gKGFjdGlvbjogXCJwYXVzZVwiIHwgXCJyZXN1bWVcIiB8IFwic3RvcFwiKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICB5aWVsZCogdWlQcm9taXNlKCgpID0+IHJ1bi5jb250cm9sV29ya2Zsb3coYWN0aW9uKSk7XG4gICAgICAgIGlmIChhY3Rpb24gPT09IFwicGF1c2VcIiB8fCBhY3Rpb24gPT09IFwic3RvcFwiKSB7XG4gICAgICAgICAgaWYgKGdlbmVyYXRpbmcpIHN0b3AoKTtcbiAgICAgICAgICBzZXROb3RpY2UoZG9uZShhY3Rpb24gPT09IFwicGF1c2VcIiA/IFwiR29hbOydhCDsnbzsi5wg7KSR7KeA7ZaI7Ja07JqULlwiIDogXCJHb2Fs7J2EIOykkeuLqO2WiOyWtOyalC5cIikpO1xuICAgICAgICAgIHJldHVybjtcbiAgICAgICAgfVxuICAgICAgICBzZXROb3RpY2UobnVsbCk7XG4gICAgICAgIHZvaWQgc2VuZE1lc3NhZ2UoY29udGVudE9mKFwi7J287IucIOykkeyngO2VnCBHb2Fs7J2EIO2YhOyerCDsg4Htg5zsl5DshJwg7J207Ja07IScIOynhO2Wie2VtCDspJguXCIsIFtdKSk7XG4gICAgICB9KS5waXBlKFxuICAgICAgICBFZmZlY3QuY2F0Y2hUYWcoXCJVbmtub3duRXJyb3JcIiwgKCkgPT5cbiAgICAgICAgICBFZmZlY3Quc3luYygoKSA9PiB7XG4gICAgICAgICAgICBzZXROb3RpY2UocHJvYmxlbShcIkdvYWwg7IOB7YOc66W8IOuwlOq+uOyngCDrqrvtlojslrTsmpQuXCIpKTtcbiAgICAgICAgICB9KSxcbiAgICAgICAgKSxcbiAgICAgICksXG4gICAgKTtcbiAgLy8gVGhlIHNlcnZlcidzIHZpZXcgaXMgcmVhZCBhZ2FpbiBvbmNlIHRoZSBydW4gc3RvcHMsIGFuZCBmcm9tIHRoZW4gb24gaXQgaXMgdGhlIGxhdGVzdC5cbiAgdXNlRWZmZWN0KCgpID0+IHNldExpdmVDb250ZXh0KG51bGwpLCBbcnVuLmNvbnRleHRdKTtcbiAgY29uc3QgY29udGV4dCA9IGxpdmVDb250ZXh0ID8/IHJ1bi5jb250ZXh0O1xuICBjb25zdCBxdWV1ZSA9IHVzZU1lc3NhZ2VRdWV1ZShzZXNzaW9uSWQsIGhvbGRlciwgZ2VuZXJhdGluZyk7XG4gIGNvbnN0IFtzdWJtaXR0aW5nLCB0cmFja1N1Ym1pc3Npb25dID0gdXNlTG9hZGluZygpO1xuXG4gIC8vIE1lc3NhZ2VzIHRoZSBydW4gdG9vayBpbiwgc2hvd24gaW4gdGhlIGNvbnZlcnNhdGlvbiB1bnRpbCBpdCBpcyByZWFkIGFnYWluIHdpdGggdGhlbS5cbiAgY29uc3QgaW5GbGlnaHQgPVxuICAgIGdlbmVyYXRpbmcgfHwgd2FpdGluZ0ZvckFwcHJvdmFsIHx8IGNhdGNoaW5nVXBcbiAgICAgID8gbWlzc2luZ0RlbGl2ZXJlZE1lc3NhZ2VzKHF1ZXVlLml0ZW1zLmZpbHRlcihpc1Rha2VuSW4pLCBtZXNzYWdlcylcbiAgICAgIDogW107XG4gIGNvbnN0IHRha2VuSW4gPSAoc2lkZTogUGxhY2VtZW50W1wic2lkZVwiXSwgbWVzc2FnZUlkOiBzdHJpbmcpID0+XG4gICAgaW5GbGlnaHQuZmlsdGVyKCh0YWtlbikgPT4ge1xuICAgICAgY29uc3QgcGxhY2VtZW50ID0gcGxhY2VtZW50c1t0YWtlbi5pZF07XG4gICAgICByZXR1cm4gcGxhY2VtZW50Py5zaWRlID09PSBzaWRlICYmIHBsYWNlbWVudC5tZXNzYWdlSWQgPT09IG1lc3NhZ2VJZDtcbiAgICB9KTtcbiAgY29uc3QgdW5wbGFjZWQgPSBpbkZsaWdodC5maWx0ZXIoKHRha2VuKSA9PiB7XG4gICAgY29uc3QgcGxhY2VtZW50ID0gcGxhY2VtZW50c1t0YWtlbi5pZF07XG4gICAgcmV0dXJuICFpc1RydXRoeShwbGFjZW1lbnQpIHx8ICFtZXNzYWdlcy5zb21lKChtZXNzYWdlKSA9PiBtZXNzYWdlLmlkID09PSBwbGFjZW1lbnQubWVzc2FnZUlkKTtcbiAgfSk7XG5cbiAgLy8gUHJvbWlzZS9hc3luYy1pdGVyYXRvciBib3VuZGFyeSBmb3IgdGhlIG5hdGl2ZSBTREsgY2FsbGVyOyBkb21haW4gRWZmZWN0cyBydW4gaW4gdGhlIGNhbGxlciBydW50aW1lLlxuICBjb25zdCBjYW5jZWwgPSAoKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICAvLyBTdG9wcGluZyBvbmx5IHRoZSBsb2NhbCBzdHJlYW0gd291bGQgbGVhdmUgdGhlIHJ1biBnb2luZyBvbiB0aGUgc2VydmVyLCBzbyBhc2sgaXQgZmlyc3QuXG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IHlpZWxkKiB1aVByb21pc2UoKCkgPT4gcnVuLmNhbmNlbCgpKTtcbiAgICAgICAgaWYgKHJlc3VsdCAhPT0gXCJmYWlsZWRcIikgc3RvcCgpO1xuICAgICAgICBpZiAocmVzdWx0ID09PSBcImlkbGVcIikgc2V0Tm90aWNlKHByb2JsZW0oXCLrqYjstpwg64u167OA7J20IOyXhuyWtOyalC5cIikpO1xuICAgICAgICBpZiAocmVzdWx0ID09PSBcImZhaWxlZFwiKSBzZXROb3RpY2UocHJvYmxlbShcIuuqheugueydhCDsi6TtlontlZjsp4Ag66q77ZaI7Ja07JqULlwiKSk7XG4gICAgICB9KSxcbiAgICApO1xuXG4gIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgY29uc3QgcmVzdW1lVGFzayA9ICh0YXNrOiBUcmFjZVRhc2tWaWV3LCBjb25maXJtVW5jZXJ0YWluOiBib29sZWFuKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICBjb25zdCBhdHRlbXB0SWQgPSB0YXNrLmxhdGVzdEF0dGVtcHRJZDtcbiAgICAgICAgaWYgKCFpc1RydXRoeShhdHRlbXB0SWQpKSByZXR1cm4geyBzdGF0dXM6IFwiZmFpbGVkXCIgYXMgY29uc3QgfTtcbiAgICAgICAgcmV0dXJuIHlpZWxkKiBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgICAgY29uc3QgcmVzdWx0ID0geWllbGQqIHVpUHJvbWlzZSgoKSA9PlxuICAgICAgICAgICAgcmVzdW1lVHJhY2VNdXRhdGlvbi5tdXRhdGVBc3luYyh7XG4gICAgICAgICAgICAgIHRhc2tJZDogdGFzay5pZCxcbiAgICAgICAgICAgICAgYXR0ZW1wdElkLFxuICAgICAgICAgICAgICBjb25maXJtVW5jZXJ0YWluLFxuICAgICAgICAgICAgfSksXG4gICAgICAgICAgKTtcbiAgICAgICAgICBpZiAocmVzdWx0LnN0YXR1cyA9PT0gXCJxdWV1ZWRcIikge1xuICAgICAgICAgICAgc2V0Tm90aWNlKGRvbmUoXCLsnqzqsJwg7JqU7LKt7J2EIOyggOyepe2WiOyWtOyalC4g64uk7J2MIOyLpO2WiSDsl7DqsrDsl5DshJwg7IOIIGF0dGVtcHTroZwg7J207Ja06rCA7JqULlwiKSk7XG4gICAgICAgICAgICByZXR1cm4geyBzdGF0dXM6IFwicXVldWVkXCIgYXMgY29uc3QgfTtcbiAgICAgICAgICB9XG4gICAgICAgICAgaWYgKHJlc3VsdC5yZWFzb24gIT09IFwidW5jZXJ0YWluX3NpZGVfZWZmZWN0XCIpXG4gICAgICAgICAgICBzZXROb3RpY2UoXG4gICAgICAgICAgICAgIHByb2JsZW0oXG4gICAgICAgICAgICAgICAgcmVzdWx0LnJlYXNvbiA9PT0gXCJzdGFsZV9hdHRlbXB0XCJcbiAgICAgICAgICAgICAgICAgID8gXCLsnpHsl4Ug7IOB7YOc6rCAIOuwlOuAjOyXiOyWtOyalC4g7LWc7IugIFdvcmsgVHJhY2Xrpbwg7ZmV7J247ZW0IOyjvOyEuOyalC5cIlxuICAgICAgICAgICAgICAgICAgOiByZXN1bHQucmVhc29uID09PSBcImF0dGVtcHRfYWxpdmVcIlxuICAgICAgICAgICAgICAgICAgICA/IFwi7J2066+4IOyLpO2WiSDspJHsnbggYXR0ZW1wdOqwgCDsnojslrTsmpQuXCJcbiAgICAgICAgICAgICAgICAgICAgOiBcIuydtCDsnpHsl4XsnYAg7ZiE7J6sIOyViOyghO2VmOqyjCDsnqzqsJztlaAg7IiYIOyXhuyWtOyalC5cIixcbiAgICAgICAgICAgICAgKSxcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgcmV0dXJuIHJlc3VsdDtcbiAgICAgICAgfSkucGlwZShcbiAgICAgICAgICBFZmZlY3QuY2F0Y2hUYWcoXCJVbmtub3duRXJyb3JcIiwgKCkgPT5cbiAgICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHtcbiAgICAgICAgICAgICAgc2V0Tm90aWNlKHByb2JsZW0oXCLsnqzqsJwg7JqU7LKt7J2EIOyggOyepe2VmOyngCDrqrvtlojslrTsmpQuXCIpKTtcbiAgICAgICAgICAgICAgcmV0dXJuIHsgc3RhdHVzOiBcImZhaWxlZFwiIGFzIGNvbnN0IH07XG4gICAgICAgICAgICB9KSxcbiAgICAgICAgICApLFxuICAgICAgICApO1xuICAgICAgfSksXG4gICAgKTtcblxuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IGFyY2hpdmVUYXNrID0gKHRhc2s6IFRyYWNlVGFza1ZpZXcpID0+XG4gICAgcnVuVWlFZmZlY3QoXG4gICAgICBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgIGNvbnN0IHJlc3VsdCA9IHlpZWxkKiB1aVByb21pc2UoKCkgPT4gYXJjaGl2ZVRyYWNlTXV0YXRpb24ubXV0YXRlQXN5bmModGFzay5pZCkpO1xuICAgICAgICBpZiAocmVzdWx0LnN0YXR1cyA9PT0gXCJjb21wbGV0ZWRcIikge1xuICAgICAgICAgIHNldE5vdGljZShkb25lKFwi7J6R7JeF7J2EIOuztOq0gO2WiOyWtOyalC4gV29yayBUcmFjZSDquLDroZ3qs7wgcHJvamVjdCBwcm92ZW5hbmNl64qUIOycoOyngOuPvOyalC5cIikpO1xuICAgICAgICAgIHJldHVybiB7IHN0YXR1czogXCJhcmNoaXZlZFwiIGFzIGNvbnN0IH07XG4gICAgICAgIH1cbiAgICAgICAgc2V0Tm90aWNlKHByb2JsZW0oXCLsnpHsl4Ug7KSR64uo7J2EIOq4sOuLpOumrOqzoCDsnojslrTsmpQuIOyZhOujjCDtm4Qg64uk7IucIO2ZleyduO2VtCDso7zshLjsmpQuXCIpKTtcbiAgICAgICAgcmV0dXJuIHJlc3VsdC5zdGF0dXMgPT09IFwiYmxvY2tlZFwiXG4gICAgICAgICAgPyB7IHN0YXR1czogXCJibG9ja2VkXCIgYXMgY29uc3QsIHJlYXNvbjogcmVzdWx0LmJsb2NrZXIgfVxuICAgICAgICAgIDogeyBzdGF0dXM6IFwiZmFpbGVkXCIgYXMgY29uc3QgfTtcbiAgICAgIH0pLnBpcGUoXG4gICAgICAgIEVmZmVjdC5jYXRjaFRhZyhcIlVua25vd25FcnJvclwiLCAoKSA9PlxuICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHtcbiAgICAgICAgICAgIHNldE5vdGljZShwcm9ibGVtKFwi7J6R7JeF7J2EIOuztOq0gO2VmOyngCDrqrvtlojslrTsmpQuXCIpKTtcbiAgICAgICAgICAgIHJldHVybiB7IHN0YXR1czogXCJmYWlsZWRcIiBhcyBjb25zdCB9O1xuICAgICAgICAgIH0pLFxuICAgICAgICApLFxuICAgICAgKSxcbiAgICApO1xuXG4gIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgY29uc3QgZGVsZXRlVGFzayA9ICh0YXNrOiBUcmFjZVRhc2tWaWV3KSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICBjb25zdCByZXN1bHQgPSB5aWVsZCogdWlQcm9taXNlKCgpID0+IGRlbGV0ZVRyYWNlTXV0YXRpb24ubXV0YXRlQXN5bmModGFzay5pZCkpO1xuICAgICAgICBpZiAocmVzdWx0LnN0YXR1cyA9PT0gXCJjb21wbGV0ZWRcIikge1xuICAgICAgICAgIHNldE5vdGljZShkb25lKFwi7J6R7JeFIOybkOuzuOydhCDsgq3soJztlojslrTsmpQuIOyxhO2DneuQnCBwcm9qZWN0IG1lbW9yeeyZgCBwcm92ZW5hbmNl64qUIOycoOyngOuPvOyalC5cIikpO1xuICAgICAgICAgIHJldHVybiB7IHN0YXR1czogXCJkZWxldGVkXCIgYXMgY29uc3QgfTtcbiAgICAgICAgfVxuICAgICAgICBzZXROb3RpY2UocHJvYmxlbShcIuyekeyXhSDspJHri6jsnYQg6riw64uk66as6rOgIOyeiOyWtOyalC4g7JmE66OMIO2bhCDri6Tsi5wg7ZmV7J247ZW0IOyjvOyEuOyalC5cIikpO1xuICAgICAgICByZXR1cm4gcmVzdWx0LnN0YXR1cyA9PT0gXCJibG9ja2VkXCJcbiAgICAgICAgICA/IHsgc3RhdHVzOiBcImJsb2NrZWRcIiBhcyBjb25zdCwgcmVhc29uOiByZXN1bHQuYmxvY2tlciB9XG4gICAgICAgICAgOiB7IHN0YXR1czogXCJmYWlsZWRcIiBhcyBjb25zdCB9O1xuICAgICAgfSkucGlwZShcbiAgICAgICAgRWZmZWN0LmNhdGNoVGFnKFwiVW5rbm93bkVycm9yXCIsICgpID0+XG4gICAgICAgICAgRWZmZWN0LnN5bmMoKCkgPT4ge1xuICAgICAgICAgICAgc2V0Tm90aWNlKHByb2JsZW0oXCLsnpHsl4Ug7JuQ67O47J2EIOyCreygnO2VmOyngCDrqrvtlojslrTsmpQuXCIpKTtcbiAgICAgICAgICAgIHJldHVybiB7IHN0YXR1czogXCJmYWlsZWRcIiBhcyBjb25zdCB9O1xuICAgICAgICAgIH0pLFxuICAgICAgICApLFxuICAgICAgKSxcbiAgICApO1xuXG4gIGNvbnN0IHJlYWR5ID0gZHJhZnRJbWFnZXMuaW1hZ2VzLmZsYXRNYXAoKGltYWdlKSA9PiAoaW1hZ2Uuc3RhdHVzID09PSBcInJlYWR5XCIgPyBbaW1hZ2VdIDogW10pKTtcbiAgY29uc3QgdXBsb2FkaW5nID0gZHJhZnRJbWFnZXMuaW1hZ2VzLnNvbWUoKGltYWdlKSA9PiBpbWFnZS5zdGF0dXMgPT09IFwidXBsb2FkaW5nXCIpO1xuICBjb25zdCBmYWlsZWQgPSBkcmFmdEltYWdlcy5pbWFnZXMuc29tZSgoaW1hZ2UpID0+IGltYWdlLnN0YXR1cyA9PT0gXCJmYWlsZWRcIik7XG4gIGNvbnN0IHNob3duTm90aWNlID1cbiAgICBub3RpY2UgPz8gKGZhaWxlZCA/IHByb2JsZW0oXCLsmKzrpqzsp4Ag66q77ZWcIOydtOuvuOyngOqwgCDsnojslrTsmpQuIOu5vOqzoCDrs7TrgrQg7KO87IS47JqULlwiKSA6IG51bGwpO1xuICBjb25zdCBlZGl0aW5nID0gY29tcG9zZXIua2luZCA9PT0gXCJlZGl0aW5nXCIgPyBjb21wb3NlciA6IG51bGw7XG4gIGNvbnN0IGNvbXBvc2VyTW9kZTogQ29tcG9zZXJNb2RlID1cbiAgICBlZGl0aW5nICE9PSBudWxsXG4gICAgICA/IHsga2luZDogXCJlZGl0aW5nXCIgfVxuICAgICAgOiB3YWl0aW5nRm9yQXBwcm92YWxcbiAgICAgICAgPyB7IGtpbmQ6IFwiYXBwcm92YWxcIiB9XG4gICAgICAgIDogZ2VuZXJhdGluZ1xuICAgICAgICAgID8geyBraW5kOiBcImdlbmVyYXRpbmdcIiB9XG4gICAgICAgICAgOiB7IGtpbmQ6IFwiaWRsZVwiIH07XG4gIGNvbnN0IGNhblNlbmQgPVxuICAgIChkcmFmdC50cmltKCkubGVuZ3RoID4gMCB8fCByZWFkeS5sZW5ndGggPiAwKSAmJlxuICAgICF1cGxvYWRpbmcgJiZcbiAgICAhZmFpbGVkICYmXG4gICAgIXN1Ym1pdHRpbmcgJiZcbiAgICAhd2FpdGluZ0ZvckFwcHJvdmFsICYmXG4gICAgIW11dGF0aW9uQmxvY2tlZDtcblxuICBjb25zdCBwZW5kaW5nUXVldWVkU3RhcnQgPSB1c2VSZWYoZmFsc2UpO1xuICAvKiogVGhlIHNuYXBzaG90IG9ubHkgaGludHMgd2hlbiB0byBzdGFydDsgdGhlIHNlcnZlciBzZWxlY3RzIHRoZSBjdXJyZW50IHF1ZXVlZCB0dXJuLiAqL1xuICBjb25zdCBzZW5kTmV4dFF1ZXVlZCA9IChzbmFwc2hvdDogUXVldWVTbmFwc2hvdCkgPT4ge1xuICAgIGlmIChzbmFwc2hvdC5uZXh0RGVsaXZlcnkua2luZCAhPT0gXCJyZWFkeVwiKSByZXR1cm47XG4gICAgaWYgKG11dGF0aW9uQmxvY2tlZCkge1xuICAgICAgcGVuZGluZ1F1ZXVlZFN0YXJ0LmN1cnJlbnQgPSB0cnVlO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBwZW5kaW5nUXVldWVkU3RhcnQuY3VycmVudCA9IGZhbHNlO1xuICAgIC8vIEEgY29udGVudC1sZXNzIHBsYWNlaG9sZGVyIGlzIHJlcGxhY2VkIGJ5IHRoZSBzZXJ2ZXIncyBjdXJyZW50IHF1ZXVlZCB0dXJuLlxuICAgIHZvaWQgc2VuZE1lc3NhZ2UoY29udGVudE9mKFwiXCIsIFtdKSwgeyBib2R5OiB7IHF1ZXVlZE5leHQ6IHRydWUgfSB9KTtcbiAgfTtcblxuICAvLyBXaGVuIHRoaXMgcGFnZSdzIHJ1biBzdG9wczogY2F0Y2ggdXAgd2l0aCBtZXNzYWdlcyB0aGUgcnVuIHRvb2sgaW4gYWxvbmcgdGhlIHdheSwgdGhlbiwgYWZ0ZXJcbiAgLy8gYSBub3JtYWwgZmluaXNoLCBzZW5kIHdoYXQgaXMgd2FpdGluZyBhcyB0aGUgbmV4dCB0dXJuIChSMDMpLiBOb3QgYWZ0ZXIgYSBjYW5jZWwgb3IgZmFpbHVyZS5cbiAgY29uc3Qgd2FzR2VuZXJhdGluZyA9IHVzZVJlZihnZW5lcmF0aW5nKTtcbiAgLy8gUHJvbWlzZS9hc3luYy1pdGVyYXRvciBib3VuZGFyeSBmb3IgdGhlIG5hdGl2ZSBTREsgY2FsbGVyOyBkb21haW4gRWZmZWN0cyBydW4gaW4gdGhlIGNhbGxlciBydW50aW1lLlxuICBjb25zdCBoYW5kbGVSdW5TZXR0bGVkID0gdXNlRWZmZWN0RXZlbnQoKCkgPT5cbiAgICBydW5VaUVmZmVjdChcbiAgICAgIEVmZmVjdC5nZW4oZnVuY3Rpb24qICgpIHtcbiAgICAgICAgc2V0Q2F0Y2hpbmdVcCh0cnVlKTtcbiAgICAgICAgcmV0dXJuIHlpZWxkKiBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgICAgY29uc3QgW3NuYXBzaG90LCBzdGF0ZV0gPSB5aWVsZCogdWlQcm9taXNlKCgpID0+XG4gICAgICAgICAgICBQcm9taXNlLmFsbChbcXVldWUucmVmcmVzaCgpLCBydW4ucmVmcmVzaCgpXSksXG4gICAgICAgICAgKTtcbiAgICAgICAgICBpZiAoXG4gICAgICAgICAgICAhaXNUcnV0aHkoc25hcHNob3QpIHx8XG4gICAgICAgICAgICAhaXNUcnV0aHkoc3RhdGUpIHx8XG4gICAgICAgICAgICBpc1RydXRoeShzdGF0ZS5ydW5uaW5nKSB8fFxuICAgICAgICAgICAgc3RhdGUubGFzdFJ1bj8uc3RhdHVzID09PSBcImludGVycnVwdGVkXCJcbiAgICAgICAgICApXG4gICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgaWYgKHNuYXBzaG90Lml0ZW1zLnNvbWUoaXNUYWtlbkluKSlcbiAgICAgICAgICAgIHNldE1lc3NhZ2VzKFxuICAgICAgICAgICAgICAoeWllbGQqIHVpUHJvbWlzZSgoKSA9PlxuICAgICAgICAgICAgICAgIHF1ZXJ5Q2xpZW50LmZldGNoUXVlcnkoc2Vzc2lvblF1ZXJpZXMudHJhbnNjcmlwdChwcm9qZWN0SWQsIHNlc3Npb25JZCkpLFxuICAgICAgICAgICAgICApKS5tZXNzYWdlcyxcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgaWYgKHN0YXRlLmxhc3RSdW4/LnN0YXR1cyA9PT0gXCJjb21wbGV0ZWRcIiAmJiBzbmFwc2hvdC5uZXh0RGVsaXZlcnkua2luZCA9PT0gXCJyZWFkeVwiKVxuICAgICAgICAgICAgc2VuZE5leHRRdWV1ZWQoc25hcHNob3QpO1xuICAgICAgICB9KS5waXBlKFxuICAgICAgICAgIEVmZmVjdC5lbnN1cmluZyhcbiAgICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHtcbiAgICAgICAgICAgICAgc2V0Q2F0Y2hpbmdVcChmYWxzZSk7XG4gICAgICAgICAgICAgIHNldFBsYWNlbWVudHMoe30pO1xuICAgICAgICAgICAgfSksXG4gICAgICAgICAgKSxcbiAgICAgICAgKTtcbiAgICAgIH0pLFxuICAgICksXG4gICk7XG4gIHVzZUVmZmVjdCgoKSA9PiB7XG4gICAgY29uc3Qgc2V0dGxlZCA9IHdhc0dlbmVyYXRpbmcuY3VycmVudCAmJiAhZ2VuZXJhdGluZztcbiAgICB3YXNHZW5lcmF0aW5nLmN1cnJlbnQgPSBnZW5lcmF0aW5nO1xuICAgIGlmICghc2V0dGxlZCB8fCByZWFkT25seSkgcmV0dXJuO1xuICAgIHZvaWQgaGFuZGxlUnVuU2V0dGxlZCgpO1xuICB9LCBbZ2VuZXJhdGluZywgcmVhZE9ubHldKTtcbiAgdXNlRWZmZWN0KCgpID0+IHtcbiAgICBpZiAoIXBlbmRpbmdRdWV1ZWRTdGFydC5jdXJyZW50IHx8IG11dGF0aW9uQmxvY2tlZCB8fCBnZW5lcmF0aW5nIHx8IHdhaXRpbmdGb3JBcHByb3ZhbCkgcmV0dXJuO1xuICAgIHBlbmRpbmdRdWV1ZWRTdGFydC5jdXJyZW50ID0gZmFsc2U7XG4gICAgLy8gUmVhZCBjdXJyZW50IHNlcnZlciBydW4vcXVldWUgc3RhdGUgYWdhaW47IGRvIG5vdCBkaXNwYXRjaCBhbiBvbGQgc25hcHNob3RcbiAgICAvLyB3aGVuIHByb3ZpZGVyIHJlYWRpbmVzcyBvciBvd25lcnNoaXAgcmV0dXJucyBhZnRlciB0aGUgcnVuIGZpbmlzaGVkLlxuICAgIHZvaWQgaGFuZGxlUnVuU2V0dGxlZCgpO1xuICB9LCBbbXV0YXRpb25CbG9ja2VkLCBnZW5lcmF0aW5nLCB3YWl0aW5nRm9yQXBwcm92YWxdKTtcblxuICAvLyBVbnNhdmVkIGVkaXQgdGV4dCBpcyBzdG9yZWQgYXMgaXQgaXMgdHlwZWQsIHNvIGEgcmVzdGFydCByZXN0b3JlcyBpdCBhcyBhIGRyYWZ0LlxuICBjb25zdCBzYXZlRWRpdERyYWZ0ID0gdXNlRWZmZWN0RXZlbnQoKGlkOiBzdHJpbmcsIHRleHQ6IHN0cmluZykgPT5cbiAgICBxdWV1ZS5jaGFuZ2UoaWQsIHsgYWN0aW9uOiBcImVkaXRcIiwgZHJhZnQ6IHRleHQgfSksXG4gICk7XG4gIHVzZUVmZmVjdCgoKSA9PiB7XG4gICAgaWYgKCEoZWRpdGluZyAhPT0gbnVsbCkpIHJldHVybjtcbiAgICBjb25zdCB0YXNrID0gRWZmZWN0LnJ1bkZvcmsoXG4gICAgICBFZmZlY3Quc2xlZXAoZWRpdERyYWZ0U2F2ZU1zKS5waXBlKFxuICAgICAgICBFZmZlY3QuYW5kVGhlbihFZmZlY3Quc3luYygoKSA9PiB2b2lkIHNhdmVFZGl0RHJhZnQoZWRpdGluZy5pZCwgZHJhZnQpKSksXG4gICAgICApLFxuICAgICk7XG4gICAgcmV0dXJuICgpID0+IHtcbiAgICAgIHZvaWQgRWZmZWN0LnJ1bkZvcmsoRmliZXIuaW50ZXJydXB0KHRhc2spKTtcbiAgICB9O1xuICB9LCBbZHJhZnQsIGVkaXRpbmc/LmlkXSk7XG5cbiAgY29uc3Qgc3RhcnRFZGl0ID0gKG1lc3NhZ2U6IFF1ZXVlZE1lc3NhZ2UpID0+IHtcbiAgICBpZiAoZWRpdGluZyAhPT0gbnVsbCB8fCByZWFkT25seSkgcmV0dXJuO1xuICAgIGNvbnN0IHRleHQgPVxuICAgICAgbWVzc2FnZS5zdGF0ZS5raW5kID09PSBcImVkaXRpbmdcIlxuICAgICAgICA/IG1lc3NhZ2Uuc3RhdGUuZHJhZnRcbiAgICAgICAgOiBtZXNzYWdlLnN0YXRlLmtpbmQgPT09IFwiaGVsZFwiICYmIG1lc3NhZ2Uuc3RhdGUuZHJhZnQgIT09IG51bGxcbiAgICAgICAgICA/IG1lc3NhZ2Uuc3RhdGUuZHJhZnRcbiAgICAgICAgICA6IG1lc3NhZ2UudGV4dDtcbiAgICBzZXRDb21wb3Nlcih7IGtpbmQ6IFwiZWRpdGluZ1wiLCBpZDogbWVzc2FnZS5pZCwgZHJhZnQ6IHRleHQgfSk7XG4gICAgc2V0Tm90aWNlKG51bGwpO1xuICAgIHZvaWQgcXVldWUuY2hhbmdlKG1lc3NhZ2UuaWQsIHsgYWN0aW9uOiBcImVkaXRcIiwgZHJhZnQ6IHRleHQgfSk7XG4gIH07XG5cbiAgLy8gUHJvbWlzZS9hc3luYy1pdGVyYXRvciBib3VuZGFyeSBmb3IgdGhlIG5hdGl2ZSBTREsgY2FsbGVyOyBkb21haW4gRWZmZWN0cyBydW4gaW4gdGhlIGNhbGxlciBydW50aW1lLlxuICBjb25zdCBmaW5pc2hFZGl0ID0gKG91dGNvbWU6IFwic2F2ZVwiIHwgXCJyZW1vdmVcIikgPT5cbiAgICBydW5VaUVmZmVjdChcbiAgICAgIEVmZmVjdC5nZW4oZnVuY3Rpb24qICgpIHtcbiAgICAgICAgaWYgKCEoZWRpdGluZyAhPT0gbnVsbCkpIHJldHVybjtcbiAgICAgICAgc2V0Q29tcG9zZXIoeyBraW5kOiBcImNvbXBvc2VcIiB9KTtcbiAgICAgICAgY29uc3QgdGV4dCA9IGRyYWZ0LnRyaW0oKTtcbiAgICAgICAgY29uc3Qgc25hcHNob3QgPSB5aWVsZCogdWlQcm9taXNlKCgpID0+XG4gICAgICAgICAgcXVldWUuY2hhbmdlKFxuICAgICAgICAgICAgZWRpdGluZy5pZCxcbiAgICAgICAgICAgIG91dGNvbWUgPT09IFwic2F2ZVwiICYmIHRleHQubGVuZ3RoID4gMCA/IHsgYWN0aW9uOiBcInNhdmVcIiwgdGV4dCB9IDogeyBhY3Rpb246IFwicmVtb3ZlXCIgfSxcbiAgICAgICAgICApLFxuICAgICAgICApO1xuICAgICAgICAvLyBTYXZlZCB3aGlsZSBub3RoaW5nIHJ1bnM6IHRoZSBxdWV1ZSBtYXkgYmUgZnJlZSB0byBnbyBub3cuXG4gICAgICAgIGlmIChpc1RydXRoeShzbmFwc2hvdCkgJiYgIWdlbmVyYXRpbmcgJiYgIXdhaXRpbmdGb3JBcHByb3ZhbCkgc2VuZE5leHRRdWV1ZWQoc25hcHNob3QpO1xuICAgICAgfSksXG4gICAgKTtcblxuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IGNvbmZpcm1RdWV1ZWQgPSAobWVzc2FnZTogUXVldWVkTWVzc2FnZSkgPT5cbiAgICBydW5VaUVmZmVjdChcbiAgICAgIEVmZmVjdC5nZW4oZnVuY3Rpb24qICgpIHtcbiAgICAgICAgY29uc3Qgc25hcHNob3QgPSB5aWVsZCogdWlQcm9taXNlKCgpID0+IHF1ZXVlLmNoYW5nZShtZXNzYWdlLmlkLCB7IGFjdGlvbjogXCJjb25maXJtXCIgfSkpO1xuICAgICAgICBpZiAoaXNUcnV0aHkoc25hcHNob3QpICYmICFnZW5lcmF0aW5nICYmICF3YWl0aW5nRm9yQXBwcm92YWwpIHNlbmROZXh0UXVldWVkKHNuYXBzaG90KTtcbiAgICAgIH0pLFxuICAgICk7XG5cbiAgLy8gUHJvbWlzZS9hc3luYy1pdGVyYXRvciBib3VuZGFyeSBmb3IgdGhlIG5hdGl2ZSBTREsgY2FsbGVyOyBkb21haW4gRWZmZWN0cyBydW4gaW4gdGhlIGNhbGxlciBydW50aW1lLlxuICBjb25zdCByZW1vdmVRdWV1ZWQgPSAobWVzc2FnZTogUXVldWVkTWVzc2FnZSkgPT5cbiAgICBydW5VaUVmZmVjdChcbiAgICAgIEVmZmVjdC5nZW4oZnVuY3Rpb24qICgpIHtcbiAgICAgICAgaWYgKGVkaXRpbmc/LmlkID09PSBtZXNzYWdlLmlkKSByZXR1cm4geWllbGQqIHVpUHJvbWlzZSgoKSA9PiBmaW5pc2hFZGl0KFwicmVtb3ZlXCIpKTtcbiAgICAgICAgeWllbGQqIHVpUHJvbWlzZSgoKSA9PiBxdWV1ZS5jaGFuZ2UobWVzc2FnZS5pZCwgeyBhY3Rpb246IFwicmVtb3ZlXCIgfSkpO1xuICAgICAgfSksXG4gICAgKTtcblxuICAvKiogQWx0K+KGkSBwaWNrcyB0aGUgbGFzdCBtZXNzYWdlIHN0aWxsIHdhaXRpbmcsIEFsdCvihpMgdGhlIGZpcnN0LiAqL1xuICBjb25zdCBwaWNrUXVldWVkID0gKGRpcmVjdGlvbjogXCJ1cFwiIHwgXCJkb3duXCIpID0+IHtcbiAgICBpZiAoZWRpdGluZyAhPT0gbnVsbCkge1xuICAgICAgc2V0Tm90aWNlKHByb2JsZW0oXCJFbnRlcuuhnCDsoIDsnqXtlZjqsbDrgpggRXNj66GcIOyngOyatCDrkqQg64uk66W4IOuplOyLnOyngOulvCDqs6Drpbwg7IiYIOyeiOyWtOyalC5cIikpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBjb25zdCBlZGl0YWJsZSA9IHF1ZXVlLml0ZW1zLmZpbHRlcihpc0VkaXRhYmxlKTtcbiAgICBjb25zdCBtZXNzYWdlID0gZGlyZWN0aW9uID09PSBcInVwXCIgPyBlZGl0YWJsZS5hdCgtMSkgOiBlZGl0YWJsZVswXTtcbiAgICBpZiAoaXNUcnV0aHkobWVzc2FnZSkpIHN0YXJ0RWRpdChtZXNzYWdlKTtcbiAgfTtcblxuICBjb25zdCBhdHRhY2ggPSAoZmlsZXM6IHJlYWRvbmx5IEZpbGVbXSkgPT4ge1xuICAgIGlmIChmaWxlcy5sZW5ndGggPT09IDApIHJldHVybjtcbiAgICBpZiAoIWltYWdlc1N1cHBvcnRlZCkge1xuICAgICAgc2V0Tm90aWNlKHByb2JsZW0oXCLshKDtg53tlZwg66qo64247J2AIOydtOuvuOyngOulvCDsnb3sp4Ag66q77ZW07JqULiDsnbTrr7jsp4Drpbwg7KeA7JuQ7ZWY64qUIOuqqOuNuOydhCDqs6DrpbTshLjsmpQuXCIpKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc2V0Tm90aWNlKG51bGwpO1xuICAgIGRyYWZ0SW1hZ2VzLmFkZChmaWxlcyk7XG4gIH07XG5cbiAgLyoqXG4gICAqIEVudGVyLiBXaGlsZSBub3RoaW5nIHJ1bnMgaXQgc2VuZHMgYSB0dXJuLiBXaGlsZSBhIHJ1biBhbnN3ZXJzIGl0IHF1ZXVlcyB0aGUgbWVzc2FnZSBmb3IgdGhlXG4gICAqIG5leHQgdG9vbC1jYWxsIGJvdW5kYXJ5LiBgc3RlZXJgIChDdHJsL+KMmCtTaGlmdCtFbnRlcikgY3V0cyB0aGUgYW5zd2VyIGJlaW5nIHdyaXR0ZW4sIHVubGVzcyBpdFxuICAgKiBoYXMgYmVndW4gYSB0b29sIGNhbGwsIGFuZCB0aGUgc2VydmVyIHNlbmRzIHRoZSBtZXNzYWdlIG5leHQsIGV2ZW4gaWYgdGhpcyBwYWdlIGlzIGNsb3NlZC5cbiAgICovXG4gIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgY29uc3Qgc3VibWl0ID0gKG1vZGU6IFwicXVldWVcIiB8IFwic3RlZXJcIikgPT5cbiAgICBydW5VaUVmZmVjdChcbiAgICAgIEVmZmVjdC5nZW4oZnVuY3Rpb24qICgpIHtcbiAgICAgICAgaWYgKGVkaXRpbmcgIT09IG51bGwpIHtcbiAgICAgICAgICBpZiAobW9kZSA9PT0gXCJzdGVlclwiKSBzZXROb3RpY2UocHJvYmxlbShcIu2OuOynkeydhCDrgZ3rgrgg65KkIOyKpO2LsOyWtOunge2VoCDsiJgg7J6I7Ja07JqULlwiKSk7XG4gICAgICAgICAgZWxzZSB5aWVsZCogdWlQcm9taXNlKCgpID0+IGZpbmlzaEVkaXQoXCJzYXZlXCIpKTtcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIH1cbiAgICAgICAgaWYgKCFjYW5TZW5kKSByZXR1cm47XG4gICAgICAgIGxldCB0ZXh0ID0gcmVudW1iZXJSZWZlcmVuY2VzKFxuICAgICAgICAgIGRyYWZ0LnRyaW0oKSxcbiAgICAgICAgICByZWFkeS5tYXAoKGltYWdlKSA9PiBpbWFnZS5udW1iZXIpLFxuICAgICAgICApO1xuICAgICAgICAvLyBBIHNsYXNoIGNvbW1hbmQgcnVucyBpbnN0ZWFkIG9mIGJlaW5nIHNlbnQ7IGBza2lsbGAgYW5kIGByZWNhbGxgIGJlY29tZSBhIG1lc3NhZ2UuXG4gICAgICAgIGNvbnN0IHBhcnNlZCA9XG4gICAgICAgICAgcmVhZHkubGVuZ3RoID09PSAwID8gcGFyc2VTbGFzaCh0ZXh0LCBzbGFzaC5jb250ZXh0KSA6IHsga2luZDogXCJub3RfY29tbWFuZFwiIGFzIGNvbnN0IH07XG4gICAgICAgIHN3aXRjaCAocGFyc2VkLmtpbmQpIHtcbiAgICAgICAgICBjYXNlIFwibm90X2NvbW1hbmRcIjpcbiAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgIGNhc2UgXCJpbmNvbXBsZXRlXCI6XG4gICAgICAgICAgICByZXR1cm4gc2V0Tm90aWNlKHByb2JsZW0ocGFyc2VkLnJlYXNvbikpO1xuICAgICAgICAgIGNhc2UgXCJjb21tYW5kXCI6IHtcbiAgICAgICAgICAgIGNvbnN0IGNvbW1hbmQgPSBwYXJzZWQuY29tbWFuZDtcbiAgICAgICAgICAgIHN3aXRjaCAoY29tbWFuZC5raW5kKSB7XG4gICAgICAgICAgICAgIGNhc2UgXCJza2lsbFwiOlxuICAgICAgICAgICAgICBjYXNlIFwicmVjYWxsXCI6XG4gICAgICAgICAgICAgICAgdGV4dCA9IHByb21wdE9mKGNvbW1hbmQpO1xuICAgICAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgICAgICBjYXNlIFwid29ya2Zsb3dfc3RhdHVzXCI6XG4gICAgICAgICAgICAgICAgc2V0RHJhZnQoXCJcIik7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHNldE5vdGljZSh3b3JrZmxvd1N0YXR1cyhydW4ud29ya2Zsb3cpKTtcbiAgICAgICAgICAgICAgY2FzZSBcIndvcmtmbG93XCI6IHtcbiAgICAgICAgICAgICAgICBjb25zdCBzdGF0ZSA9IHlpZWxkKiB1aVByb21pc2UoKCkgPT4gY2hhbmdlV29ya2Zsb3dQaGFzZShjb21tYW5kLnBoYXNlKSk7XG4gICAgICAgICAgICAgICAgaWYgKCFpc1RydXRoeShzdGF0ZSkpIHJldHVybjtcbiAgICAgICAgICAgICAgICBjb25zdCByZXF1ZXN0ID1cbiAgICAgICAgICAgICAgICAgIGNvbW1hbmQucmVxdWVzdCB8fFxuICAgICAgICAgICAgICAgICAgKGNvbW1hbmQucGhhc2UgPT09IFwicGxhblwiXG4gICAgICAgICAgICAgICAgICAgID8gXCLsmpTssq3sl5DshJwg66qp7ZGc66W8IOygleumrO2VmOqzoCDsi6Ttlokg6rCA64ql7ZWcIFBsYW7snYQg7J296riwIOyghOyaqeycvOuhnCDsobDsgqztlbQg6riw66Gd7ZW0IOykmC5cIlxuICAgICAgICAgICAgICAgICAgICA6IGNvbW1hbmQucGhhc2UgPT09IFwiZXhlY3V0ZVwiXG4gICAgICAgICAgICAgICAgICAgICAgPyBcIuyKueyduO2VnCBQbGFu7J2EIOyyqyDrsojsp7gg66+47JmE66OMIOuLqOqzhOu2gO2EsCDsi6TtlontlbQg7KSYLlwiXG4gICAgICAgICAgICAgICAgICAgICAgOiBcIlwiKTtcbiAgICAgICAgICAgICAgICBpZiAoIShyZXF1ZXN0Lmxlbmd0aCA+IDApKSB7XG4gICAgICAgICAgICAgICAgICBzZXREcmFmdChcIlwiKTtcbiAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgdGV4dCA9IHJlcXVlc3Q7XG4gICAgICAgICAgICAgICAgYnJlYWs7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgY2FzZSBcImNhbmNlbFwiOlxuICAgICAgICAgICAgICAgIHNldERyYWZ0KFwiXCIpO1xuICAgICAgICAgICAgICAgIHNldE5vdGljZShudWxsKTtcbiAgICAgICAgICAgICAgICB2b2lkIGNhbmNlbCgpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgY2FzZSBcImNvbXBhY3RcIjpcbiAgICAgICAgICAgICAgICBzZXREcmFmdChcIlwiKTtcbiAgICAgICAgICAgICAgICBzZXROb3RpY2UobnVsbCk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHlpZWxkKiB1aVByb21pc2UoKCkgPT4gY29tcGFjdE11dGF0aW9uLm11dGF0ZUFzeW5jKCkpLnBpcGUoXG4gICAgICAgICAgICAgICAgICBFZmZlY3QubWFwKChyZXN1bHQpID0+IHNldE5vdGljZShjb21wYWN0ZWQocmVzdWx0KSkpLFxuICAgICAgICAgICAgICAgICAgRWZmZWN0LmNhdGNoVGFnKFwiVW5rbm93bkVycm9yXCIsIChmYWlsdXJlKSA9PlxuICAgICAgICAgICAgICAgICAgICBFZmZlY3Quc3luYygoKSA9PiB7XG4gICAgICAgICAgICAgICAgICAgICAgc2V0Tm90aWNlKHByb2JsZW0oY29tcGFjdEVycm9yTWVzc2FnZShyZWZ1c2FsT2YoZmFpbHVyZS5jYXVzZSkpKSk7XG4gICAgICAgICAgICAgICAgICAgIH0pLFxuICAgICAgICAgICAgICAgICAgKSxcbiAgICAgICAgICAgICAgICApO1xuICAgICAgICAgICAgICBjYXNlIFwibmV3XCI6XG4gICAgICAgICAgICAgIGNhc2UgXCJhZ2VudFwiOlxuICAgICAgICAgICAgICBjYXNlIFwibW9kZVwiOlxuICAgICAgICAgICAgICBjYXNlIFwibW9kZWxcIjpcbiAgICAgICAgICAgICAgY2FzZSBcInNldHRpbmdzXCI6XG4gICAgICAgICAgICAgIGNhc2UgXCJyZXBvcnRcIjpcbiAgICAgICAgICAgICAgICBzZXREcmFmdChcIlwiKTtcbiAgICAgICAgICAgICAgICBzZXROb3RpY2UobnVsbCk7XG4gICAgICAgICAgICAgICAgcmV0dXJuIHlpZWxkKiB1aVByb21pc2UoKCkgPT4gc2xhc2gucnVuKGNvbW1hbmQpKS5waXBlKFxuICAgICAgICAgICAgICAgICAgRWZmZWN0LmNhdGNoVGFnKFwiVW5rbm93bkVycm9yXCIsICgpID0+XG4gICAgICAgICAgICAgICAgICAgIEVmZmVjdC5zeW5jKCgpID0+IHNldE5vdGljZShwcm9ibGVtKFwi66qF66C57J2EIOyLpO2Wie2VmOyngCDrqrvtlojslrTsmpQuXCIpKSksXG4gICAgICAgICAgICAgICAgICApLFxuICAgICAgICAgICAgICAgICk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGF0dGFjaG1lbnRJZHMgPSByZWFkeS5tYXAoKGltYWdlKSA9PiBpbWFnZS5hdHRhY2htZW50LmlkKTtcbiAgICAgICAgY29uc3QgY2xlYXJEcmFmdCA9ICgpID0+IHtcbiAgICAgICAgICBzZXREcmFmdChcIlwiKTtcbiAgICAgICAgICBkcmFmdEltYWdlcy5jbGVhcigpO1xuICAgICAgICAgIG1lZGlhLmNsZWFySW50ZW50KCk7XG4gICAgICAgICAgc2V0Tm90aWNlKG51bGwpO1xuICAgICAgICB9O1xuICAgICAgICBjb25zdCBzZW5kVHVybiA9ICgpID0+IHtcbiAgICAgICAgICBjbGVhckRyYWZ0KCk7XG4gICAgICAgICAgdm9pZCBzZW5kTWVzc2FnZShjb250ZW50T2YodGV4dCwgYXR0YWNobWVudElkcykpO1xuICAgICAgICB9O1xuICAgICAgICBpZiAoIWdlbmVyYXRpbmcgJiYgbWVkaWEuaW50ZW50KSB7XG4gICAgICAgICAgaWYgKGF0dGFjaG1lbnRJZHMubGVuZ3RoID4gMClcbiAgICAgICAgICAgIHJldHVybiBzZXROb3RpY2UocHJvYmxlbShcIuyyqyDrsoTsoITsnZgg7J2066+47KeAIOyDneyEseydgCDthY3siqTtirgg7ZSE66Gs7ZSE7Yq466eMIOyngOybkO2VtOyalC5cIikpO1xuICAgICAgICAgIGlmIChcbiAgICAgICAgICAgICF3aW5kb3cuY29uZmlybShcIuydtOuvuOyngCDsg53shLHsnYAg67OE64+EIOycoOujjCDrr7jrlJTslrQg66qo64247J2EIO2YuOy2nO2VoCDsiJgg7J6I7Ja07JqULiDsi6TtlontlaDquYzsmpQ/XCIpXG4gICAgICAgICAgKVxuICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgIGlmICh5aWVsZCogdWlQcm9taXNlKCgpID0+IG1lZGlhLmdlbmVyYXRlKHRleHQpKSkgY2xlYXJEcmFmdCgpO1xuICAgICAgICAgIHJldHVybjtcbiAgICAgICAgfVxuICAgICAgICBpZiAoIWdlbmVyYXRpbmcpIHJldHVybiBzZW5kVHVybigpO1xuICAgICAgICBpZiAobWVkaWEuaW50ZW50KVxuICAgICAgICAgIHJldHVybiBzZXROb3RpY2UocHJvYmxlbShcIuydtOuvuOyngCDsg53shLEg7JqU7LKt7J2AIOuLteuzgOydtCDrgZ3rgpwg65KkIOuzhOuPhCDsmpTssq3snLzroZwg67O064K0IOyjvOyEuOyalC5cIikpO1xuXG4gICAgICAgIGNvbnN0IG91dGNvbWUgPSB5aWVsZCogdWlQcm9taXNlKCgpID0+XG4gICAgICAgICAgdHJhY2tTdWJtaXNzaW9uKHF1ZXVlLmFkZCh0ZXh0LCBhdHRhY2htZW50SWRzLCBtb2RlKSksXG4gICAgICAgICk7XG4gICAgICAgIHN3aXRjaCAob3V0Y29tZS5raW5kKSB7XG4gICAgICAgICAgY2FzZSBcInF1ZXVlZFwiOlxuICAgICAgICAgICAgcmV0dXJuIGNsZWFyRHJhZnQoKTtcbiAgICAgICAgICBjYXNlIFwibm90LXJ1bm5pbmdcIjpcbiAgICAgICAgICAgIHJldHVybiBzZW5kVHVybigpO1xuICAgICAgICAgIGNhc2UgXCJmYWlsZWRcIjpcbiAgICAgICAgICAgIHJldHVybiBzZXROb3RpY2UocHJvYmxlbShcIuuplOyLnOyngOulvCDrhKPsp4Ag66q77ZaI7Ja07JqULiDri6Tsi5wg7Iuc64+E7ZW0IOyjvOyEuOyalC5cIikpO1xuICAgICAgICB9XG4gICAgICB9KSxcbiAgICApO1xuXG4gIHJldHVybiAoXG4gICAgPGRpdlxuICAgICAgY2xhc3NOYW1lPVwicmVsYXRpdmUgZmxleCBoLWZ1bGwgbWluLWgtMCBmbGV4LWNvbFwiXG4gICAgICBvbkRyYWdPdmVyPXsoZXZlbnQpID0+IHtcbiAgICAgICAgaWYgKCFldmVudC5kYXRhVHJhbnNmZXIudHlwZXMuaW5jbHVkZXMoXCJGaWxlc1wiKSkgcmV0dXJuO1xuICAgICAgICBldmVudC5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgICBzZXREcmFnZ2luZyh0cnVlKTtcbiAgICAgIH19XG4gICAgICBvbkRyYWdMZWF2ZT17KGV2ZW50KSA9PiB7XG4gICAgICAgIC8vIE1vdmluZyBvbnRvIGEgY2hpbGQgYWxzbyBmaXJlcyBkcmFnbGVhdmU7IG9ubHkgbGVhdmluZyB0aGUgcGFuZWwgZW5kcyB0aGUgZHJhZy5cbiAgICAgICAgY29uc3QgbmV4dCA9IGV2ZW50LnJlbGF0ZWRUYXJnZXQ7XG4gICAgICAgIGlmIChuZXh0IGluc3RhbmNlb2YgTm9kZSAmJiBldmVudC5jdXJyZW50VGFyZ2V0LmNvbnRhaW5zKG5leHQpKSByZXR1cm47XG4gICAgICAgIHNldERyYWdnaW5nKGZhbHNlKTtcbiAgICAgIH19XG4gICAgICBvbkRyb3A9eyhldmVudCkgPT4ge1xuICAgICAgICBldmVudC5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgICBzZXREcmFnZ2luZyhmYWxzZSk7XG4gICAgICAgIGF0dGFjaChpbWFnZUZpbGVzKGV2ZW50LmRhdGFUcmFuc2Zlci5maWxlcykpO1xuICAgICAgfX1cbiAgICA+XG4gICAgICB7ZHJhZ2dpbmcgJiYgKFxuICAgICAgICA8ZGl2IGNsYXNzTmFtZT1cInBvaW50ZXItZXZlbnRzLW5vbmUgYWJzb2x1dGUgaW5zZXQtMiB6LTEwIGZsZXggaXRlbXMtY2VudGVyIGp1c3RpZnktY2VudGVyIHJvdW5kZWQteGwgYm9yZGVyLTIgYm9yZGVyLWRhc2hlZCBib3JkZXItcHJpbWFyeSBiZy1iYWNrZ3JvdW5kLzgwIHRleHQtc20gZm9udC1tZWRpdW1cIj5cbiAgICAgICAgICB7aW1hZ2VzU3VwcG9ydGVkID8gXCLsnbTrr7jsp4Drpbwg64aT7Jy866m0IOyyqOu2gOuPvOyalFwiIDogXCLshKDtg53tlZwg66qo64247J2AIOydtOuvuOyngOulvCDsnb3sp4Ag66q77ZW07JqUXCJ9XG4gICAgICAgIDwvZGl2PlxuICAgICAgKX1cbiAgICAgIDxDaGF0SGlzdG9yeVxuICAgICAgICBtZXNzYWdlcz17bWVzc2FnZXN9XG4gICAgICAgIGhhc09sZGVyTWVzc2FnZXM9e2hhc09sZGVyTWVzc2FnZXN9XG4gICAgICAgIGxvYWRPbGRlck1lc3NhZ2VzPXtsb2FkT2xkZXJNZXNzYWdlc31cbiAgICAgICAgcmVuZGVyTWVzc2FnZT17KG1lc3NhZ2UsIGluZGV4KSA9PiAoXG4gICAgICAgICAgPD5cbiAgICAgICAgICAgIHt0YWtlbkluKFwiYmVmb3JlXCIsIG1lc3NhZ2UuaWQpLm1hcCgodGFrZW4pID0+IChcbiAgICAgICAgICAgICAgPERlbGl2ZXJlZE1lc3NhZ2VWaWV3IGtleT17dGFrZW4uaWR9IG1lc3NhZ2U9e3Rha2VufSAvPlxuICAgICAgICAgICAgKSl9XG4gICAgICAgICAgICA8TWVzc2FnZVZpZXdcbiAgICAgICAgICAgICAgbWVzc2FnZT17bWVzc2FnZX1cbiAgICAgICAgICAgICAgc3RyZWFtaW5nPXtnZW5lcmF0aW5nICYmIGluZGV4ID09PSBtZXNzYWdlcy5sZW5ndGggLSAxfVxuICAgICAgICAgICAgICBhd2FpdGluZ0FwcHJvdmFsPXthd2FpdGluZ0FwcHJvdmFsfVxuICAgICAgICAgICAgICB0YXNrcz17d29ya1RyYWNlLnRhc2tzfVxuICAgICAgICAgICAgICB0cmFjZUNvbm5lY3Rpb249e3dvcmtUcmFjZS5jb25uZWN0aW9ufVxuICAgICAgICAgICAgICByZWFkT25seT17cmVhZE9ubHl9XG4gICAgICAgICAgICAgIG9uUmVzdW1lVGFzaz17cmVzdW1lVGFza31cbiAgICAgICAgICAgICAgb25BcmNoaXZlVGFzaz17YXJjaGl2ZVRhc2t9XG4gICAgICAgICAgICAgIG9uRGVsZXRlVGFzaz17ZGVsZXRlVGFza31cbiAgICAgICAgICAgIC8+XG4gICAgICAgICAgICB7dGFrZW5JbihcImFmdGVyXCIsIG1lc3NhZ2UuaWQpLm1hcCgodGFrZW4pID0+IChcbiAgICAgICAgICAgICAgPERlbGl2ZXJlZE1lc3NhZ2VWaWV3IGtleT17dGFrZW4uaWR9IG1lc3NhZ2U9e3Rha2VufSAvPlxuICAgICAgICAgICAgKSl9XG4gICAgICAgICAgPC8+XG4gICAgICAgICl9XG4gICAgICA+XG4gICAgICAgIHt1bnBsYWNlZC5tYXAoKHRha2VuKSA9PiAoXG4gICAgICAgICAgPERlbGl2ZXJlZE1lc3NhZ2VWaWV3IGtleT17dGFrZW4uaWR9IG1lc3NhZ2U9e3Rha2VufSAvPlxuICAgICAgICApKX1cbiAgICAgICAgPFdvcmtmbG93QXJ0aWZhY3RQYW5lbFxuICAgICAgICAgIHN0YXRlPXtydW4ud29ya2Zsb3d9XG4gICAgICAgICAgZXhlY3V0aW9uPXtydW4uZXhlY3V0aW9ufVxuICAgICAgICAgIHByb3ZpZGVyUmV0cnk9e3J1bi5wcm92aWRlclJldHJ5fVxuICAgICAgICAgIGFjdGlvbnM9e3J1bi5hY3Rpb25zfVxuICAgICAgICAgIGJ1c3k9e2dlbmVyYXRpbmd9XG4gICAgICAgICAgZGlzYWJsZWQ9e211dGF0aW9uQmxvY2tlZH1cbiAgICAgICAgICBjb250cm9sbGluZz17cnVuLmNvbnRyb2xsaW5nfVxuICAgICAgICAgIG9uUGF1c2U9eygpID0+IHZvaWQgY29udHJvbEdvYWwoXCJwYXVzZVwiKX1cbiAgICAgICAgICBvblJlc3VtZT17KCkgPT4gdm9pZCBjb250cm9sR29hbChcInJlc3VtZVwiKX1cbiAgICAgICAgICBvblN0b3A9eygpID0+IHZvaWQgY29udHJvbEdvYWwoXCJzdG9wXCIpfVxuICAgICAgICAgIG9uUmV2aXNlPXsoKSA9PiB2b2lkIHJldmlzZVBsYW4oKX1cbiAgICAgICAgICBvbkV4ZWN1dGU9eygpID0+IHZvaWQgZXhlY3V0ZVBsYW4oKX1cbiAgICAgICAgICBib2FyZE9wZW49e2JvYXJkT3Blbn1cbiAgICAgICAgICBib2FyZD17XG4gICAgICAgICAgICA8V29ya2Zsb3dCb2FyZFxuICAgICAgICAgICAgICBwcm9qZWN0SWQ9e3Byb2plY3RJZH1cbiAgICAgICAgICAgICAgc2Vzc2lvbklkPXtzZXNzaW9uSWR9XG4gICAgICAgICAgICAgIGhvbGRlcj17aG9sZGVyfVxuICAgICAgICAgICAgICAvLyBCb2FyZCBlZGl0cyBuZWVkIHRoZSBzZXNzaW9uIGxlYXNlLCBub3QgYSBzaWduZWQtaW4gbW9kZWwuXG4gICAgICAgICAgICAgIGRpc2FibGVkPXtyZWFkT25seSB8fCBiYWNrZW5kUmVzdGFydFJlcXVpcmVkfVxuICAgICAgICAgICAgLz5cbiAgICAgICAgICB9XG4gICAgICAgIC8+XG4gICAgICAgIDxDaGF0QXBwcm92YWxzXG4gICAgICAgICAga2V5PXthcHByb3ZhbEJhdGNoS2V5fVxuICAgICAgICAgIHNlc3Npb25JZD17c2Vzc2lvbklkfVxuICAgICAgICAgIGhvbGRlcj17aG9sZGVyfVxuICAgICAgICAgIGFwcHJvdmFscz17YXBwcm92YWxzfVxuICAgICAgICAgIGluY29tcGxldGU9e2luY29tcGxldGVBcHByb3ZhbEJhdGNofVxuICAgICAgICAgIHN0YWxlPXtzdGFsZUFwcHJvdmFsQmF0Y2h9XG4gICAgICAgICAgcmV0cnlhYmxlPXtyZXRyeWFibGVBcHByb3ZhbEJhdGNofVxuICAgICAgICAgIGNvbnRpbnVhdGlvbkxvc3Q9e2NvbnRpbnVhdGlvblN0YXJ0RmFpbGVkfVxuICAgICAgICAgIGVycm9yQ291bnQ9e2ludGVycnVwdEVycm9ycy5sZW5ndGh9XG4gICAgICAgICAgZXJyb3JNZXNzYWdlPXthcHByb3ZhbEVycm9yTWVzc2FnZSA/PyBudWxsfVxuICAgICAgICAgIHJlYWRPbmx5PXtyZWFkT25seX1cbiAgICAgICAgICByZXN1bWluZz17cmVzdW1pbmd9XG4gICAgICAgICAgb25SZXNvbHZlPXsoZGVjaXNpb25zKSA9PlxuICAgICAgICAgICAgcmVzb2x2ZUludGVycnVwdHMoKGludGVycnVwdCkgPT4ge1xuICAgICAgICAgICAgICBjb25zdCBwZW5kaW5nID0gdG9QZW5kaW5nQXBwcm92YWwoaW50ZXJydXB0KTtcbiAgICAgICAgICAgICAgY29uc3QgZGVjaXNpb24gPSBkZWNpc2lvbnNbaW50ZXJydXB0LmlkXTtcbiAgICAgICAgICAgICAgaWYgKHBlbmRpbmcgIT09IG51bGwgJiYgZGVjaXNpb24gIT09IHVuZGVmaW5lZCkgcGVuZGluZy5hbnN3ZXIoZGVjaXNpb24pO1xuICAgICAgICAgICAgfSlcbiAgICAgICAgICB9XG4gICAgICAgICAgb25SZXRyeT17cmV0cnlJbnRlcnJ1cHRzfVxuICAgICAgICAgIG9uUmVzeW5jPXtvblJlc3luY31cbiAgICAgICAgICBvblByb2JsZW09eyhtZXNzYWdlKSA9PiBzZXROb3RpY2UocHJvYmxlbShtZXNzYWdlKSl9XG4gICAgICAgIC8+XG4gICAgICAgIDxVbmNlcnRhaW5SdW5zXG4gICAgICAgICAgc2Vzc2lvbklkPXtzZXNzaW9uSWR9XG4gICAgICAgICAgaG9sZGVyPXtob2xkZXJ9XG4gICAgICAgICAgcnVucz17cnVuLnVuY2VydGFpblJ1bnN9XG4gICAgICAgICAgcmVhZE9ubHk9e3JlYWRPbmx5fVxuICAgICAgICAgIG9uQ29udGludWVkPXsoKSA9PiB2b2lkIHJ1bi5yZWZyZXNoKCl9XG4gICAgICAgICAgb25Qcm9ibGVtPXsobWVzc2FnZSkgPT4gc2V0Tm90aWNlKHByb2JsZW0obWVzc2FnZSkpfVxuICAgICAgICAvPlxuICAgICAgICA8U3ViYWdlbnRQYW5lbFxuICAgICAgICAgIHNlc3Npb25JZD17c2Vzc2lvbklkfVxuICAgICAgICAgIGhvbGRlcj17aG9sZGVyfVxuICAgICAgICAgIGdlbmVyYXRpbmc9e2dlbmVyYXRpbmd9XG4gICAgICAgICAgcmVhZE9ubHk9e3JlYWRPbmx5fVxuICAgICAgICAvPlxuICAgICAgICB7c3RhdHVzID09PSBcInN1Ym1pdHRlZFwiICYmIChcbiAgICAgICAgICA8TWFya2VyIHJvbGU9XCJzdGF0dXNcIj5cbiAgICAgICAgICAgIDxNYXJrZXJJY29uPlxuICAgICAgICAgICAgICA8U3Bpbm5lciAvPlxuICAgICAgICAgICAgPC9NYXJrZXJJY29uPlxuICAgICAgICAgICAgPE1hcmtlckNvbnRlbnQ+7IOd6rCB7ZWY64qUIOykkeKApjwvTWFya2VyQ29udGVudD5cbiAgICAgICAgICA8L01hcmtlcj5cbiAgICAgICAgKX1cbiAgICAgICAgey8qIEJldHdlZW4gdG9vbCBjYWxscyBub3RoaW5nIHN0cmVhbXMsIHNvIHRoZSB0aHJlYWQgaXRzZWxmIHNheXMgdGhlIGFuc3dlciBnb2VzIG9uLiAqL31cbiAgICAgICAge2dlbmVyYXRpbmcgJiYgc3RhdHVzICE9PSBcInN1Ym1pdHRlZFwiICYmICF3YWl0aW5nRm9yQXBwcm92YWwgJiYgIWVuZHNXaXRoVGV4dCAmJiAoXG4gICAgICAgICAgPE1hcmtlciByb2xlPVwic3RhdHVzXCI+XG4gICAgICAgICAgICA8TWFya2VySWNvbj5cbiAgICAgICAgICAgICAgPFNwaW5uZXIgLz5cbiAgICAgICAgICAgIDwvTWFya2VySWNvbj5cbiAgICAgICAgICAgIDxNYXJrZXJDb250ZW50PuyekeyXhSDspJHigKY8L01hcmtlckNvbnRlbnQ+XG4gICAgICAgICAgPC9NYXJrZXI+XG4gICAgICAgICl9XG4gICAgICAgIHtlcnJvciAmJlxuICAgICAgICAgICFjb250aW51YXRpb25TdGFydEZhaWxlZCAmJlxuICAgICAgICAgICFjb250aW51YXRpb25SZWFjaGVkTmV4dEFwcHJvdmFsICYmXG4gICAgICAgICAgcnVuLm5vdGljZSA9PT0gbnVsbCAmJiAoXG4gICAgICAgICAgICA8QWxlcnQgdmFyaWFudD1cImRlc3RydWN0aXZlXCI+XG4gICAgICAgICAgICAgIDxBbGVydFRpdGxlPuydkeuLteydhCDrsJvsp4Ag66q77ZaI7Ja07JqUPC9BbGVydFRpdGxlPlxuICAgICAgICAgICAgICA8QWxlcnREZXNjcmlwdGlvbj5cbiAgICAgICAgICAgICAgICB7aXNBcGlFcnJvcihlcnJvcikgJiYgZXJyb3IuY29kZSA9PT0gXCJwcm92aWRlcl9hdXRoX3VuYXZhaWxhYmxlXCIgPyAoXG4gICAgICAgICAgICAgICAgICBcIuyduOymnSDsg4Htg5zrpbwg7ZmV7J247ZWgIOyImCDsl4bslrTsmpQuIOyeoOyLnCDtm4Qg64uk7IucIOyLnOuPhO2VtCDso7zshLjsmpQuXCJcbiAgICAgICAgICAgICAgICApIDogaXNBcGlFcnJvcihlcnJvcikgJiYgZXJyb3IuY29kZSA9PT0gXCJwcm92aWRlcl91bmF2YWlsYWJsZVwiID8gKFxuICAgICAgICAgICAgICAgICAgXCLshKDtg53tlZwg7KCc6rO17J6Q66W8IOyCrOyaqe2VoCDsiJgg7JeG7Ja07JqULiDsoJzqs7XsnpAg7ISk7KCV7J2EIO2ZleyduO2VtCDso7zshLjsmpQuXCJcbiAgICAgICAgICAgICAgICApIDogaXNBcGlFcnJvcihlcnJvcikgPyAoXG4gICAgICAgICAgICAgICAgICBlcnJvci5tZXNzYWdlXG4gICAgICAgICAgICAgICAgKSA6IChcbiAgICAgICAgICAgICAgICAgIDxSdW5GYWlsdXJlVGV4dCBlcnJvcj17ZXJyb3J9IC8+XG4gICAgICAgICAgICAgICAgKX1cbiAgICAgICAgICAgICAgPC9BbGVydERlc2NyaXB0aW9uPlxuICAgICAgICAgICAgPC9BbGVydD5cbiAgICAgICAgICApfVxuICAgICAgICB7IWdlbmVyYXRpbmcgJiYgIXdhaXRpbmdGb3JBcHByb3ZhbCAmJiBydW4ubm90aWNlICYmIDxSdW5Ob3RpY2VWaWV3IG5vdGljZT17cnVuLm5vdGljZX0gLz59XG4gICAgICA8L0NoYXRIaXN0b3J5PlxuXG4gICAgICA8ZGl2IGNsYXNzTmFtZT1cImJnLWJhY2tncm91bmQgcHgtNiBwdC0yIHBiLTRcIj5cbiAgICAgICAgPGRpdiBjbGFzc05hbWU9XCJteC1hdXRvIG1heC13LTN4bFwiPlxuICAgICAgICAgIHtzaG93bk5vdGljZSAmJiAoXG4gICAgICAgICAgICA8cFxuICAgICAgICAgICAgICBjbGFzc05hbWU9e2NuKFxuICAgICAgICAgICAgICAgIFwicHgtMSBwYi0xLjUgdGV4dC14c1wiLFxuICAgICAgICAgICAgICAgIHNob3duTm90aWNlLnRvbmUgPT09IFwicHJvYmxlbVwiID8gXCJ0ZXh0LWRlc3RydWN0aXZlXCIgOiBcInRleHQtbXV0ZWQtZm9yZWdyb3VuZFwiLFxuICAgICAgICAgICAgICApfVxuICAgICAgICAgICAgPlxuICAgICAgICAgICAgICB7c2hvd25Ob3RpY2UudGV4dH1cbiAgICAgICAgICAgIDwvcD5cbiAgICAgICAgICApfVxuICAgICAgICAgIHtsZWFzZS5zdGF0ZSA9PT0gXCJvdGhlclwiIHx8IGxlYXNlLnN0YXRlID09PSBcImZyZWVcIiA/IChcbiAgICAgICAgICAgIDxSZWFkT25seUJhciBsZWFzZT17bGVhc2V9IHJlZnVzZWQ9e3JlZnVzZWR9IG9uQ29udGludWU9e29uQ29udGludWV9IC8+XG4gICAgICAgICAgKSA6IChcbiAgICAgICAgICAgIDxDaGF0Q29tcG9zZXJcbiAgICAgICAgICAgICAgcmVmPXtjb21wb3NlcklucHV0fVxuICAgICAgICAgICAgICBkcmFmdD17ZHJhZnR9XG4gICAgICAgICAgICAgIG9uRHJhZnRDaGFuZ2U9e3NldERyYWZ0fVxuICAgICAgICAgICAgICBlZGl0aW5nSWQ9e2VkaXRpbmc/LmlkID8/IG51bGx9XG4gICAgICAgICAgICAgIHNsYXNoQ29udGV4dD17c2xhc2guY29udGV4dH1cbiAgICAgICAgICAgICAgZHJhZnRJbWFnZXM9e2RyYWZ0SW1hZ2VzfVxuICAgICAgICAgICAgICBxdWV1ZUl0ZW1zPXtxdWV1ZS5pdGVtc31cbiAgICAgICAgICAgICAgaW1hZ2VTZXR0aW5ncz17bWVkaWEuc2V0dGluZ3N9XG4gICAgICAgICAgICAgIGltYWdlSW50ZW50PXttZWRpYS5pbnRlbnR9XG4gICAgICAgICAgICAgIG9uVG9nZ2xlSW1hZ2VJbnRlbnQ9e21lZGlhLnRvZ2dsZUludGVudH1cbiAgICAgICAgICAgICAgZ2VuZXJhdGluZ0ltYWdlPXttZWRpYS5nZW5lcmF0aW5nfVxuICAgICAgICAgICAgICBnZW5lcmF0ZWRJbWFnZT17bWVkaWEuYXNzZXR9XG4gICAgICAgICAgICAgIGltYWdlc1N1cHBvcnRlZD17aW1hZ2VzU3VwcG9ydGVkfVxuICAgICAgICAgICAgICBtdXRhdGlvbkJsb2NrZWQ9e211dGF0aW9uQmxvY2tlZH1cbiAgICAgICAgICAgICAgZ2VuZXJhdGluZz17Z2VuZXJhdGluZ31cbiAgICAgICAgICAgICAgd2FpdGluZ0ZvckFwcHJvdmFsPXt3YWl0aW5nRm9yQXBwcm92YWx9XG4gICAgICAgICAgICAgIGNhblNlbmQ9e2NhblNlbmR9XG4gICAgICAgICAgICAgIGNvbXBvc2VyTW9kZT17Y29tcG9zZXJNb2RlfVxuICAgICAgICAgICAgICBydW49e3J1bn1cbiAgICAgICAgICAgICAgb25TdWJtaXQ9eyhtb2RlKSA9PiB2b2lkIHN1Ym1pdChtb2RlKX1cbiAgICAgICAgICAgICAgb25BdHRhY2g9e2F0dGFjaH1cbiAgICAgICAgICAgICAgb25FZGl0UXVldWVkPXtzdGFydEVkaXR9XG4gICAgICAgICAgICAgIG9uUmVtb3ZlUXVldWVkPXsobWVzc2FnZSkgPT4gdm9pZCByZW1vdmVRdWV1ZWQobWVzc2FnZSl9XG4gICAgICAgICAgICAgIG9uQ29uZmlybVF1ZXVlZD17KG1lc3NhZ2UpID0+IHZvaWQgY29uZmlybVF1ZXVlZChtZXNzYWdlKX1cbiAgICAgICAgICAgICAgb25GaW5pc2hFZGl0PXsoKSA9PiB2b2lkIGZpbmlzaEVkaXQoXCJyZW1vdmVcIil9XG4gICAgICAgICAgICAgIG9uUGlja1F1ZXVlZD17cGlja1F1ZXVlZH1cbiAgICAgICAgICAgICAgb25DYW5jZWw9eygpID0+IHZvaWQgY2FuY2VsKCl9XG4gICAgICAgICAgICAgIG9uQ2xlYXI9eygpID0+IHtcbiAgICAgICAgICAgICAgICBzZXREcmFmdChcIlwiKTtcbiAgICAgICAgICAgICAgICBkcmFmdEltYWdlcy5jbGVhcigpO1xuICAgICAgICAgICAgICAgIG1lZGlhLmNsZWFySW50ZW50KCk7XG4gICAgICAgICAgICAgICAgc2V0Tm90aWNlKG51bGwpO1xuICAgICAgICAgICAgICB9fVxuICAgICAgICAgICAgICBvbldvcmtmbG93UGhhc2U9eyhwaGFzZSkgPT4gdm9pZCBjaGFuZ2VXb3JrZmxvd1BoYXNlKHBoYXNlKX1cbiAgICAgICAgICAgIC8+XG4gICAgICAgICAgKX1cbiAgICAgICAgICB7Y29udGV4dCAmJiAoXG4gICAgICAgICAgICA8ZGl2IGNsYXNzTmFtZT1cImZsZXgganVzdGlmeS1lbmQgcHgtMSBwdC0xLjVcIj5cbiAgICAgICAgICAgICAgPENvbnRleHRNZXRlciBjb250ZXh0PXtjb250ZXh0fSAvPlxuICAgICAgICAgICAgPC9kaXY+XG4gICAgICAgICAgKX1cbiAgICAgICAgPC9kaXY+XG4gICAgICA8L2Rpdj5cbiAgICA8L2Rpdj5cbiAgKTtcbn1cbiJdLCJmaWxlIjoiL1VzZXJzL2NyZWVqZWUvZXRjL2NvbnRleHQtZ2VuZXJhY3RpdmUtYWdlbnQvYXBwcy9hZ2VudC9hcHAvZW50cnkvY2hhdC9jaGF0LXBhbmVsLnRzeCJ9