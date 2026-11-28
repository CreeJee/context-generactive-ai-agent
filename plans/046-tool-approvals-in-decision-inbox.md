# Plan 046: 판단 대기 함이 도구 승인을 보인다 (메인 대화의 승인과 중계된 승인)

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 4d757ff1..HEAD -- packages/memory-agent/src/approvals packages/memory-agent/src/loop/store.ts packages/memory-agent/src/api/app-api/projects.ts apps/agent/app/.server/api/projects.ts apps/agent/app/entry/navigation/decision-inbox.tsx apps/agent/app/entry/queries/project.ts apps/agent/app/entry/events/query-keys.ts apps/agent/app/entry/chat/subagent-panel.tsx`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (다른 대화의 도구 호출을 함에서 승인하게 된다. 무엇을 승인하는지 함이 다 보여야 한다)
- **Depends on**: 없음
- **Category**: feature (R2: 실행이 멈춰서 사람을 기다리는 것은 모두 판단 대기 함에 보인다. 첫 단계)
- **Planned at**: commit `4d757ff1`, 2026-11-29

## Why this matters

사이드바의 판단 대기 함은 모든 프로젝트에서 사람을 기다리는 것을 모아 보이는 자리다. 지금은 둘만 센다: 카드
판단(`HumanDecision`)과 새 카드 승인.

도구 승인은 함에 없다. 메인 대화의 도구 승인은 그 대화를 열어야 보이고, 카드 에이전트·서브에이전트·외부
에이전트의 도구 승인(`RelayedApprovals`)도 그 대화의 화면에만 뜬다. 그래서 다른 프로젝트의 보드가 도구 승인
때문에 멈춰도 함에서는 알 수 없다.

사용자가 정한 규칙(`plans/consistency-rules.md` R2, 2026-11-21): "실행이 멈춰서 사람을 기다리는 것은 종류와
관계없이 판단 대기 함에 모두 보인다. 답은 함에서도, 원래 자리(대화·보드)에서도 할 수 있다. 지금 열려 있는
대화의 것도 예외 없이 함에 보인다." 사용자의 말: "어쨌든 그것도 같은 곳에서 승인받아야 하니까."

이 계획은 그 첫 단계로 **도구 승인 둘**을 함에 넣는다. 처음 Plan 승인과 부작용 불확실 확인은 다음 계획이다.

## 설계 (이 계획이 정한 것)

### 함에 더하는 것

| 종류                  | 한 항목                            | 함에서 할 수 있는 것  |
| --------------------- | ---------------------------------- | --------------------- |
| 중계된 도구 승인      | 승인 요청 하나                     | 승인, 거절, 대화 열기 |
| 메인 대화의 도구 승인 | 멈춘 run 하나(요청 여럿일 수 있다) | 대화 열기             |

- 중계된 승인은 함에서 바로 답한다. 답하는 endpoint가 이미 요청 하나 단위다
  (`POST /api/sessions/:session/approvals/:approval`). 화면은 대화가 쓰는 `ApprovalCard`를 그대로 써서 도구 이름,
  인자, 묻는 까닭을 모두 보인다.
- 메인 대화의 승인은 이 계획에서는 **보이고 그 대화로 가게만** 한다. 답하려면 그 run의 요청을 한꺼번에 답하며
  새 run을 시작해야 하고(`POST /api/sessions/:session/runs`의 `resume`), 그 응답은 그 대화의 답 stream이다.
  함에서 답하는 것은 뒤의 계획이다.
- 열려 있는 대화의 것도 함에 보인다.

### 서버

- 새 endpoint 하나: `GET /api/projects/:project/approvals`. 보관하지 않은 대화의 기다리는 도구 승인을 오래된
  순으로 준다.
- 값은 tagged union `WaitingToolApproval`이다(화면이 읽는 값이다).

  | `_tag`         | 키                                                                                               |
  | -------------- | ------------------------------------------------------------------------------------------------ |
  | `Conversation` | `sessionId`, `sessionTitle`(없으면 `null`), `runId`, `requestedAt`(ms), `toolNames`(문자열 배열) |
  | `Relayed`      | `sessionId`, `sessionTitle`(없으면 `null`), `approval`(`RelayedApprovalView`)                    |

  `Conversation`은 run 하나에 항목 하나다. `toolNames`는 그 run의 기다리는 요청들이 부르려는 도구 이름이다
  (요청의 순서대로, 같은 이름도 그대로 둔다).

- `RunStore`에 여러 thread의 기다리는 interrupt를 한 번에 읽는 method를 더한다. `RelayedApprovals`에 여러
  대화의 기다리는 요청을 한 번에 읽는 method를 더한다. 대화마다 따로 읽지 않는다.

### 새로 고침

화면의 새 key `project.approvals(projectId)`는 session topic `run-state`(run이 승인을 기다리며 멈출 때와 다시
시작할 때)와 `relayed-approvals`(중계된 요청이 생기고 답해질 때)를 따른다.

### 화면

- 함의 수는 카드 판단 + 승인 대기 카드 + 도구 승인 항목 수다.
- 프로젝트 안의 순서: 도구 승인(오래된 순), 카드 판단, 승인 대기 카드.
- `Relayed` 줄: 머리에 대화 제목과 "대화 열기" 버튼, 그 아래 `ApprovalCard`(`requester`는 `requesterLabel`).
  답이 실패하면 `SubagentPanel`과 같은 문구를 보인다.
- `Conversation` 줄: 굵게 "도구 승인 {count}건", 아래에 대화 제목 · 시각 · 도구 이름들(쉼표로), 오른쪽에
  "대화 열기" 버튼.
- 함의 설명과 빈 상태의 글이 카드만 말하므로 고친다.
  - 설명: "모든 프로젝트에서 사람의 판단이나 승인을 기다리는 것입니다. 여기서 답하거나 승인하고, 그 대화나
    카드로 이동합니다."
  - 빈 상태: "판단이나 승인을 기다리는 것이 없습니다."
  - 실패: "판단 대기 목록을 불러오지 못했습니다."
  - 문구 검사(commit hook)가 거절하면 뜻을 지키는 다른 합니다체 문장으로 바꾸고 보고에 적는다.

### 계획이 정한 기본값 (보고에 그대로 옮긴다. 사용자가 바꿀 수 있다)

- 메인 대화의 도구 승인은 함에서 답하지 못하고 대화를 열어 답한다(이 계획에서는).
- 메인 대화의 도구 승인은 run 하나를 한 건으로 센다.
- 보관한 대화의 승인은 함에 보이지 않는다.
- `auto` 모드에서 검토 중인 새 카드가 "승인 대기"로 함에 보이는 지금 동작은 건드리지 않는다.

## Current state

### 함 (`apps/agent/app/entry/navigation/decision-inbox.tsx`)

수(`24-27`):

```ts
/** How many cards of one project wait for a person: decisions to answer plus cards to approve. */
const waitingCount = (waiting: ProjectWaiting) =>
  waiting.decisions.length +
  waiting.boards.reduce((total, board) => total + board.awaitingApproval.length, 0);
