# Plan 066: Work Trace가 아이의 대화와 끝난 작업을 보인다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작 기준점 (가장 먼저)**: `BASE=$(git rev-parse HEAD)`를 적어 둔다. 아래의 ratchet, diff, commit 수 검사는
> 모두 이 `$BASE`를 쓴다.
>
> **Drift check (먼저 실행)**: 아래 "Current state"의 발췌를 지금 코드와 맞춰 본다. 공백·줄바꿈의 차이와 ±3줄의
> 위치 차이는 drift가 아니다. `TaskTree`·`TaskDetail`·`PanelBody`의 모양, `runningTasks`, `SubagentTranscript`의
> 필드, `chat.ts`의 `snapshot`·`subagentTranscript`가 달라졌으면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (화면 표시만 바꾼다. 서버는 응답 하나의 모양만 바꾸고 그것을 읽는 화면은 아직 없다)
- **Depends on**: 없음. 061~065(kanban·subagents 서버)와 겹치는 파일 없음(chat.ts는 다른 곳).
- **Category**: UX (가시성)
- **Planned at**: commit `879a4591`, 2026-12-05

## Why this matters

사용자의 말: "서브에이전트 work trace가 실행 중 외에는 무엇도 보여주지 않는다." 이유는 셋이다.

1. **끝난 작업이 목록에서 사라진다.** `PanelBody`는 `runningTasks`(queued·running·waiting·blocked·resuming)만
   트리에 넣는다. 완료·실패·취소·멈춘 작업은 선택해 두지 않았으면 볼 길이 없다.
2. **보이는 줄이 서버의 영어 문구다.** 트리와 상세의 단계 줄은 `heartbeat.step`이고, 서버가 `"Queued"`,
   `"Subagent started"`, `` `Running ${call.name}` `` 같은 영어로 적는다. 활동 목록도 영어 `summary`와 날것의
   `kind`(`attempt_started`)를 그대로 보인다.
3. **아이가 무엇을 했는지 볼 곳이 없다.** 아이의 대화(메시지, 도구 호출과 결과, 마지막 답)는 서버에 저장돼 있고
   `GET /api/sessions/:session/subagents/:subagent`가 돌려주며, 클라이언트 `api.subagentTranscript`도 있다. 그러나
   부르는 화면이 없다.

시도마다의 시각(`createdAt`·`startedAt`·`finishedAt`)과 이벤트 시각(`occurredAt`)도 화면에 이미 와 있지만 그리지
않는다. 실패 단계는 `failureLabel`이 이미 보인다(`reason · stage`). 이 계획에서 새로 할 일은 없다.

## Current state

`apps/agent/app/entry/session/work-trace.ts:12-28`:

```
/** Statuses of a task that has not ended: it runs, waits to, or waits on someone. */
export const activeTaskStatuses: readonly TraceTaskView["status"][] = [
  "queued",
  "running",
  "waiting",
  "blocked",
  "resuming",
];

/** Tasks still going, that nobody asked to archive or delete. */
export const runningTasks = (tasks: readonly TraceTaskView[]) =>
  tasks.filter(
    (task) =>
      activeTaskStatuses.includes(task.status) &&
      task.archivedAt === null &&
      task.deleteRequestedAt === null,
  );
```

작업 상태(`TraceTaskView["status"]`)는 queued·running·waiting·blocked·interrupted·resumable·resuming·completed·
failed·cancelled·archived·deleted다(`work-trace-panel.tsx:35-48`의 `statusLabel` 표).

`apps/agent/app/entry/chat/work-trace-panel.tsx:297-355` (`PanelBody`, 요약):

```
/**
 * The conversation's tasks still going: its kanban cards' runs and its subagents. A task stays in
 * the detail when it ends while selected; the list keeps only the running ones.
 */
function PanelBody({ ... }) {
  const { t } = useLingui();
  const { tasks, connection, failed } = useWorkTrace(sessionId);
  const running = runningTasks(tasks);
  const shownTaskId = selectedTaskId ?? running[0]?.id ?? null;
  const detail = useSessionTraceTaskQuery(projectId, sessionId, shownTaskId).data ?? null;
  ...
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
  ...
        <ScrollArea className="h-full min-h-0 min-w-0">
          <TaskDetail detail={detail} />
        </ScrollArea>
```

`work-trace-panel.tsx` `TaskTree`(116-167)의 한 줄은 `{task.agentName} · {task.heartbeat?.step ?? task.request}`이고,
`TaskDetail`(169-295)은 개요(제목, 상태, 요청, `heartbeat` 상태·step·시각, `latestFailure`, 에이전트, 작업 id),
실행 이력(시도 번호, 상태, `chatRunId`, "이전 실행을 다시 시도함", `failure`), 결과물, 활동을 그린다. 활동은 이렇다
(283-290):

