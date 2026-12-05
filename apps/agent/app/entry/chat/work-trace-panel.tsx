import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { isTruthy } from "../../truthy.ts";
import { Data, Schema } from "effect";
import type { HeartbeatState, RunEventKind, TraceTaskDetail, TraceTaskView } from "memory-agent";
import type { SubagentTranscript } from "memory-agent/app-api";
import {
  ActivityIcon,
  ChevronRightIcon,
  CircleDotIcon,
  HistoryIcon,
  MessagesSquareIcon,
  NetworkIcon,
  PanelRightOpenIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { Separator } from "~/components/ui/separator";
import { koreanTimeOfDayOf } from "../shared/local-time";
import { failureLabel } from "../session/attempt-failure";
import {
  endedTasks,
  runningTasks,
  StepLabel,
  stepLabel,
  useWorkTrace,
  type TraceConnection,
} from "../session/work-trace";
import { useSessionTraceTaskQuery, useSessionTraceTranscriptQuery } from "../queries/session";
import { duration, TranscriptMessageView } from "./message";
const OpenTraceDetail = Schema.Struct({ taskId: Schema.String });
const depthPadding = ["pl-2", "pl-5", "pl-8", "pl-11"] as const;

const statusLabel = {
  queued: msg({ message: "대기 중", comment: "Status badge of a task in Work Trace" }),
  running: msg({ message: "실행 중", comment: "Status badge of a task in Work Trace" }),
  waiting: msg({ message: "승인 대기", comment: "Status badge of a task in Work Trace" }),
  blocked: msg({ message: "확인 필요", comment: "Status badge of a task in Work Trace" }),
  interrupted: msg({ message: "중단됨", comment: "Status badge of a task in Work Trace" }),
  resumable: msg({ message: "다시 시도 가능", comment: "Status badge of a task in Work Trace" }),
  resuming: msg({ message: "다시 시도 중", comment: "Status badge of a task in Work Trace" }),
  completed: msg({ message: "완료", comment: "Status badge of a task in Work Trace" }),
  failed: msg({ message: "실패", comment: "Status badge of a task in Work Trace" }),
  cancelled: msg({ message: "취소됨", comment: "Status badge of a task in Work Trace" }),
  archived: msg({ message: "보관됨", comment: "Status badge of a task in Work Trace" }),
  deleted: msg({ message: "삭제됨", comment: "Status badge of a task in Work Trace" }),
} satisfies Record<TraceTaskView["status"], MessageDescriptor>;

const connectionLabel = {
  connecting: msg({ message: "연결 중", comment: "Work Trace live connection status" }),
  live: msg({ message: "실시간 연결됨", comment: "Work Trace live connection status" }),
  reconnecting: msg`저장된 기록 표시 중 · 재연결 중`,
} satisfies Record<TraceConnection, MessageDescriptor>;

type ArtifactLocator = NonNullable<TraceTaskDetail["artifacts"][number]["locator"]>;
const ArtifactLocator = Data.taggedEnum<ArtifactLocator>();

const heartbeatLabel = {
  working: msg({ message: "작업 중", comment: "What a running task is doing now, in Work Trace" }),
  idle: msg({ message: "대기", comment: "What a running task is doing now, in Work Trace" }),
  waiting: msg({
    message: "응답 대기",
    comment: "What a running task is doing now, in Work Trace",
  }),
} satisfies Record<HeartbeatState, MessageDescriptor>;

const locatorLabel = ArtifactLocator.$match({
  file: ({ path, sha256 }) => `${path} · sha256 ${sha256}`,
  generated: ({ reference }) => reference,
  external: ({ reference }) => reference,
});

type TraceArtifact = TraceTaskDetail["artifacts"][number];

const artifactKindLabel = {
  file: msg({ message: "파일", comment: "Kind of a result a task produced, in Work Trace" }),
  generated: msg({
    message: "생성한 결과",
    comment: "Kind of a result a task produced, in Work Trace: output the app stores itself",
  }),
  external: msg({
    message: "외부 결과",
    comment: "Kind of a result a task produced, in Work Trace: something outside the app",
  }),
} satisfies Record<TraceArtifact["kind"], MessageDescriptor>;

const verificationLabel = {
  unverified: msg({
    message: "확인 전",
    comment: "Whether a task's result was checked, in Work Trace",
  }),
  verified: msg({
    message: "확인됨",
    comment: "Whether a task's result was checked, in Work Trace",
  }),
  invalidated: msg({
    message: "무효",
    comment: "Whether a task's result was checked, in Work Trace: it no longer holds",
  }),
  unavailable: msg({
    message: "읽을 수 없음",
    comment: "Whether a task's result was checked, in Work Trace",
  }),
  source_deleted: msg({
    message: "원본 삭제됨",
    comment: "Whether a task's result was checked, in Work Trace",
  }),
} satisfies Record<TraceArtifact["verification"], MessageDescriptor>;

const eventKindLabel = {
  attempt_queued: msg({
    message: "대기열에 들어감",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  attempt_started: msg({
    message: "실행 시작",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  approval_waiting: msg({
    message: "승인 요청",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  approval_resolved: msg({
    message: "승인 응답",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  steered: msg({
    message: "추가 지시 전달",
    comment:
      "One event in a task's activity log, in Work Trace: more instructions reached the agent",
  }),
  attempt_interrupted: msg({
    message: "실행 중단",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  attempt_completed: msg({
    message: "실행 완료",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  attempt_failed: msg({
    message: "실행 실패",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  attempt_cancelled: msg({
    message: "실행 취소",
    comment: "One event in a task's activity log, in Work Trace",
  }),
  resume_requested: msg({
    message: "다시 시도 요청",
    comment: "One event in a task's activity log, in Work Trace",
  }),
} satisfies Record<RunEventKind, MessageDescriptor>;

/**
 * The step a task's last heartbeat recorded, in the user's words when the page knows it; null
 * when the heartbeat named none.
 */
function useStepText() {
  const { t } = useLingui();
  return (step: string | null) =>
    step === null
      ? null
      : StepLabel.$match(stepLabel(step), {
          Known: ({ descriptor }) => t(descriptor),
          Raw: ({ text }) => text,
        });
}

function artifactLocatorLabel(locator: ArtifactLocator | null): React.ReactNode {
  if (!isTruthy(locator)) return <Trans>원본 위치가 삭제되었거나 가려졌습니다.</Trans>;
  return locatorLabel(locator);
}

export function TaskTree({
  tasks,
  selectedTaskId,
  onSelect,
}: {
  tasks: readonly TraceTaskView[];
  selectedTaskId: string | null;
  onSelect: (taskId: string) => void;
}) {
  const { t } = useLingui();
  const stepText = useStepText();
  const branch = (parentId: string | null, depth: number): React.ReactNode =>
    tasks
      .filter((task) =>
        parentId === null
          ? task.parentTaskId === null || !tasks.some(({ id }) => id === task.parentTaskId)
          : task.parentTaskId === parentId,
      )
      .map((task) => (
        <div key={task.id} className="min-w-0">
          <button
            type="button"
            className={`flex w-full min-w-0 items-start gap-2 rounded-md py-2 pr-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${depthPadding[Math.min(depth, depthPadding.length - 1)]}`}
            aria-current={selectedTaskId === task.id ? "true" : undefined}
            onClick={() => onSelect(task.id)}
          >
            <ChevronRightIcon
              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{task.title}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {task.agentName} · {stepText(task.heartbeat?.step ?? null) ?? task.request}
              </span>
            </span>
            <Badge
              variant={
                task.status === "blocked" || task.status === "failed" ? "destructive" : "secondary"
              }
            >
              {t(statusLabel[task.status])}
            </Badge>
          </button>
          {branch(task.id, depth + 1)}
        </div>
      ));
  return (
    <nav className="min-w-0" aria-label={t`작업 트리`}>
      {branch(null, 0)}
    </nav>
  );
}

/** When an attempt started, how long it waited to, and how long it ran once it ended. */
function AttemptTimes({
  createdAt,
  startedAt,
  finishedAt,
}: {
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
}) {
  const startedTime = koreanTimeOfDayOf(startedAt);
  const waited = duration(startedAt - createdAt);
  const ran = finishedAt === null ? null : duration(finishedAt - startedAt);
  return (
    <p className="mt-1 text-muted-foreground">
      <Trans comment="When a task attempt started, in Work Trace">{startedTime} 시작</Trans> ·{" "}
      <Trans comment="How long a task attempt waited in the queue before it started, in Work Trace">
        기다림 {waited}
      </Trans>
      {ran !== null && (
        <>
          {" "}
          ·{" "}
          <Trans comment="How long a task attempt ran from start to end, in Work Trace">
            걸림 {ran}
          </Trans>
        </>
      )}
    </p>
  );
}

/**
 * The agent's conversation: every task it ran, since a named agent keeps one thread for all of
 * them. The newest page comes first from the server; older ones load on request above it.
 */
export function TranscriptView({
  subagent,
  messages,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  subagent: SubagentTranscript["subagent"];
  messages: SubagentTranscript["messages"];
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
}) {
  return (
    <div className="mt-2 min-w-0 space-y-3">
      <p className="text-xs text-muted-foreground">
        <Trans>이 에이전트의 대화 전체(다른 작업 포함)를 보입니다.</Trans>
      </p>
      {subagent.lastAnswer !== null && (
        <div className="rounded-md border p-2 text-xs">
          <p className="font-medium">
            <Trans comment="Heading of a preview of the last answer a subagent gave">
              에이전트의 마지막 답
            </Trans>
          </p>
          <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-muted-foreground">
            {subagent.lastAnswer}
          </p>
        </div>
      )}
      {hasOlder && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loadingOlder}
          onClick={onLoadOlder}
        >
          <Trans comment="Button that loads the older part of a subagent's conversation">
            이전 대화 더 보기
          </Trans>
        </Button>
      )}
      {messages.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <Trans>아직 저장된 대화가 없습니다.</Trans>
        </p>
      ) : (
        <div className="min-w-0 space-y-3">
          {messages.map((message) => (
            <TranscriptMessageView key={message.id} message={message} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Reads the agent's conversation page by page and shows it, the oldest page on top. */
function TaskTranscript({
  projectId,
  sessionId,
  agentId,
}: {
  projectId: string;
  sessionId: string;
  agentId: string;
}) {
  const transcript = useSessionTraceTranscriptQuery(projectId, sessionId, agentId);
  const pages = transcript.data?.pages ?? [];
  return (
    <section aria-labelledby="trace-transcript">
      <h3 id="trace-transcript" className="flex items-center gap-2 text-sm font-medium">
        <MessagesSquareIcon className="size-4" aria-hidden />{" "}
        <Trans comment="Section heading: the conversation of the agent that ran a task">
          에이전트의 대화
        </Trans>
      </h3>
      {transcript.isError ? (
        <p className="mt-2 text-xs text-destructive">
          <Trans>대화를 불러오지 못했습니다.</Trans>
        </p>
      ) : pages[0] === undefined ? (
        <p className="mt-2 text-xs text-muted-foreground">
          <Trans>대화를 불러오는 중입니다.</Trans>
        </p>
      ) : (
        <TranscriptView
          subagent={pages[0].subagent}
          messages={pages.toReversed().flatMap((page) => page.messages)}
          hasOlder={transcript.hasNextPage}
          loadingOlder={transcript.isFetchingNextPage}
          onLoadOlder={() => void transcript.fetchNextPage()}
        />
      )}
    </section>
  );
}

export function TaskDetail({
  projectId,
  sessionId,
  detail,
}: {
  projectId: string;
  sessionId: string;
  detail: TraceTaskDetail | null;
}) {
  const { t } = useLingui();
  const stepText = useStepText();
  if (!(detail !== null))
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <Trans>작업을 선택하면 실행 근거가 표시됩니다.</Trans>
      </p>
    );
  const task = detail.task;
  return (
    <div className="min-w-0 space-y-5 p-4 break-words">
      <section className="min-w-0" aria-labelledby="trace-overview">
        <div className="flex min-w-0 items-center gap-2">
          <h3 id="trace-overview" className="min-w-0 break-words font-medium">
            {task.title}
          </h3>
          <Badge className="ml-auto" variant="outline">
            {t(statusLabel[task.status])}
          </Badge>
        </div>
        <p className="mt-2 text-sm">{task.request}</p>
        {task.heartbeat !== null && (
          <p className="mt-2 text-xs text-muted-foreground">
            {t(heartbeatLabel[task.heartbeat.state])} · {stepText(task.heartbeat.step)} ·{" "}
            {koreanTimeOfDayOf(task.heartbeat.at)}
          </p>
        )}
        {task.latestFailure !== null && (
          <p className="mt-1 text-xs text-destructive">{failureLabel(task.latestFailure)}</p>
        )}
        <dl className="mt-3 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <dt>
            <Trans comment="Label of the agent name in a Work Trace task overview">에이전트</Trans>
          </dt>
          <dd className="min-w-0 break-words">{task.agentName}</dd>
          <dt>
            <Trans comment="Label of a task's id in a Work Trace task overview">작업 id</Trans>
          </dt>
          <dd className="min-w-0 truncate font-mono" title={task.id}>
            {task.id}
          </dd>
        </dl>
      </section>
      <Separator />
      <section aria-labelledby="trace-attempts">
        <h3 id="trace-attempts" className="flex items-center gap-2 text-sm font-medium">
          <HistoryIcon className="size-4" aria-hidden /> <Trans>실행 이력</Trans>
        </h3>
        <ol className="mt-2 space-y-2">
          {detail.attempts.map(({ attemptNumber, chatRunId, ...attempt }) => (
            <li key={attempt.id} className="rounded-md border p-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-medium">
                  <Trans comment="One run of a task, by its number, in Work Trace">
                    시도 {attemptNumber}
                  </Trans>
                </span>
                <Badge className="ml-auto" variant="secondary">
                  {t(statusLabel[attempt.status])}
                </Badge>
              </div>
              <p className="mt-1 truncate text-muted-foreground" title={chatRunId}>
                <Trans comment="Id of the chat run a task attempt ran in">실행 {chatRunId}</Trans>
              </p>
              {attempt.startedAt !== null && (
                <AttemptTimes
                  createdAt={attempt.createdAt}
                  startedAt={attempt.startedAt}
                  finishedAt={attempt.finishedAt}
                />
              )}
              {attempt.resumedFromAttemptId && (
                <p className="mt-1 text-muted-foreground">
                  <Trans>이전 실행을 다시 시도함</Trans>
                </p>
              )}
              {attempt.failure !== null && (
                <p className="mt-1 text-destructive">{failureLabel(attempt.failure)}</p>
              )}
            </li>
          ))}
        </ol>
      </section>
      <section aria-labelledby="trace-artifacts">
        <h3 id="trace-artifacts" className="flex items-center gap-2 text-sm font-medium">
          <CircleDotIcon className="size-4" aria-hidden />{" "}
          <Trans comment="Section heading: files and outputs a task produced">결과물</Trans>
        </h3>
        {detail.artifacts.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <Trans>연결된 결과물이 없습니다.</Trans>
          </p>
        ) : (
          <ul className="mt-2 space-y-2">
            {detail.artifacts.map((artifact) => (
              <li key={artifact.id} className="rounded-md border p-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{t(artifactKindLabel[artifact.kind])}</span>
                  <Badge className="ml-auto" variant="secondary">
                    {t(verificationLabel[artifact.verification])}
                  </Badge>
                </div>
                <p className="mt-1 text-muted-foreground">
                  {artifact.mediaType ?? (
                    <Trans comment="An artifact whose media type is unknown">형식 정보 없음</Trans>
                  )}
                </p>
                <p className="mt-1 break-all font-mono text-muted-foreground">
                  {artifactLocatorLabel(artifact.locator)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="trace-activity">
        <h3 id="trace-activity" className="flex items-center gap-2 text-sm font-medium">
          <ActivityIcon className="size-4" aria-hidden />{" "}
          <Trans comment="Section heading: the event log of a task">활동</Trans>
        </h3>
        <ol className="mt-2 space-y-3 border-l pl-3">
          {detail.events.map((event) => (
            <li key={event.id} className="text-xs">
              <p>{t(eventKindLabel[event.kind])}</p>
              <p className="mt-0.5 text-muted-foreground">
                {koreanTimeOfDayOf(event.occurredAt)} · {event.summary}
              </p>
            </li>
          ))}
        </ol>
      </section>
      {task.agentId !== null && (
        <>
          <Separator />
          <TaskTranscript projectId={projectId} sessionId={sessionId} agentId={task.agentId} />
        </>
      )}
    </div>
  );
}

/**
 * The conversation's tasks still going and those that stopped or ended: its kanban cards' runs
 * and its subagents. Archived and deleted tasks are left out.
 */
function PanelBody({
  projectId,
  sessionId,
  selectedTaskId,
  onSelectedTaskIdChange,
}: {
  projectId: string;
  sessionId: string;
  selectedTaskId: string | null;
  onSelectedTaskIdChange: (taskId: string | null) => void;
}) {
  const { t } = useLingui();
  const { tasks, connection, failed } = useWorkTrace(sessionId);
  const running = runningTasks(tasks);
  const ended = endedTasks(tasks);
  const shownTaskId = selectedTaskId ?? running[0]?.id ?? ended[0]?.id ?? null;
  const detail = useSessionTraceTaskQuery(projectId, sessionId, shownTaskId).data ?? null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <p
        className="flex min-w-0 items-center justify-end gap-1 border-b p-2 text-right text-xs text-muted-foreground"
        role="status"
      >
        {t(connectionLabel[connection])}
        {connection === "reconnecting" && <RefreshCwIcon className="size-3" aria-hidden />}
      </p>
      {failed && (
        <p className="border-b px-3 py-2 text-xs text-destructive">
          <Trans>Work Trace를 불러오지 못했습니다.</Trans>
        </p>
      )}
      <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(8rem,35%)_1fr]">
        <div className="min-h-0 min-w-0 border-b">
          <ScrollArea className="h-full min-w-0">
            <div className="min-w-0 p-2">
              <h3 className="px-2 pt-1 text-xs font-medium text-muted-foreground">
                <Trans comment="Heading of the Work Trace list of tasks still going">진행 중</Trans>
              </h3>
              {running.length === 0 ? (
                <p className="p-3 text-sm text-muted-foreground">
                  <Trans>진행 중인 작업이 없습니다.</Trans>
                </p>
              ) : (
                <TaskTree
                  tasks={running}
                  selectedTaskId={shownTaskId}
                  onSelect={onSelectedTaskIdChange}
                />
              )}
              {ended.length > 0 && (
                <>
                  <h3 className="mt-3 px-2 pt-1 text-xs font-medium text-muted-foreground">
                    <Trans comment="Heading of the Work Trace list of tasks that stopped, finished, failed or were cancelled">
                      멈추거나 끝난 작업
                    </Trans>
                  </h3>
                  <TaskTree
                    tasks={ended}
                    selectedTaskId={shownTaskId}
                    onSelect={onSelectedTaskIdChange}
                  />
                </>
              )}
            </div>
          </ScrollArea>
        </div>
        <ScrollArea className="h-full min-h-0 min-w-0">
          <TaskDetail projectId={projectId} sessionId={sessionId} detail={detail} />
        </ScrollArea>
      </div>
    </div>
  );
}

export function WorkTracePanel({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  useEffect(() => {
    const show = (event: Event) => {
      const taskId =
        event instanceof CustomEvent && Schema.is(OpenTraceDetail)(event.detail)
          ? event.detail.taskId
          : null;
      setSelectedTaskId(taskId);
      setOpen(true);
    };
    window.addEventListener("work-trace:open", show);
    return () => window.removeEventListener("work-trace:open", show);
  }, []);
  return (
    <>
      {!open && (
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          aria-label={t`Work Trace 열기`}
          title={t`Work Trace 열기`}
          onClick={() => setOpen(true)}
        >
          <PanelRightOpenIcon />
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="min-w-0">
          <SheetHeader>
            <SheetTitle>
              <span className="flex items-center gap-2">
                <NetworkIcon aria-hidden /> Work Trace
              </span>
            </SheetTitle>
            <SheetDescription>
              <Trans>이 대화의 카드 작업과 하위 에이전트를 확인합니다.</Trans>
            </SheetDescription>
          </SheetHeader>
          <PanelBody
            projectId={projectId}
            sessionId={sessionId}
            selectedTaskId={selectedTaskId}
            onSelectedTaskIdChange={setSelectedTaskId}
          />
        </SheetContent>
      </Sheet>
    </>
  );
}