```

props(`33-40`): `projects`와 `onOpenCard(projectId, sessionId, cardId)`. 프로젝트마다 `ProjectWaitingList`가
줄을 그린다(`109-204`). 한 줄의 틀(`125-150`):

```tsx
        <section key={item.requestId} aria-label={…} className="space-y-1.5 rounded-md border p-2">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-foreground">{item.cardTitle}</p>
              <p className="truncate">
                {item.sessionTitle ?? t`제목 없는 대화`} · {koreanLocalTime(item.createdAt)}
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenCard(item.sessionId, item.cardId)}>
              <Trans comment="Button that opens the decision's card on its board">카드 보기</Trans>
            </Button>
          </div>
          <DecisionPrompt projectId={waiting.projectId} request={item} disabled={false} />
        </section>
```

함을 놓는 곳(`apps/agent/app/entry/index.tsx:777-785`):

```tsx
<DecisionInbox
  projects={projects.map((project) => ({ id: project.id, name: project.name }))}
  onOpenCard={(project, session, card) =>
    void setLocation({ ...leaveProject, project, session, card }, { history: "push" })
  }
/>
```

### 함의 읽기 (`apps/agent/app/entry/queries/project.ts`)

`53-64`의 `projectQueries.decisions`·`boards`(둘 다 `staleTime: 0`), `175-181`의 `ProjectWaiting`
(`projectId`, `name`, `decisions`, `boards`), `187-210`의 `useAllWaitingDecisions`: 프로젝트마다 `useQueries`로
읽고 `failed`와 `refetch`를 준다. key는 `apps/agent/app/entry/queries/keys.ts:38-39`
(`["app", "project", projectId, "decisions"]`, `"boards"`).

### event와 key (`apps/agent/app/entry/events/query-keys.ts:25-51`)

session topic `run-state`는 여덟 key의 배열을 돌려준다(`project.decisions`, `project.boards` 포함). 마지막 줄
`return [appQueryKeys.session.approvals(event.projectId, event.sessionId)];`가 `relayed-approvals`를 받는다.

### 메인 대화의 기다리는 승인 (`packages/memory-agent/src/loop/store.ts:356-373`)

```ts
  const pendingRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: InterruptRow,
    execute: (threadId) => sql`
      SELECT interrupt_id, run_id, payload FROM chat_interrupts
      WHERE thread_id = ${threadId} AND status = 'pending'
      ORDER BY requested_at, seq`,
  });

  /** The thread's interrupts that wait for an answer, in the order they were asked. */
  const pendingInterrupts = (threadId: string) => …