```
          {detail.events.map((event) => (
            <li key={event.id} className="text-xs">
              <p>{event.summary}</p>
              <p className="mt-0.5 text-muted-foreground">
                {event.kind} · #{event.attemptSequence}
              </p>
            </li>
          ))}
```

시도의 화면 모양 `TraceAttemptView`(`packages/memory-agent/src/work-trace/contracts.ts:366-382`)에는
`startedAt`, `finishedAt`, `createdAt`(모두 ms, 앞 둘은 null 가능)이 있고, 이벤트 `TraceEventView`(419-421)에는
`occurredAt`이 있다. `RunEventKind`(contracts.ts:104-115)는 `attempt_queued`, `attempt_started`,
`approval_waiting`, `approval_resolved`, `steered`, `attempt_interrupted`, `attempt_completed`, `attempt_failed`,
`attempt_cancelled`, `resume_requested`이다. `memory-agent`의 `index.ts`가 `RunEventKind`, `HeartbeatState`,
`TraceAttemptView`를 내보낸다(index.ts:678-707).

서버가 적는 단계 문구(`heartbeat_step`. 시도 상태가 바뀔 때는 `transitionAttempt`의 summary가 step이 된다,
`work-trace/store.ts:944`):

- 정확한 문구: `"Queued"`(store.ts:861), `"Queued for retry"`(store.ts:1162), `"Stopped by a server restart"`
  (store.ts:656), `"Stopped responding"`(store.ts:1837), `"Subagent started"`(subagents.ts:910),
  `"Subagent completed"`·`"Subagent cancelled"`·`"Subagent failed"`(subagents.ts:173-175), `"Subagent crashed"`,
  `"Queued subagent cancelled"`, `"Subagent no longer exists"`, `"Subagent not started"`(subagents.ts의
  `transitionAttempt` 호출들)
- 접두 + 도구 이름: `` `Running ${call.name}` ``(subagents.ts:792), `` `Finished ${call.name}` ``(subagents.ts:677),
  `` `Waiting for approval: ${call.name}` ``(subagents.ts:614), `` `Approved: ${call.name}` ``·
  `` `Denied: ${call.name}` ``(subagents.ts:640)

아이의 대화 API. `packages/memory-agent/src/api/app-api/sessions.ts:110-113`과 470-474:

```
export const SubagentTranscript = Schema.Struct({
  subagent: SubagentView,
  messages: Schema.Array(StoredMessage),
});
...
    HttpApiEndpoint.get("subagentTranscript", "/api/sessions/:session/subagents/:subagent", {
      params: { ...session, subagent: Schema.String },
      success: SubagentTranscript,
      error: UnknownSubagent,
    }),
```

`packages/memory-agent/src/agent/chat.ts:3175-3182`:

```
    /** One subagent's saved conversation. */
    subagentTranscript: (sessionId: string, subagentId: string) =>
      subagents.transcript(sessionId, subagentId).pipe(
        Effect.mapError((cause) =>
          AgentOperationFailed.make({ operation: "load-transcript", cause }),
        ),
        Effect.filterOrFail(Predicate.isNotNull, () => ({ error: "subagent_not_found" }) as const),
      ),
```

`subagents.transcript`(`subagents/subagents.ts:1684-1696`)는 `runStore.thread(subagentThreadId(subagentId))`의
`StoredMessage` 배열과 `SubagentView`(`lastAnswer`, `error`, `status` 포함, subagents.ts:230-240)를 돌려준다.
`tests/agents/subagents.test.ts:118`이 이 서비스 값을 읽는다.

**아이의 thread에도 화면 메시지 행이 있다.** `RunStore.saveThread`(`loop/store.ts:361-393`)는 어느 thread든
`display.rewrite`로 `chat_thread_display_messages` 행을 만든다. 나누는 규칙은 `chat-state/display-messages.ts`
(15-21, 40-77)에 있다: user 메시지 하나, 또는 새 assistant id가 시작하는 assistant 메시지와 그 뒤 조각·도구 결과.
채팅의 `snapshot`은 그 행을 페이지로 읽어 화면 모양(`ChatMessage`)으로 준다. `chat.ts:2649-2657`:

```
    /** The chat API's `snapshot`: a page of the session's messages, its run and its approvals. */
    snapshot: (sessionId: string, limit: number, before: string | undefined) =>
      sessions
        .get(sessionId)
        .pipe(
          Effect.andThen(chatState.prepare(sessionId)),
          Effect.andThen(chatSnapshot(sessionId, limit, before)),
          Effect.provideService(RunStore, runStore),
        ),
```

