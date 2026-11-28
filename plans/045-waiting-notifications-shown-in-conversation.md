# Plan 045: 기다리는 알림을 대화의 입력창 위에 읽기 전용으로 보인다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 7d83a272..HEAD -- packages/memory-agent/src/sessions packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/agent/orchestrator-message.ts packages/memory-agent/src/events/contracts.ts packages/memory-agent/src/api/app-api/sessions.ts apps/agent/app/entry/chat/chat-composer.tsx apps/agent/app/entry/chat/queue-panel.tsx apps/agent/app/entry/events/query-keys.ts apps/agent/app/entry/queries`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (읽기만 더한다. 알림을 전하는 규칙은 바꾸지 않는다)
- **Depends on**: 계획 042가 `main`에 있어야 한다. 없으면 STOP이다
  (`rg -n 'DispatchDelivery' packages/memory-agent/src/sessions/dispatches.ts`가 줄을 찍어야 한다)
- **Category**: feature (R8의 화면)
- **Planned at**: commit `7d83a272`, 2026-11-29

## Why this matters

앱의 orchestrator는 사용자 대신 대화의 모델에게 알림을 전한다: 끝난 작업, 다른 대화가 남긴 메시지, 칸반
보드의 호출. 이 알림은 `orchestrator_notifications` 표에서 기다리다가, 그 대화의 run이 모델을 부르기 전에
orchestrator의 메시지로 대화에 들어간다. 들어간 뒤에는 화면에 말풍선("진행 중인 작업에 알림")으로 보인다.

기다리는 동안은 화면 어디에도 보이지 않는다. 앱 코드는 이 표를 읽지 않는다. 그래서 다른 대화가 "다음 run에"로
남긴 메시지는, 사용자가 그 대화에 다음 메시지를 보낼 때 예고 없이 함께 들어간다.

사용자가 정했다(2026-11-29, 선택지 A): **기다리는 알림을 대화 안에 읽기 전용으로 보인다.** 입력창 위, 사용자의
대기 메시지가 뜨는 자리에 "다음 답에 함께 전할 알림 N개"를 두고, 펼치면 보낸 쪽과 요약이 보인다. 지우기는
만들지 않는다(선택지 B는 고르지 않았다).

## 설계 (이 계획이 정한 것)

### 무엇을 보이는가

대화의 **기다리는 알림 가운데 저장된 대화가 아직 말하지 않은 것**이다.

- 기다리는 알림: `orchestrator_notifications`에서 그 대화의 `state = 'waiting'`인 행.
- 대화가 말한 알림: 대화의 메시지가 `toldNotifications`에 그 행의 id를 실은 것(`toldIn`의 `told`). 이미
  말풍선으로 보이므로 목록에서 뺀다.
- 보드의 호출은 그 대화가 지금 돌리는 Goal의 것만 보인다. 끝난 Goal의 호출이 표에 남는 빚이 있어서다
  (`plans/README.md`의 빚 (k)).

### 언제 보이는가

**답을 쓰는 run이 없을 때만** 보인다. run은 모델을 부르기 전마다 기다리는 알림을 대화에 넣는데, 그 메시지는
run이 저장할 때까지 저장된 대화에 없다. run이 도는 동안의 목록은 그래서 맞지 않을 수 있다. 화면은 `generating`이
참이면 이 줄을 그리지 않는다. 문구도 "다음 답에 함께 전할"이라 run이 없을 때에만 뜻이 맞는다.

### 서버

- 새 읽기 하나: `AgentChat.waitingNotifications(sessionId)`가 `{ items: WaitingNotification[] }`를 준다.
- 새 endpoint 하나: `GET /api/sessions/:session/notifications`.
- `WaitingNotification`은 tagged union이다(화면이 읽는 값이다. 모델이 읽는 JSON이 아니다).

  | `_tag`          | 키                                                                                 |
  | --------------- | ---------------------------------------------------------------------------------- |
  | `Conversation`  | `id`, `createdAt`, `fromSessionId`, `fromTitle`(없으면 `null`), `body`, `delivery` |
  | `BackgroundEnd` | `id`, `createdAt`, `title`, `kind`, `status`                                       |
  | `TaskStatus`    | `id`, `createdAt`, `taskTitle`(없으면 `null`), `kind`                              |
  | `BoardCall`     | `id`, `createdAt`, `reasons`                                                       |

  `TaskStatus`의 `summary`와 `detail`은 모델에게 주는 영어 글이라 싣지 않는다.

### 새로 고침

- session event topic에 `"notifications"`를 더한다.
- `notify_session`이 메시지를 남기면 **받는 대화**에 `"notifications"`를 publish한다.
- 화면의 새 query는 topic `notifications`, `run-state`, `subagents`를 따른다. 끝난 백그라운드 작업은
  `run-state`를(`tools/background.ts:336`), 하위 작업의 상태는 `subagents`를, run의 끝은 `run-state`를 이미
  publish한다.