```

표(`packages/memory-agent/src/db/migrations.ts:1248-1261`): `chat_interrupts(seq, interrupt_id, run_id,
thread_id, status, requested_at INTEGER, resolved_at, payload, response)`. 메인 대화의 `thread_id`는 대화 id다.

payload(`packages/memory-agent/src/chat-store/schema.ts:147-169`)는 둘이다. `reason: "tool_call"`은
`metadata.toolName`을, `reason: "permission_review"`는 `metadata.payload.toolName`을 가진다
(`PermissionReviewPayload`, `packages/memory-agent/src/tools/definitions.ts:280-292`).

### 중계된 승인 (`packages/memory-agent/src/approvals/relayed.ts:159-169`)

```ts
      pending: (sessionId: string) =>
        Effect.map(storage.pendingExecutions(relayedApprovalWorkflow), (executions) =>
          executions
            .flatMap((execution) => {
              const decoded = Schema.decodeUnknownResult(RelayedApprovalPayload)(execution.payload);
              return Result.isSuccess(decoded) && decoded.success.sessionId === sessionId
                ? [payloadView(decoded.success)]
                : [];
            })
            .toSorted((left, right) => left.createdAt - right.createdAt),
        ),
```

`storage.pendingExecutions`는 그 workflow의 기다리는 실행을 모두 읽는다. payload에는 `sessionId`가 있고,
화면용 값 `RelayedApprovalView`(`approvals/relayed-state.ts:11-24`: `id`, `requester`, `toolName`,
`argumentsJson`, `reason`, `askedBy`, `createdAt`)에는 없다.

### 대화가 중계된 승인을 그리는 법 (`apps/agent/app/entry/chat/subagent-panel.tsx`)

`21-30`의 `toPending(approval)`이 `RelayedApprovalView`를 `PendingApproval`로 바꾼다(파일 안의 함수, export 아님).
`43`의 `useRelayedApprovalMutation(projectId, sessionId)`, `47-56`의 답과 실패 문구, `94-102`:

```tsx
{
  state.approvals.map((approval) => (
    <ApprovalCard
      key={approval.id}
      requester={requesterLabel(approval.requester)}
      approval={toPending(approval)}
      disabled={answerMutation.isPending}
      onAnswer={(approved) => answer(approval.id, approved)}
    />
  ));
}
```

mutation(`apps/agent/app/entry/queries/mutations/session.ts:157-171`)은 끝나면 `sessionQueries.approvals`만
다시 읽는다.

### 프로젝트 endpoint

`packages/memory-agent/src/api/app-api/projects.ts:234-247`의 `running`(`error: [UnknownProject]`)과 `decisions`.
handler `apps/agent/app/.server/api/projects.ts:189-198`:

```ts
      running: ({ params }) =>
        withProject(params.project, () =>
          Effect.gen(function* () {
            const running = HashSet.fromIterable(yield* chat.runningSessions);
            const listed = yield* Effect.orDie(sessions.list(params.project));
            return listed.filter((session) => HashSet.has(running, session.id)).map((session) => session.id);
          }),
        ),