`chatSnapshot`(`chat-state/snapshot.ts:110~`)은 `ChatSnapshot`(`messages`, `older`, `activeRun`, `interrupts`)을
준다. 채팅 API의 페이지 크기 schema는 `api/chat-api.ts:216-221`(`maxPageSize = 500`, `const PageSize`, export
안 됨)이고, 페이지가 한 번에 읽는 수는 `api/chat-session.ts:36-37` `export const pageSize = 20`
(`memory-agent/chat-session`으로 내보내짐)이다.

**이름 있는 에이전트는 여러 작업이 thread 하나를 함께 쓴다**(subagents.ts:1583-1613. 카드의 이름은
subagent-card-agent.ts:435, 599, 618, 640). 그래서 이 대화는 "이 작업의 대화"가 아니라 "이 에이전트의 대화 전체"다.
저장된 메시지에는 run id가 없어 작업마다 자를 수 없다(`chat-store/schema.ts:63-121`).

채팅의 메시지 그리기는 `apps/agent/app/entry/chat/message.tsx`의 `MessageView`(767행~, memo, 비교 함수
`sameMessageView` 707-718은 콜백의 동일성도 본다). props(692-701): `message: ChatMessage`, `streaming`,
`awaitingApproval`, `tasks`, `traceConnection`, `onArchiveTask`, `onDeleteTask`. `tasks`가 비어 있으면 모든 도구
호출이 `ToolCallCard`(인자·결과 접기)로 그려지고 보관·삭제 콜백은 불리지 않는다(`ToolCallView`, 593-627). 같은
파일이 `duration(milliseconds)`(338-348, 짧은 한국어 시간)과 `ArchiveActionResult`·`DeleteActionResult`
(417-429)를 내보낸다. 시각은 `../shared/local-time`의 `koreanTimeOfDayOf`를 쓴다.

쿼리 키. `apps/agent/app/entry/queries/keys.ts:57-60`:

```
    trace: (projectId: string, sessionId: string) =>
      [...appQueryKeys.session.root(projectId, sessionId), "trace"] as const,
    traceTask: (projectId: string, sessionId: string, taskId: string) =>
      [...appQueryKeys.session.trace(projectId, sessionId), "task", taskId] as const,
```

`useWorkTrace`(session/work-trace.ts:38~)는 trace SSE의 `snapshot`·`trace`·`progress` 이벤트마다
`sessionQueries.trace`의 키를 invalidate한다. `traceTask` 키가 그 아래에 있어 상세도 함께 다시 읽힌다.

화면 테스트의 본보기: `apps/agent/app/entry/chat/workflow-panel.test.tsx` (`renderToStaticMarkup`을
`I18nProvider`로 감싸 HTML 문자열을 검사한다).

## 설계 (정한 것, 바꾸지 않는다)

1. **아이의 대화는 채팅과 같은 화면 모양·페이지로 준다.** `subagentTranscript(sessionId, subagentId, limit,
   before)`는 `subagents.transcript`로 아이가 있는지(와 `SubagentView`)를 확인한 뒤,
   `chatState.prepare(threadId)`와 `chatSnapshot(threadId, limit, before)`(`threadId = subagentThreadId(subagentId)`)를
   `Effect.provideService(RunStore, runStore)`로 돌린다(위 `snapshot`과 같은 꼴). 응답은
   `{ subagent, messages: ChatMessage[], older: string | null }`. 새 변환 함수는 만들지 않는다.
2. **엔드포인트는 쿼리 `limit`, `before`를 받는다.** `api/chat-api.ts`의 `PageSize`를 export해 그대로 쓴다.
   클라이언트는 `memory-agent/chat-session`의 `pageSize`(20)를 넘긴다.
3. **이름은 "에이전트의 대화"다.** 이름 있는 에이전트는 여러 작업이 thread를 함께 쓰므로, 칸 안내는 "이 에이전트의
   대화 전체(다른 작업 포함)", 답 미리보기 제목은 "에이전트의 마지막 답"이다.
4. **트리는 두 묶음**: "진행 중"(`runningTasks`)과 "멈추거나 끝난 작업"(`endedTasks`). `endedTasks`는 상태가
   활성 상태도 `archived`·`deleted`도 아니고, `archivedAt`·`deleteRequestedAt`이 null인 작업을 `updatedAt` 내림차순으로
   준다. 그래서 `interrupted`·`resumable`·`completed`·`failed`·`cancelled`가 들어간다. 처음 고르는 작업은 진행 중의
   첫째, 없으면 이 묶음의 첫째.
5. **단계 문구는 클라이언트의 고정 표로 옮긴다.** `stepLabel(step)`이 Current state의 정확한 문구 11개를 Lingui
   메시지로 바꾸고, 접두 5개(`Running `, `Finished `, `Waiting for approval: `, `Approved: `, `Denied: `)는 도구 이름을
   넣은 메시지로 바꾼다. 표 조회는 effect `Record.get`(Option)으로 한다. 표에 없는 문구는 그대로 보인다. 서버 문구는
   바꾸지 않는다(부모 모델에게 가는 요약과 같은 값이기 때문이다).