### 화면

- 새 컴포넌트 `WaitingNotifications`를 `PromptInput` 안, `QueuePanel` 바로 위에 둔다.
- 항목이 없거나 `generating`이면 아무것도 그리지 않는다.
- 접힌 줄: "다음 답에 함께 전할 알림 {count}개". 누르면 펼쳐져 줄마다 아이콘, 보낸 쪽, 요약을 보인다.
  기존 `~/components/ui/collapsible`을 쓴다. 처음에는 접혀 있다.
- 줄의 글:

  | `_tag`          | 보낸 쪽                         | 요약                                    |
  | --------------- | ------------------------------- | --------------------------------------- |
  | `Conversation`  | `fromTitle`. 없으면 "다른 대화" | `body` (한 줄로 자른다, CSS `truncate`) |
  | `BackgroundEnd` | "백그라운드 작업"               | `title`과 상태 낱말                     |
  | `TaskStatus`    | "서브에이전트"                  | `taskTitle`(있으면)과 상태 낱말         |
  | `BoardCall`     | "칸반 보드"                     | "확인을 요청함"                         |

  상태 낱말은 Lingui 메시지다. `BackgroundEnd.status` 넷(`completed` "끝남", `failed` "실패함", `cancelled`
  "취소됨", `interrupted` "중단됨"), `TaskStatus.kind` 여덟(`completed` "끝남", `failed` "실패함", `stopped`
  "멈춤", `interrupted` "중단됨", `archived` "보관됨", `deleted` "삭제됨", `resume_blocked` "이어가지 못함",
  `resumed` "이어감"). 표는 object literal에 `satisfies Record<…, MessageDescriptor>`로 둔다
  (`queue-panel.tsx:23-26`의 `deliveryLabels`와 같은 모양). 문구 검사(commit hook)가 낱말을 거절하면 뜻을
  지키는 다른 합니다체·명사형으로 바꾸고 보고에 적는다.

### 계획이 정한 기본값 (보고에 그대로 옮긴다. 사용자가 바꿀 수 있다)

- run이 답을 쓰는 동안에는 줄을 숨긴다.
- 사용자가 알림을 멈춘 대화(`parent_notification_holds`)도 기다리는 알림을 그대로 보인다. 그 알림은 사용자의
  다음 메시지와 함께 간다.
- 보드의 호출은 지금 돌리는 Goal의 것만 보인다.
- 사이드바의 대화별 알림 수는 만들지 않는다(R2의 판단 대기 함 계획에서 다룬다).

## Current state

### 알림의 저장 (`packages/memory-agent/src/sessions/orchestrator-notifications.ts`)

행의 타입(`74-87`):

```ts
export type NotificationEntry = {
  readonly [Sender in StoredSender]: {
    readonly id: string;
    readonly sessionId: string;
    readonly sender: Sender;
    readonly delivery: MessageDelivery;
    readonly payload: PayloadOf<Sender>;
    readonly state: NotificationState;
    readonly deliveredRunId: string | null;
    readonly createdAt: string;
    readonly deliveredAt: string | null;
  };
}[StoredSender];
```

payload(`41-60`): `conversation`은 `ConversationMessage`(`projectId`, `fromSessionId`, `fromRunId`, `body`,
`path?`), `task`는 `BackgroundTaskEnd | TaskStatusChange`, `board`는 `BoardCall`.

- `BackgroundTaskEnd`(`src/tools/background-end.ts:13-20`): `_tag: "BackgroundEnd"`, `taskId`, `parentRunId`,
  `kind`(`BackgroundKind`: `"shell" | "external_agent"`), `title`, `status`(`BackgroundEndedStatus`:
  `completed | failed | cancelled | interrupted`).
- `TaskStatusChange`(`src/work-trace/task-status.ts:21-29`): `_tag: "TaskStatus"`, `taskId`, `parentRunId`,
  `kind`(`TaskStatusKind`, 여덟 값), `summary`, `detail`.
- `BoardCall`(`src/kanban/attention.ts:19-22`): `_tag: "BoardCall"`, `goalInstanceId`, `reasons`
  (`KanbanAttentionReason`의 배열).

기다리는 행 읽기(`352-354`):

```ts
    /** The rows of a conversation that still wait, oldest first: those the model has not answered. */
    pending: (sessionId: string) =>
      Effect.map(waiting(sessionId), (rows) => rows.map(toEntry)).pipe(stored),
```

### 대화가 말한 알림 (`packages/memory-agent/src/agent/orchestrator-message.ts:104-132`)