```

`sessions.list(projectId)`는 보관하지 않은 대화를 준다(`packages/memory-agent/src/sessions/sessions.ts:219`).

### 테스트의 본보기

- 서버: `packages/memory-agent/tests/permission/approval.test.ts`(메인 대화가 승인을 기다리며 멈춘다),
  `tests/agents/subagents.test.ts`(중계된 승인). 기다리는 승인을 만드는 법을 여기서 읽는다.
- 화면: `apps/agent/app/entry/navigation/decision-inbox.test.tsx`(`144-189`, 두 프로젝트의 판단 셋이 badge에 "3"),
  `apps/agent/app/entry/events/query-keys.test.ts`.

### 지킬 규칙 (`AGENTS.md`, `CLAUDE.md`에서)

- `let`, `while`을 쓰지 않는다. `unknown` 타입, lint를 끄는 주석을 쓰지 않는다.
- Effect v4의 표준 스타일: guard는 `Effect.when`, 짧게 끊는 조건은 `if`. 뜻 없는 `(x) => f(x)` wrapper를 쓰지
  않는다. 실패는 throw가 아니라 타입이 있는 error다.
- 여러 모양의 값은 tagged union이다. 고정된 표는 object literal과 `Schema.Literals` 키다.
- 모양만 바꾸는 편집을 하지 않는다. 진단하려고 추적되는 파일을 임시로 고치지 않는다.
- 이름·주석·문서에 지어낸 말을 쓰지 않는다. 코드의 주석은 영어, 문서와 commit 메시지는 한국어다.
- 화면의 글은 Lingui 메시지다. 서술은 합니다체, 질문은 해요체다. 짧은 글에는 번역자용 `comment`를 단다.
- 화면의 hook에서 `useRef`로 숨은 상태를 두지 않는다. hook을 반복문 안에서 부르지 않는다(줄마다 컴포넌트를 둔다).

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
packages/memory-agent: tests/permission tests/agents/subagents.test.ts tests/agents/external-agents.test.ts
  tests/agent/waiting-approvals.test.ts
apps/agent: app/entry/events app/entry/navigation
```

`Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시 돌린다.

Lingui 메시지를 더하면 `.po`를 다시 뽑는다: `vp run agent#i18n:extract`. 검사는 `vp run agent#i18n:check`다.
commit hook이 `vp check --fix`, 두 `i18n:check`, 문구 검사(`node lint/wording/check/main.ts check`)를 돌린다.

## Scope

**In scope**

- 새 파일 `packages/memory-agent/src/approvals/waiting-approvals.ts`(schema만. 서버 코드를 import하지 않는다)
- `packages/memory-agent/src/loop/store.ts`(읽기 method 하나), `src/approvals/relayed.ts`(읽기 method 하나),
  `src/agent/chat.ts`(`waitingApprovals` 하나), `src/api/app-api/projects.ts`, `src/index.ts`,
  `src/tools/definitions.ts`(다시 내보내기), 이 폴더들의 `README.md`
- `apps/agent/app/.server/api/projects.ts`, `.server/api/README.md`
- `apps/agent/app/entry/api.ts`, `entry/queries/keys.ts`, `entry/queries/project.ts`,
  `entry/events/query-keys.ts`, `entry/navigation/decision-inbox.tsx`, `entry/index.tsx`(prop 하나),
  `entry/chat/subagent-panel.tsx`(`toPending`을 export로 옮기는 것만), 관련 `README.md`, `.po` 파일