6. **활동 줄**: 위 줄은 `kind`의 한국어 이름(`eventKindLabel`, `Record<RunEventKind, MessageDescriptor>`), 아래
   줄은 `koreanTimeOfDayOf(occurredAt)` · 서버 `summary`(흐리게). 날것의 `kind`와 `#attemptSequence`는 지운다.
7. **시도 줄**: `startedAt`이 있으면 "기다림 {duration(startedAt-createdAt)}", `finishedAt`도 있으면
   "걸림 {duration(finishedAt-startedAt)}", 시작 시각 `koreanTimeOfDayOf(startedAt)`. `chatRunId` 줄은 그대로 둔다.
8. **대화 칸과 쿼리**: `task.agentId`가 null이면 그리지 않는다. 있으면 react-query `useInfiniteQuery`로 읽는다.
   첫 페이지는 `before` 없이, 다음 페이지 `before`는 앞 페이지의 `older`. "이전 대화 더 보기" 버튼이
   `fetchNextPage`를 부른다. 키는 `traceTask` 키처럼 `trace` 키 아래에 둔다. 그래서 trace가 바뀌면 읽어 둔
   페이지들이 다시 읽힌다(페이지가 20개 단위라 싸다). `retry: false`. 대화는 오래된 것이 위로 오게 페이지를
   뒤집어 이어 붙인다.
9. **새 React 상태를 두지 않는다.** 서버 값과 페이지는 react-query, 선택과 열림은 지금의 `useState`를 그대로
   쓴다. `useRef`로 결정 상태를 두지 않는다(메모리 규칙 "React 상태는 Effect atom에").

## 이 저장소의 규칙 (지킨다)

- AGENTS.md 코드 규칙: `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable 금지(기존 코드에 있는 것은 그대로 두고
  새 코드에 쓰지 않는다), Effect v4, `Match`. 포맷팅만 하는 수정 금지. 배열을 매번 복사하는 reduce를 쓰지 않는다.
- 화면 문구는 모두 Lingui(`msg`, `Trans`, `t`)로 쓰고 `comment`를 단다. 서술은 합니다체, "Goal"·"Plan"은
  영어 그대로. 문구를 더하거나 바꾸면 `vp run agent#i18n:extract`로 `apps/agent/app/locales/ko.po`를 맞춘다
  (커밋 훅의 `agent#i18n:check`가 검사한다).
- shadcn 컴포넌트를 새로 더하지 않는다(있는 `Badge`, `Button`, `Separator`, `ScrollArea`만 쓴다).
- "lint 0"은 error 0이고 새 warning이 없다는 뜻이다.
- 커밋 메시지는 한국어 conventional commit이고 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  `git add -A`, `git commit -a`, `--no-verify` 금지. 자기 경로만 stage한다.

## Worktree 준비 (Step 1 전에 한 번)

```
vp install
vp config
git checkout -- AGENTS.md   # vp config가 고쳐 쓰므로 되돌린다
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/
BASE=$(git rev-parse HEAD)
command -v ratchet || echo "ratchet 없음: Report back에 적고 계속한다"
```

## Steps

### Step 1: 아이의 대화를 채팅과 같은 화면 모양·페이지로 준다 (서버)

1.1 `packages/memory-agent/src/api/chat-api.ts:219`의 `const PageSize`를 `export const PageSize`로 바꾼다.

1.2 `packages/memory-agent/src/api/app-api/sessions.ts`:

- `SubagentTranscript`(110-113)를 `{ subagent: SubagentView, messages: Schema.Array(ChatMessage), older:
  Schema.NullOr(Schema.String) }`로 바꾼다. `ChatMessage`, `PageSize`는 `../chat-api.ts`에서 가져온다.
  `StoredMessage` import가 더 쓰이지 않으면 지운다.
- 엔드포인트(470-474)에 `query: { limit: PageSize, before: Schema.optional(Schema.String) }`를 더한다(본보기
  chat-api.ts:225-230).

1.3 `packages/memory-agent/src/agent/chat.ts`의 `subagentTranscript`(3176)를 바꾼다:

```
    /** A page of one subagent's saved conversation, as the chat shows it. */
    subagentTranscript: (
      sessionId: string,
      subagentId: string,
      limit: number,
      before: string | undefined,
    ) =>
      subagents.transcript(sessionId, subagentId).pipe(
        Effect.mapError((cause) =>
          AgentOperationFailed.make({ operation: "load-transcript", cause }),
        ),
        Effect.filterOrFail(Predicate.isNotNull, () => ({ error: "subagent_not_found" }) as const),
        Effect.flatMap(({ subagent }) =>
          chatState.prepare(subagentThreadId(subagentId)).pipe(
            Effect.andThen(chatSnapshot(subagentThreadId(subagentId), limit, before)),
            Effect.map(({ messages, older }) => ({ subagent, messages, older })),
            Effect.provideService(RunStore, runStore),
          ),
        ),
      ),
```