```ts
export const toldIn = (conversation: ReadonlyArray<StoredMessage>): ToldNotifications => {
  …
  return { told: toldBy(conversation), answered: toldBy(conversation.slice(0, lastAnswer)) };
};
```

`told`는 `HashSet<string>`이다. 끝난 백그라운드 작업의 행 id는 작업 id와 같다(`tools/background.ts:188-190`의
`putOnce({ id: task.id, … })`), 그래서 `toldIds`가 싣는 `taskId`와 맞는다.

### 같은 읽기의 본보기 (`packages/memory-agent/src/agent/chat.ts`)

보드의 호출을 가려 읽는 곳(`2926-2939`):

```ts
    const untoldBoardCalls = Effect.gen(function* () {
      const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
      if (goalInstanceId === null || !(yield* kanbanBoard(sessionId))) return [];
      const waiting = (yield* orchestratorNotifications.untold(
        sessionId,
        "board",
        HashSet.empty(),
      )).filter((entry) => entry.payload.goalInstanceId === goalInstanceId);
      if (waiting.length === 0) return [];
      const { told } = toldIn(yield* runStore.thread(sessionId));
      …
```

대기열을 읽는 method(`2800-2806`). 새 method는 이 옆에 둔다:

```ts
    /** The session's queue: messages still to deliver, and those the latest run delivered. */
    queued: (sessionId: string) =>
      Effect.gen(function* () {
        yield* sessions.get(sessionId);
        const last = yield* lastRun(sessionId);
        return yield* queue.snapshot(sessionId, last?.runId ?? null);
      }).pipe(Effect.catchTag("SessionNotFound", unknownSession)),
```

작업의 제목을 읽는 곳(`1177-1185`): `workTrace.taskTree(sessionId)`가 그 대화의 task 나무를 준다
(`TraceTaskView`, `src/work-trace/contracts.ts`). `sessions.get(id)`는 대화 하나를 주고 없으면
`SessionNotFound`로 실패한다(`src/sessions/sessions.ts:156`).

### endpoint와 handler

`packages/memory-agent/src/api/app-api/sessions.ts:440-445`:

```ts
    /** Messages waiting to reach the agent, and those the latest run delivered. */
    HttpApiEndpoint.get("queue", "/api/sessions/:session/queue", {
      params: session,
      success: QueueSnapshot,
      error: UnknownSession,
    }),
```

`apps/agent/app/.server/api/sessions.ts:241`:

```ts
      queue: ({ params: { session } }) => refusalsOnly(chat.queued(session)),
```

`QueueSnapshot`은 `packages/memory-agent/src/queue/queue-state.ts:59-63`에 있고 `src/index.ts:467`과
`src/tools/definitions.ts:63-65`가 다시 내보낸다. 화면은 타입을 `memory-agent/definitions`에서 읽는다
(`apps/agent/app/entry/chat/queue-panel.tsx:15`). 브라우저 bundle이 읽는 모듈은 서버 코드를 import하지 않는다
(`src/events/contracts.ts:3-6`의 주석).

### event topic (`packages/memory-agent/src/events/contracts.ts:8-15`)

```ts
export const SessionEventTopic = Schema.Literals([
  "all",
  "run-state",
  "queue",
  "subagents",
  "relayed-approvals",
]);
```

화면의 대응(`apps/agent/app/entry/events/query-keys.ts:25-43`): `all`은 session root, `run-state`는 일곱 key,
`queue`는 queue key, `subagents`는 subagents key, 나머지(`relayed-approvals`)는 approvals key를 돌려준다.
마지막 줄이 `return [appQueryKeys.session.approvals(…)]`로 "그 밖의 모든 topic"을 받으므로, topic을 더하면 그
앞에 분기를 더해야 한다.

### `notify_session`의 도구 (`packages/memory-agent/src/sessions/dispatches.ts:272-345`)

```ts
    notifyToolFor: (
      binding: NotifyRequest & {
        /** `ask` mode: a call that wakes asks the user first. */
        readonly needsApproval: boolean;
        /** Starts the woken conversation's run. */
        readonly wake: (toSessionId: string) => Effect.Effect<void>;
      },
    ): RunTool => {
      …
        handler: ({ toSession, body, delivery }) =>
          dispatch({ … }).pipe(
            Effect.tap(({ dispatch: left }) =>
              Effect.when(wake(toSession), Effect.succeed(left.delivery === "wake")),
            ),
```

이 binding을 만드는 곳은 `packages/memory-agent/src/agent/chat.ts`다(`rg -n 'notifyToolFor' packages/memory-agent`).
`chat.ts`에는 `events`(`AppEvents`)가 이미 있다(`events.publishSession(sessionId, "queue")`, `1030`).

### 화면의 대기열