- 테스트: 새 파일 `packages/memory-agent/tests/agent/waiting-approvals.test.ts`,
  `apps/agent/app/entry/navigation/decision-inbox.test.tsx`, `apps/agent/app/entry/events/query-keys.test.ts`
- `docs/decisions.md`(끝에 항목 하나)

**Out of scope (건드리지 않는다)**

- 승인의 규칙과 답하는 길: `resume`, `commitInterrupts`, `relayed.answer`, 권한 gate.
- 메인 대화의 승인을 함에서 답하는 것. 처음 Plan 승인, 부작용 불확실 확인(다음 계획).
- 카드 판단과 새 카드 승인의 동작, `Boards.list`의 `awaitingApproval`.
- 대화 화면의 `ChatApprovals`·`SubagentPanel`의 동작.
- 첫 화면의 loader(`first-screen.ts`). DB migration.
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 셋이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 고른 테스트가 통과해야 한다.

## Steps

### Step 1: 서버가 프로젝트의 기다리는 도구 승인을 읽어 준다

1. `packages/memory-agent/src/approvals/waiting-approvals.ts`를 만든다. `Schema.Union`의 `Schema.TaggedStruct`
   둘로 `WaitingToolApproval`을 둔다(위 "서버"의 표 그대로). `approval`은 `RelayedApprovalView`
   (`./relayed-state.ts`)다. `src/index.ts`와 `src/tools/definitions.ts`에서 `RelayedApprovalView`를 내보내는 줄
   옆에 같은 모양으로 내보낸다(그 줄이 없으면 `QueueSnapshot`을 내보내는 줄 옆에).
2. `loop/store.ts`: `pendingInterrupts` 옆에 여러 thread의 것을 읽는 method를 더한다.

   ```ts
     /** The interrupts of these threads that wait for an answer, in the order they were asked. */
     const pendingInterruptsOf = (threadIds: ReadonlyArray<string>) => …
   ```

   SQL은 `pendingRows`와 같고 조건이 `thread_id IN ${sql.in(threadIds)}`이며 `thread_id`와 `requested_at`도
   읽는다. `threadIds`가 비면 SQL을 돌리지 않고 `[]`를 준다. 반환은 `PendingInterrupt`에 `threadId`와
   `requestedAt`을 더한 모양이다(새 타입에 이름과 주석을 붙인다). service가 내보내는 객체에 더한다.

3. `approvals/relayed.ts`: `pendingOf(sessionIds: ReadonlyArray<string>)`를 더한다. 기다리는 실행을 한 번 읽고,
   payload의 `sessionId`가 `sessionIds`에 있는 것을 `{ sessionId, approval: RelayedApprovalView }`로, `createdAt`
   오름차순으로 준다. `pending(sessionId)`는 `pendingOf([sessionId])`에서 `approval`만 꺼내게 고친다(동작은 같다).
4. `agent/chat.ts`의 `api` 객체에 `waitingApprovals`를 더한다(`runningSessions` 근처).

   ```ts
       /**
        * The tool approvals that wait for the user in the project's unarchived conversations, oldest
        * first: the conversation's own run stopped on them, or delegated work relayed them.
        */
       waitingApprovals: (projectId: string) => …
   ```

   - `sessions.list(projectId)`로 대화의 id와 제목을 얻는다.
   - `runStore.pendingInterruptsOf(ids)`를 `runId`로 묶어 `Conversation` 항목을 만든다. `requestedAt`은 그 run의
     가장 이른 값, `toolNames`는 payload의 `reason`으로 갈라 읽는다(`tool_call`은 `metadata.toolName`,
     `permission_review`는 `metadata.payload.toolName`).
   - `relayed.pendingOf(ids)`를 `Relayed` 항목으로 만든다.
   - 둘을 시각(`requestedAt`, `approval.createdAt`) 오름차순으로 합친다.
   - 이 scope에서 `relayed`(`RelayedApprovals`)와 `runStore`에 닿는 이름은 `approvals:` method(`rg -n 'approvals: \('
     packages/memory-agent/src/agent/chat.ts`)와 `queued`가 쓰는 것을 따른다.
   - 읽기 실패는 같은 객체의 `approvals` method가 다루는 방식 그대로 다룬다.