`chatState.prepare`·`chatSnapshot`의 오류 타입이 `snapshot` 메서드에서 어떻게 다뤄지는지 보고 같게 맞춘다
(`snapshot`이 그대로 내보내면 그대로). `subagentThreadId`가 import돼 있지 않으면 `../subagents/subagents.ts`에서
가져온다. `subagents.transcript`가 thread 전체를 읽는 것은 아이 확인용으로 그대로 둔다. 그것이 무거우면
`subagents`에 `byId`만 하는 `get`을 더하지 말고 Report back에 적는다(범위 밖).

1.4 `apps/agent/app/.server/api/sessions.ts:252`의 handler가 `({ params: { session, subagent }, query })`를 받아
`chat.subagentTranscript(session, subagent, query.limit, query.before)`를 부르게 한다.
`apps/agent/app/entry/api.ts:911`의 `subagentTranscript(session, subagent, before?: string)`이
`query: { limit: pageSize, ...optional before }`를 넘기게 한다(`pageSize`는 `memory-agent/chat-session`. `before`가
undefined면 키를 빼는 방식은 같은 파일의 다른 호출을 따른다).

1.5 테스트 `packages/memory-agent/tests/agents/subagents.test.ts`의 118행 근처 테스트(아이 대화를 읽는 곳)에 더한다:
같은 env에서 `AgentChat`의 `subagentTranscript(sessionId, child.id, 20, undefined)` 결과의 `messages`·`older`가
`chatSnapshot(subagentThreadId(child.id), 20, undefined)`(RunStore 제공)의 `messages`·`older`와 같다(`toEqual`).
없는 subagent id는 `{ error: "subagent_not_found" }`로 실패한다. `AgentChat`을 이 파일에서 얻는 방법이 없으면
`tests/agents/` 안에서 `AgentChat`을 쓰는 다른 테스트의 꼴을 따른다.

1.6 문서: `packages/memory-agent/src/api/README.md`의 `subagentTranscript` 설명에 `?limit&before`와 응답
`{ subagent, messages(ChatMessage), older }`를 적는다. `docs/httpapi-migration.md:119`의 "하위 에이전트 대화
응답은 계약의 `SubagentTranscript`다" 문장 뒤에 "(2026-12-05부터 채팅과 같은 화면 메시지 페이지)"를 더한다.

**Verify**:

```
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/subagents.test.ts src/chat-state
cd ../.. && vp run memory-agent#typecheck && vp run agent#typecheck && vp lint
```

기대: 테스트 모두 통과, typecheck 0, lint error 0이고 새 warning 없음.

커밋: `feat(subagents): 아이의 대화를 채팅과 같은 화면 메시지 페이지로 돌려준다`

### Step 2: 끝난 작업, 시간, 한국어 단계와 활동 (화면)

2.1 `apps/agent/app/entry/session/work-trace.ts`에 더한다:

- `endedTasks(tasks)` (설계 4): `!activeTaskStatuses.includes(task.status) && task.status !== "archived" &&
  task.status !== "deleted" && task.archivedAt === null && task.deleteRequestedAt === null`인 작업을 `updatedAt`
  내림차순으로. 새 배열을 돌려준다(`toSorted` 또는 `Arr.sort` + `Order`).
- `stepLabel(step: string)` (설계 5). 돌려주는 값은 `Data.taggedEnum`(`Known{ descriptor: MessageDescriptor }` /
  `Raw{ text: string }`)으로 두어 화면이 `$match`로 그린다. 정확한 문구 표는 `Record<string, MessageDescriptor>`
  리터럴(`satisfies`)로 두고 `Record.get(table, step)`(effect `Record`, Option)으로 찾는다. 접두 5개는
  `[{ prefix, label: (name) => msg(...) }]` 배열을 `Arr.findFirst`로 찾아 `step.slice(prefix.length)`를 이름으로
  넣는다(예: `msg({ message: "{name} 실행 중", values: { name }, comment: ... })`). `in`, `Object.hasOwn`+`as`,
  `typeof`를 쓰지 않는다. `.ts` 파일이므로 `msg`(`@lingui/core/macro`)만 쓴다.

2.2 `work-trace-panel.tsx`:

- `PanelBody`: `const ended = endedTasks(tasks)`, `shownTaskId = selectedTaskId ?? running[0]?.id ?? ended[0]?.id ?? null`.
  트리 칸에 "진행 중" 제목과 지금의 트리(또는 "진행 중인 작업이 없습니다."), 그 아래 `ended.length > 0`일 때
  "멈추거나 끝난 작업" 제목과 `TaskTree tasks={ended}`. 두 트리는 같은 `selectedTaskId`·`onSelect`를 쓴다. 맨 위
  주석을 "진행 중인 작업과 멈추거나 끝난 작업"으로 고친다.