- query(`apps/agent/app/entry/queries/session.ts:13-17`, `69-73`), key
  (`apps/agent/app/entry/queries/keys.ts:48-49`), API 호출(`apps/agent/app/entry/api.ts:714`):

  ```ts
  queue: (session: string) => appCall((client) => client.sessions.queue({ params: { session } })),
  ```

- 놓인 자리(`apps/agent/app/entry/chat/chat-composer.tsx:200-208`):

  ```tsx
        <PromptInput editing={editingId !== null}>
          <QueuePanel
            items={queueItems}
            …
  ```

  `ChatComposer`는 `generating: boolean` prop을 이미 받는다(`65`, `96`).

- `QueuePanel`의 머리줄과 줄의 class(`queue-panel.tsx:148-176`): 바깥 `flex w-full flex-col border-b`, 머리
  `flex items-center justify-between px-3 pt-2 pb-1 text-2xs text-muted-foreground`, 목록
  `flex max-h-40 flex-col overflow-y-auto px-1.5 pb-1.5`, 줄
  `flex h-8 items-center gap-2 rounded-md px-1.5 text-sm`. 새 컴포넌트는 같은 class를 써서 같은 모양으로 보인다.

### 테스트의 본보기

- 서버: `packages/memory-agent/tests/agent/notify-session-wake.test.ts`. `testAgent({ testProvider: {
  responder: sessionScopedResponder } })`, `freshProject(mode)`, `send(sessionId, text)`, 사용자가
  `call notify_session {"toSession":…,"body":…}`라고 치면 테스트 모델이 그 도구를 부른다(`22`의 `notifyMessage`).
- 화면: `apps/agent/app/entry/events/query-keys.test.ts`(topic과 key), `apps/agent/app/entry/session/
  message-queue.test.tsx`(jsdom에서 컴포넌트와 query를 돌리는 모양).

### 지킬 규칙 (`AGENTS.md`, `CLAUDE.md`에서)

- `let`, `while`을 쓰지 않는다. `unknown` 타입, lint를 끄는 주석을 쓰지 않는다.
- Effect v4의 표준 스타일: guard는 `Effect.when`, 짧게 끊는 조건은 `if`. 뜻 없는 `(x) => f(x)` wrapper를 쓰지
  않는다. 실패는 throw가 아니라 타입이 있는 error다.
- 여러 모양의 값은 tagged union이다. 고정된 표는 object literal과 `Schema.Literals` 키다(`Map`이 아니다).
- 모양만 바꾸는 편집을 하지 않는다. 진단하려고 추적되는 파일을 임시로 고치지 않는다.
- 이름·주석·문서에 지어낸 말을 쓰지 않는다. 코드의 주석은 영어, 문서와 commit 메시지는 한국어다.
- 화면의 글은 Lingui 메시지다. 서술은 합니다체, 질문은 해요체다. 짧은 글에는 번역자용 `comment`를 단다.
- 화면의 hook에서 `useRef`로 숨은 상태를 두지 않는다. shadcn 컴포넌트는 있는 것을 쓴다(손으로 복사하지 않는다).

## Commands you will need

| 목적             | 명령                                                              | 기대      |
| ---------------- | ----------------------------------------------------------------- | --------- |
| 새 worktree 준비 | 루트에서 `vp install`, 이어서 `vp run turbovec#build`             | exit 0    |
| typecheck        | `vp run memory-agent#typecheck`, `vp run agent#typecheck`         | exit 0    |
| lint             | 루트에서 `vp lint` (`agent#typecheck` 뒤에)                       | exit 0    |
| 서버 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 <파일들>` | 모두 통과 |
| 화면 테스트      | `cd apps/agent && vp test run --maxWorkers=4 <파일들>`            | 모두 통과 |

전체 suite는 돌리지 않는다. 이 계획의 **고른 테스트**는 아래다.

```
packages/memory-agent: tests/sessions tests/agent/notify-session-wake.test.ts
  tests/agent/dispatch-delivery.test.ts tests/agent/notify-session-record.test.ts
  tests/agent/waiting-notifications.test.ts tests/app-events.test.ts
apps/agent: app/entry/events app/entry/chat/waiting-notifications.test.tsx
```

`apps/agent`의 테스트 명령이 위와 다르면 `apps/agent/package.json`과 `apps/agent/vite.config.ts`의 test 설정을
읽고 jsdom project의 명령을 쓴다. 쓴 명령을 보고에 적는다.

`Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시 돌린다.

Lingui 메시지를 더하면 `.po`를 다시 뽑는다: `vp run agent#i18n:extract`. 검사는 `vp run agent#i18n:check`다.
commit hook(`.vite-hooks/pre-commit`의 `vp staged`)이 `vp check --fix`, 두 `i18n:check`, 문구 검사
(`node lint/wording/check/main.ts check`)를 돌린다.

## Scope

**In scope**