5. endpoint와 handler. `api/app-api/projects.ts`의 `decisions` 뒤에:

   ```ts
       /**
        * The tool approvals that wait for the user in the project's unarchived conversations, oldest
        * first. A run stopping on an approval is published as its session's `run-state`, a relayed
        * request as `relayed-approvals`.
        */
       HttpApiEndpoint.get("approvals", "/api/projects/:project/approvals", {
         params: project,
         success: Schema.Array(WaitingToolApproval),
         error: [UnknownProject],
       }),
   ```

   handler는 `running`처럼 `withProject(params.project, () => …chat.waitingApprovals(params.project))`다. 실패
   타입이 `running`의 것과 맞지 않으면 `running`이 `sessions.list`의 실패를 다루는 방식(`Effect.orDie`)을 따른다.

6. 테스트 `packages/memory-agent/tests/agent/waiting-approvals.test.ts`:
   - **메인 대화의 승인이 보인다**: `ask` 모드의 프로젝트에서 승인이 필요한 도구를 부르게 해 run이 멈춘다
     (`tests/permission/approval.test.ts`의 방법). `waitingApprovals(projectId)`가 `Conversation` 하나를 준다:
     `sessionId`, `runId`가 맞고 `toolNames`에 그 도구 이름이 있다.
   - **다른 프로젝트에는 없다**: 다른 프로젝트의 `waitingApprovals`는 빈다.
   - **답한 뒤에는 없다**: 승인하고 run이 끝나면 빈다.
   - **중계된 승인이 보인다**: 하위 agent의 도구 호출이 승인을 기다리게 한다(`tests/agents/subagents.test.ts`의
     방법). `Relayed` 하나가 오고 `sessionId`가 부모 대화다. `answerApproval`로 답한 뒤에는 빈다.
   - **보관한 대화의 것은 없다**: 만들기 쉬우면 넣고, 아니면 생략하고 보고에 적는다.

**Verify**: 두 typecheck exit 0, 루트 `vp lint` exit 0, 고른 서버 테스트 통과.

**Commit**: `feat(approvals): 프로젝트의 기다리는 도구 승인을 읽는 경로를 더한다`

### Step 2: 함이 도구 승인을 보인다

1. `entry/api.ts`: `decisionInbox` 옆에
   `waitingApprovals: (project: string) => appCall((client) => client.projects.approvals({ params: { project } })),`
   (옆 줄의 인자 모양을 따른다). 타입 `WaitingToolApproval`을 다시 내보낸다.
2. `entry/queries/keys.ts`의 `project`에 `approvals: (projectId) => ["app", "project", projectId, "approvals"] as const`.
   `entry/queries/project.ts`에 `projectQueries.approvals`(`staleTime: 0`)를 더하고, `ProjectWaiting`에
   `approvals`를, `useAllWaitingDecisions`에 셋째 `useQueries`를 더한다(`failed`와 `refetch`도 셋을 본다).
3. `entry/events/query-keys.ts`: `run-state`의 배열에 `appQueryKeys.project.approvals(event.projectId)`를 더한다.
   `relayed-approvals`는 `session.approvals`와 `project.approvals` 둘을 돌려준다. 마지막 `return`이 받는 topic이
   무엇인지 주석으로 적혀 있지 않으면 `if (event.topic === "relayed-approvals")` 분기로 바꾸지 말고 배열만 늘린다.
4. `entry/chat/subagent-panel.tsx`의 `toPending`을 `entry/chat/pending-approval.ts`로 옮겨
   `relayedPendingApproval`이라는 이름으로 export하고, `SubagentPanel`이 그것을 쓰게 한다(동작은 같다).
