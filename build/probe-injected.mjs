import { createHotContext as __vite__createHotContext } from "/@vite/client";import.meta.hot = __vite__createHotContext("/app/entry/chat/message.tsx");const useState = __vite__cjsImport8_react["useState"];const _jsxDEV = __vite__cjsImport16_react_jsxDevRuntime["jsxDEV"];import RefreshRuntime from "/@id/__x00__virtual:react-router/hmr-runtime";const inWebWorker = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;let prevRefreshReg;let prevRefreshSig;if (import.meta.hot && !inWebWorker) {  if (!window.__vite_plugin_react_preamble_installed__) {    throw new Error(      "React Router Vite plugin can't detect preamble. Something is wrong."    );  }  prevRefreshReg = window.$RefreshReg$;  prevRefreshSig = window.$RefreshSig$;  window.$RefreshReg$ = (type, id) => {    RefreshRuntime.register(type, "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/message.tsx" + " " + id)  };  window.$RefreshSig$ = RefreshRuntime.createSignatureFunctionForTransform;}var _s = $RefreshSig$(),
  _s2 = $RefreshSig$();
import { Effect } from "/node_modules/.vite/deps/effect.js?v=3e30f9a2";
import { runUiEffect, uiPromise } from "/app/entry/shared/ui-effect.ts";
import { isTruthy } from "/app/truthy.ts";
import { SchemaTransformation } from "/node_modules/.vite/deps/effect.js?v=3e30f9a2";
import { DateTime, Option, Schema } from "/node_modules/.vite/deps/effect.js?v=3e30f9a2";
import { BotIcon, ChevronRightIcon, Clock3Icon, WrenchIcon } from "/node_modules/.vite/deps/lucide-react.js?v=3e30f9a2";
import __vite__cjsImport8_react from "/node_modules/.vite/deps/react.js?v=3e30f9a2";
import { Badge } from "/app/components/ui/badge.tsx";
import { Button } from "/app/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "/app/components/ui/collapsible.tsx";
import { attachmentIdOf, attachmentUrl } from "/@fs/Users/creejee/etc/context-generactive-agent/packages/memory-agent/src/tools/definitions.ts";
import { DrawingPicture, UserMessageBody } from "/app/entry/chat/images.tsx";
import { Markdown } from "/app/entry/chat/markdown.tsx";
import { taskForToolCall } from "/app/entry/session/work-trace.ts";
var _jsxFileName = "/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/message.tsx";
import __vite__cjsImport16_react_jsxDevRuntime from "/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=3e30f9a2";
const toolLabels = {
  find_memory: "기억 검색",
  read_evidence: "원문 읽기",
  trace_evidence: "근거 추적",
  list_files: "파일 목록",
  search_files: "파일 내용 검색",
  read_file: "파일 읽기",
  write_file: "파일 쓰기",
  edit_file: "파일 편집",
  delete_file: "파일 삭제",
  list_outside_files: "프로젝트 밖 파일 목록",
  read_outside_file: "프로젝트 밖 파일 읽기",
  search_outside_file: "프로젝트 밖 파일 검색",
  // Calls recorded before shell skills replaced it.
  run_shell: "셸 실행",
  save_shell_skill: "셸 스킬 저장",
  run_skill: "셸 스킬 실행",
  write_outside_file: "프로젝트 밖 파일 쓰기",
  delete_outside_file: "프로젝트 밖 파일 삭제",
  kagi_search: "웹 검색",
  kagi_extract: "웹 페이지 읽기",
  read_skill: "skill 읽기",
  run_subagent: "서브에이전트 실행",
  message_subagent: "서브에이전트에게 메시지 보내기",
  delegate_to_agent: "외부 에이전트에게 맡기기"
};
/** Built-in tools by their label; MCP tools (`mcp_<server>__<tool>`) as "MCP server · tool". */
function toolLabel(name) {
  const mcp = /^mcp_([A-Za-z0-9_-]+?)__(.+)$/.exec(name);
  return Object.entries(toolLabels).find(([tool]) => tool === name)?.[1] ?? (isTruthy(mcp) ? `MCP ${mcp[1]} · ${mcp[2]}` : name);
}
function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
function resultText(result) {
  return Array.isArray(result.content) ? result.content.map(part => part.type === "text" ? part.content : `[${part.type}]`).join("") : result.content;
}
/**
* What a result says happened. A declined approval and a call the permission review refused are
* returned as ordinary results, so their content decides, not the transport state.
*/
const RefusedResult = Schema.Union([Schema.fromJsonString(Schema.Struct({
  approved: Schema.Literal(false)
})).pipe(Schema.decodeTo(Schema.Literal("denied"), SchemaTransformation.transform({
  decode: () => "denied",
  encode: () => ({
    approved: false
  })
}))), Schema.fromJsonString(Schema.Struct({
  error: Schema.String.pipe(Schema.check(Schema.isStartingWith("blocked_by_permission_review")))
})).pipe(Schema.decodeTo(Schema.Literal("blocked"), SchemaTransformation.transform({
  decode: () => "blocked",
  encode: () => ({
    error: "blocked_by_permission_review"
  })
})))]);
const decodeRefusal = Schema.decodeUnknownOption(RefusedResult);
/** A write_file / edit_file result that carries a picture of the SVG it wrote. */
const decodeDrawing = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  path: Schema.String,
  preview: Schema.Struct({
    attachmentId: Schema.String
  })
})));
/** The picture to show for a result, when it is one of this app's stored images. */
function drawingOf(result) {
  if (!isTruthy(result)) return null;
  const drawing = Option.getOrUndefined(decodeDrawing(resultText(result)));
  if (!(drawing !== undefined)) return null;
  const url = attachmentUrl(drawing.preview.attachmentId);
  return isTruthy(attachmentIdOf(url)) ? {
    url,
    path: drawing.path
  } : null;
}
function callStatus(call, result, awaitingApproval) {
  if (!isTruthy(result)) return awaitingApproval || call.state === "approval-requested" ? {
    kind: "awaiting-approval"
  } : {
    kind: "running"
  };
  const refusal = Option.getOrUndefined(decodeRefusal(resultText(result)));
  if (isTruthy(refusal)) return {
    kind: refusal
  };
  return result.state === "error" ? {
    kind: "failed"
  } : {
    kind: "completed"
  };
}
function StatusBadge({
  status
}) {
  switch (status.kind) {
    case "running":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "outline",
        children: "실행 중"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 149,
        columnNumber: 14
      }, this);
    case "awaiting-approval":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "outline",
        children: "승인 대기"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 151,
        columnNumber: 14
      }, this);
    case "completed":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "secondary",
        children: "완료"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 153,
        columnNumber: 14
      }, this);
    case "failed":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "destructive",
        children: "실패"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 155,
        columnNumber: 14
      }, this);
    case "denied":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "destructive",
        children: "거부됨"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 157,
        columnNumber: 14
      }, this);
    case "blocked":
      return /* @__PURE__ */_jsxDEV(Badge, {
        variant: "destructive",
        children: "자동 검토로 막힘"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 159,
        columnNumber: 14
      }, this);
  }
}
_c = StatusBadge;
const activeTaskStatuses = ["queued", "running", "waiting", "blocked", "resuming"];
function elapsed(task) {
  const milliseconds = Math.max(0, (activeTaskStatuses.includes(task.status) ? DateTime.toEpochMillis(DateTime.nowUnsafe()) : task.updatedAt) - task.createdAt);
  const seconds = Math.round(milliseconds / 1e3);
  if (seconds < 60) return `${Math.max(1, seconds)}초`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}분` : `${Math.round(minutes / 60)}시간`;
}
function taskStatus(task) {
  switch (task.status) {
    case "queued":
      return {
        label: "대기 중",
        variant: "outline"
      };
    case "running":
      return {
        label: "실행 중",
        variant: "outline"
      };
    case "waiting":
      return {
        label: "승인 대기",
        variant: "outline"
      };
    case "blocked":
      return {
        label: "확인 필요",
        variant: "destructive"
      };
    case "interrupted":
      return {
        label: "중단됨",
        variant: "destructive"
      };
    case "resumable":
      return {
        label: "재개 가능",
        variant: "destructive"
      };
    case "resuming":
      return {
        label: "새 실행으로 재개 중",
        variant: "outline"
      };
    case "completed":
      return {
        label: "완료",
        variant: "secondary"
      };
    case "failed":
      return {
        label: "실패",
        variant: "destructive"
      };
    case "cancelled":
      return {
        label: "중단됨",
        variant: "destructive"
      };
    case "archived":
      return {
        label: "보관됨",
        variant: "secondary"
      };
    case "deleted":
      return {
        label: "삭제됨",
        variant: "secondary"
      };
  }
}
const archivableTaskStatuses = ["queued", "running", "waiting", "blocked", "interrupted", "resumable", "resuming", "completed", "failed", "cancelled"];
function TaskSummaryCard({
  task,
  connection,
  readOnly,
  onResume,
  onArchive,
  onDelete
}) {
  _s();
  const status = taskStatus(task);
  const active = activeTaskStatuses.includes(task.status);
  const [resumeState, setResumeState] = useState("idle");
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const resume = confirmUncertain => runUiEffect(Effect.gen(function* () {
    setResumeState("requesting");
    const result = yield* uiPromise(() => onResume(task, confirmUncertain));
    if (result.status === "queued") return setResumeState("queued");
    if (result.status === "blocked" && result.reason === "uncertain_side_effect") return setResumeState("confirm-uncertain");
    setResumeState("failed");
  }));
  const [archiveState, setArchiveState] = useState("idle");
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const archive = () => runUiEffect(Effect.gen(function* () {
    setArchiveState("requesting");
    const result = yield* uiPromise(() => onArchive(task));
    setArchiveState(result.status === "archived" ? "idle" : "failed");
  }));
  const [deleteState, setDeleteState] = useState("idle");
  // Promise/async-iterator boundary for the native SDK caller; domain Effects run in the caller runtime.
  const remove = () => runUiEffect(Effect.gen(function* () {
    if (!window.confirm("이 작업의 transcript·checkpoint·locator를 삭제할까요? 채택된 project memory와 provenance는 유지돼요.")) return;
    setDeleteState("requesting");
    const result = yield* uiPromise(() => onDelete(task));
    setDeleteState(result.status === "deleted" ? "idle" : "failed");
  }));
  const openTrace = () => window.dispatchEvent(new CustomEvent("work-trace:open", {
    detail: {
      taskId: task.id
    }
  }));
  return /* @__PURE__ */_jsxDEV("section", {
    className: "min-w-72 rounded-lg border bg-muted/30 px-3 py-2.5",
    "aria-label": `서브에이전트 작업: ${task.title}`,
    children: [/* @__PURE__ */_jsxDEV("div", {
      className: "flex items-center gap-2",
      children: [/* @__PURE__ */_jsxDEV(BotIcon, {
        className: "size-4 text-muted-foreground",
        "aria-hidden": true
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 304,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        className: "min-w-0 truncate font-medium",
        children: task.agentName ?? "서브에이전트"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 305,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV(Badge, {
        className: "ml-auto shrink-0",
        variant: status.variant,
        children: status.label
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 306,
        columnNumber: 9
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 303,
      columnNumber: 7
    }, this), /* @__PURE__ */_jsxDEV("p", {
      className: "mt-1.5 line-clamp-2 text-sm",
      children: task.request
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 310,
      columnNumber: 7
    }, this), /* @__PURE__ */_jsxDEV("div", {
      className: "mt-2 flex items-center gap-1.5 text-xs text-muted-foreground",
      children: [/* @__PURE__ */_jsxDEV(Clock3Icon, {
        className: "size-3.5",
        "aria-hidden": true
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 312,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        children: elapsed(task)
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 313,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        "aria-hidden": true,
        children: "·"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 314,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        className: "min-w-0 truncate",
        children: active && connection !== "live" ? "실행 상태에 다시 연결 중" : task.latestActivity ?? "작업 기록을 준비하는 중"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 315,
        columnNumber: 9
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 311,
      columnNumber: 7
    }, this), task.latestResumedFromAttemptId && /* @__PURE__ */_jsxDEV("p", {
      className: "mt-1 text-xs text-muted-foreground",
      children: "이전 실행에서 새 attempt로 재개됨"
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 322,
      columnNumber: 9
    }, this), task.status === "resumable" && /* @__PURE__ */_jsxDEV("p", {
      className: "mt-1 text-xs text-destructive",
      children: "실행 연결이 소실됐어요. checkpoint에서 새 attempt로 재개할 수 있어요."
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 325,
      columnNumber: 9
    }, this), resumeState === "confirm-uncertain" && /* @__PURE__ */_jsxDEV("p", {
      className: "mt-1 text-xs text-destructive",
      children: "완료 여부가 불확실한 도구가 있어요. 중복 side effect 가능성을 확인해야 해요."
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 330,
      columnNumber: 9
    }, this), resumeState === "failed" && /* @__PURE__ */_jsxDEV("p", {
      className: "mt-1 text-xs text-destructive",
      children: "최신 상태에서 재개할 수 없어요."
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 335,
      columnNumber: 9
    }, this), /* @__PURE__ */_jsxDEV("div", {
      className: "mt-2 flex items-center justify-end gap-1",
      children: [task.status === "resumable" && task.latestAttemptId && /* @__PURE__ */_jsxDEV(Button, {
        type: "button",
        size: "xs",
        variant: resumeState === "confirm-uncertain" ? "destructive" : "outline",
        disabled: readOnly || resumeState === "requesting" || resumeState === "queued",
        onClick: () => void resume(resumeState === "confirm-uncertain"),
        children: resumeState === "requesting" ? "요청 중" : resumeState === "queued" ? "재개 요청됨" : resumeState === "confirm-uncertain" ? "위험 확인 후 재개" : "재개"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 339,
        columnNumber: 11
      }, this), archivableTaskStatuses.includes(task.status) && /* @__PURE__ */_jsxDEV(Button, {
        type: "button",
        size: "xs",
        variant: "ghost",
        disabled: readOnly || archiveState === "requesting",
        onClick: () => void archive(),
        children: archiveState === "requesting" ? "보관 중" : archiveState === "failed" ? "보관 재시도" : "보관"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 356,
        columnNumber: 11
      }, this), task.status !== "deleted" && /* @__PURE__ */_jsxDEV(Button, {
        type: "button",
        size: "xs",
        variant: "destructive",
        disabled: readOnly || deleteState === "requesting",
        onClick: () => void remove(),
        children: deleteState === "requesting" ? "삭제 중" : deleteState === "failed" ? "삭제 재시도" : "삭제"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 371,
        columnNumber: 11
      }, this), /* @__PURE__ */_jsxDEV(Button, {
        type: "button",
        size: "xs",
        variant: "ghost",
        onClick: openTrace,
        children: "Work Trace에서 보기"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 385,
        columnNumber: 9
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 337,
      columnNumber: 7
    }, this)]
  }, void 0, true, {
    fileName: _jsxFileName,
    lineNumber: 299,
    columnNumber: 5
  }, this);
}
_s(TaskSummaryCard, "qgdsLk1BpUxV9U2NgkuU68W61Y0=");
_c2 = TaskSummaryCard;
function ToolCallView({
  call,
  result,
  awaitingApproval,
  task,
  traceConnection,
  readOnly,
  onResumeTask,
  onArchiveTask,
  onDeleteTask
}) {
  const drawing = drawingOf(result);
  return /* @__PURE__ */_jsxDEV("div", {
    className: "flex flex-col gap-1.5",
    children: [task !== undefined ? /* @__PURE__ */_jsxDEV(TaskSummaryCard, {
      task,
      connection: traceConnection,
      readOnly,
      onResume: onResumeTask,
      onArchive: onArchiveTask,
      onDelete: onDeleteTask
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 418,
      columnNumber: 9
    }, this) : /* @__PURE__ */_jsxDEV(ToolCallCard, {
      call,
      result,
      awaitingApproval
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 427,
      columnNumber: 9
    }, this), drawing && /* @__PURE__ */_jsxDEV(DrawingPicture, {
      url: drawing.url,
      path: drawing.path
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 430,
      columnNumber: 19
    }, this)]
  }, void 0, true, {
    fileName: _jsxFileName,
    lineNumber: 416,
    columnNumber: 5
  }, this);
}
_c3 = ToolCallView;
function ToolCallCard({
  call,
  result,
  awaitingApproval
}) {
  _s2();
  const [open, setOpen] = useState(false);
  return /* @__PURE__ */_jsxDEV(Collapsible, {
    open,
    onOpenChange: setOpen,
    className: "rounded-md border bg-muted/30 text-xs",
    children: [/* @__PURE__ */_jsxDEV(CollapsibleTrigger, {
      className: "group cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring flex w-full items-center gap-2 px-2.5 py-1.5 text-left",
      children: [/* @__PURE__ */_jsxDEV(ChevronRightIcon, {
        className: "size-3.5 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 452,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV(WrenchIcon, {
        className: "size-3.5 text-muted-foreground"
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 453,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        className: "font-medium",
        children: toolLabel(call.name)
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 454,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("code", {
        className: "text-muted-foreground",
        children: call.name
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 455,
        columnNumber: 9
      }, this), /* @__PURE__ */_jsxDEV("span", {
        className: "ml-auto",
        children: /* @__PURE__ */_jsxDEV(StatusBadge, {
          status: callStatus(call, result, awaitingApproval)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 457,
          columnNumber: 11
        }, this)
      }, void 0, false, {
        fileName: _jsxFileName,
        lineNumber: 456,
        columnNumber: 9
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 451,
      columnNumber: 7
    }, this), /* @__PURE__ */_jsxDEV(CollapsibleContent, {
      className: "space-y-2 border-t px-2.5 py-2",
      children: [/* @__PURE__ */_jsxDEV("div", {
        children: [/* @__PURE__ */_jsxDEV("div", {
          className: "mb-1 text-muted-foreground",
          children: "인자"
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 462,
          columnNumber: 11
        }, this), /* @__PURE__ */_jsxDEV("pre", {
          className: "max-h-48 overflow-auto rounded bg-background p-2 whitespace-pre-wrap break-all",
          children: pretty(call.arguments)
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 463,
          columnNumber: 11
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 461,
        columnNumber: 9
      }, this), result && /* @__PURE__ */_jsxDEV("div", {
        children: [/* @__PURE__ */_jsxDEV("div", {
          className: "mb-1 text-muted-foreground",
          children: "결과"
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 469,
          columnNumber: 13
        }, this), /* @__PURE__ */_jsxDEV("pre", {
          className: "max-h-72 overflow-auto rounded bg-background p-2 whitespace-pre-wrap break-all",
          children: pretty(resultText(result))
        }, void 0, false, {
          fileName: _jsxFileName,
          lineNumber: 470,
          columnNumber: 13
        }, this)]
      }, void 0, true, {
        fileName: _jsxFileName,
        lineNumber: 468,
        columnNumber: 11
      }, this)]
    }, void 0, true, {
      fileName: _jsxFileName,
      lineNumber: 460,
      columnNumber: 7
    }, this)]
  }, void 0, true, {
    fileName: _jsxFileName,
    lineNumber: 446,
    columnNumber: 5
  }, this);
}
/**
* One chat message. Assistant text renders as Markdown (`streaming` while it is still arriving);
* user text stays exactly as typed. Tool calls show what was looked up and what came back.
*/
/**
* A message the running answer took in (steered, or at a tool call). It shows where the saved
* conversation will have it, until the run ends and the conversation is read again.
*/
_s2(ToolCallCard, "xG1TONbKtDWtdOTrXaTAsNhPg/Q=");
_c4 = ToolCallCard;
export function DeliveredMessageView({
  message
}) {
  const images = message.attachmentIds.map((id, index) => ({
    number: index + 1,
    url: attachmentUrl(id)
  }));
  return /* @__PURE__ */_jsxDEV(UserMessageBody, {
    text: message.text,
    images
  }, void 0, false, {
    fileName: _jsxFileName,
    lineNumber: 493,
    columnNumber: 10
  }, this);
}
_c5 = DeliveredMessageView;
export function MessageView({
  message,
  streaming,
  awaitingApproval,
  tasks,
  traceConnection,
  readOnly,
  onResumeTask,
  onArchiveTask,
  onDeleteTask
}) {
  const isUser = message.role === "user";
  globalThis.__uiProbe && globalThis.__uiProbe.render("MessageView", message.id);
  if (isUser) {
    const text = message.parts.flatMap(part => part.type === "text" ? [part.content] : []).join("");
    // Only our own attachments are shown; an image part pointing elsewhere is not loaded.
    const images = message.parts.flatMap(part => part.type === "image" && part.source.type === "url" && isTruthy(attachmentIdOf(part.source.value)) ? [part.source.value] : []).map((url, index) => ({
      number: index + 1,
      url
    }));
    return /* @__PURE__ */_jsxDEV(UserMessageBody, {
      text,
      images
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 534,
      columnNumber: 12
    }, this);
  }
  return /* @__PURE__ */_jsxDEV("div", {
    className: "flex justify-start",
    children: /* @__PURE__ */_jsxDEV("div", {
      className: "flex max-w-[85%] flex-col gap-2 text-sm/relaxed",
      children: message.parts.map((part, index) => {
        if (part.type === "thinking") return /* @__PURE__ */_jsxDEV(Collapsible, {
          children: [/* @__PURE__ */_jsxDEV(CollapsibleTrigger, {
            className: "group cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring flex items-center gap-2 text-muted-foreground",
            children: [/* @__PURE__ */_jsxDEV(ChevronRightIcon, {
              className: "size-4 transition-transform group-data-[panel-open]:rotate-90"
            }, void 0, false, {
              fileName: _jsxFileName,
              lineNumber: 545,
              columnNumber: 19
            }, this), streaming && index === message.parts.length - 1 ? "추론 중" : "추론 내용"]
          }, void 0, true, {
            fileName: _jsxFileName,
            lineNumber: 544,
            columnNumber: 17
          }, this), /* @__PURE__ */_jsxDEV(CollapsibleContent, {
            className: "mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words text-muted-foreground",
            children: part.content
          }, void 0, false, {
            fileName: _jsxFileName,
            lineNumber: 548,
            columnNumber: 17
          }, this)]
        }, `thinking-${index}`, true, {
          fileName: _jsxFileName,
          lineNumber: 543,
          columnNumber: 15
        }, this);
        if (part.type === "text") return /* @__PURE__ */_jsxDEV(Markdown, {
          text: part.content,
          streaming
        }, `text-${index}`, false, {
          fileName: _jsxFileName,
          lineNumber: 554,
          columnNumber: 20
        }, this);
        if (part.type === "tool-call") return /* @__PURE__ */_jsxDEV(ToolCallView, {
          call: part,
          result: message.parts.findLast(result => result.type === "tool-result" && result.toolCallId === part.id),
          awaitingApproval: awaitingApproval.includes(part.id),
          task: taskForToolCall(tasks, part.id),
          traceConnection,
          readOnly,
          onResumeTask,
          onArchiveTask,
          onDeleteTask
        }, `tool-${part.id}`, false, {
          fileName: _jsxFileName,
          lineNumber: 557,
          columnNumber: 15
        }, this);
        return null;
      })
    }, void 0, false, {
      fileName: _jsxFileName,
      lineNumber: 539,
      columnNumber: 7
    }, this)
  }, void 0, false, {
    fileName: _jsxFileName,
    lineNumber: 538,
    columnNumber: 5
  }, this);
}
_c6 = MessageView;
var _c, _c2, _c3, _c4, _c5, _c6;
$RefreshReg$(_c, "StatusBadge");
$RefreshReg$(_c2, "TaskSummaryCard");
$RefreshReg$(_c3, "ToolCallView");
$RefreshReg$(_c4, "ToolCallCard");
$RefreshReg$(_c5, "DeliveredMessageView");
$RefreshReg$(_c6, "MessageView");
if (import.meta.hot && !inWebWorker) {
  window.$RefreshReg$ = prevRefreshReg;
  window.$RefreshSig$ = prevRefreshSig;
  RefreshRuntime.__hmr_import(import.meta.url).then((currentExports) => {
    RefreshRuntime.registerExportsForReactRefresh("/Users/creejee/etc/context-generactive-agent/apps/agent/app/entry/chat/message.tsx", currentExports);
    import.meta.hot.accept((nextExports) => {
      if (!nextExports) return;
      undefined && window.__reactRouterRouteModuleUpdates.set(undefined, nextExports);
      const invalidateMessage = RefreshRuntime.validateRefreshBoundaryAndEnqueueUpdate(currentExports, nextExports, []);
      if (invalidateMessage) import.meta.hot.invalidate(invalidateMessage);
    });
  });
}
//# sourceMappingURL=data:application/json;base64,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O0FBQUFDLFlBQUEsQ0FBQTNGLEVBQUE7QUFBQTJGLFlBQUEsQ0FBQWxDLEdBQUE7QUFBQWtDLFlBQUEsQ0FBQTNCLEdBQUE7QUFBQTJCLFlBQUEsQ0FBQXJCLEdBQUE7QUFBQXFCLFlBQUEsQ0FBQWQsR0FBQTtBQUFBYyxZQUFBLENBQUFELEdBQUEiLCJuYW1lcyI6WyJFZmZlY3QiLCJydW5VaUVmZmVjdCIsInVpUHJvbWlzZSIsImlzVHJ1dGh5IiwiU2NoZW1hVHJhbnNmb3JtYXRpb24iLCJEYXRlVGltZSIsIk9wdGlvbiIsIlNjaGVtYSIsIkJvdEljb24iLCJDaGV2cm9uUmlnaHRJY29uIiwiQ2xvY2szSWNvbiIsIldyZW5jaEljb24iLCJ1c2VTdGF0ZSIsIkJhZGdlIiwiQnV0dG9uIiwiQ29sbGFwc2libGUiLCJDb2xsYXBzaWJsZUNvbnRlbnQiLCJDb2xsYXBzaWJsZVRyaWdnZXIiLCJhdHRhY2htZW50SWRPZiIsImF0dGFjaG1lbnRVcmwiLCJEcmF3aW5nUGljdHVyZSIsIlVzZXJNZXNzYWdlQm9keSIsIk1hcmtkb3duIiwidGFza0ZvclRvb2xDYWxsIiwidG9vbExhYmVscyIsImZpbmRfbWVtb3J5IiwicmVhZF9ldmlkZW5jZSIsInRyYWNlX2V2aWRlbmNlIiwibGlzdF9maWxlcyIsInNlYXJjaF9maWxlcyIsInJlYWRfZmlsZSIsIndyaXRlX2ZpbGUiLCJlZGl0X2ZpbGUiLCJkZWxldGVfZmlsZSIsImxpc3Rfb3V0c2lkZV9maWxlcyIsInJlYWRfb3V0c2lkZV9maWxlIiwic2VhcmNoX291dHNpZGVfZmlsZSIsInJ1bl9zaGVsbCIsInNhdmVfc2hlbGxfc2tpbGwiLCJydW5fc2tpbGwiLCJ3cml0ZV9vdXRzaWRlX2ZpbGUiLCJkZWxldGVfb3V0c2lkZV9maWxlIiwia2FnaV9zZWFyY2giLCJrYWdpX2V4dHJhY3QiLCJyZWFkX3NraWxsIiwicnVuX3N1YmFnZW50IiwibWVzc2FnZV9zdWJhZ2VudCIsImRlbGVnYXRlX3RvX2FnZW50IiwidG9vbExhYmVsIiwibmFtZSIsIm1jcCIsImV4ZWMiLCJPYmplY3QiLCJlbnRyaWVzIiwiZmluZCIsInRvb2wiLCJwcmV0dHkiLCJ0ZXh0IiwiSlNPTiIsInN0cmluZ2lmeSIsInBhcnNlIiwicmVzdWx0VGV4dCIsInJlc3VsdCIsIkFycmF5IiwiaXNBcnJheSIsImNvbnRlbnQiLCJtYXAiLCJwYXJ0IiwidHlwZSIsImpvaW4iLCJSZWZ1c2VkUmVzdWx0IiwiVW5pb24iLCJmcm9tSnNvblN0cmluZyIsIlN0cnVjdCIsImFwcHJvdmVkIiwiTGl0ZXJhbCIsInBpcGUiLCJkZWNvZGVUbyIsInRyYW5zZm9ybSIsImRlY29kZSIsImVuY29kZSIsImVycm9yIiwiU3RyaW5nIiwiY2hlY2siLCJpc1N0YXJ0aW5nV2l0aCIsImRlY29kZVJlZnVzYWwiLCJkZWNvZGVVbmtub3duT3B0aW9uIiwiZGVjb2RlRHJhd2luZyIsInBhdGgiLCJwcmV2aWV3IiwiYXR0YWNobWVudElkIiwiZHJhd2luZ09mIiwiZHJhd2luZyIsImdldE9yVW5kZWZpbmVkIiwidW5kZWZpbmVkIiwidXJsIiwiY2FsbFN0YXR1cyIsImNhbGwiLCJhd2FpdGluZ0FwcHJvdmFsIiwic3RhdGUiLCJraW5kIiwicmVmdXNhbCIsIlN0YXR1c0JhZGdlIiwic3RhdHVzIiwiX2pzeERFViIsInZhcmlhbnQiLCJfYyIsImFjdGl2ZVRhc2tTdGF0dXNlcyIsImVsYXBzZWQiLCJ0YXNrIiwibWlsbGlzZWNvbmRzIiwiTWF0aCIsIm1heCIsImluY2x1ZGVzIiwidG9FcG9jaE1pbGxpcyIsIm5vd1Vuc2FmZSIsInVwZGF0ZWRBdCIsImNyZWF0ZWRBdCIsInNlY29uZHMiLCJyb3VuZCIsIm1pbnV0ZXMiLCJ0YXNrU3RhdHVzIiwibGFiZWwiLCJhcmNoaXZhYmxlVGFza1N0YXR1c2VzIiwiVGFza1N1bW1hcnlDYXJkIiwiY29ubmVjdGlvbiIsInJlYWRPbmx5Iiwib25SZXN1bWUiLCJvbkFyY2hpdmUiLCJvbkRlbGV0ZSIsIl9zIiwiYWN0aXZlIiwicmVzdW1lU3RhdGUiLCJzZXRSZXN1bWVTdGF0ZSIsInJlc3VtZSIsImNvbmZpcm1VbmNlcnRhaW4iLCJnZW4iLCJyZWFzb24iLCJhcmNoaXZlU3RhdGUiLCJzZXRBcmNoaXZlU3RhdGUiLCJhcmNoaXZlIiwiZGVsZXRlU3RhdGUiLCJzZXREZWxldGVTdGF0ZSIsInJlbW92ZSIsIndpbmRvdyIsImNvbmZpcm0iLCJvcGVuVHJhY2UiLCJkaXNwYXRjaEV2ZW50IiwiQ3VzdG9tRXZlbnQiLCJkZXRhaWwiLCJ0YXNrSWQiLCJpZCIsImNsYXNzTmFtZSIsInRpdGxlIiwiYWdlbnROYW1lIiwicmVxdWVzdCIsImNoaWxkcmVuIiwibGF0ZXN0QWN0aXZpdHkiLCJsYXRlc3RSZXN1bWVkRnJvbUF0dGVtcHRJZCIsImxhdGVzdEF0dGVtcHRJZCIsInNpemUiLCJkaXNhYmxlZCIsIm9uQ2xpY2siLCJfYzIiLCJUb29sQ2FsbFZpZXciLCJ0cmFjZUNvbm5lY3Rpb24iLCJvblJlc3VtZVRhc2siLCJvbkFyY2hpdmVUYXNrIiwib25EZWxldGVUYXNrIiwiVG9vbENhbGxDYXJkIiwiX2MzIiwiX3MyIiwib3BlbiIsInNldE9wZW4iLCJvbk9wZW5DaGFuZ2UiLCJhcmd1bWVudHMiLCJfYzQiLCJEZWxpdmVyZWRNZXNzYWdlVmlldyIsIm1lc3NhZ2UiLCJpbWFnZXMiLCJhdHRhY2htZW50SWRzIiwiaW5kZXgiLCJudW1iZXIiLCJfYzUiLCJNZXNzYWdlVmlldyIsInN0cmVhbWluZyIsInRhc2tzIiwiaXNVc2VyIiwicm9sZSIsInBhcnRzIiwiZmxhdE1hcCIsInNvdXJjZSIsInZhbHVlIiwibGVuZ3RoIiwiZmluZExhc3QiLCJ0b29sQ2FsbElkIiwiX2M2IiwiJFJlZnJlc2hSZWckIl0sImlnbm9yZUxpc3QiOltdLCJzb3VyY2VzIjpbIm1lc3NhZ2UudHN4Il0sInNvdXJjZXNDb250ZW50IjpbImltcG9ydCB7IEVmZmVjdCB9IGZyb20gXCJlZmZlY3RcIjtcbmltcG9ydCB7IHJ1blVpRWZmZWN0LCB1aVByb21pc2UgfSBmcm9tIFwiLi4vc2hhcmVkL3VpLWVmZmVjdFwiO1xuaW1wb3J0IHsgaXNUcnV0aHkgfSBmcm9tIFwiLi4vLi4vdHJ1dGh5LnRzXCI7XG5pbXBvcnQgeyBTY2hlbWFUcmFuc2Zvcm1hdGlvbiB9IGZyb20gXCJlZmZlY3RcIjtcbmltcG9ydCB0eXBlIHsgVUlNZXNzYWdlIH0gZnJvbSBcIkB0YW5zdGFjay9haS1yZWFjdFwiO1xuaW1wb3J0IHsgRGF0ZVRpbWUsIE9wdGlvbiwgU2NoZW1hIH0gZnJvbSBcImVmZmVjdFwiO1xuaW1wb3J0IHsgQm90SWNvbiwgQ2hldnJvblJpZ2h0SWNvbiwgQ2xvY2szSWNvbiwgV3JlbmNoSWNvbiB9IGZyb20gXCJsdWNpZGUtcmVhY3RcIjtcbmltcG9ydCB0eXBlIHsgVHJhY2VUYXNrVmlldyB9IGZyb20gXCJtZW1vcnktYWdlbnRcIjtcbmltcG9ydCB7IHVzZVN0YXRlIH0gZnJvbSBcInJlYWN0XCI7XG5pbXBvcnQgeyBCYWRnZSB9IGZyb20gXCJ+L2NvbXBvbmVudHMvdWkvYmFkZ2VcIjtcbmltcG9ydCB7IEJ1dHRvbiB9IGZyb20gXCJ+L2NvbXBvbmVudHMvdWkvYnV0dG9uXCI7XG5pbXBvcnQgeyBDb2xsYXBzaWJsZSwgQ29sbGFwc2libGVDb250ZW50LCBDb2xsYXBzaWJsZVRyaWdnZXIgfSBmcm9tIFwifi9jb21wb25lbnRzL3VpL2NvbGxhcHNpYmxlXCI7XG5pbXBvcnQgeyBhdHRhY2htZW50SWRPZiwgYXR0YWNobWVudFVybCwgdHlwZSBRdWV1ZWRNZXNzYWdlIH0gZnJvbSBcIm1lbW9yeS1hZ2VudC9kZWZpbml0aW9uc1wiO1xuaW1wb3J0IHsgRHJhd2luZ1BpY3R1cmUsIFVzZXJNZXNzYWdlQm9keSB9IGZyb20gXCIuL2ltYWdlc1wiO1xuaW1wb3J0IHsgTWFya2Rvd24gfSBmcm9tIFwiLi9tYXJrZG93blwiO1xuaW1wb3J0IHsgdGFza0ZvclRvb2xDYWxsLCB0eXBlIFRyYWNlQ29ubmVjdGlvbiB9IGZyb20gXCIuLi9zZXNzaW9uL3dvcmstdHJhY2VcIjtcblxudHlwZSBQYXJ0ID0gVUlNZXNzYWdlW1wicGFydHNcIl1bbnVtYmVyXTtcbnR5cGUgVG9vbENhbGwgPSBFeHRyYWN0PFBhcnQsIHsgdHlwZTogXCJ0b29sLWNhbGxcIiB9PjtcbnR5cGUgVG9vbFJlc3VsdCA9IEV4dHJhY3Q8UGFydCwgeyB0eXBlOiBcInRvb2wtcmVzdWx0XCIgfT47XG5cbmNvbnN0IHRvb2xMYWJlbHMgPSB7XG4gIGZpbmRfbWVtb3J5OiBcIuq4sOyWtSDqsoDsg4lcIixcbiAgcmVhZF9ldmlkZW5jZTogXCLsm5DrrLgg7J296riwXCIsXG4gIHRyYWNlX2V2aWRlbmNlOiBcIuq3vOqxsCDstpTsoIFcIixcbiAgbGlzdF9maWxlczogXCLtjIzsnbwg66qp66GdXCIsXG4gIHNlYXJjaF9maWxlczogXCLtjIzsnbwg64K07JqpIOqygOyDiVwiLFxuICByZWFkX2ZpbGU6IFwi7YyM7J28IOydveq4sFwiLFxuICB3cml0ZV9maWxlOiBcIu2MjOydvCDsk7DquLBcIixcbiAgZWRpdF9maWxlOiBcIu2MjOydvCDtjrjsp5FcIixcbiAgZGVsZXRlX2ZpbGU6IFwi7YyM7J28IOyCreygnFwiLFxuICBsaXN0X291dHNpZGVfZmlsZXM6IFwi7ZSE66Gc7KCd7Yq4IOuwliDtjIzsnbwg66qp66GdXCIsXG4gIHJlYWRfb3V0c2lkZV9maWxlOiBcIu2UhOuhnOygne2KuCDrsJYg7YyM7J28IOydveq4sFwiLFxuICBzZWFyY2hfb3V0c2lkZV9maWxlOiBcIu2UhOuhnOygne2KuCDrsJYg7YyM7J28IOqygOyDiVwiLFxuICAvLyBDYWxscyByZWNvcmRlZCBiZWZvcmUgc2hlbGwgc2tpbGxzIHJlcGxhY2VkIGl0LlxuICBydW5fc2hlbGw6IFwi7IW4IOyLpO2WiVwiLFxuICBzYXZlX3NoZWxsX3NraWxsOiBcIuyFuCDsiqTtgqwg7KCA7J6lXCIsXG4gIHJ1bl9za2lsbDogXCLshbgg7Iqk7YKsIOyLpO2WiVwiLFxuICB3cml0ZV9vdXRzaWRlX2ZpbGU6IFwi7ZSE66Gc7KCd7Yq4IOuwliDtjIzsnbwg7JOw6riwXCIsXG4gIGRlbGV0ZV9vdXRzaWRlX2ZpbGU6IFwi7ZSE66Gc7KCd7Yq4IOuwliDtjIzsnbwg7IKt7KCcXCIsXG4gIGthZ2lfc2VhcmNoOiBcIuybuSDqsoDsg4lcIixcbiAga2FnaV9leHRyYWN0OiBcIuybuSDtjpjsnbTsp4Ag7J296riwXCIsXG4gIHJlYWRfc2tpbGw6IFwic2tpbGwg7J296riwXCIsXG4gIHJ1bl9zdWJhZ2VudDogXCLshJzruIzsl5DsnbTsoITtirgg7Iuk7ZaJXCIsXG4gIG1lc3NhZ2Vfc3ViYWdlbnQ6IFwi7ISc67iM7JeQ7J207KCE7Yq47JeQ6rKMIOuplOyLnOyngCDrs7TrgrTquLBcIixcbiAgZGVsZWdhdGVfdG9fYWdlbnQ6IFwi7Jm467aAIOyXkOydtOyghO2KuOyXkOqyjCDrp6HquLDquLBcIixcbn0gc2F0aXNmaWVzIFJlY29yZDxzdHJpbmcsIHN0cmluZz47XG5cbi8qKiBCdWlsdC1pbiB0b29scyBieSB0aGVpciBsYWJlbDsgTUNQIHRvb2xzIChgbWNwXzxzZXJ2ZXI+X188dG9vbD5gKSBhcyBcIk1DUCBzZXJ2ZXIgwrcgdG9vbFwiLiAqL1xuZnVuY3Rpb24gdG9vbExhYmVsKG5hbWU6IHN0cmluZykge1xuICBjb25zdCBtY3AgPSAvXm1jcF8oW0EtWmEtejAtOV8tXSs/KV9fKC4rKSQvLmV4ZWMobmFtZSk7XG4gIHJldHVybiAoXG4gICAgT2JqZWN0LmVudHJpZXModG9vbExhYmVscykuZmluZCgoW3Rvb2xdKSA9PiB0b29sID09PSBuYW1lKT8uWzFdID8/XG4gICAgKGlzVHJ1dGh5KG1jcCkgPyBgTUNQICR7bWNwWzFdfSDCtyAke21jcFsyXX1gIDogbmFtZSlcbiAgKTtcbn1cblxuZnVuY3Rpb24gcHJldHR5KHRleHQ6IHN0cmluZykge1xuICB0cnkge1xuICAgIHJldHVybiBKU09OLnN0cmluZ2lmeShKU09OLnBhcnNlKHRleHQpLCBudWxsLCAyKTtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIHRleHQ7XG4gIH1cbn1cblxuZnVuY3Rpb24gcmVzdWx0VGV4dChyZXN1bHQ6IFRvb2xSZXN1bHQpIHtcbiAgcmV0dXJuIEFycmF5LmlzQXJyYXkocmVzdWx0LmNvbnRlbnQpXG4gICAgPyByZXN1bHQuY29udGVudFxuICAgICAgICAubWFwKChwYXJ0KSA9PiAocGFydC50eXBlID09PSBcInRleHRcIiA/IHBhcnQuY29udGVudCA6IGBbJHtwYXJ0LnR5cGV9XWApKVxuICAgICAgICAuam9pbihcIlwiKVxuICAgIDogcmVzdWx0LmNvbnRlbnQ7XG59XG5cbi8qKiBXaGVyZSBhIHRvb2wgY2FsbCBzdGFuZHMsIGFzIHRoZSBiYWRnZSBzaG93cyBpdC4gKi9cbnR5cGUgQ2FsbFN0YXR1cyA9XG4gIHwgeyByZWFkb25seSBraW5kOiBcInJ1bm5pbmdcIiB9XG4gIHwgeyByZWFkb25seSBraW5kOiBcImF3YWl0aW5nLWFwcHJvdmFsXCIgfVxuICB8IHsgcmVhZG9ubHkga2luZDogXCJjb21wbGV0ZWRcIiB9XG4gIHwgeyByZWFkb25seSBraW5kOiBcImZhaWxlZFwiIH1cbiAgfCB7IHJlYWRvbmx5IGtpbmQ6IFwiZGVuaWVkXCIgfVxuICB8IHsgcmVhZG9ubHkga2luZDogXCJibG9ja2VkXCIgfTtcblxuLyoqXG4gKiBXaGF0IGEgcmVzdWx0IHNheXMgaGFwcGVuZWQuIEEgZGVjbGluZWQgYXBwcm92YWwgYW5kIGEgY2FsbCB0aGUgcGVybWlzc2lvbiByZXZpZXcgcmVmdXNlZCBhcmVcbiAqIHJldHVybmVkIGFzIG9yZGluYXJ5IHJlc3VsdHMsIHNvIHRoZWlyIGNvbnRlbnQgZGVjaWRlcywgbm90IHRoZSB0cmFuc3BvcnQgc3RhdGUuXG4gKi9cbmNvbnN0IFJlZnVzZWRSZXN1bHQgPSBTY2hlbWEuVW5pb24oW1xuICBTY2hlbWEuZnJvbUpzb25TdHJpbmcoU2NoZW1hLlN0cnVjdCh7IGFwcHJvdmVkOiBTY2hlbWEuTGl0ZXJhbChmYWxzZSkgfSkpLnBpcGUoXG4gICAgU2NoZW1hLmRlY29kZVRvKFxuICAgICAgU2NoZW1hLkxpdGVyYWwoXCJkZW5pZWRcIiksXG4gICAgICBTY2hlbWFUcmFuc2Zvcm1hdGlvbi50cmFuc2Zvcm0oe1xuICAgICAgICBkZWNvZGU6ICgpID0+IFwiZGVuaWVkXCIgYXMgY29uc3QsXG4gICAgICAgIGVuY29kZTogKCkgPT4gKHsgYXBwcm92ZWQ6IGZhbHNlIGFzIGNvbnN0IH0pLFxuICAgICAgfSksXG4gICAgKSxcbiAgKSxcbiAgU2NoZW1hLmZyb21Kc29uU3RyaW5nKFxuICAgIFNjaGVtYS5TdHJ1Y3Qoe1xuICAgICAgZXJyb3I6IFNjaGVtYS5TdHJpbmcucGlwZShcbiAgICAgICAgU2NoZW1hLmNoZWNrKFNjaGVtYS5pc1N0YXJ0aW5nV2l0aChcImJsb2NrZWRfYnlfcGVybWlzc2lvbl9yZXZpZXdcIikpLFxuICAgICAgKSxcbiAgICB9KSxcbiAgKS5waXBlKFxuICAgIFNjaGVtYS5kZWNvZGVUbyhcbiAgICAgIFNjaGVtYS5MaXRlcmFsKFwiYmxvY2tlZFwiKSxcbiAgICAgIFNjaGVtYVRyYW5zZm9ybWF0aW9uLnRyYW5zZm9ybSh7XG4gICAgICAgIGRlY29kZTogKCkgPT4gXCJibG9ja2VkXCIgYXMgY29uc3QsXG4gICAgICAgIGVuY29kZTogKCkgPT4gKHsgZXJyb3I6IFwiYmxvY2tlZF9ieV9wZXJtaXNzaW9uX3Jldmlld1wiIH0pLFxuICAgICAgfSksXG4gICAgKSxcbiAgKSxcbl0pO1xuY29uc3QgZGVjb2RlUmVmdXNhbCA9IFNjaGVtYS5kZWNvZGVVbmtub3duT3B0aW9uKFJlZnVzZWRSZXN1bHQpO1xuXG4vKiogQSB3cml0ZV9maWxlIC8gZWRpdF9maWxlIHJlc3VsdCB0aGF0IGNhcnJpZXMgYSBwaWN0dXJlIG9mIHRoZSBTVkcgaXQgd3JvdGUuICovXG5jb25zdCBkZWNvZGVEcmF3aW5nID0gU2NoZW1hLmRlY29kZVVua25vd25PcHRpb24oXG4gIFNjaGVtYS5mcm9tSnNvblN0cmluZyhcbiAgICBTY2hlbWEuU3RydWN0KHtcbiAgICAgIHBhdGg6IFNjaGVtYS5TdHJpbmcsXG4gICAgICBwcmV2aWV3OiBTY2hlbWEuU3RydWN0KHsgYXR0YWNobWVudElkOiBTY2hlbWEuU3RyaW5nIH0pLFxuICAgIH0pLFxuICApLFxuKTtcblxuLyoqIFRoZSBwaWN0dXJlIHRvIHNob3cgZm9yIGEgcmVzdWx0LCB3aGVuIGl0IGlzIG9uZSBvZiB0aGlzIGFwcCdzIHN0b3JlZCBpbWFnZXMuICovXG5mdW5jdGlvbiBkcmF3aW5nT2YocmVzdWx0OiBUb29sUmVzdWx0IHwgdW5kZWZpbmVkKSB7XG4gIGlmICghaXNUcnV0aHkocmVzdWx0KSkgcmV0dXJuIG51bGw7XG4gIGNvbnN0IGRyYXdpbmcgPSBPcHRpb24uZ2V0T3JVbmRlZmluZWQoZGVjb2RlRHJhd2luZyhyZXN1bHRUZXh0KHJlc3VsdCkpKTtcbiAgaWYgKCEoZHJhd2luZyAhPT0gdW5kZWZpbmVkKSkgcmV0dXJuIG51bGw7XG4gIGNvbnN0IHVybCA9IGF0dGFjaG1lbnRVcmwoZHJhd2luZy5wcmV2aWV3LmF0dGFjaG1lbnRJZCk7XG4gIHJldHVybiBpc1RydXRoeShhdHRhY2htZW50SWRPZih1cmwpKSA/IHsgdXJsLCBwYXRoOiBkcmF3aW5nLnBhdGggfSA6IG51bGw7XG59XG5cbmZ1bmN0aW9uIGNhbGxTdGF0dXMoY2FsbDogVG9vbENhbGwsIHJlc3VsdDogVG9vbFJlc3VsdCB8IHVuZGVmaW5lZCwgYXdhaXRpbmdBcHByb3ZhbDogYm9vbGVhbikge1xuICBpZiAoIWlzVHJ1dGh5KHJlc3VsdCkpXG4gICAgcmV0dXJuIGF3YWl0aW5nQXBwcm92YWwgfHwgY2FsbC5zdGF0ZSA9PT0gXCJhcHByb3ZhbC1yZXF1ZXN0ZWRcIlxuICAgICAgPyAoeyBraW5kOiBcImF3YWl0aW5nLWFwcHJvdmFsXCIgfSBzYXRpc2ZpZXMgQ2FsbFN0YXR1cylcbiAgICAgIDogKHsga2luZDogXCJydW5uaW5nXCIgfSBzYXRpc2ZpZXMgQ2FsbFN0YXR1cyk7XG4gIGNvbnN0IHJlZnVzYWwgPSBPcHRpb24uZ2V0T3JVbmRlZmluZWQoZGVjb2RlUmVmdXNhbChyZXN1bHRUZXh0KHJlc3VsdCkpKTtcbiAgaWYgKGlzVHJ1dGh5KHJlZnVzYWwpKSByZXR1cm4geyBraW5kOiByZWZ1c2FsIH0gc2F0aXNmaWVzIENhbGxTdGF0dXM7XG4gIHJldHVybiByZXN1bHQuc3RhdGUgPT09IFwiZXJyb3JcIlxuICAgID8gKHsga2luZDogXCJmYWlsZWRcIiB9IHNhdGlzZmllcyBDYWxsU3RhdHVzKVxuICAgIDogKHsga2luZDogXCJjb21wbGV0ZWRcIiB9IHNhdGlzZmllcyBDYWxsU3RhdHVzKTtcbn1cblxuZnVuY3Rpb24gU3RhdHVzQmFkZ2UoeyBzdGF0dXMgfTogeyBzdGF0dXM6IENhbGxTdGF0dXMgfSkge1xuICBzd2l0Y2ggKHN0YXR1cy5raW5kKSB7XG4gICAgY2FzZSBcInJ1bm5pbmdcIjpcbiAgICAgIHJldHVybiA8QmFkZ2UgdmFyaWFudD1cIm91dGxpbmVcIj7si6Ttlokg7KSRPC9CYWRnZT47XG4gICAgY2FzZSBcImF3YWl0aW5nLWFwcHJvdmFsXCI6XG4gICAgICByZXR1cm4gPEJhZGdlIHZhcmlhbnQ9XCJvdXRsaW5lXCI+7Iq57J24IOuMgOq4sDwvQmFkZ2U+O1xuICAgIGNhc2UgXCJjb21wbGV0ZWRcIjpcbiAgICAgIHJldHVybiA8QmFkZ2UgdmFyaWFudD1cInNlY29uZGFyeVwiPuyZhOujjDwvQmFkZ2U+O1xuICAgIGNhc2UgXCJmYWlsZWRcIjpcbiAgICAgIHJldHVybiA8QmFkZ2UgdmFyaWFudD1cImRlc3RydWN0aXZlXCI+7Iuk7YyoPC9CYWRnZT47XG4gICAgY2FzZSBcImRlbmllZFwiOlxuICAgICAgcmV0dXJuIDxCYWRnZSB2YXJpYW50PVwiZGVzdHJ1Y3RpdmVcIj7qsbDrtoDrkKg8L0JhZGdlPjtcbiAgICBjYXNlIFwiYmxvY2tlZFwiOlxuICAgICAgcmV0dXJuIDxCYWRnZSB2YXJpYW50PVwiZGVzdHJ1Y3RpdmVcIj7snpDrj5kg6rKA7Yag66GcIOunie2emDwvQmFkZ2U+O1xuICB9XG59XG5cbmNvbnN0IGFjdGl2ZVRhc2tTdGF0dXNlczogcmVhZG9ubHkgVHJhY2VUYXNrVmlld1tcInN0YXR1c1wiXVtdID0gW1xuICBcInF1ZXVlZFwiLFxuICBcInJ1bm5pbmdcIixcbiAgXCJ3YWl0aW5nXCIsXG4gIFwiYmxvY2tlZFwiLFxuICBcInJlc3VtaW5nXCIsXG5dO1xuXG5mdW5jdGlvbiBlbGFwc2VkKHRhc2s6IFRyYWNlVGFza1ZpZXcpIHtcbiAgY29uc3QgbWlsbGlzZWNvbmRzID0gTWF0aC5tYXgoXG4gICAgMCxcbiAgICAoYWN0aXZlVGFza1N0YXR1c2VzLmluY2x1ZGVzKHRhc2suc3RhdHVzKVxuICAgICAgPyBEYXRlVGltZS50b0Vwb2NoTWlsbGlzKERhdGVUaW1lLm5vd1Vuc2FmZSgpKVxuICAgICAgOiB0YXNrLnVwZGF0ZWRBdCkgLSB0YXNrLmNyZWF0ZWRBdCxcbiAgKTtcbiAgY29uc3Qgc2Vjb25kcyA9IE1hdGgucm91bmQobWlsbGlzZWNvbmRzIC8gMV8wMDApO1xuICBpZiAoc2Vjb25kcyA8IDYwKSByZXR1cm4gYCR7TWF0aC5tYXgoMSwgc2Vjb25kcyl97LSIYDtcbiAgY29uc3QgbWludXRlcyA9IE1hdGgucm91bmQoc2Vjb25kcyAvIDYwKTtcbiAgcmV0dXJuIG1pbnV0ZXMgPCA2MCA/IGAke21pbnV0ZXN967aEYCA6IGAke01hdGgucm91bmQobWludXRlcyAvIDYwKX3si5zqsIRgO1xufVxuXG5mdW5jdGlvbiB0YXNrU3RhdHVzKHRhc2s6IFRyYWNlVGFza1ZpZXcpIHtcbiAgc3dpdGNoICh0YXNrLnN0YXR1cykge1xuICAgIGNhc2UgXCJxdWV1ZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuuMgOq4sCDspJFcIiwgdmFyaWFudDogXCJvdXRsaW5lXCIgYXMgY29uc3QgfTtcbiAgICBjYXNlIFwicnVubmluZ1wiOlxuICAgICAgcmV0dXJuIHsgbGFiZWw6IFwi7Iuk7ZaJIOykkVwiLCB2YXJpYW50OiBcIm91dGxpbmVcIiBhcyBjb25zdCB9O1xuICAgIGNhc2UgXCJ3YWl0aW5nXCI6XG4gICAgICByZXR1cm4geyBsYWJlbDogXCLsirnsnbgg64yA6riwXCIsIHZhcmlhbnQ6IFwib3V0bGluZVwiIGFzIGNvbnN0IH07XG4gICAgY2FzZSBcImJsb2NrZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIu2ZleyduCDtlYTsmpRcIiwgdmFyaWFudDogXCJkZXN0cnVjdGl2ZVwiIGFzIGNvbnN0IH07XG4gICAgY2FzZSBcImludGVycnVwdGVkXCI6XG4gICAgICByZXR1cm4geyBsYWJlbDogXCLspJHri6jrkKhcIiwgdmFyaWFudDogXCJkZXN0cnVjdGl2ZVwiIGFzIGNvbnN0IH07XG4gICAgY2FzZSBcInJlc3VtYWJsZVwiOlxuICAgICAgcmV0dXJuIHsgbGFiZWw6IFwi7J6s6rCcIOqwgOuKpVwiLCB2YXJpYW50OiBcImRlc3RydWN0aXZlXCIgYXMgY29uc3QgfTtcbiAgICBjYXNlIFwicmVzdW1pbmdcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuyDiCDsi6TtlonsnLzroZwg7J6s6rCcIOykkVwiLCB2YXJpYW50OiBcIm91dGxpbmVcIiBhcyBjb25zdCB9O1xuICAgIGNhc2UgXCJjb21wbGV0ZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuyZhOujjFwiLCB2YXJpYW50OiBcInNlY29uZGFyeVwiIGFzIGNvbnN0IH07XG4gICAgY2FzZSBcImZhaWxlZFwiOlxuICAgICAgcmV0dXJuIHsgbGFiZWw6IFwi7Iuk7YyoXCIsIHZhcmlhbnQ6IFwiZGVzdHJ1Y3RpdmVcIiBhcyBjb25zdCB9O1xuICAgIGNhc2UgXCJjYW5jZWxsZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuykkeuLqOuQqFwiLCB2YXJpYW50OiBcImRlc3RydWN0aXZlXCIgYXMgY29uc3QgfTtcbiAgICBjYXNlIFwiYXJjaGl2ZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuuztOq0gOuQqFwiLCB2YXJpYW50OiBcInNlY29uZGFyeVwiIGFzIGNvbnN0IH07XG4gICAgY2FzZSBcImRlbGV0ZWRcIjpcbiAgICAgIHJldHVybiB7IGxhYmVsOiBcIuyCreygnOuQqFwiLCB2YXJpYW50OiBcInNlY29uZGFyeVwiIGFzIGNvbnN0IH07XG4gIH1cbn1cblxudHlwZSBSZXN1bWVBY3Rpb25SZXN1bHQgPVxuICB8IHsgcmVhZG9ubHkgc3RhdHVzOiBcInF1ZXVlZFwiIH1cbiAgfCB7IHJlYWRvbmx5IHN0YXR1czogXCJibG9ja2VkXCI7IHJlYWRvbmx5IHJlYXNvbjogc3RyaW5nIH1cbiAgfCB7IHJlYWRvbmx5IHN0YXR1czogXCJmYWlsZWRcIiB9O1xudHlwZSBBcmNoaXZlQWN0aW9uUmVzdWx0ID1cbiAgfCB7IHJlYWRvbmx5IHN0YXR1czogXCJhcmNoaXZlZFwiIH1cbiAgfCB7IHJlYWRvbmx5IHN0YXR1czogXCJibG9ja2VkXCI7IHJlYWRvbmx5IHJlYXNvbjogc3RyaW5nIH1cbiAgfCB7IHJlYWRvbmx5IHN0YXR1czogXCJmYWlsZWRcIiB9O1xudHlwZSBEZWxldGVBY3Rpb25SZXN1bHQgPVxuICB8IHsgcmVhZG9ubHkgc3RhdHVzOiBcImRlbGV0ZWRcIiB9XG4gIHwgeyByZWFkb25seSBzdGF0dXM6IFwiYmxvY2tlZFwiOyByZWFkb25seSByZWFzb246IHN0cmluZyB9XG4gIHwgeyByZWFkb25seSBzdGF0dXM6IFwiZmFpbGVkXCIgfTtcbmNvbnN0IGFyY2hpdmFibGVUYXNrU3RhdHVzZXM6IHJlYWRvbmx5IFRyYWNlVGFza1ZpZXdbXCJzdGF0dXNcIl1bXSA9IFtcbiAgXCJxdWV1ZWRcIixcbiAgXCJydW5uaW5nXCIsXG4gIFwid2FpdGluZ1wiLFxuICBcImJsb2NrZWRcIixcbiAgXCJpbnRlcnJ1cHRlZFwiLFxuICBcInJlc3VtYWJsZVwiLFxuICBcInJlc3VtaW5nXCIsXG4gIFwiY29tcGxldGVkXCIsXG4gIFwiZmFpbGVkXCIsXG4gIFwiY2FuY2VsbGVkXCIsXG5dO1xuXG5mdW5jdGlvbiBUYXNrU3VtbWFyeUNhcmQoe1xuICB0YXNrLFxuICBjb25uZWN0aW9uLFxuICByZWFkT25seSxcbiAgb25SZXN1bWUsXG4gIG9uQXJjaGl2ZSxcbiAgb25EZWxldGUsXG59OiB7XG4gIHRhc2s6IFRyYWNlVGFza1ZpZXc7XG4gIGNvbm5lY3Rpb246IFRyYWNlQ29ubmVjdGlvbjtcbiAgcmVhZE9ubHk6IGJvb2xlYW47XG4gIG9uUmVzdW1lOiAodGFzazogVHJhY2VUYXNrVmlldywgY29uZmlybVVuY2VydGFpbjogYm9vbGVhbikgPT4gUHJvbWlzZTxSZXN1bWVBY3Rpb25SZXN1bHQ+O1xuICBvbkFyY2hpdmU6ICh0YXNrOiBUcmFjZVRhc2tWaWV3KSA9PiBQcm9taXNlPEFyY2hpdmVBY3Rpb25SZXN1bHQ+O1xuICBvbkRlbGV0ZTogKHRhc2s6IFRyYWNlVGFza1ZpZXcpID0+IFByb21pc2U8RGVsZXRlQWN0aW9uUmVzdWx0Pjtcbn0pIHtcbiAgY29uc3Qgc3RhdHVzID0gdGFza1N0YXR1cyh0YXNrKTtcbiAgY29uc3QgYWN0aXZlID0gYWN0aXZlVGFza1N0YXR1c2VzLmluY2x1ZGVzKHRhc2suc3RhdHVzKTtcbiAgY29uc3QgW3Jlc3VtZVN0YXRlLCBzZXRSZXN1bWVTdGF0ZV0gPSB1c2VTdGF0ZTxcbiAgICBcImlkbGVcIiB8IFwicmVxdWVzdGluZ1wiIHwgXCJjb25maXJtLXVuY2VydGFpblwiIHwgXCJxdWV1ZWRcIiB8IFwiZmFpbGVkXCJcbiAgPihcImlkbGVcIik7XG4gIC8vIFByb21pc2UvYXN5bmMtaXRlcmF0b3IgYm91bmRhcnkgZm9yIHRoZSBuYXRpdmUgU0RLIGNhbGxlcjsgZG9tYWluIEVmZmVjdHMgcnVuIGluIHRoZSBjYWxsZXIgcnVudGltZS5cbiAgY29uc3QgcmVzdW1lID0gKGNvbmZpcm1VbmNlcnRhaW46IGJvb2xlYW4pID0+XG4gICAgcnVuVWlFZmZlY3QoXG4gICAgICBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgIHNldFJlc3VtZVN0YXRlKFwicmVxdWVzdGluZ1wiKTtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0geWllbGQqIHVpUHJvbWlzZSgoKSA9PiBvblJlc3VtZSh0YXNrLCBjb25maXJtVW5jZXJ0YWluKSk7XG4gICAgICAgIGlmIChyZXN1bHQuc3RhdHVzID09PSBcInF1ZXVlZFwiKSByZXR1cm4gc2V0UmVzdW1lU3RhdGUoXCJxdWV1ZWRcIik7XG4gICAgICAgIGlmIChyZXN1bHQuc3RhdHVzID09PSBcImJsb2NrZWRcIiAmJiByZXN1bHQucmVhc29uID09PSBcInVuY2VydGFpbl9zaWRlX2VmZmVjdFwiKVxuICAgICAgICAgIHJldHVybiBzZXRSZXN1bWVTdGF0ZShcImNvbmZpcm0tdW5jZXJ0YWluXCIpO1xuICAgICAgICBzZXRSZXN1bWVTdGF0ZShcImZhaWxlZFwiKTtcbiAgICAgIH0pLFxuICAgICk7XG4gIGNvbnN0IFthcmNoaXZlU3RhdGUsIHNldEFyY2hpdmVTdGF0ZV0gPSB1c2VTdGF0ZTxcImlkbGVcIiB8IFwicmVxdWVzdGluZ1wiIHwgXCJmYWlsZWRcIj4oXCJpZGxlXCIpO1xuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IGFyY2hpdmUgPSAoKSA9PlxuICAgIHJ1blVpRWZmZWN0KFxuICAgICAgRWZmZWN0LmdlbihmdW5jdGlvbiogKCkge1xuICAgICAgICBzZXRBcmNoaXZlU3RhdGUoXCJyZXF1ZXN0aW5nXCIpO1xuICAgICAgICBjb25zdCByZXN1bHQgPSB5aWVsZCogdWlQcm9taXNlKCgpID0+IG9uQXJjaGl2ZSh0YXNrKSk7XG4gICAgICAgIHNldEFyY2hpdmVTdGF0ZShyZXN1bHQuc3RhdHVzID09PSBcImFyY2hpdmVkXCIgPyBcImlkbGVcIiA6IFwiZmFpbGVkXCIpO1xuICAgICAgfSksXG4gICAgKTtcbiAgY29uc3QgW2RlbGV0ZVN0YXRlLCBzZXREZWxldGVTdGF0ZV0gPSB1c2VTdGF0ZTxcImlkbGVcIiB8IFwicmVxdWVzdGluZ1wiIHwgXCJmYWlsZWRcIj4oXCJpZGxlXCIpO1xuICAvLyBQcm9taXNlL2FzeW5jLWl0ZXJhdG9yIGJvdW5kYXJ5IGZvciB0aGUgbmF0aXZlIFNESyBjYWxsZXI7IGRvbWFpbiBFZmZlY3RzIHJ1biBpbiB0aGUgY2FsbGVyIHJ1bnRpbWUuXG4gIGNvbnN0IHJlbW92ZSA9ICgpID0+XG4gICAgcnVuVWlFZmZlY3QoXG4gICAgICBFZmZlY3QuZ2VuKGZ1bmN0aW9uKiAoKSB7XG4gICAgICAgIGlmIChcbiAgICAgICAgICAhd2luZG93LmNvbmZpcm0oXG4gICAgICAgICAgICBcIuydtCDsnpHsl4XsnZggdHJhbnNjcmlwdMK3Y2hlY2twb2ludMK3bG9jYXRvcuulvCDsgq3soJztlaDquYzsmpQ/IOyxhO2DneuQnCBwcm9qZWN0IG1lbW9yeeyZgCBwcm92ZW5hbmNl64qUIOycoOyngOuPvOyalC5cIixcbiAgICAgICAgICApXG4gICAgICAgIClcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIHNldERlbGV0ZVN0YXRlKFwicmVxdWVzdGluZ1wiKTtcbiAgICAgICAgY29uc3QgcmVzdWx0ID0geWllbGQqIHVpUHJvbWlzZSgoKSA9PiBvbkRlbGV0ZSh0YXNrKSk7XG4gICAgICAgIHNldERlbGV0ZVN0YXRlKHJlc3VsdC5zdGF0dXMgPT09IFwiZGVsZXRlZFwiID8gXCJpZGxlXCIgOiBcImZhaWxlZFwiKTtcbiAgICAgIH0pLFxuICAgICk7XG4gIGNvbnN0IG9wZW5UcmFjZSA9ICgpID0+XG4gICAgd2luZG93LmRpc3BhdGNoRXZlbnQobmV3IEN1c3RvbUV2ZW50KFwid29yay10cmFjZTpvcGVuXCIsIHsgZGV0YWlsOiB7IHRhc2tJZDogdGFzay5pZCB9IH0pKTtcbiAgcmV0dXJuIChcbiAgICA8c2VjdGlvblxuICAgICAgY2xhc3NOYW1lPVwibWluLXctNzIgcm91bmRlZC1sZyBib3JkZXIgYmctbXV0ZWQvMzAgcHgtMyBweS0yLjVcIlxuICAgICAgYXJpYS1sYWJlbD17YOyEnOu4jOyXkOydtOyghO2KuCDsnpHsl4U6ICR7dGFzay50aXRsZX1gfVxuICAgID5cbiAgICAgIDxkaXYgY2xhc3NOYW1lPVwiZmxleCBpdGVtcy1jZW50ZXIgZ2FwLTJcIj5cbiAgICAgICAgPEJvdEljb24gY2xhc3NOYW1lPVwic2l6ZS00IHRleHQtbXV0ZWQtZm9yZWdyb3VuZFwiIGFyaWEtaGlkZGVuIC8+XG4gICAgICAgIDxzcGFuIGNsYXNzTmFtZT1cIm1pbi13LTAgdHJ1bmNhdGUgZm9udC1tZWRpdW1cIj57dGFzay5hZ2VudE5hbWUgPz8gXCLshJzruIzsl5DsnbTsoITtirhcIn08L3NwYW4+XG4gICAgICAgIDxCYWRnZSBjbGFzc05hbWU9XCJtbC1hdXRvIHNocmluay0wXCIgdmFyaWFudD17c3RhdHVzLnZhcmlhbnR9PlxuICAgICAgICAgIHtzdGF0dXMubGFiZWx9XG4gICAgICAgIDwvQmFkZ2U+XG4gICAgICA8L2Rpdj5cbiAgICAgIDxwIGNsYXNzTmFtZT1cIm10LTEuNSBsaW5lLWNsYW1wLTIgdGV4dC1zbVwiPnt0YXNrLnJlcXVlc3R9PC9wPlxuICAgICAgPGRpdiBjbGFzc05hbWU9XCJtdC0yIGZsZXggaXRlbXMtY2VudGVyIGdhcC0xLjUgdGV4dC14cyB0ZXh0LW11dGVkLWZvcmVncm91bmRcIj5cbiAgICAgICAgPENsb2NrM0ljb24gY2xhc3NOYW1lPVwic2l6ZS0zLjVcIiBhcmlhLWhpZGRlbiAvPlxuICAgICAgICA8c3Bhbj57ZWxhcHNlZCh0YXNrKX08L3NwYW4+XG4gICAgICAgIDxzcGFuIGFyaWEtaGlkZGVuPsK3PC9zcGFuPlxuICAgICAgICA8c3BhbiBjbGFzc05hbWU9XCJtaW4tdy0wIHRydW5jYXRlXCI+XG4gICAgICAgICAge2FjdGl2ZSAmJiBjb25uZWN0aW9uICE9PSBcImxpdmVcIlxuICAgICAgICAgICAgPyBcIuyLpO2WiSDsg4Htg5zsl5Ag64uk7IucIOyXsOqysCDspJFcIlxuICAgICAgICAgICAgOiAodGFzay5sYXRlc3RBY3Rpdml0eSA/PyBcIuyekeyXhSDquLDroZ3snYQg7KSA67mE7ZWY64qUIOykkVwiKX1cbiAgICAgICAgPC9zcGFuPlxuICAgICAgPC9kaXY+XG4gICAgICB7dGFzay5sYXRlc3RSZXN1bWVkRnJvbUF0dGVtcHRJZCAmJiAoXG4gICAgICAgIDxwIGNsYXNzTmFtZT1cIm10LTEgdGV4dC14cyB0ZXh0LW11dGVkLWZvcmVncm91bmRcIj7snbTsoIQg7Iuk7ZaJ7JeQ7IScIOyDiCBhdHRlbXB066GcIOyerOqwnOuQqDwvcD5cbiAgICAgICl9XG4gICAgICB7dGFzay5zdGF0dXMgPT09IFwicmVzdW1hYmxlXCIgJiYgKFxuICAgICAgICA8cCBjbGFzc05hbWU9XCJtdC0xIHRleHQteHMgdGV4dC1kZXN0cnVjdGl2ZVwiPlxuICAgICAgICAgIOyLpO2WiSDsl7DqsrDsnbQg7IaM7Iuk65CQ7Ja07JqULiBjaGVja3BvaW507JeQ7IScIOyDiCBhdHRlbXB066GcIOyerOqwnO2VoCDsiJgg7J6I7Ja07JqULlxuICAgICAgICA8L3A+XG4gICAgICApfVxuICAgICAge3Jlc3VtZVN0YXRlID09PSBcImNvbmZpcm0tdW5jZXJ0YWluXCIgJiYgKFxuICAgICAgICA8cCBjbGFzc05hbWU9XCJtdC0xIHRleHQteHMgdGV4dC1kZXN0cnVjdGl2ZVwiPlxuICAgICAgICAgIOyZhOujjCDsl6zrtoDqsIAg67aI7ZmV7Iuk7ZWcIOuPhOq1rOqwgCDsnojslrTsmpQuIOykkeuztSBzaWRlIGVmZmVjdCDqsIDriqXshLHsnYQg7ZmV7J247ZW07JW8IO2VtOyalC5cbiAgICAgICAgPC9wPlxuICAgICAgKX1cbiAgICAgIHtyZXN1bWVTdGF0ZSA9PT0gXCJmYWlsZWRcIiAmJiAoXG4gICAgICAgIDxwIGNsYXNzTmFtZT1cIm10LTEgdGV4dC14cyB0ZXh0LWRlc3RydWN0aXZlXCI+7LWc7IugIOyDge2DnOyXkOyEnCDsnqzqsJztlaAg7IiYIOyXhuyWtOyalC48L3A+XG4gICAgICApfVxuICAgICAgPGRpdiBjbGFzc05hbWU9XCJtdC0yIGZsZXggaXRlbXMtY2VudGVyIGp1c3RpZnktZW5kIGdhcC0xXCI+XG4gICAgICAgIHt0YXNrLnN0YXR1cyA9PT0gXCJyZXN1bWFibGVcIiAmJiB0YXNrLmxhdGVzdEF0dGVtcHRJZCAmJiAoXG4gICAgICAgICAgPEJ1dHRvblxuICAgICAgICAgICAgdHlwZT1cImJ1dHRvblwiXG4gICAgICAgICAgICBzaXplPVwieHNcIlxuICAgICAgICAgICAgdmFyaWFudD17cmVzdW1lU3RhdGUgPT09IFwiY29uZmlybS11bmNlcnRhaW5cIiA/IFwiZGVzdHJ1Y3RpdmVcIiA6IFwib3V0bGluZVwifVxuICAgICAgICAgICAgZGlzYWJsZWQ9e3JlYWRPbmx5IHx8IHJlc3VtZVN0YXRlID09PSBcInJlcXVlc3RpbmdcIiB8fCByZXN1bWVTdGF0ZSA9PT0gXCJxdWV1ZWRcIn1cbiAgICAgICAgICAgIG9uQ2xpY2s9eygpID0+IHZvaWQgcmVzdW1lKHJlc3VtZVN0YXRlID09PSBcImNvbmZpcm0tdW5jZXJ0YWluXCIpfVxuICAgICAgICAgID5cbiAgICAgICAgICAgIHtyZXN1bWVTdGF0ZSA9PT0gXCJyZXF1ZXN0aW5nXCJcbiAgICAgICAgICAgICAgPyBcIuyalOyyrSDspJFcIlxuICAgICAgICAgICAgICA6IHJlc3VtZVN0YXRlID09PSBcInF1ZXVlZFwiXG4gICAgICAgICAgICAgICAgPyBcIuyerOqwnCDsmpTssq3rkKhcIlxuICAgICAgICAgICAgICAgIDogcmVzdW1lU3RhdGUgPT09IFwiY29uZmlybS11bmNlcnRhaW5cIlxuICAgICAgICAgICAgICAgICAgPyBcIuychO2XmCDtmZXsnbgg7ZuEIOyerOqwnFwiXG4gICAgICAgICAgICAgICAgICA6IFwi7J6s6rCcXCJ9XG4gICAgICAgICAgPC9CdXR0b24+XG4gICAgICAgICl9XG4gICAgICAgIHthcmNoaXZhYmxlVGFza1N0YXR1c2VzLmluY2x1ZGVzKHRhc2suc3RhdHVzKSAmJiAoXG4gICAgICAgICAgPEJ1dHRvblxuICAgICAgICAgICAgdHlwZT1cImJ1dHRvblwiXG4gICAgICAgICAgICBzaXplPVwieHNcIlxuICAgICAgICAgICAgdmFyaWFudD1cImdob3N0XCJcbiAgICAgICAgICAgIGRpc2FibGVkPXtyZWFkT25seSB8fCBhcmNoaXZlU3RhdGUgPT09IFwicmVxdWVzdGluZ1wifVxuICAgICAgICAgICAgb25DbGljaz17KCkgPT4gdm9pZCBhcmNoaXZlKCl9XG4gICAgICAgICAgPlxuICAgICAgICAgICAge2FyY2hpdmVTdGF0ZSA9PT0gXCJyZXF1ZXN0aW5nXCJcbiAgICAgICAgICAgICAgPyBcIuuztOq0gCDspJFcIlxuICAgICAgICAgICAgICA6IGFyY2hpdmVTdGF0ZSA9PT0gXCJmYWlsZWRcIlxuICAgICAgICAgICAgICAgID8gXCLrs7TqtIAg7J6s7Iuc64+EXCJcbiAgICAgICAgICAgICAgICA6IFwi67O06rSAXCJ9XG4gICAgICAgICAgPC9CdXR0b24+XG4gICAgICAgICl9XG4gICAgICAgIHt0YXNrLnN0YXR1cyAhPT0gXCJkZWxldGVkXCIgJiYgKFxuICAgICAgICAgIDxCdXR0b25cbiAgICAgICAgICAgIHR5cGU9XCJidXR0b25cIlxuICAgICAgICAgICAgc2l6ZT1cInhzXCJcbiAgICAgICAgICAgIHZhcmlhbnQ9XCJkZXN0cnVjdGl2ZVwiXG4gICAgICAgICAgICBkaXNhYmxlZD17cmVhZE9ubHkgfHwgZGVsZXRlU3RhdGUgPT09IFwicmVxdWVzdGluZ1wifVxuICAgICAgICAgICAgb25DbGljaz17KCkgPT4gdm9pZCByZW1vdmUoKX1cbiAgICAgICAgICA+XG4gICAgICAgICAgICB7ZGVsZXRlU3RhdGUgPT09IFwicmVxdWVzdGluZ1wiXG4gICAgICAgICAgICAgID8gXCLsgq3soJwg7KSRXCJcbiAgICAgICAgICAgICAgOiBkZWxldGVTdGF0ZSA9PT0gXCJmYWlsZWRcIlxuICAgICAgICAgICAgICAgID8gXCLsgq3soJwg7J6s7Iuc64+EXCJcbiAgICAgICAgICAgICAgICA6IFwi7IKt7KCcXCJ9XG4gICAgICAgICAgPC9CdXR0b24+XG4gICAgICAgICl9XG4gICAgICAgIDxCdXR0b24gdHlwZT1cImJ1dHRvblwiIHNpemU9XCJ4c1wiIHZhcmlhbnQ9XCJnaG9zdFwiIG9uQ2xpY2s9e29wZW5UcmFjZX0+XG4gICAgICAgICAgV29yayBUcmFjZeyXkOyEnCDrs7TquLBcbiAgICAgICAgPC9CdXR0b24+XG4gICAgICA8L2Rpdj5cbiAgICA8L3NlY3Rpb24+XG4gICk7XG59XG5cbmZ1bmN0aW9uIFRvb2xDYWxsVmlldyh7XG4gIGNhbGwsXG4gIHJlc3VsdCxcbiAgYXdhaXRpbmdBcHByb3ZhbCxcbiAgdGFzayxcbiAgdHJhY2VDb25uZWN0aW9uLFxuICByZWFkT25seSxcbiAgb25SZXN1bWVUYXNrLFxuICBvbkFyY2hpdmVUYXNrLFxuICBvbkRlbGV0ZVRhc2ssXG59OiB7XG4gIGNhbGw6IFRvb2xDYWxsO1xuICByZXN1bHQ6IFRvb2xSZXN1bHQgfCB1bmRlZmluZWQ7XG4gIGF3YWl0aW5nQXBwcm92YWw6IGJvb2xlYW47XG4gIHRhc2s6IFRyYWNlVGFza1ZpZXcgfCB1bmRlZmluZWQ7XG4gIHRyYWNlQ29ubmVjdGlvbjogVHJhY2VDb25uZWN0aW9uO1xuICByZWFkT25seTogYm9vbGVhbjtcbiAgb25SZXN1bWVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldywgY29uZmlybVVuY2VydGFpbjogYm9vbGVhbikgPT4gUHJvbWlzZTxSZXN1bWVBY3Rpb25SZXN1bHQ+O1xuICBvbkFyY2hpdmVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldykgPT4gUHJvbWlzZTxBcmNoaXZlQWN0aW9uUmVzdWx0PjtcbiAgb25EZWxldGVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldykgPT4gUHJvbWlzZTxEZWxldGVBY3Rpb25SZXN1bHQ+O1xufSkge1xuICBjb25zdCBkcmF3aW5nID0gZHJhd2luZ09mKHJlc3VsdCk7XG4gIHJldHVybiAoXG4gICAgPGRpdiBjbGFzc05hbWU9XCJmbGV4IGZsZXgtY29sIGdhcC0xLjVcIj5cbiAgICAgIHt0YXNrICE9PSB1bmRlZmluZWQgPyAoXG4gICAgICAgIDxUYXNrU3VtbWFyeUNhcmRcbiAgICAgICAgICB0YXNrPXt0YXNrfVxuICAgICAgICAgIGNvbm5lY3Rpb249e3RyYWNlQ29ubmVjdGlvbn1cbiAgICAgICAgICByZWFkT25seT17cmVhZE9ubHl9XG4gICAgICAgICAgb25SZXN1bWU9e29uUmVzdW1lVGFza31cbiAgICAgICAgICBvbkFyY2hpdmU9e29uQXJjaGl2ZVRhc2t9XG4gICAgICAgICAgb25EZWxldGU9e29uRGVsZXRlVGFza31cbiAgICAgICAgLz5cbiAgICAgICkgOiAoXG4gICAgICAgIDxUb29sQ2FsbENhcmQgY2FsbD17Y2FsbH0gcmVzdWx0PXtyZXN1bHR9IGF3YWl0aW5nQXBwcm92YWw9e2F3YWl0aW5nQXBwcm92YWx9IC8+XG4gICAgICApfVxuICAgICAgey8qIE91dHNpZGUgdGhlIGNvbGxhcHNlZCBjYXJkOiB0aGUgcGljdHVyZSBpcyB0aGUgcG9pbnQgb2YgdGhlIGNhbGwuICovfVxuICAgICAge2RyYXdpbmcgJiYgPERyYXdpbmdQaWN0dXJlIHVybD17ZHJhd2luZy51cmx9IHBhdGg9e2RyYXdpbmcucGF0aH0gLz59XG4gICAgPC9kaXY+XG4gICk7XG59XG5cbmZ1bmN0aW9uIFRvb2xDYWxsQ2FyZCh7XG4gIGNhbGwsXG4gIHJlc3VsdCxcbiAgYXdhaXRpbmdBcHByb3ZhbCxcbn06IHtcbiAgY2FsbDogVG9vbENhbGw7XG4gIHJlc3VsdDogVG9vbFJlc3VsdCB8IHVuZGVmaW5lZDtcbiAgYXdhaXRpbmdBcHByb3ZhbDogYm9vbGVhbjtcbn0pIHtcbiAgY29uc3QgW29wZW4sIHNldE9wZW5dID0gdXNlU3RhdGUoZmFsc2UpO1xuICByZXR1cm4gKFxuICAgIDxDb2xsYXBzaWJsZVxuICAgICAgb3Blbj17b3Blbn1cbiAgICAgIG9uT3BlbkNoYW5nZT17c2V0T3Blbn1cbiAgICAgIGNsYXNzTmFtZT1cInJvdW5kZWQtbWQgYm9yZGVyIGJnLW11dGVkLzMwIHRleHQteHNcIlxuICAgID5cbiAgICAgIDxDb2xsYXBzaWJsZVRyaWdnZXIgY2xhc3NOYW1lPVwiZ3JvdXAgY3Vyc29yLXBvaW50ZXIgb3V0bGluZS1ub25lIGZvY3VzLXZpc2libGU6cmluZy0yIGZvY3VzLXZpc2libGU6cmluZy1yaW5nIGZsZXggdy1mdWxsIGl0ZW1zLWNlbnRlciBnYXAtMiBweC0yLjUgcHktMS41IHRleHQtbGVmdFwiPlxuICAgICAgICA8Q2hldnJvblJpZ2h0SWNvbiBjbGFzc05hbWU9XCJzaXplLTMuNSB0ZXh0LW11dGVkLWZvcmVncm91bmQgdHJhbnNpdGlvbi10cmFuc2Zvcm0gZ3JvdXAtZGF0YS1bcGFuZWwtb3Blbl06cm90YXRlLTkwXCIgLz5cbiAgICAgICAgPFdyZW5jaEljb24gY2xhc3NOYW1lPVwic2l6ZS0zLjUgdGV4dC1tdXRlZC1mb3JlZ3JvdW5kXCIgLz5cbiAgICAgICAgPHNwYW4gY2xhc3NOYW1lPVwiZm9udC1tZWRpdW1cIj57dG9vbExhYmVsKGNhbGwubmFtZSl9PC9zcGFuPlxuICAgICAgICA8Y29kZSBjbGFzc05hbWU9XCJ0ZXh0LW11dGVkLWZvcmVncm91bmRcIj57Y2FsbC5uYW1lfTwvY29kZT5cbiAgICAgICAgPHNwYW4gY2xhc3NOYW1lPVwibWwtYXV0b1wiPlxuICAgICAgICAgIDxTdGF0dXNCYWRnZSBzdGF0dXM9e2NhbGxTdGF0dXMoY2FsbCwgcmVzdWx0LCBhd2FpdGluZ0FwcHJvdmFsKX0gLz5cbiAgICAgICAgPC9zcGFuPlxuICAgICAgPC9Db2xsYXBzaWJsZVRyaWdnZXI+XG4gICAgICA8Q29sbGFwc2libGVDb250ZW50IGNsYXNzTmFtZT1cInNwYWNlLXktMiBib3JkZXItdCBweC0yLjUgcHktMlwiPlxuICAgICAgICA8ZGl2PlxuICAgICAgICAgIDxkaXYgY2xhc3NOYW1lPVwibWItMSB0ZXh0LW11dGVkLWZvcmVncm91bmRcIj7snbjsnpA8L2Rpdj5cbiAgICAgICAgICA8cHJlIGNsYXNzTmFtZT1cIm1heC1oLTQ4IG92ZXJmbG93LWF1dG8gcm91bmRlZCBiZy1iYWNrZ3JvdW5kIHAtMiB3aGl0ZXNwYWNlLXByZS13cmFwIGJyZWFrLWFsbFwiPlxuICAgICAgICAgICAge3ByZXR0eShjYWxsLmFyZ3VtZW50cyl9XG4gICAgICAgICAgPC9wcmU+XG4gICAgICAgIDwvZGl2PlxuICAgICAgICB7cmVzdWx0ICYmIChcbiAgICAgICAgICA8ZGl2PlxuICAgICAgICAgICAgPGRpdiBjbGFzc05hbWU9XCJtYi0xIHRleHQtbXV0ZWQtZm9yZWdyb3VuZFwiPuqysOqzvDwvZGl2PlxuICAgICAgICAgICAgPHByZSBjbGFzc05hbWU9XCJtYXgtaC03MiBvdmVyZmxvdy1hdXRvIHJvdW5kZWQgYmctYmFja2dyb3VuZCBwLTIgd2hpdGVzcGFjZS1wcmUtd3JhcCBicmVhay1hbGxcIj5cbiAgICAgICAgICAgICAge3ByZXR0eShyZXN1bHRUZXh0KHJlc3VsdCkpfVxuICAgICAgICAgICAgPC9wcmU+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgICl9XG4gICAgICA8L0NvbGxhcHNpYmxlQ29udGVudD5cbiAgICA8L0NvbGxhcHNpYmxlPlxuICApO1xufVxuXG4vKipcbiAqIE9uZSBjaGF0IG1lc3NhZ2UuIEFzc2lzdGFudCB0ZXh0IHJlbmRlcnMgYXMgTWFya2Rvd24gKGBzdHJlYW1pbmdgIHdoaWxlIGl0IGlzIHN0aWxsIGFycml2aW5nKTtcbiAqIHVzZXIgdGV4dCBzdGF5cyBleGFjdGx5IGFzIHR5cGVkLiBUb29sIGNhbGxzIHNob3cgd2hhdCB3YXMgbG9va2VkIHVwIGFuZCB3aGF0IGNhbWUgYmFjay5cbiAqL1xuLyoqXG4gKiBBIG1lc3NhZ2UgdGhlIHJ1bm5pbmcgYW5zd2VyIHRvb2sgaW4gKHN0ZWVyZWQsIG9yIGF0IGEgdG9vbCBjYWxsKS4gSXQgc2hvd3Mgd2hlcmUgdGhlIHNhdmVkXG4gKiBjb252ZXJzYXRpb24gd2lsbCBoYXZlIGl0LCB1bnRpbCB0aGUgcnVuIGVuZHMgYW5kIHRoZSBjb252ZXJzYXRpb24gaXMgcmVhZCBhZ2Fpbi5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIERlbGl2ZXJlZE1lc3NhZ2VWaWV3KHsgbWVzc2FnZSB9OiB7IG1lc3NhZ2U6IFF1ZXVlZE1lc3NhZ2UgfSkge1xuICBjb25zdCBpbWFnZXMgPSBtZXNzYWdlLmF0dGFjaG1lbnRJZHMubWFwKChpZCwgaW5kZXgpID0+ICh7XG4gICAgbnVtYmVyOiBpbmRleCArIDEsXG4gICAgdXJsOiBhdHRhY2htZW50VXJsKGlkKSxcbiAgfSkpO1xuICByZXR1cm4gPFVzZXJNZXNzYWdlQm9keSB0ZXh0PXttZXNzYWdlLnRleHR9IGltYWdlcz17aW1hZ2VzfSAvPjtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIE1lc3NhZ2VWaWV3KHtcbiAgbWVzc2FnZSxcbiAgc3RyZWFtaW5nLFxuICBhd2FpdGluZ0FwcHJvdmFsLFxuICB0YXNrcyxcbiAgdHJhY2VDb25uZWN0aW9uLFxuICByZWFkT25seSxcbiAgb25SZXN1bWVUYXNrLFxuICBvbkFyY2hpdmVUYXNrLFxuICBvbkRlbGV0ZVRhc2ssXG59OiB7XG4gIG1lc3NhZ2U6IFVJTWVzc2FnZTtcbiAgc3RyZWFtaW5nOiBib29sZWFuO1xuICAvKiogVG9vbCBjYWxsIGlkcyB3aXRoIGFuIGFwcHJvdmFsIGNhcmQgb3Blbi4gKi9cbiAgYXdhaXRpbmdBcHByb3ZhbDogcmVhZG9ubHkgc3RyaW5nW107XG4gIHRhc2tzOiByZWFkb25seSBUcmFjZVRhc2tWaWV3W107XG4gIHRyYWNlQ29ubmVjdGlvbjogVHJhY2VDb25uZWN0aW9uO1xuICByZWFkT25seTogYm9vbGVhbjtcbiAgb25SZXN1bWVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldywgY29uZmlybVVuY2VydGFpbjogYm9vbGVhbikgPT4gUHJvbWlzZTxSZXN1bWVBY3Rpb25SZXN1bHQ+O1xuICBvbkFyY2hpdmVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldykgPT4gUHJvbWlzZTxBcmNoaXZlQWN0aW9uUmVzdWx0PjtcbiAgb25EZWxldGVUYXNrOiAodGFzazogVHJhY2VUYXNrVmlldykgPT4gUHJvbWlzZTxEZWxldGVBY3Rpb25SZXN1bHQ+O1xufSkge1xuICBjb25zdCBpc1VzZXIgPSBtZXNzYWdlLnJvbGUgPT09IFwidXNlclwiO1xuXG4gIGlmIChpc1VzZXIpIHtcbiAgICBjb25zdCB0ZXh0ID0gbWVzc2FnZS5wYXJ0c1xuICAgICAgLmZsYXRNYXAoKHBhcnQpID0+IChwYXJ0LnR5cGUgPT09IFwidGV4dFwiID8gW3BhcnQuY29udGVudF0gOiBbXSkpXG4gICAgICAuam9pbihcIlwiKTtcbiAgICAvLyBPbmx5IG91ciBvd24gYXR0YWNobWVudHMgYXJlIHNob3duOyBhbiBpbWFnZSBwYXJ0IHBvaW50aW5nIGVsc2V3aGVyZSBpcyBub3QgbG9hZGVkLlxuICAgIGNvbnN0IGltYWdlcyA9IG1lc3NhZ2UucGFydHNcbiAgICAgIC5mbGF0TWFwKChwYXJ0KSA9PlxuICAgICAgICBwYXJ0LnR5cGUgPT09IFwiaW1hZ2VcIiAmJlxuICAgICAgICBwYXJ0LnNvdXJjZS50eXBlID09PSBcInVybFwiICYmXG4gICAgICAgIGlzVHJ1dGh5KGF0dGFjaG1lbnRJZE9mKHBhcnQuc291cmNlLnZhbHVlKSlcbiAgICAgICAgICA/IFtwYXJ0LnNvdXJjZS52YWx1ZV1cbiAgICAgICAgICA6IFtdLFxuICAgICAgKVxuICAgICAgLm1hcCgodXJsLCBpbmRleCkgPT4gKHsgbnVtYmVyOiBpbmRleCArIDEsIHVybCB9KSk7XG4gICAgcmV0dXJuIDxVc2VyTWVzc2FnZUJvZHkgdGV4dD17dGV4dH0gaW1hZ2VzPXtpbWFnZXN9IC8+O1xuICB9XG5cbiAgcmV0dXJuIChcbiAgICA8ZGl2IGNsYXNzTmFtZT1cImZsZXgganVzdGlmeS1zdGFydFwiPlxuICAgICAgPGRpdiBjbGFzc05hbWU9XCJmbGV4IG1heC13LVs4NSVdIGZsZXgtY29sIGdhcC0yIHRleHQtc20vcmVsYXhlZFwiPlxuICAgICAgICB7bWVzc2FnZS5wYXJ0cy5tYXAoKHBhcnQsIGluZGV4KSA9PiB7XG4gICAgICAgICAgaWYgKHBhcnQudHlwZSA9PT0gXCJ0aGlua2luZ1wiKVxuICAgICAgICAgICAgcmV0dXJuIChcbiAgICAgICAgICAgICAgPENvbGxhcHNpYmxlIGtleT17YHRoaW5raW5nLSR7aW5kZXh9YH0+XG4gICAgICAgICAgICAgICAgPENvbGxhcHNpYmxlVHJpZ2dlciBjbGFzc05hbWU9XCJncm91cCBjdXJzb3ItcG9pbnRlciBvdXRsaW5lLW5vbmUgZm9jdXMtdmlzaWJsZTpyaW5nLTIgZm9jdXMtdmlzaWJsZTpyaW5nLXJpbmcgZmxleCBpdGVtcy1jZW50ZXIgZ2FwLTIgdGV4dC1tdXRlZC1mb3JlZ3JvdW5kXCI+XG4gICAgICAgICAgICAgICAgICA8Q2hldnJvblJpZ2h0SWNvbiBjbGFzc05hbWU9XCJzaXplLTQgdHJhbnNpdGlvbi10cmFuc2Zvcm0gZ3JvdXAtZGF0YS1bcGFuZWwtb3Blbl06cm90YXRlLTkwXCIgLz5cbiAgICAgICAgICAgICAgICAgIHtzdHJlYW1pbmcgJiYgaW5kZXggPT09IG1lc3NhZ2UucGFydHMubGVuZ3RoIC0gMSA/IFwi7LaU66GgIOykkVwiIDogXCLstpTroaAg64K07JqpXCJ9XG4gICAgICAgICAgICAgICAgPC9Db2xsYXBzaWJsZVRyaWdnZXI+XG4gICAgICAgICAgICAgICAgPENvbGxhcHNpYmxlQ29udGVudCBjbGFzc05hbWU9XCJtdC0yIG1heC1oLTgwIG92ZXJmbG93LWF1dG8gd2hpdGVzcGFjZS1wcmUtd3JhcCBicmVhay13b3JkcyB0ZXh0LW11dGVkLWZvcmVncm91bmRcIj5cbiAgICAgICAgICAgICAgICAgIHtwYXJ0LmNvbnRlbnR9XG4gICAgICAgICAgICAgICAgPC9Db2xsYXBzaWJsZUNvbnRlbnQ+XG4gICAgICAgICAgICAgIDwvQ29sbGFwc2libGU+XG4gICAgICAgICAgICApO1xuICAgICAgICAgIGlmIChwYXJ0LnR5cGUgPT09IFwidGV4dFwiKVxuICAgICAgICAgICAgcmV0dXJuIDxNYXJrZG93biBrZXk9e2B0ZXh0LSR7aW5kZXh9YH0gdGV4dD17cGFydC5jb250ZW50fSBzdHJlYW1pbmc9e3N0cmVhbWluZ30gLz47XG4gICAgICAgICAgaWYgKHBhcnQudHlwZSA9PT0gXCJ0b29sLWNhbGxcIilcbiAgICAgICAgICAgIHJldHVybiAoXG4gICAgICAgICAgICAgIDxUb29sQ2FsbFZpZXdcbiAgICAgICAgICAgICAgICBrZXk9e2B0b29sLSR7cGFydC5pZH1gfVxuICAgICAgICAgICAgICAgIGNhbGw9e3BhcnR9XG4gICAgICAgICAgICAgICAgcmVzdWx0PXttZXNzYWdlLnBhcnRzLmZpbmRMYXN0KFxuICAgICAgICAgICAgICAgICAgKHJlc3VsdCk6IHJlc3VsdCBpcyBUb29sUmVzdWx0ID0+XG4gICAgICAgICAgICAgICAgICAgIHJlc3VsdC50eXBlID09PSBcInRvb2wtcmVzdWx0XCIgJiYgcmVzdWx0LnRvb2xDYWxsSWQgPT09IHBhcnQuaWQsXG4gICAgICAgICAgICAgICAgKX1cbiAgICAgICAgICAgICAgICBhd2FpdGluZ0FwcHJvdmFsPXthd2FpdGluZ0FwcHJvdmFsLmluY2x1ZGVzKHBhcnQuaWQpfVxuICAgICAgICAgICAgICAgIHRhc2s9e3Rhc2tGb3JUb29sQ2FsbCh0YXNrcywgcGFydC5pZCl9XG4gICAgICAgICAgICAgICAgdHJhY2VDb25uZWN0aW9uPXt0cmFjZUNvbm5lY3Rpb259XG4gICAgICAgICAgICAgICAgcmVhZE9ubHk9e3JlYWRPbmx5fVxuICAgICAgICAgICAgICAgIG9uUmVzdW1lVGFzaz17b25SZXN1bWVUYXNrfVxuICAgICAgICAgICAgICAgIG9uQXJjaGl2ZVRhc2s9e29uQXJjaGl2ZVRhc2t9XG4gICAgICAgICAgICAgICAgb25EZWxldGVUYXNrPXtvbkRlbGV0ZVRhc2t9XG4gICAgICAgICAgICAgIC8+XG4gICAgICAgICAgICApO1xuICAgICAgICAgIHJldHVybiBudWxsO1xuICAgICAgICB9KX1cbiAgICAgIDwvZGl2PlxuICAgIDwvZGl2PlxuICApO1xufVxuIl0sImZpbGUiOiIvVXNlcnMvY3JlZWplZS9ldGMvY29udGV4dC1nZW5lcmFjdGl2ZS1hZ2VudC9hcHBzL2FnZW50L2FwcC9lbnRyeS9jaGF0L21lc3NhZ2UudHN4In0=