- 새 파일 `packages/memory-agent/src/sessions/waiting-notifications.ts` (schema만. 서버 코드를 import하지 않는다)
- `packages/memory-agent/src/agent/chat.ts` (새 method 하나, `notifyToolFor` binding에 callback 하나)
- `packages/memory-agent/src/sessions/dispatches.ts` (binding에 callback 하나), `sessions/README.md`,
  `agent/README.md`
- `packages/memory-agent/src/events/contracts.ts`, `events/README.md`
- `packages/memory-agent/src/api/app-api/sessions.ts`, `src/index.ts`, `src/tools/definitions.ts`(다시 내보내기)
- `apps/agent/app/.server/api/sessions.ts`, `apps/agent/app/.server/api/README.md`(endpoint를 적는 줄이 있으면)
- `apps/agent/app/entry/api.ts`, `entry/queries/keys.ts`, `entry/queries/session.ts`,
  `entry/events/query-keys.ts`, `entry/chat/chat-composer.tsx`, `entry/chat/chat-panel.tsx`(prop을 넘기는 줄),
  새 파일 `entry/chat/waiting-notifications.tsx`, `entry/chat/README.md`, `entry/queries/README.md`, `.po` 파일
- 테스트: 새 파일 `packages/memory-agent/tests/agent/waiting-notifications.test.ts`,
  `tests/agent/dispatch-delivery.test.ts`와 `tests/agent/notify-session-record.test.ts`(binding의 새 key),
  `apps/agent/app/entry/events/query-keys.test.ts`, 새 파일 `apps/agent/app/entry/chat/waiting-notifications.test.tsx`
- `docs/decisions.md` (끝에 항목 하나)

**Out of scope (건드리지 않는다)**

- 알림을 전하는 규칙: `untold`, `heard`, `wakes`, `toldNotifications`, run의 hook.
- 알림을 지우거나 고치는 것. 사이드바의 표시. 판단 대기 함(R2).
- 사용자의 대기 메시지(`queued_messages`)와 `QueuePanel`의 동작.
- 첫 화면의 loader(`apps/agent/app/.server/first-screen.ts`): 새 query를 미리 채우지 않는다.
- DB migration: 없다.
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 셋이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 고른 테스트가 통과해야 한다.

## Steps

### Step 1: 서버가 대화의 기다리는 알림을 읽어 준다

1. `packages/memory-agent/src/sessions/waiting-notifications.ts`를 만든다. `Schema.Union`으로
   `WaitingNotification`(위 "서버"의 표 그대로, `Schema.TaggedStruct` 넷)과
   `WaitingNotifications = Schema.Struct({ items: Schema.Array(WaitingNotification) })`를 둔다. 값의 타입은 있는
   schema를 쓴다: `delivery`는 `MessageDelivery`(`./message-delivery.ts`), `kind`와 `status`는
   `BackgroundKind`·`BackgroundEndedStatus`, `TaskStatusKind`, `reasons`는 `Schema.Array(KanbanAttentionReason)`.
   이 schema들의 모듈이 서버 코드를 import하지 않는지 확인한다(import 줄을 읽는다). 하나라도 서버 코드
   (`effect/sql`, `node:` 모듈, service)를 끌어오면 STOP이다.
   `src/index.ts`와 `src/tools/definitions.ts`에서 `QueueSnapshot`을 내보내는 줄 옆에 같은 모양으로 내보낸다.
2. `src/events/contracts.ts`의 `SessionEventTopic`에 `"notifications"`를 더한다.
3. `src/agent/chat.ts`의 `queued` 바로 뒤에 `waitingNotifications`를 더한다.

   ```ts
       /**
        * The orchestrator's notifications that wait for the conversation's next answer: the waiting
        * rows its saved conversation does not tell yet. A call of a board the conversation no longer
        * runs is left out.
        */
       waitingNotifications: (sessionId: string) =>
         Effect.gen(function* () {
           yield* sessions.get(sessionId);
           const waiting = yield* orchestratorNotifications.pending(sessionId);
           if (waiting.length === 0) return { items: [] };
           const { told } = toldIn(yield* runStore.thread(sessionId));
           const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
           const untold = waiting.filter(
             (entry) =>
               !HashSet.has(told, entry.id) &&
               (entry.sender !== "board" || entry.payload.goalInstanceId === goalInstanceId),
           );
           …
         }).pipe(Effect.catchTag("SessionNotFound", unknownSession)),
   ```

   - `…`에서 `untold`를 `WaitingNotification`으로 바꾼다. `entry.sender`와 payload의 `_tag`로 가른다.
   - `Conversation`의 `fromTitle`: `sessions.get(entry.payload.fromSessionId)`의 제목. 대화가 없으면
     (`SessionNotFound`) `null`이다. 대화의 제목 필드 이름은 `sessions.ts`의 반환 타입에서 읽는다.
   - `TaskStatus`의 `taskTitle`: `TaskStatus` 항목이 하나라도 있을 때만 `workTrace.taskTree(sessionId)`를 한 번
     읽어 `taskId`로 찾는다. 나무에 자식이 있으면 자식까지 찾는다(`TraceTaskView`의 모양을 읽는다). 없으면 `null`.
   - 이 scope에 `orchestratorNotifications`, `runStore`, `workflows`, `workTrace`가 있는지 확인한다
     (`2929`, `2935`, `2927`, `1182`가 쓴다). `queued`가 있는 객체에서 닿지 않으면, 닿는 곳의 값을 넘겨 받게
     하되 service를 새로 만들지 않는다.
   - 저장 실패(`NotificationStoreFailed`, thread·Work Trace 읽기 실패)는 같은 객체의 다른 읽기 method가 같은
     실패를 다루는 방식 그대로 다룬다. 따를 본보기가 없으면 STOP이다.