5. `entry/navigation/decision-inbox.tsx`:
   - `waitingCount`에 `waiting.approvals.length`를 더하고 주석을 고친다.
   - prop `onOpenSession: (projectId: string, sessionId: string) => void`를 더한다. `ProjectWaitingList`는
     `onOpenSession(sessionId)`를 받는다. 누르면 함을 닫는다(`onOpenCard`와 같다).
   - `ProjectWaitingList`의 맨 위에 `waiting.approvals`를 그린다. `_tag`로 가른다.
   - `Relayed`는 줄마다 컴포넌트 `RelayedApprovalRow`를 둔다(파일 안). 그 안에서
     `useRelayedApprovalMutation(projectId, sessionId)`를 부른다. 답이 끝나면(`onSettled`)
     `projectQueries.approvals(projectId)`도 다시 읽는다(`useQueryClient`). 그림은 "설계 › 화면"대로:
     `section`의 틀(`space-y-1.5 rounded-md border p-2`), 머리에 대화 제목과 "대화 열기" 버튼, 아래에
     `ApprovalCard`. 실패 문구는 `SubagentPanel`의 두 문장을 그대로 쓴다(같은 Lingui 메시지).
   - `Conversation`은 `section` 하나: `<Trans>도구 승인 {count}건</Trans>`(`count`는 `toolNames.length`),
     아래 줄에 대화 제목 · `koreanLocalTime(requestedAt)` · 도구 이름들, "대화 열기" 버튼.
   - `aria-label`은 다른 줄처럼 붙인다.
   - 함의 설명, 빈 상태, 실패의 글을 "설계 › 화면"의 문장으로 바꾼다. 파일 머리의 주석도 맞춘다.
6. `entry/index.tsx`: `<DecisionInbox`에
   `onOpenSession={(project, session) => void setLocation({ ...leaveProject, project, session }, { history: "push" })}`.
   `leaveProject`가 `card`를 비우지 않으면 `card: null`을 함께 넣는다(`leaveProject`의 정의를 읽는다).
7. `vp run agent#i18n:extract`.
8. 테스트:
   - `decision-inbox.test.tsx`: 있는 테스트가 새 endpoint를 mock하게 고치고(빈 배열), case를 더한다. 한
     프로젝트에 `Relayed` 하나와 `Conversation` 하나가 있으면 badge가 "2"다. 함을 열면 도구 이름과 "대화 열기"가
     보인다. `Relayed`의 승인을 누르면 `POST /api/sessions/<sessionId>/approvals/<id>`가 `approved: true`로 나간다
     (이 파일이 요청을 mock하는 방식을 따른다. 누르는 동작을 이 파일의 방식으로 만들 수 없으면 badge와 그림만
     보고, 보고에 적는다).
   - `query-keys.test.ts`: `relayed-approvals`가 두 key를 주고, `run-state`의 결과에 `project.approvals`가 있다.

**Verify**: 두 typecheck exit 0, 루트 `vp lint` exit 0, `vp run agent#i18n:check` exit 0, 고른 화면 테스트 통과.

**Commit**: `feat(inbox): 판단 대기 함이 도구 승인을 보인다`

### Step 3: 문서

1. README: 고친 폴더의 `README.md`에 새 method·endpoint·key를 있는 문장의 모양으로 적는다
   (`packages/memory-agent/src/approvals`, `loop`, `agent`, `apps/agent/app/.server/api`, `entry/queries`,
   `entry/events`, `entry/navigation`이 있으면).
2. `docs/decisions.md`의 끝에 아래 항목을 더한다.

```markdown
## 판단 대기 함이 도구 승인을 보인다 (2026-11-29)

- 결정(사용자, 2026-11-21 규칙 R2): 실행이 멈춰서 사람을 기다리는 것은 종류와 관계없이 판단 대기 함에 모두
  보인다. 지금 열려 있는 대화의 것도 보인다. 사용자: "어쨌든 그것도 같은 곳에서 승인받아야 하니까."
- 이번에 넣은 것: 메인 대화의 도구 승인과, 카드 에이전트·서브에이전트·외부 에이전트가 중계한 도구 승인.
  함은 그동안 카드 판단과 새 카드 승인만 셌다. 다른 프로젝트의 보드가 도구 승인 때문에 멈춰도 함에서 알 수
  없었다.
- 중계된 승인은 함에서 승인하거나 거절한다. 대화의 승인 카드와 같은 카드로 도구 이름, 인자, 묻는 까닭을
  보인다.
- 메인 대화의 승인은 함에 보이고 그 대화로 가게 한다. 함에서 답하지는 못한다: 답은 그 run의 요청을 한꺼번에
  답하며 새 run을 시작하는 일이고, 그 응답은 그 대화의 답 stream이다. 뒤의 계획에서 다룬다.
- 읽기: `GET /api/projects/:project/approvals`. 보관하지 않은 대화의 것만, 오래된 순. 메인 대화의 것은 run
  하나가 한 건이다.
- 남은 것: 처음 Plan의 승인(`ask`), 부작용 불확실 확인.
```