- `TaskTree`·`TaskDetail`의 `heartbeat.step`을 `stepLabel`을 거쳐 그린다(`step`이 null이면 지금처럼 `request`).
- 실행 이력의 각 시도에 설계 7의 줄을 더한다. `duration`은 `./message`에서 가져온다(이미 export됨).
- 활동을 설계 6대로 바꾼다. `eventKindLabel`은 이 파일 위쪽의 다른 표들(`statusLabel` 등)과 같은 꼴로
  `satisfies Record<RunEventKind, MessageDescriptor>`. `RunEventKind`는 `memory-agent`에서 `import type`.
- 바깥에서 테스트하려고 `TaskTree`, `TaskDetail`을 `export`한다(이름은 그대로).
- `SheetDescription` 문구 "이 대화에서 진행 중인 카드 작업과 하위 에이전트를 확인합니다."를 "이 대화의 카드 작업과
  하위 에이전트를 확인합니다."로 바꾼다.

2.3 테스트:

- `apps/agent/app/entry/session/work-trace.test.ts`(새 파일): `endedTasks`가 활성 작업, `archived`·`deleted` 상태,
  `archivedAt`·`deleteRequestedAt`이 있는 작업을 빼고 `resumable`·`interrupted`·`completed`는 넣으며 `updatedAt`
  내림차순인지. `stepLabel`이 정확한 문구(`"Stopped responding"`), 접두(`"Running read_file"`,
  `"Waiting for approval: write_file"`), 모르는 문구를 각각 `Known`/`Raw`로 맞게 나누는지.
- `apps/agent/app/entry/chat/work-trace-panel.test.tsx`(새 파일, 본보기 `workflow-panel.test.tsx`): `TaskDetail`에
  시도 하나(`createdAt` 0, `startedAt` 2_000, `finishedAt` 62_000)와 이벤트 하나(`attempt_completed`)를 준 HTML에
  "기다림 2초", "걸림 1분", 활동의 한국어 이름이 있고 `attempt_completed` 문자열이 없다. `TaskTree`에
  `heartbeat.step: "Running read_file"`인 작업을 주면 "read_file 실행 중"이 보인다. `TraceTaskDetail` fixture는
  필드를 모두 채운다(`satisfies TraceTaskDetail`). fixture의 `agentId`는 `null`(Step 3의 쿼리가 돌지 않게).

2.4 `vp run agent#i18n:extract`로 카탈로그를 맞춘다. 문구 검사(`node lint/wording/check/main.ts check`)가 걸리면
문구를 고친다(합니다체, 금지어).

**Verify**:

```
cd apps/agent && vp test run --maxWorkers=4 app/entry/session/work-trace.test.ts app/entry/chat/work-trace-panel.test.tsx app/entry/chat/workflow-panel.test.tsx
cd ../.. && vp run agent#i18n:check && vp run agent#typecheck && vp lint
```

커밋: `feat(work-trace): 멈추거나 끝난 작업과 시도의 시간을 보이고 단계·활동을 한국어로 보인다`

### Step 3: 작업 상세에 에이전트의 대화를 보인다 (화면)

3.1 `apps/agent/app/entry/queries/keys.ts`의 `session`에 더한다:

```
    traceTranscript: (projectId: string, sessionId: string, subagentId: string) =>
      [...appQueryKeys.session.trace(projectId, sessionId), "transcript", subagentId] as const,
```

`apps/agent/app/entry/queries/session.ts`에 `useSessionTraceTranscriptQuery(projectId, sessionId, subagentId)`를
`useSessionTraceTaskQuery`와 같은 꼴(dual)로 더한다. 안은 `useInfiniteQuery({ queryKey, queryFn: ({ pageParam })
=> api.subagentTranscript(sessionId, subagentId, pageParam), initialPageParam: undefined as string | undefined,
getNextPageParam: (page) => page.older ?? undefined, retry: false })`(설계 8). `as`가 lint에 걸리면 react-query의
제네릭 인자로 타입을 준다. `events/query-keys.test.ts`가 키 목록을 검사하면 거기도 맞춘다.

3.2 `apps/agent/app/entry/chat/message.tsx`에 export를 더한다(모듈 수준 상수로 두어 memo 비교가 매번 같게):