4. `src/api/app-api/sessions.ts`의 `queue` endpoint 뒤에 더한다.

   ```ts
       /** The orchestrator's notifications that wait for the conversation's next answer. */
       HttpApiEndpoint.get("notifications", "/api/sessions/:session/notifications", {
         params: session,
         success: WaitingNotifications,
         error: UnknownSession,
       }),
   ```

   `apps/agent/app/.server/api/sessions.ts`의 `queue` 줄 뒤에:

   ```ts
         notifications: ({ params: { session } }) => refusalsOnly(chat.waitingNotifications(session)),
   ```

   `refusalsOnly`가 받는 실패의 모양과 맞지 않으면 3의 실패 처리를 고친다(endpoint의 `error`는 늘리지 않는다).

5. 남긴 메시지를 알린다. `dispatches.ts`의 `notifyToolFor` binding에 key를 하나 더한다.

   ```ts
           /** Tells the pages that follow the target conversation that a message was left. */
           readonly left: (toSessionId: string) => Effect.Effect<void>;
   ```

   handler에서 `dispatch(…)`가 성공한 뒤, `wake`를 부르는 `Effect.tap` **앞에** `Effect.tap(() => left(toSession))`를
   둔다. `chat.ts`에서 binding을 만드는 모든 곳(메인 대화와 하위 agent)에
   `left: (toSessionId) => events.publishSession(toSessionId, "notifications")`를 넣는다. `publishSession`의
   반환 타입이 `Effect<void>`가 아니면 맞춘다(실패를 가진다면 `Effect.ignore({ log: "Warn" })`).
   `notifyToolFor`를 부르는 테스트 둘에는 `left: () => Effect.void`를 넣는다.

6. 테스트 `packages/memory-agent/tests/agent/waiting-notifications.test.ts`를 만든다
   (`notify-session-wake.test.ts`의 harness와 helper 모양을 따른다. helper는 복사하지 말고, 둘이 같이 쓰게 되면
   `tests/support`나 그 파일에서 export한다). `AgentChat` service의 `waitingNotifications`를 직접 부른다
   (`AgentChat`을 테스트에서 얻는 법은 `rg -n 'yield\* AgentChat' packages/memory-agent/tests`로 본다).
   - **남긴 메시지가 보인다**: `full` 모드의 두 대화. source가 `next_run`으로 남긴다. target의
     `waitingNotifications`가 `Conversation` 항목 하나를 준다: `body`가 같고 `fromSessionId`가 source다.
   - **전해진 뒤에는 없다**: 이어서 `send(target, "hello")`. run이 끝난 뒤 target의 목록이 빈다.
   - **말했지만 답하지 못한 것도 없다**: 만들기 어렵다면 생략하고 보고에 적는다.
   - **없는 대화**: 없는 id로 부르면 `unknown_session` 거절이다(`queued`의 같은 경우를 보는 테스트가 있으면 그
     단언의 모양을 따른다).
   - **event**: source가 남기면 target에 topic `notifications`의 event가 온다. `tests/app-events.test.ts`가
     event를 받는 방식을 따른다.

**Verify**: 두 typecheck exit 0, 루트 `vp lint` exit 0, 고른 서버 테스트 통과.

**Commit**: `feat(sessions): 대화의 기다리는 알림을 읽는 경로를 더한다`

### Step 2: 화면이 입력창 위에 기다리는 알림을 보인다

1. `apps/agent/app/entry/api.ts`: `queue` 뒤에
   `waitingNotifications: (session: string) => appCall((client) => client.sessions.notifications({ params: { session } })),`
   타입을 다시 내보내는 목록(`102`, `228` 근처의 `QueueSnapshot`)에 `WaitingNotification`을 같은 모양으로 더한다.
2. `entry/queries/keys.ts`의 `session`에 `notifications` key를 `queue`와 같은 모양으로 더한다(끝 조각은
   `"notifications"`).