**Verify**: 루트 `vp lint` exit 0.

**Commit**: `docs: 판단 대기 함의 도구 승인을 적는다`

## Test plan

- 서버: 새 `tests/agent/waiting-approvals.test.ts`(네 case, 다섯째는 할 수 있으면).
- 화면: `decision-inbox.test.tsx`의 새 case, `query-keys.test.ts`의 두 단언.
- 다시 통과해야 하는 것: 고른 테스트 전부(`tests/permission`, 하위 agent, 외부 agent의 승인).

## Done criteria

- [ ] `rg -n '"/api/projects/:project/approvals"' packages/memory-agent/src/api/app-api/projects.ts`가 한 줄을 찍는다.
- [ ] `rg -n 'waitingApprovals' packages/memory-agent/src/agent/chat.ts apps/agent/app/.server/api/projects.ts apps/agent/app/entry/api.ts`가 세 파일 모두에서 줄을 찍는다.
- [ ] `rg -n 'onOpenSession' apps/agent/app/entry/navigation/decision-inbox.tsx apps/agent/app/entry/index.tsx`가 두 파일 모두에서 줄을 찍는다.
- [ ] `git diff 4d757ff1..HEAD --stat -- packages/memory-agent/src/db packages/memory-agent/src/loop/resume.ts packages/memory-agent/src/permissions`가 비어 있다.
- [ ] 두 typecheck, 루트 `vp lint`, `vp run agent#i18n:check`가 exit 0이다.
- [ ] 고른 테스트가 모두 통과한다.
- [ ] commit이 셋이고 working tree가 깨끗하다.

## STOP conditions

- Drift check에서 발췌와 뜻이 다른 코드를 봤다.
- 새 schema 모듈이 쓰려는 schema가 서버 코드를 끌어온다.
- 메인 대화가 아닌 thread(하위 agent의 thread)의 interrupt가 `chat_interrupts`에 대화 id와 같은 `thread_id`로
  섞여 있어, 대화의 것과 가를 수 없다.
- `ApprovalCard`가 대화 화면의 context(provider)를 요구해 함 안에서 그릴 수 없다.
- 승인의 규칙이나 답하는 길을 고쳐야만 테스트가 통과한다.
- 사용자가 정할 일이 생겼다. `NEEDS-DECISION`으로 적어 돌려준다. 저장소 밖의 누구에게도 묻지 않는다.

## Maintenance notes

- 함에서 승인하는 것은 다른 대화의 도구 호출을 실행시키는 일이다. 줄이 도구 이름·인자·까닭을 다 보이는지를
  검토에서 본다(`ApprovalCard`를 그대로 쓰는 까닭이다).
- `tools/delegate.ts`가 중계한 요청은 `relayed-approvals` event를 publish하지 않을 수 있다(조사에서 찾지
  못했다). 그러면 함이 다음 event까지 낡는다. 실행자는 `rg -n 'relayed-approvals' packages/memory-agent/src`로
  확인해 보고에 적는다. 고치지는 않는다.
- 앱을 다시 시작하면 메인 대화의 기다리는 승인은 취소된다(`chat-state/chat-state.ts:85-110`). 함에서도 사라진다.
- 다음 계획: 처음 Plan 승인과 부작용 불확실 확인을 함에 넣기, 메인 대화의 승인을 함에서 답하기, 세 경로를
  계약 하나로 합치기(R3).