```
const noTasks: readonly TraceTaskView[] = [];
const noCalls: readonly string[] = [];
const noArchive = () => Promise.resolve(ArchiveActionResult.failed());
const noDelete = () => Promise.resolve(DeleteActionResult.failed());
/** A saved message of a child's conversation: no task cards, nothing streaming or awaiting. */
export function TranscriptMessageView({ message }: { readonly message: ChatMessage }) {
  return (
    <MessageView
      message={message}
      streaming={false}
      awaitingApproval={noCalls}
      tasks={noTasks}
      traceConnection="live"
      onArchiveTask={noArchive}
      onDeleteTask={noDelete}
    />
  );
}
```

`tasks`가 비어 있어 콜백은 불리지 않는다(`ToolCallView`가 `TaskSummaryCard`를 그리지 않는다). 상수는
`ArchiveActionResult`·`DeleteActionResult` 선언보다 아래에 둔다.

3.3 `work-trace-panel.tsx`:

- 순수하게 그리는 `TranscriptView({ subagent, messages, hasOlder, loadingOlder, onLoadOlder })`를 둔다(설계 3·8):
  "에이전트의 대화" 제목(lucide 아이콘 하나), 안내 줄 "이 에이전트의 대화 전체(다른 작업 포함)를 보입니다.",
  `subagent.lastAnswer`가 있으면 "에이전트의 마지막 답" 미리보기(`line-clamp-3`, `whitespace-pre-wrap`), `hasOlder`면
  "이전 대화 더 보기" `Button`(`loadingOlder`면 disabled), 그 아래 `messages.map` → `TranscriptMessageView`(key는
  `message.id`). 메시지가 없으면 "아직 저장된 대화가 없습니다.". `SubagentTranscript` 타입은
  `import type { SubagentTranscript } from "memory-agent/app-api"`로 가져와 `subagent`·`messages` 타입에 쓴다.
- 읽는 `TaskTranscript({ projectId, sessionId, agentId })`: `useSessionTraceTranscriptQuery`를 부르고, 페이지들을
  뒤집어 `flatMap`으로 이어 붙인다(오래된 페이지가 위). 로딩 중 "대화를 불러오는 중입니다.", 오류면 "대화를
  불러오지 못했습니다.", 값이 있으면 `TranscriptView`(`hasOlder = hasNextPage`, `onLoadOlder = fetchNextPage`).
- `TaskDetail`에 `projectId`, `sessionId`를 props로 더하고, 활동 칸 다음에 `<Separator />`와
  `task.agentId !== null && <TaskTranscript ... agentId={task.agentId} />`. `PanelBody`가 두 값을 넘긴다.

3.4 Step 2의 `work-trace-panel.test.tsx`에서 `TaskDetail` 호출에 새 props(`projectId`, `sessionId`)를 넣는다. 그리고
`TranscriptView` 테스트를 더한다: user 메시지 하나와 tool-call·tool-result·text가 든 assistant 메시지 하나,
`lastAnswer: "끝났습니다"`, `hasOlder: true`를 준 HTML에 "에이전트의 마지막 답", "끝났습니다", 도구 이름, user 글,
"이전 대화 더 보기"가 있다. `lastAnswer: null`, `hasOlder: false`면 앞의 둘과 버튼이 없다.

3.5 `vp run agent#i18n:extract`. 문서: `apps/agent/app/entry/session/README.md`에 `endedTasks`·`stepLabel` 한 줄,
`apps/agent/app/entry/chat/README.md`가 있으면 Work Trace 패널 설명에 "에이전트의 대화" 칸을 적는다.

3.6 `docs/decisions.md` 맨 끝에 항목 하나를 더한다(제목 "Work Trace가 에이전트의 대화와 끝난 작업을 보인다
(2026-12-05)"). 세 가지를 적는다: 하위 에이전트 대화는 채팅과 같은 화면 메시지 모양과 페이지로 준다(이름 있는
에이전트는 작업들이 thread를 함께 써서 "에이전트의 대화 전체"로 보인다), 서버의 단계 문구는 영어로 두고 클라이언트의
고정 표가 옮긴다(부모 모델 요약과 같은 값이라서), 멈추거나 끝난 작업도 목록에 남긴다(보관·삭제한 것은 뺀다).
형식은 바로 앞 항목들을 따른다.

**Verify**:

```
cd apps/agent && vp test run --maxWorkers=4 app/entry/chat/work-trace-panel.test.tsx app/entry/session/work-trace.test.ts app/entry/events/query-keys.test.ts
cd ../.. && vp run agent#i18n:check && vp run agent#typecheck && vp run memory-agent#typecheck && vp lint
```

커밋: `feat(work-trace): 작업 상세에 에이전트의 대화를 보인다`

## Scope