3. `entry/queries/session.ts`: `sessionQueries.notifications`(`staleTime: 0`)와 `useWaitingNotificationsQuery`를
   `useQueueQuery`와 같은 dual 모양으로 더한다.
4. `entry/events/query-keys.ts`:
   - `run-state`의 배열에 `appQueryKeys.session.notifications(…)`를 더한다.
   - `subagents`는 subagents key와 notifications key 둘을 돌려준다.
   - 마지막 `return` 앞에 `if (event.topic === "notifications") return [appQueryKeys.session.notifications(…)];`
     를 더한다.
5. `entry/chat/waiting-notifications.tsx`를 만든다. props는 `{ items: readonly WaitingNotification[] }`다.
   - `items.length === 0`이면 `null`.
   - "설계 › 화면"의 표대로 그린다. class는 "Current state › 화면의 대기열"의 것을 쓴다.
   - `Collapsible`, `CollapsibleTrigger`, `CollapsibleContent`(`~/components/ui/collapsible`)를 쓴다. 그 파일의
     export 이름과 `render` prop의 쓰임을 먼저 읽는다. trigger는 `button`이고 줄 전체를 누를 수 있다.
   - `_tag`마다의 그림은 `Match`나 object literal의 표로 가른다. `switch`를 새로 쓰지 않는다.
   - 아이콘은 `lucide-react`에서 고른다(`MessagesSquareIcon`, `TerminalIcon`, `BotIcon`, `KanbanIcon` 가운데 그
     package에 있는 것). 없는 이름이면 뜻이 가까운 것으로 바꾼다.
   - 머리줄: `<Trans>다음 답에 함께 전할 알림 {count}개</Trans>`.
6. `entry/chat/chat-composer.tsx`: prop `waitingNotifications: readonly WaitingNotification[]`를 받고,
   `<QueuePanel` 바로 위에 `{!generating && <WaitingNotifications items={waitingNotifications} />}`를 둔다.
   `entry/chat/chat-panel.tsx`에서 `useWaitingNotificationsQuery`로 읽어 `data?.items ?? []`를 넘긴다
   (`useMessageQueue`를 부르는 `550` 근처, `projectId`를 얻는 방식은 `entry/session/message-queue.ts:56`을 따른다).
   `ChatComposer`를 쓰는 다른 곳이 있으면(`rg -n '<ChatComposer' apps/agent/app --hidden`) 같은 prop을 넘긴다.
7. `vp run agent#i18n:extract`를 돌리고 `.po`의 새 항목에 번역자용 설명이 붙었는지 본다.
8. 테스트:
   - `entry/events/query-keys.test.ts`에 case를 더한다: topic `notifications`는 notifications key 하나, topic
     `subagents`는 두 key, topic `run-state`의 결과에 notifications key가 들어 있다.
   - `entry/chat/waiting-notifications.test.tsx`(`message-queue.test.tsx`의 render·locale 준비를 따른다):
     항목 0개면 아무것도 그리지 않는다. 항목 2개(`Conversation` 하나, `BackgroundEnd` 하나)면 머리줄에 "2"가
     보이고, 펼치기 전에는 `body`가 보이지 않고, trigger를 누르면 `body`와 작업의 `title`이 보인다.

**Verify**: 두 typecheck exit 0, 루트 `vp lint` exit 0, `vp run agent#i18n:check` exit 0, 고른 화면 테스트 통과.

**Commit**: `feat(chat): 입력창 위에 기다리는 알림을 보인다`

### Step 3: 문서

1. README: `packages/memory-agent/src/sessions/README.md`(새 schema 파일 한 줄), `agent/README.md`
   (`waitingNotifications` 한 줄), `events/README.md`(topic 목록에 `"notifications"`),
   `apps/agent/app/entry/chat/README.md`(`WaitingNotifications` 한 줄), `entry/queries/README.md`(새 query가
   적힐 자리가 있으면), `apps/agent/app/.server/api/README.md`(sessions group의 endpoint를 적는 문장에).
   있는 문장의 모양을 따른다.
2. `docs/decisions.md`의 끝에 아래 항목을 더한다.