- **In**: `packages/memory-agent/src/api/chat-api.ts`(`PageSize` export만), `src/api/app-api/sessions.ts`,
  `src/agent/chat.ts`(subagentTranscript만), `tests/agents/subagents.test.ts`, `src/api/README.md`;
  `apps/agent/app/.server/api/sessions.ts`(subagentTranscript handler만), `apps/agent/app/entry/api.ts`
  (subagentTranscript만), `session/work-trace.ts`(+ 새 테스트), `chat/work-trace-panel.tsx`(+ 새 테스트),
  `chat/message.tsx`(export 하나와 상수), `queries/keys.ts`, `queries/session.ts`, `events/query-keys.test.ts`(필요할
  때), `locales/ko.po`, 화면 README, `docs/httpapi-migration.md`, `docs/decisions.md`.
- **Out**: 서버의 heartbeat·이벤트 문구, `work-trace/store.ts`, `subagents/subagents.ts`, `chat-state/*`(그대로
  쓴다), 채팅 안의 작업 카드(`TaskSummaryCard`), 서브에이전트 패널(`subagent-panel.tsx`), 실시간 도구 목록·토큰 수
  (사용자가 고르지 않음), 작업마다 대화를 자르는 일(저장된 메시지에 run id가 없다), `vite.browser.config.ts`의
  `optimizeDeps`.

## Done criteria

- `git rev-list --count $BASE..HEAD` = `3`.
- `git diff --name-only $BASE..HEAD`에 Scope In 밖의 파일이 없다.
- `vp run memory-agent#typecheck`, `vp run agent#typecheck`, `vp run agent#i18n:check` 모두 0. `vp lint`는 error 0,
  새 warning 없음.
- 위 Verify의 테스트가 모두 통과.
- `ratchet check --base $BASE --head HEAD`가 exit 0(ratchet이 없으면 Report back에 적는다).
- `rg -n '\{event\.kind\}|attemptSequence' apps/agent/app/entry/chat/work-trace-panel.tsx`가 0줄.

## STOP conditions

- Current state에 적은 단계 문구 가운데 5개가 넘게 코드에서 사라졌거나 바뀌었으면 STOP. 그보다 적으면 표를 지금
  문구에 맞추고 Report back에 적는다. 목록에 없는 문구를 찾으면 STOP하지 않는다(그대로 보이게 두고 보고한다).
- `SubagentTranscript`나 `api.subagentTranscript`를 이미 부르는 화면·CLI·테스트가 `tests/agents/subagents.test.ts`의
  서비스 호출 말고 더 있으면 STOP.
- `chatState.prepare(subagentThreadId(...))`가 아이 thread에서 실패하거나(세션 행이 없다는 오류 등) `chatSnapshot`이
  `not-ready`로 실패하면 STOP.
- 대화 칸의 404(`subagent_not_found`)는 그 대화가 지워졌을 때만 난다. 화면은 오류 줄("대화를 불러오지 못했습니다.")을
  보이고, STOP하지 않는다.
- 브라우저 테스트가 처음 한 번 "Vite unexpectedly reloaded"로 실패하면 다시 돌린다. 설정을 고치지 않는다.
- Step 하나가 계획에 없는 파일을 세 개 넘게 고쳐야 하면 STOP.

## Report back

- 커밋 해시 셋, 각 Verify의 출력 요약(통과 수).
- `stepLabel` 표에 넣은 문구 목록과, 표 밖으로 남은 서버 문구가 있으면 그 목록.
- 카드 작업에서 대화 칸이 보였는지(로컬에서 확인했다면).
- `subagents.transcript`가 아이 확인만을 위해 thread 전체를 읽는 것이 느려 보이면 그 사실.
- ratchet이 없었으면 그 사실.
- 계획과 다르게 한 것과 그 이유.

## Maintenance note

- 서버의 heartbeat·이벤트 문구를 바꾸면 `stepLabel` 표도 바꿔야 한다. 표에 없는 문구는 영어 그대로 보인다(깨지지는
  않는다). 나중에 서버가 단계를 구조화된 값(tag + 도구 이름)으로 주면 이 표를 지운다.
- 대화를 작업마다 자르려면 저장된 메시지에 run id가 있어야 한다(`chat-store/schema.ts:63-121`). 지금은 이름 있는
  에이전트의 대화가 다른 작업까지 함께 보인다.
- 끝난 작업 목록은 보관하지 않은 모든 멈추거나 끝난 작업이다. 많아지면 개수 제한이나 접기를 검토한다(이번에는
  두지 않는다).
- 대화 쿼리는 trace 키 아래에 있어 trace가 바뀔 때마다 읽어 둔 페이지를 다시 읽는다. 페이지를 많이 펼친 채로 아이가
  오래 돌면 요청이 늘어난다. 그때는 키를 `task.updatedAt`·`heartbeat.at`에 묶는 쪽으로 바꾼다.
- `TranscriptMessageView`는 `MessageView`의 콜백 props를 채우려고 실패 값을 돌려주는 상수 함수를 둔다.
  `MessageView`가 `tasks`가 비어 있을 때도 콜백을 부르게 바뀌면 이것을 고친다.