```markdown
## 기다리는 알림을 대화의 입력창 위에 읽기 전용으로 보인다 (2026-11-29)

- 결정(사용자 선택 A): 앱이 모델에게 전할 알림(끝난 작업, 다른 대화가 남긴 메시지, 칸반 보드의 호출) 가운데
  아직 대화에 들어가지 않은 것을 입력창 위, 사용자의 대기 메시지 자리에 보인다. 접힌 줄은 "다음 답에 함께 전할
  알림 N개"이고, 펼치면 보낸 쪽과 요약이 보인다. 읽기 전용이다.
- 까닭: 전해진 알림은 대화에 말풍선으로 보이지만 기다리는 알림은 어디에도 보이지 않았다. 다른 대화가 "다음
  run에"로 남긴 메시지는 사용자의 다음 메시지에 예고 없이 함께 들어갔다.
- 보이는 것: `orchestrator_notifications`의 기다리는 행 가운데 저장된 대화의 메시지가 `toldNotifications`로
  말하지 않은 것. 보드의 호출은 그 대화가 지금 돌리는 Goal의 것만.
- 답을 쓰는 run이 있는 동안에는 보이지 않는다. run은 모델을 부르기 전마다 기다리는 알림을 대화에 넣고, 그
  메시지는 run이 저장할 때까지 저장된 대화에 없다.
- 새로 고침: session event topic `notifications`를 더했다. `notify_session`이 메시지를 남기면 받는 대화에
  publish한다. 화면의 query는 `notifications`, `run-state`, `subagents`를 따른다.
- 고르지 않은 것: 기다리는 알림 지우기(B). 끝난 작업의 알림을 지우면 모델이 그 끝을 모르게 된다. 화면을
  만들지 않기(C).
- 미룬 것: 사이드바에서 대화마다 알림 수를 보이는 것. 판단 대기 함(R2)과 자리가 겹쳐 그 계획에서 다룬다.
```

**Verify**: 루트 `vp lint` exit 0.

**Commit**: `docs: 기다리는 알림의 화면을 적는다`

## Test plan

- 서버: 새 `tests/agent/waiting-notifications.test.ts`(남긴 메시지가 보인다, 전해진 뒤에는 없다, 없는 대화,
  event). 본보기는 `tests/agent/notify-session-wake.test.ts`.
- 화면: `query-keys.test.ts`의 세 case, 새 `waiting-notifications.test.tsx`의 두 case.
- 다시 통과해야 하는 것: 고른 테스트 전부.

## Done criteria

- [ ] `rg -n '"notifications"' packages/memory-agent/src/events/contracts.ts`가 한 줄을 찍는다.
- [ ] `rg -n 'waitingNotifications' packages/memory-agent/src/agent/chat.ts apps/agent/app/.server/api/sessions.ts apps/agent/app/entry/api.ts`가 세 파일 모두에서 줄을 찍는다.
- [ ] `rg -n 'WaitingNotifications' apps/agent/app/entry/chat/chat-composer.tsx`가 줄을 찍는다.
- [ ] `git diff 7d83a272..HEAD --stat -- packages/memory-agent/src/db`가 비어 있다(migration 없음).
- [ ] `git diff 7d83a272..HEAD -- packages/memory-agent/src/sessions/orchestrator-notifications.ts packages/memory-agent/src/agent/dispatch-notifications.ts packages/memory-agent/src/agent/task-notifications.ts`가 비어 있다(전달 규칙을 건드리지 않았다).
- [ ] 두 typecheck, 루트 `vp lint`, `vp run agent#i18n:check`가 exit 0이다.
- [ ] 고른 테스트가 모두 통과한다.
- [ ] commit이 셋이고 working tree가 깨끗하다.

## STOP conditions

- Drift check에서 발췌와 뜻이 다른 코드를 봤다.
- 새 schema 모듈이 쓰려는 schema가 서버 코드를 끌어온다(Step 1의 1).
- `waitingNotifications`를 둘 객체에서 `orchestratorNotifications`·`runStore`·`workflows`·`workTrace`에 닿을
  길이 없다.
- 저장 실패를 다룰 본보기가 그 객체에 없다.
- 전달 규칙(`untold`, `heard`, hook)을 고쳐야만 테스트가 통과한다.
- 사용자가 정할 일이 생겼다(보일 것의 범위, 문구의 뜻이 바뀌는 것). `NEEDS-DECISION`으로 적어 돌려준다. 저장소
  밖의 누구에게도 묻지 않는다.

## Maintenance notes

- run이 도는 동안에는 줄을 숨긴다. 그동안에도 정확히 보이려면 run이 대화에 넣은 메시지를 화면이 받는 stream에서
  `toldNotifications`를 읽어 걸러야 한다. 지금은 하지 않는다.
- 알림의 보낸 쪽이 늘면(`notificationPayloads`에 key가 늘면) `WaitingNotification`의 `_tag`, 서버의 변환, 화면의
  표 셋을 함께 고친다.
- 새 writer가 대화가 쉬는 동안 알림을 넣고 `run-state`·`subagents`·`notifications` 가운데 아무것도 publish하지
  않으면 화면이 다음 event까지 낡는다. writer를 더할 때 `notifications`를 publish한다.
- 검토자가 볼 것: 실제 브라우저에서 접힌 줄과 펼친 목록의 모양, `QueuePanel`과 함께 떴을 때의 높이.
