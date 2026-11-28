# Plan 042: `notify_session`이 상대 대화를 깨울 수 있고, 서로 깨우는 고리는 막는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 8ca8840b..HEAD -- packages/memory-agent/src/sessions packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/tools/definitions.ts packages/memory-agent/src/tools/run-tool.ts apps/agent/app/entry/chat/approval.tsx`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (사람 없이 run이 시작하는 길이 하나 는다. 고리를 막는 검사가 틀리면 대화 둘이 끝없이 돈다)
- **Depends on**: 계획 044(프로그램이 검토 대상 도구를 부르고, 그 코드를 돌기 전에 검토한다)가 `main`에 있어야
  한다. 없으면 STOP이다(`rg -n 'writtenIn' packages/memory-agent/src/tools/code.ts`가 줄을 찍어야 한다)
- **Category**: feature (R8: 다른 대화가 보낸 메시지도 상대 대화를 깨울 수 있다)
- **Planned at**: commit `e09dfc9d`, 2026-11-28. 계획 043·044가 merge된 뒤 `8ca8840b`에서 발췌·줄 번호·044에 기댄 부분을 다시 맞췄다

## Why this matters

한 대화의 모델은 `notify_session` 도구로 같은 프로젝트의 다른 대화에 메시지를 남긴다. 지금 그 메시지는 늘
"다음 run에" 전해진다. 받는 대화가 쉬고 있으면, 사용자가 그 대화에 가서 말을 걸 때까지 아무 일도 없다.

사용자가 정했다(`plans/consistency-rules.md` R8, 2026-11-21):

- 다른 대화가 보낸 메시지도 상대 대화를 깨울 수 있다.
- 깨우는 것의 승인자는 권한 모드가 정한다. `ask`는 사용자에게 묻고, `auto`는 검토 모델이 판단하고, `full`은
  바로 깨운다.
- 보내는 쪽이 "다음 run에"를 고르면 지금처럼 승인 없이 남겨 둔다.

깨우기는 사람 없이 run을 시작한다. 대화 A가 B를 깨우고, 깨어난 B가 다시 A를 깨우면 끝없이 돈다. `full`
모드에는 승인이 없어 막을 것이 없다. 사용자가 정했다(2026-11-28): **대화를 노드, 깨우기를 간선으로 보고
순환을 감지해 막는다.**

## 설계 (이 계획이 정한 것)

### 값과 승인

- `notify_session`의 입력에 `delivery`를 더한다. 값은 `"wake"`와 `"next_run"`이고, 적지 않으면 `"next_run"`이다
  (지금 동작).
- `next_run`으로 보낸 호출은 승인을 묻지 않는다(지금과 같다).
- `wake`로 보낸 호출은 승인이 걸리는 도구의 호출이다. `ask` 모드는 도구의 `needsApproval`로 사용자에게 묻고,
  `auto` 모드는 권한 gate의 검토 모델이 판단하고, `full` 모드는 바로 돈다. 다른 승인 도구(`run_command`
  등)와 같은 길이다.

### 고리 검사

- 대화가 보낸 메시지는 전달 값과 상관없이 모두 자기가 지나온 대화들의 목록(`path`)을 payload에 가진다.
  깨우지 않는 메시지도 간선이다. 받는 대화의 다음 run이 그것을 읽고 움직이기 때문이다.
- 대화 X의 **지금 사슬**은 `{X}`와, X에게 온 메시지 가운데 **X의 마지막 사용자 턴 뒤에 만들어진 것**의
  `path`를 모두 합친 것이다. 이미 전해진 행도 센다. 사용자가 X에 말을 하면 그 앞의 사슬은 끊긴다. 그 뒤에 X가 하는 일은 사용자가
  시킨 것이기 때문이다.
- X가 Y를 `wake`로 부를 때 Y가 X의 지금 사슬에 있으면 고리다. 그 메시지는 깨우지 않고 `next_run`으로
  남긴다. 도구의 결과가 모델에게 그렇게 알린다. 고리인 호출은 깨우지 않으므로 승인도 묻지 않는다.
- 고리가 아니면 `wake`로 남긴다. 어느 쪽이든 그 행의 `path`는 X의 지금 사슬이다. `path`가 지나온 대화를 모두
  담고 있어서 검사는 재귀 없이 한 번의 읽기로 끝난다.
- 깨우지 않는 메시지에도 `path`를 싣는 까닭(독립 검토가 찾은 고리): A가 하위 작업을 띄우고 B를 깨운다. B가
  A를 깨우려다 고리라서 `next_run`으로 낮춰 남긴다. 하위 작업이 끝나 A의 자동 run이 시작하고 B의 메시지를
  읽는다. 그 메시지에 `path`가 없으면 A의 사슬은 `{A}`뿐이라 A가 B를 다시 깨운다. 사람 없이 끝없이 돈다.
- 따라오는 것: B가 A에 무엇이든 보낸 뒤에는, 사용자가 A에 말할 때까지 A가 B를 깨우지 못한다(남길 수는
  있다).
- 예: 사용자가 A에 말한다. A가 B를 깨운다(행의 path `[A]`). B의 사슬은 `{A, B}`다. B가 A를 깨우려 하면
  고리다. B가 C를 깨운다(path `[A, B]`). C의 사슬은 `{A, B, C}`다. C가 A나 B를 깨우려 하면 고리다. B에서
  작업이 끝나 앱이 시작한 run도 같은 사슬을 가진다(사용자가 B에 말하지 않았다).
- "마지막 사용자 턴"은 표 `nodes`의 그 대화의 `kind = 'user'` 행 가운데 가장 늦은 `created_at`이다. 사용자가
  보낸 메시지(대기 메시지가 전해진 것 포함)마다 그 행이 생긴다(`memory/nodes.ts`의 `append`,
  `queue/delivery.ts:53-64`). orchestrator가 보낸 메시지는 user node가 아니다. 두 표의 시각은 모두
  `DateTime.formatIso`가 만든 ISO 글자라 글자 비교로 앞뒤를 가릴 수 있다.

### 깨우기

- `wake` 행을 넣은 뒤 보내는 쪽이 받는 대화를 깨운다(`chat.ts`의 `wakeNotifications`). `OrchestratorNotifications.wakes`
  는 이미 `sender`가 `board`가 아닌 `wake` 행을 센다. 그래서 받는 대화의 자동 run이 시작하고, 그 run의
  `dispatchNotifications` hook이 메시지를 대화에 넣는다. 전달 규칙은 그대로다(모델이 답하면 전한 것).
- 받는 대화가 run 중이면 지금처럼 다음 모델 호출 전에 들어간다. run이 끝난 뒤 다시 깨워져도 메시지가 이미
  대화에 있으면 다시 넣지 않는다.
- 사용자가 멈춘 대화(`parent_notification_holds`)는 `wakes`가 세지 않는다. 사용자의 다음 메시지까지 기다린다.
- 앱이 시작할 때 `wake` 메시지가 기다리는 대화를 깨운다.
- **깨워도 run이 시작하지 않는 받는 쪽이 있다**(`chat.ts`의 `followup`이 거른다): run이 한 번도 없던 새 대화,
  마지막 run이 끝까지 가지 못한 대화(승인 대기, 취소, 실패), 외부 에이전트 대화, 보관된 대화, 모델이 없는
  대화. 이때도 행은 `wake`로 남고 그 대화의 다음 사용자 run이 메시지를 전한다. 잃지 않고 고리도 없다. 도구의
  결과는 `delivery: "wake"`라고만 알린다(받는 쪽이 지금 시작할 수 있는지를 보내는 쪽이 미리 가리지 않는다).
- 자동 run이 시작하지 못하면 다시 깨우지 않는다. 도중에 실패하면 마지막 run이 `completed`가 아니라서
  멈춘다. 되풀이해 시작하는 고리는 없다.

### 계획이 정한 기본값 (보고에 그대로 옮긴다. 사용자가 바꿀 수 있다)

1. 고리를 만나면 거절하지 않고 `next_run`으로 낮춰 남긴다. 메시지는 잃지 않는다.
2. 사용자가 그 대화에 말하면 그 대화의 사슬이 끊긴다.
3. 승인은 보내는 대화에서 묻는다(도구 호출의 승인이다). 하위 agent가 부르면 지금의 다른 승인 도구처럼 부모
   대화로 넘겨 묻는다.
4. 깨우지 않는 메시지도 사슬에 든다.
5. 지금 run을 시작할 수 없는 받는 쪽에도 `wake`로 남긴다.

## Current state

경로는 저장소 루트 기준이고 줄 번호는 `8ca8840b`의 것이다.

### 도구와 저장 (`packages/memory-agent/src/sessions/dispatches.ts`)

```ts
// 37-42
/** What a dispatching conversation and its run contribute to every dispatch. */
export interface NotifyRequest {
  readonly projectId: string;
  readonly fromSessionId: string;
  readonly fromRunId: string;
}
```

```ts
// 80-99
/** Longest message one conversation may leave another. */
export const maxDispatchBodyCharacters = 8_000;

export const NotifySessionInput = Schema.Struct({
  toSession: Schema.NonEmptyString.annotate({
    description: "Id of another conversation of the same project, as the session list shows it.",
  }),
  body: Schema.String.pipe(
    Schema.check(Schema.isMinLength(1)),
    Schema.check(Schema.isMaxLength(maxDispatchBodyCharacters)),
  ).annotate({
    description: `The message to leave. At most ${maxDispatchBodyCharacters} characters.`,
  }),
});
const notifySessionSpec = {
  name: "notify_session",
  description:
    "Leave a short message for another conversation of the same project. It is delivered when that conversation's next run starts. Use it to hand over finished work or a decision the other conversation is waiting on, not to ask the user anything: the message is not user input and carries no approval.",
  parameters: NotifySessionInput,
} as const;
```

`119-172`의 `make`: `targetOf`(받는 대화 검사 SQL)와 `notify`. `notify`는 검사를 통과하면 아래로 넣는다.

```ts
const payload = { projectId, fromSessionId, fromRunId, body };
const entry =
  yield *
  fromNotifications(
    notifications.put({
      sessionId: toSessionId,
      sender: "conversation",
      delivery: "next_run",
      payload,
    }),
  );
// `put` returns a row of any sender; this one carries what was just put.
return toDispatch({ ...entry, sender: "conversation", payload });
```

`203-245`의 `notifyToolFor(projectId, sessionId, runId): RunTool`: `refused`(오류를 `ToolFailed`로)와

```ts
const dispatch = notify({
  projectId,
  fromSessionId: sessionId,
  fromRunId: runId,
});
return runTool({
  ...notifySessionSpec,
  handler: ({ toSession, body }) =>
    Effect.mapError(
      dispatch({
        toSessionId: toSession,
        body: body.slice(0, maxDispatchBodyCharacters),
      }),
      (error) => refused(error),
    ),
});
```

`SessionDispatch`(`23-35`)는 `id, projectId, fromSessionId, fromRunId, toSessionId, body, state,
deliveredRunId, createdAt, deliveredAt`이다. `toDispatch`(`103-114`)가 행에서 만든다.

### payload (`packages/memory-agent/src/sessions/orchestrator-notifications.ts:36-43`)

```ts
/** What another conversation of the same project left for this one. */
export const ConversationMessage = Schema.Struct({
  projectId: Schema.String,
  fromSessionId: Schema.String,
  fromRunId: Schema.String,
  body: Schema.String,
});
export type ConversationMessage = typeof ConversationMessage.Type;
```

같은 파일의 `wakingRow`(`wakes`가 쓴다)는 `state = 'waiting' AND delivery = 'wake' AND sender <> 'board'`이고
멈춘 대화를 뺀다. `waitingSessionRows`(`waitingSessions(sender)`)는 `sender`와 `state = 'waiting'`만 본다.
`put`은 `delivery`를 인자로 받는다.

### 승인의 길

- `packages/memory-agent/src/tools/run-tool.ts:28-38` `CallPlan`: `AsGiven`(승인과 gate를 거친다),
  `Ungated({ params })`(거치지 않는다), `Rewritten({ params })`. `runTool`은 `needsApproval?: boolean`과
  `plan?: (params) => Effect<CallPlan<params>>`를 받는다(`97-120`).
- 본보기 `packages/memory-agent/src/tools/approved.ts:532-544`:

```ts
        runTool({
          ...runCommandSpec,
          needsApproval,
          // A script that only looks runs in a sandbox that lets it change nothing, so no one is
          // asked about it.
          plan: (input) =>
            Effect.succeed(
              input.access === "read"
                ? CallPlan.Ungated({ params: input })
                : CallPlan.AsGiven<typeof input>(),
            ),
          handler: (input, call) => calls.runCommand(input, call.toolCallId),
        }),
```

`needsApproval`은 `approval === "static"`이고, `static`은 `project.permissionMode === "ask"`일 때다(`502-509`).

- `packages/memory-agent/src/tools/definitions.ts:261-272` `gatedToolNames`: `auto` 모드의 gate가 검토하는 도구
  이름의 집합이다(`saveCodeSkillSpec.name`, `runCommandSpec.name`, `writeOutsideFileSpec.name`,
  `deleteOutsideFileSpec.name`, `"run_code"`). **`"run_code"`를 지우면 안 된다**(계획 044가 더했다).
- `packages/memory-agent/src/agent/chat.ts:2024-2055`: `gated = HashSet.fromIterable([...gatedToolNames,
  ...askEveryCall])`. `auto`면 그 집합으로 gate를 만들고, `full`이면 gate가 없다.
- `packages/memory-agent/src/loop/run.ts:672-738`: 도구의 `plan`이 `Ungated`면 `gated: false`가 되어
  `needsApproval`도 gate도 묻지 않는다.
- `packages/memory-agent/src/tools/code.ts`(계획 044 뒤): 프로그램(`run_code`)은 검토 대상 도구(`needsApproval`인
  도구와 `asking` 집합의 도구)를 코드가 그 이름을 적었을 때만 받고, 그런 프로그램은 돌기 전에 문을 지난다.
  도는 중의 호출은 그 도구의 `plan`이 `Ungated`면 바로 돌고, 아니면 인자의 문자열 값이 모두 escape 없는
  문자열 literal로, object의 key가 모두 속성 이름이나 문자열 literal로 코드에 적혀 있을 때만 돈다
  (`code.ts`의 `reviewedArguments`, `code/written-strings.ts`의 `writtenIn`). 아니면 그 호출만 `not_reviewed:`로
  실패한다. `forRunTools(tools, { asking, needsApproval })`는 options object를 받는다. `notify_session`은 프로그램이 부를 수 있다(`programCallable`의 `true`).

### 하위 agent도 이 도구를 받는다

`chat.ts`의 `sharedTools`(`notifyToolFor`가 든 목록)가 `subagents.toolsFor`로 넘어간다(`2106-2117`).
`subagents/role.ts:4-20`의 `childRunTools`는 `notify_session`을 빼지 않는다. child는 승인 도구를
`approvedTools.toolsFor(project, sessionId, "gate")`로 받는다(`2116`): `needsApproval` 없이, child의 gate
(`subagents/subagents.ts:576-582`)가 부모 대화로 넘겨 묻는다. loop는 hook보다 먼저 `needsApproval`을 본다
(`loop/run.ts:723-728`). 그래서 **child가 `needsApproval: true`인 도구를 부르면 child의 run이 답할 화면 없이
멈춘다.** child에는 `needsApproval: false`인 도구를 줘야 한다.

### 도구를 붙이는 곳과 깨우는 곳 (`packages/memory-agent/src/agent/chat.ts`)

```ts
// 2076-2077
          // Content-only handover between the same project's conversations; no approval is asked.
          sessionDispatches.notifyToolFor(projectId, sessionId, runId),
```

```ts
// 729
const wakeNotifications = (sessionId: string) => Queue.offer(notificationWakeups, sessionId);
```

```ts
// 3112-3125 (앱이 시작할 때)
yield * Effect.forEach(yield * execution.readySessions(), wakeNotifications, { discard: true });
// A board's call that waited across the restart: its conversation is woken to take it up. The
// loop calls the planner once per situation, so nothing else would.
yield *
  Effect.forEach(
    yield *
      orchestratorNotifications
        .waitingSessions("board")
        .pipe(
          Effect.catch((error) =>
            Effect.as(logFailure("Waiting board calls unavailable")(error), []),
          ),
        ),
    wakeNotifications,
    { discard: true },
  );
```

`nextAutomatic`(`2931-2947`)은 `notifications.wakes(sessionId)`가 참이고 기다리는 interrupt가 없으면
`AutomaticRun.notifications()`를 고른다. 그 run의 orchestrator 메시지는 `runContext`의 `1831`에서 "This
is an automatic task completion follow-up, not a new user request or approval. ..."로 시작한다. **이 머리말을
테스트의 기본 responder가 글자로 찾는다**(`tests/support/provider.ts:186`,
`tests/agents/async-subagents.test.ts:63`). 머리말을 바꾸면 테스트의 모델이 자동 run을 알아보지 못한다. golden
둘(`tests/golden/__golden__/named-subagent.json`, `tests/model/__golden__/requests/named-subagent-thread-session.json`)
에도 이 글자가 있다.

### 전달 (`packages/memory-agent/src/agent/dispatch-notifications.ts`, `orchestrator-message.ts:178-190`)

hook의 `joining`이 `dispatches.untold(...)`를 `dispatchesMessage`로 대화에 넣는다. 머리 주석의 끝 문장이 "A run
is never started for them: they wait for the next run there is."이다. 이 계획 뒤에는 틀린 문장이다.

### 승인 카드 (`apps/agent/app/entry/chat/approval.tsx`)

`32-45`의 `GatedCall` union과 `58-93`의 `decodeCall(toolName, argumentsJson)`이 도구 이름으로 인자를 풀어
카드의 모양을 고른다. 모르는 도구는 `unrecognized`(이름과 인자 JSON을 그대로 보인다)다. 도구마다
`…View(input): CallView` 함수가 카드의 내용을 만든다. `CallView`의 필드는 `title`(`msg`), `modelReason`,
`icon`, `body` 넷이다(`152-157`). 입력 Schema는 `memory-agent/definitions`에서 읽는다(`13-18`). 그 모듈은
브라우저가 읽는다(`tools/definitions.ts:1-6`의 "safe to import in the browser"). `sessions/dispatches.ts`는
`effect/sql`을 import하므로 **`definitions.ts`에서 다시 내보내면 안 된다.** `delegate_to_agent`는 카드 안에서
`Schema.Struct({ agent, task })`로 푼다(`54-56`의 `decodeDelegation`). 하위 agent 패널(`subagent-panel.tsx`)도
같은 카드를 쓴다. 거부 버튼의 글자는 "거부"다(`410-413`).

### 테스트의 본보기

- `packages/memory-agent/tests/sessions/dispatches.test.ts`: `SessionDispatches`의 unit 테스트.
- `packages/memory-agent/tests/agent/dispatch-delivery.test.ts:49-75`: 대화 둘을 만들고(`twoSessions`)
  `dispatches.notify({ projectId, fromSessionId, fromRunId: "source-run" })({ toSessionId, body })`로 넣는다.
  `testAgent`, `send`, `selectTestModel`, `sqlGet`의 import가 그 파일 머리에 있다.
- `packages/memory-agent/tests/agent/board-call-delivery.test.ts`: 깨워진 대화의 run이 시작해 알림을 전한
  것으로 적는지 기다리는 본보기(`Effect.repeat({ until, schedule })`와 `Effect.timeout`).
- `packages/memory-agent/tests/agent/notify-session-record.test.ts`: 도구 호출의 기록. `scriptedRun`에 도구를
  직접 넘기므로 `AgentChat`의 gate와 깨우기를 타지 않는다. `20-30`이 `Nodes.append({ projectId, sessionId,
  kind: "user", text })`로 user node를 넣는 본보기다.
- 모델에게 도구를 부르게 하기: 기본 responder가 사용자 글 `call <도구 이름> <인자 JSON>`을 그 도구 호출로
  바꾼다(`tests/support/provider.ts:247`). 본보기는 `tests/permission/program-review.test.ts`(`15-29`, `85-99`):
  `testAgent({ testProvider: { responder: sessionScopedResponder } })`, `openPage`, `page.send("call … …")`,
  `page.pending()`, `metadata: { kind: "approval", toolName, input }`. 호출의 id는
  `scopedCallId("call-notify_session", sessionId)`다. responder를 직접 쓰지 않는다.
- 권한 모드: `(yield* Projects).setPermissionMode(project.id, "full")`
  (`tests/permission/auto-review.test.ts:15`, `tests/golden/driver.ts:75`). 한 `testAgent` block이 프로젝트를
  나눠 쓰므로 모드마다 block을 따로 둔다.
- 승인 대기: `openPage`, `page.send`, `page.pending()`(`tests/permission/approval.test.ts:19-25, 37-49`).
- 테스트의 시계는 실제 시계다(`tests/support/test-env.ts:130-135`). `Effect.sleep("5 millis")`가 돈다.
- `tests/model/tool-schema.test.ts:9, 24-26`이 `NotifySessionInput`을 쓴다. 입력이 바뀌면
  `tests/model/__golden__/tool-schema.json`이 바뀐다.

### 지킬 규칙 (`AGENTS.md`, `CLAUDE.md`에서)

- `let`, `while`을 쓰지 않는다. `unknown` 타입, lint를 끄는 주석을 쓰지 않는다.
- Effect v4의 표준 스타일: guard는 `Effect.when`, 짧게 끊는 조건은 `if`. 뜻 없는 `(x) => f(x)` wrapper를 쓰지
  않는다. id는 `effect/crypto`의 `SecureRandom`.
- 모양만 바꾸는 편집을 하지 않는다. 진단하려고 추적되는 파일을 임시로 고치지 않는다.
- 이름·주석·문서에 지어낸 말을 쓰지 않는다. 코드의 주석은 영어, 문서와 commit 메시지는 한국어다.
- 화면의 글은 Lingui 메시지다. 서술은 합니다체, 질문은 해요체다(이 파일의 다른 카드 제목을 따른다).
- 모델이 읽는 JSON은 `_tag`가 아니라 평범한 키를 쓴다.

## Commands you will need

| 목적             | 명령                                                              | 기대      |
| ---------------- | ----------------------------------------------------------------- | --------- |
| 새 worktree 준비 | 루트에서 `vp install`, 이어서 `vp run turbovec#build`             | exit 0    |
| typecheck        | `vp run memory-agent#typecheck`, `vp run agent#typecheck`         | exit 0    |
| lint             | 루트에서 `vp lint` (`agent#typecheck` 뒤에)                       | exit 0    |
| 서버 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 <파일들>` | 모두 통과 |

전체 suite는 돌리지 않는다. 이 계획의 **고른 서버 테스트**는 아래다.

```
tests/sessions tests/agent/dispatch-delivery.test.ts tests/agent/notify-session-record.test.ts
tests/agent/notify-session-wake.test.ts tests/agent/board-call-delivery.test.ts
tests/code-tool.test.ts tests/chat tests/golden tests/permission
tests/agents/async-subagents.test.ts tests/model/tool-schema.test.ts tests/tool-effects.test.ts
```

`Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시 돌린다.

Lingui 메시지를 더하면 `.po`를 다시 뽑는다: `vp run agent#i18n:extract`. 검사는 `vp run agent#i18n:check`다
(task는 `apps/agent/vite.config.ts:180-187`에 있다). commit hook(`.vite-hooks/pre-commit`의 `vp staged`)이
`vp check --fix`, 두 `i18n:check`, 문구 검사(`node lint/wording/check/main.ts check`)를 돌린다.

## Scope

**In scope**

- `packages/memory-agent/src/sessions/dispatches.ts`, `orchestrator-notifications.ts`, `README.md`
- `packages/memory-agent/src/agent/chat.ts` (도구를 붙이는 줄, 시작할 때 깨우는 줄, 자동 run의 안내 글 한 곳),
  `dispatch-notifications.ts`(주석), `README.md`
- `packages/memory-agent/src/tools/definitions.ts` (`gatedToolNames`), `tools/effects.ts`(주석만), `tools/code.ts`(`notify_session`의 주석과 `describe`의 한 문장),
  `tests/code-tool.test.ts`(테스트 하나),
  `tools/README.md`(`21`의 gated 도구 목록과 예외, `51`의 문단에 한 문장)
- `packages/memory-agent/src/permissions/classifier.ts` (검토 모델의 안내에 한 줄, 아래 Step 3)
- `packages/memory-agent/tests/sessions/dispatches.test.ts`, `tests/sessions/orchestrator-notifications.test.ts`
  (`waitingSessions`의 인자), `tests/agent/dispatch-delivery.test.ts`와
  `tests/agent/notify-session-record.test.ts`(`notify`·`notifyToolFor`의 새 모양), 새 파일
  `tests/agent/notify-session-wake.test.ts`, `tests/model/__golden__/tool-schema.json`(다시 만든 것)
- `apps/agent/app/entry/chat/approval.tsx`, 그 변경이 만드는 `.po` 파일
- `docs/decisions.md` (끝에 항목 하나)

**Out of scope (건드리지 않는다)**

- 전달 규칙(`heard`, `untold`, `toldNotifications`)과 `OrchestratorNotifications.wakes`의 SQL.
- 사용자의 대기 메시지(`queued_messages`), 보드의 호출.
- 판단 대기 함(R2)과 알림 화면: 뒤의 계획이다.
- DB migration: payload는 JSON이고 새 키는 없어도 읽힌다. 단계를 더하지 않는다.
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 셋이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 고른 테스트가 통과해야 한다.

## Steps

### Step 1: 저장이 전달 값과 사슬을 안다 (`SessionDispatches`)

**1-1. payload에 `path`** (`orchestrator-notifications.ts`)

```ts
/**
 * What another conversation of the same project left for this one. `path` is the conversations the
 * chain of messages went through to reach the sender, the sender last
 * (`sessions/dispatches.ts`). A row stored before the chain was kept has none.
 */
export const ConversationMessage = Schema.Struct({
  projectId: Schema.String,
  fromSessionId: Schema.String,
  fromRunId: Schema.String,
  body: Schema.String,
  path: Schema.optionalKey(Schema.Array(Schema.String)),
});
```

이미 저장된 행에는 `path`가 없다. `optionalKey`라 그대로 읽힌다.

`waitingSessions`에 전달 값을 더한다. 지금 부르는 곳은 `chat.ts`의 `waitingSessions("board")` 하나다.

```ts
/** The conversations a waiting row of the sender with that delivery is in. */
const waitingSessionRows = SqlSchema.findAll({
  Request: Schema.Struct({ sender: NotificationSender, delivery: MessageDelivery }),
  Result: Schema.Struct({ session_id: Schema.String }),
  execute: ({ sender, delivery }) => sql`
      SELECT DISTINCT session_id FROM orchestrator_notifications
      WHERE sender = ${sender} AND delivery = ${delivery} AND state = 'waiting'
      ORDER BY session_id`,
});
```

```ts
    /** The conversations that have a waiting row of `sender` to be handed over by `delivery`. */
    waitingSessions: (sender: NotificationSender, delivery: MessageDelivery) =>
      Effect.map(waitingSessionRows({ sender, delivery }), (rows) =>
        rows.map((row) => row.session_id),
      ).pipe(stored),
```

보드의 호출은 `wake`로 넣는다(`boardCallWrites`의 `delivery: "wake"`). `chat.ts`의 호출을
`waitingSessions("board", "wake")`로 고친다. 이 메서드를 부르는 테스트(`tests/sessions/orchestrator-notifications.test.ts`)
도 둘째 인자를 준다.

**1-2. 사슬을 읽는 SQL** (`dispatches.ts`의 `make` 안, `targetOf` 뒤)

```ts
/**
 * The paths of the messages other conversations left a conversation since its user last spoke
 * there, delivered or not. One that wakes nothing counts too: the conversation's next run reads
 * it and acts on it. The user's turn ends the chain: what the conversation does after it is the
 * user's doing.
 */
const pathsSinceUser = SqlSchema.findAll({
  Request: Schema.String,
  Result: Schema.Struct({ path: Schema.fromJsonString(Schema.Array(Schema.String)) }),
  execute: (sessionId) => sql`
      SELECT coalesce(json_extract(n.payload, '$.path'), '[]') AS path
      FROM orchestrator_notifications n
      WHERE n.session_id = ${sessionId} AND n.sender = 'conversation'
        AND n.created_at > coalesce(
          (SELECT max(u.created_at) FROM nodes u
           WHERE u.session_id = ${sessionId} AND u.kind = 'user'),
          '')`,
});
/** The conversations the chain of wakes went through to reach `sessionId`, itself last. */
const chainOf = (sessionId: string) =>
  Effect.map(stored(pathsSinceUser(sessionId)), (rows) => [
    ...Arr.dedupe(rows.flatMap((row) => row.path)).filter((id) => id !== sessionId),
    sessionId,
  ]);
```

`Array as Arr`를 `effect`에서 import한다. 이 SQL은 SQLite 3.54에서 기대대로 도는 것을 확인했다
(`json_extract`가 배열을 JSON 글자로 돌려주고, `path` 없는 옛 행은 `'[]'`가 된다).
`Schema.fromJsonString(Schema.Array(Schema.String))`은 `queue/queue.ts:29`가 쓰는 방식이다. `path` 없는 옛
행은 보낸 쪽을 알려 주지 않으므로 사슬에 더하는 것이 없다. 새 행부터 사슬이 쌓인다.

**1-3. `notify`가 전달 값을 받는다**

`notify`의 둘째 인자에 `delivery`를 더하고, 결과가 실제로 남긴 전달 값을 알린다.

```ts
/** How a dispatch was left: as asked, or lowered because waking would close a loop. */
export const DispatchDelivery = MessageDelivery.pick(["wake", "next_run"]);
export type DispatchDelivery = typeof DispatchDelivery.Type;
```

(`MessageDelivery`는 `./message-delivery.ts`에서 import한다. `.pick`은 계획 041이 `UserMessageDelivery`에 쓴
방식이다.)

`SessionDispatch`에 `delivery: DispatchDelivery`를 더하고 `toDispatch`가 `entry.delivery`에서 채운다.
`entry.delivery`의 타입은 `MessageDelivery`다. `interrupt`인 행은 없지만 타입이 넓으므로
`entry.delivery === "wake" ? "wake" : "next_run"`으로 좁힌다.

`notify`의 본문에서 검사 뒤, 넣기 전:

```ts
const chain = yield * chainOf(fromSessionId);
// Waking a conversation the chain already went through would close a loop: the message is
// left for its next run instead.
const wakes = delivery === "wake" && !chain.includes(toSessionId);
// Every message carries the chain, waking or not: the target's next run acts on it.
const payload = { projectId, fromSessionId, fromRunId, body, path: chain };
const entry =
  yield *
  fromNotifications(
    notifications.put({
      sessionId: toSessionId,
      sender: "conversation",
      delivery: wakes ? "wake" : "next_run",
      payload,
    }),
  );
// `put` returns a row of any sender; this one carries what was just put.
return {
  dispatch: toDispatch({ ...entry, sender: "conversation", payload }),
  /** The wake was lowered to the next run because it would close a loop. */
  loop: delivery === "wake" && !wakes,
};
```

`chainOf`는 늘 읽는다(모든 메시지가 `path`를 가진다). 지금 `notify`의 결과(`SessionDispatch`)를 쓰는 곳은 테스트와 `notifyToolFor`다. 결과의 모양이
바뀌므로 테스트의 `yield* dispatches.notify(...)(...)`가 `.dispatch`를 읽게 고친다(`rg -n '\.notify\('
packages/memory-agent/tests`).

고리인지 미리 묻는 메서드를 더한다(승인을 물을지 정하는 데 쓴다).

```ts
    /** Whether a wake from `fromSessionId` to `toSessionId` would close a loop of wakes. */
    closesLoop: (fromSessionId: string, toSessionId: string) =>
      Effect.map(chainOf(fromSessionId), (chain) => chain.includes(toSessionId)),
```

**1-4. 테스트** (`tests/sessions/dispatches.test.ts`에 더한다. 그 파일의 준비 방식을 그대로 쓴다)

1. `"a wake carries the chain it went through"`: A→B를 `wake`로 넣는다. 결과의 `dispatch.delivery`가 `"wake"`,
   `loop`가 `false`다. 표의 행은 `delivery = 'wake'`이고 payload의 `path`가 `[A]`다.
2. `"a wake back into the chain is left for the next run"`: A→B `wake` 뒤에 B→A `wake`. 둘째 결과의
   `dispatch.delivery`가 `"next_run"`, `loop`가 `true`다. 행은 `delivery = 'next_run'`이고 payload의 `path`가
   `[A, B]`다.
3. `"the chain passes through a third conversation"`: A→B `wake`, B→C `wake`(행의 `path`가 `[A, B]`), C→A
   `wake`는 `loop: true`, C→B `wake`도 `loop: true`.
4. `"the user's turn in a conversation ends its chain"`: A→B `wake` 뒤에 B에 user node를 넣는다. B→A `wake`가
   `loop: false`, `delivery: "wake"`, `path`가 `[B]`다.
5. `"a message that wakes nothing is part of the chain too"`: A→B `next_run`(행의 `path`가 `[A]`) 뒤에 B→A
   `wake`가 `loop: true`다. 이어서 독립 검토가 찾은 순서를 확인한다: A→B `wake`, B→A `wake`(낮춰진다), 그 뒤
   A→B `wake`가 `loop: true`다(B의 낮춰진 메시지가 A의 사슬에 B를 넣었다).
6. `"closesLoop"`: 2번의 상태에서 `closesLoop(B, A)`가 `true`, `closesLoop(B, C)`가 `false`다.

4번에서 두 시각이 같은 밀리초에 찍히면 `>` 비교가 어긋난다. user node를 넣기 전과 뒤에 `Effect.sleep("5
millis")`를 둔다. user node는 `Nodes.append({ projectId, sessionId, kind: "user", text })`로 넣는다
(`tests/agent/notify-session-record.test.ts:20-30`).

**Verify**:

```
vp run memory-agent#typecheck        # exit 0
cd packages/memory-agent && vp test run --maxWorkers=4 tests/sessions
```

commit 1: `feat(sessions): 대화 간 메시지가 깨우기를 고르고, 깨우기의 고리를 가려낸다`

(이 commit에서 `notifyToolFor`는 `dispatch(...)`의 결과에서 `.dispatch`를 돌려주게만 고쳐 둔다. 도구의 입력은
Step 2에서 바꾼다. `chat.ts`의 `waitingSessions("board", "wake")`도 이 commit에 든다.)

### Step 2: 도구가 `delivery`를 받고, 승인을 거치고, 깨운다

**2-1. 입력과 설명** (`dispatches.ts`)

```ts
export const NotifySessionInput = Schema.Struct({
  toSession: /* 그대로 */,
  body: /* 그대로 */,
  delivery: Schema.optionalKey(DispatchDelivery).annotate({
    description:
      "next_run (default): the message waits until that conversation runs again. wake: that conversation starts a run now to read it; this may need the user's approval.",
  }),
});
const notifySessionSpec = {
  name: "notify_session",
  description:
    "Leave a short message for another conversation of the same project. By default it is delivered when that conversation's next run starts; with delivery \"wake\" that conversation starts a run to read it. Use it to hand over finished work or a decision the other conversation is waiting on, not to ask the user anything: the message is not user input and carries no approval. A wake that would send the conversations around in a loop is left for the next run instead.",
  parameters: NotifySessionInput,
} as const;
```

`optionalKey`에 `.annotate`가 붙지 않으면 `Schema.optionalKey(DispatchDelivery.annotate({ description }))`로 쓴다
(이 저장소의 다른 선택 입력이 쓰는 방식을 `rg -n 'optionalKey\(' packages/memory-agent/src/tools/definitions.ts`로
보고 따른다).

**2-2. `notifyToolFor`**

```ts
    notifyToolFor: (
      binding: NotifyRequest & {
        /** `ask` mode: a call that wakes asks the user first. */
        readonly needsApproval: boolean;
        /** Starts the woken conversation's run. */
        readonly wake: (toSessionId: string) => Effect.Effect<void>;
      },
    ): RunTool => {
```

본문:

```ts
const { projectId, fromSessionId, fromRunId, needsApproval, wake } = binding;
const dispatch = notify({ projectId, fromSessionId, fromRunId });
return runTool({
  ...notifySessionSpec,
  needsApproval,
  // Only a wake starts a run with no one asking for it, so only a wake is asked about. One
  // that would close a loop wakes nothing: it is left for the next run without asking.
  plan: (input) =>
    input.delivery !== "wake"
      ? Effect.succeed(CallPlan.Ungated({ params: input }))
      : wakesNothing(input.toSession).pipe(
          Effect.map((nothing) =>
            nothing ? CallPlan.Ungated({ params: input }) : CallPlan.AsGiven<typeof input>(),
          ),
          // The store could not be read: the call goes through the approval as given.
          Effect.orElseSucceed(() => CallPlan.AsGiven<typeof input>()),
        ),
  handler: ({ toSession, body, delivery }) =>
    dispatch({
      toSessionId: toSession,
      body: body.slice(0, maxDispatchBodyCharacters),
      delivery: delivery ?? "next_run",
    }).pipe(
      Effect.tap(({ dispatch: left }) =>
        Effect.when(wake(toSession), Effect.succeed(left.delivery === "wake")),
      ),
      Effect.map(({ dispatch: left, loop }) => ({
        ...left,
        ...(loop
          ? {
              note: "Waking that conversation would send the conversations around in a loop, so the message waits for its next run.",
            }
          : {}),
      })),
      Effect.mapError(refused),
    ),
});
```

`wakesNothing(toSession)`은 그 호출이 아무도 깨우지 않을 때 참이다: 받는 대화의 검사가 거절할 호출이거나
고리다. 거절될 호출을 사용자에게 먼저 묻지 않게 한다. `notify`의 검사(받는 대화가 있는가, 같은 프로젝트인가,
자기 자신이 아닌가, report 대화가 아닌가)를 `rejectionOf(fromSessionId, projectId, toSessionId):
Effect<Option<NotifyTargetRejectedReason>, DispatchStoreFailed>`로 뽑아 `notify`와 `wakesNothing`이 같이
쓴다. 검사의 순서와 결과는 지금 `notify`의 것 그대로다.

```ts
const wakesNothing = (toSessionId: string) =>
  Effect.zipWith(
    rejectionOf(fromSessionId, projectId, toSessionId),
    closesLoop(fromSessionId, toSessionId),
    (rejection, loop) => Option.isSome(rejection) || loop,
  );
```

`closesLoop`는 `make` 안에서 `chainOf`로 만든 함수를 반환 객체와 `notifyToolFor`가 같이 쓰게 `const`로 먼저
둔다. `CallPlan`은 `../tools/run-tool.ts`에서 import한다. 머리 주석 "The call is read-only for the project: it
only stores a message the app itself delivers."에 "A call that wakes starts a run in the other conversation, so
it goes through the approval the project's permission mode sets."를 잇는다.

지금 도구의 결과는 `SessionDispatch`다(모델이 읽는다). 새 키 `delivery`와, 고리일 때의 `note`가 더해진다.

**2-3. `gatedToolNames`** (`tools/definitions.ts`)

`notify_session`을 더한다. 이름을 글자로 적는다(`dispatches.ts`의 spec은 export가 아니다. `definitions.ts`가
`sessions/`를 import하면 순환이 생길 수 있다).

```ts
/**
 * Names of the tools that never run without an approval, in either permission mode. Three call
 * plans make exceptions: a run_command call that only looks (access "read", `approved.ts`), a
 * run_code program that names none of these tools (`code.ts`), and a notify_session call that
 * wakes no conversation (`sessions/dispatches.ts`).
 */
export const gatedToolNames = HashSet.fromIterable([
  saveCodeSkillSpec.name,
  runCommandSpec.name,
  writeOutsideFileSpec.name,
  deleteOutsideFileSpec.name,
  "run_code",
  "notify_session",
]);
```

`tools/README.md:21`: 목록에 `notify_session`을 더하고 "예외는 둘이다"를 "예외는 셋이다"로 고쳐, 끝에
"아무도 깨우지 않는 `notify_session` 호출(`delivery`가 `wake`가 아니거나 고리)"을 더한다. `51`의 `run_code` 문단은
다시 쓰지 않고 `notify_session`의 문장 하나만 더한다.

`gatedToolNames`를 쓰는 다른 곳(`kanban/subagent-card-agent.ts:268`)은 카드 agent의 gate다. 카드 agent에는
`notify_session` 도구가 없으므로 영향이 없다. 그 밖에 이 집합을 읽어 **도구의 목록이나 화면을 만드는** 곳이
있는지 `rg -n 'gatedToolNames' packages apps`로 확인한다(`src/index.ts:534`의 re-export와
`tests/tool-effects.test.ts:37`이 더 찍힌다. 뒤의 것은 이름이 모두 `builtinToolEffects`에 있는지만 보고,
`notify_session`은 `effects.ts:59`에 있다. 둘 다 목록이나 화면을 만들지 않는다). 그 밖에 있으면 그 쓰임이 새 이름으로 틀어지지 않는지 보고
보고에 적는다.

`tools/code.ts`: `ask` 모드에서는 `needsApproval`이라, `auto` 모드에서는 `asking` 집합에 들어서 `notify_session`은
프로그램에서 검토 대상 도구가 된다(계획 044의 규칙). `external_notify_session`을 적은 프로그램은 돌기 전에 문을
지난다. 도는 중에 `next_run`으로 부르면 이 도구의 `plan`이 `Ungated`라 만든 글로도 남기고, `wake`로 부르면
`toSession`·`body`의 값과 `"wake"`가 escape 없는 문자열 literal로, key(`toSession`, `body`, `delivery`)가 속성
이름이나 literal로 코드에 적혀 있을 때만 깨운다. 고리를 닫는 `wake`는 `plan`이 `Ungated`라 그대로 돌고 handler가
`next_run`으로 낮춘다.

이것을 `tests/code-tool.test.ts`에 테스트 하나로 적는다. 본보기는 그 파일의 "a call its plan leaves ungated runs
with any string"(`143-162`)이고, 도우미는 `run(runTools, options, code)`(`83-91`)와 `refused`(`80`. 실패한 호출의
메시지 앞 13자, 곧 `"not_reviewed:"`를 준다)다. 그 파일은 `testAgent`만 import하므로 `TestEnv`, `Sessions`,
`SessionDispatches`의 import를 더한다.

- 대화 둘을 `(yield* Sessions).create(project.id)`로 만든다(보내는 쪽, 받는 쪽).
- `const notify = (yield* SessionDispatches).notifyToolFor({ projectId, fromSessionId, fromRunId: "run-1",
  needsApproval: false, wake: () => Effect.void })`(인자의 이름은 Step 2-1·2-2가 정한 것을 따른다).
- `run([notify], { asking: HashSet.make("notify_session"), needsApproval: false }, code)`.
- `code` 안에서 `const to = <받는 대화 id의 JSON.stringify>; const body = ["a", "b"].join("");`
  1. `external_notify_session({ toSession: to, body })`는 `delivery: "next_run"`으로 답한다(만든 글로도 남긴다).
  2. `external_notify_session({ toSession: to, body, delivery: "wake" })`는 `not_reviewed:`로 실패한다.
  3. `external_notify_session({ toSession: to, body: "written", delivery: "wake" })`는 `delivery: "wake"`로 답한다.

`code.ts:97`의 `notify_session` 주석을 고친다: "Leaves a message in the other conversation's
`orchestrator_notifications`; it does not steer the run. A wake starts a run there, so in a program it runs only
with the strings and keys the reviewed code writes." 값 `true`는 그대로 둔다.

모델이 읽는 두 글도 맞춘다(둘 다 golden에 없다). `code.ts`의 `describe`에서 "A call that needs no review on its
own (run_command with access "read") runs with any input."의 괄호를 `(run_command with access "read",
notify_session without delivery "wake")`로 고친다. `permissions/classifier.ts:35`의 `run_code` 문단에서
"(run_command, write_outside_file, delete_outside_file, an MCP tool)"에 `notify_session`을 더한다. **`ask`·`auto` 모드에서 프로그램이 문을 지나지
않고, 또는 코드에 적히지 않은 글로 `wake`를 부를 수 있는 길이 남으면 STOP이다.**

`tools/effects.ts:57-59`의 주석에 "A wake also starts a run in the other conversation."을 잇는다.

**2-4. `chat.ts`**

```ts
          // Handover between the same project's conversations. Leaving a message asks no one; a
          // call that wakes the other conversation goes through the permission mode's approval.
          sessionDispatches.notifyToolFor({
            projectId,
            fromSessionId: sessionId,
            fromRunId: runId,
            needsApproval: project.permissionMode === "ask",
            wake: wakeNotifications,
          }),
```

`wakeNotifications`는 `Queue.offer`라 `Effect<boolean>`이다. `(id) => Effect.asVoid(wakeNotifications(id))`로
넘긴다.

**하위 agent에는 `needsApproval: false`인 도구를 준다.** `sharedTools`가 `subagents.toolsFor`로 넘어가는 곳
(`2106-2117`)에서, 승인 도구를 `approvedTools.toolsFor(project, sessionId, "gate")`로 바꿔 넣는 것과 같은
방식으로 `notify_session`도 바꿔 넣는다: `sharedTools`에서 이름이 `notify_session`인 것을 빼고
`sessionDispatches.notifyToolFor({ ...같은 인자, needsApproval: false })`를 더한다. child의 gate가 쓰는 gated
이름의 집합(`subagents/subagents.ts`의 `gated`)에 `notify_session`이 드는지 확인한다(`chat.ts`가 넘기는
`gated`가 `gatedToolNames`에서 오면 든다). 들지 않으면 넣는다. 이렇게 하면 child의 `wake` 호출은 `ask`에서는
부모 대화로 넘어가 사용자에게, `auto`에서는 검토 모델에게 간다. child가 보낸 메시지의 보낸 쪽은 지금처럼 부모
대화다(`fromSessionId`).
`notifyToolFor`를 부르는 다른 곳(테스트 포함)을 `rg -n 'notifyToolFor'`로 찾아 새 인자로 고친다. 테스트에서는
`needsApproval: false`, `wake: () => Effect.void`를 준다.

앱이 시작할 때, 보드의 호출을 깨우는 `Effect.forEach` 뒤에:

```ts
// A message another conversation left to wake this one, across the restart.
yield *
  Effect.forEach(
    yield *
      orchestratorNotifications
        .waitingSessions("conversation", "wake")
        .pipe(
          Effect.catch((error) =>
            Effect.as(logFailure("Waiting wake messages unavailable")(error), []),
          ),
        ),
    wakeNotifications,
    { discard: true },
  );
```

자동 run의 안내 글(`runContext`, `notificationFollowup`일 때 넣는 "This is an automatic task completion
follow-up, ..." 문장)을 읽는다. 그 문장이 "작업이 끝났다"고만 말하면, 다른 대화의 메시지로 깨어난 run에도
맞지 않는다. **머리말 "This is an automatic task completion follow-up, not a new user request or approval."은
글자 하나도 바꾸지 않는다**(테스트의 responder가 이 글자로 자동 run을 알아본다). 그 문장 바로 뒤에 한 문장을
더한다: "It may instead follow a message another conversation left." 나머지 글자는 그대로 둔다. **이 글자는
golden 둘에 들어 있다**(`tests/golden/__golden__/named-subagent.json`,
`tests/model/__golden__/requests/named-subagent-thread-session.json`). `vp test run --maxWorkers=4 tests/golden
-u`로 다시 만들고 차이가 이 한 문장뿐인지 본다.

입력 Schema가 바뀌었으므로 `vp test run --maxWorkers=4 tests/model/tool-schema.test.ts -u`로
`tests/model/__golden__/tool-schema.json`을 다시 만든다. 차이는 `notify_session`의 `delivery`와 설명뿐이어야
한다.

`dispatch-notifications.ts`의 머리 주석 끝 문장을 "A run is started for one that wakes
(`OrchestratorNotifications.wakes`); the others wait for the next run there is."로 고친다.

**2-5. 테스트** (새 파일 `tests/agent/notify-session-wake.test.ts`)

`board-call-delivery.test.ts`와 `dispatch-delivery.test.ts`의 머리와 준비를 본보기로 쓴다
(`testAgent({ testProvider: {} })`, `selectTestModel()`, 대화 둘).

1. `"a wake starts the other conversation's run, which delivers the message"`: 권한 모드 `full`. 대화 A, B.
   B에 사용자 turn을 한 번 보내 끝낸다(`send(B, "hello")`. 깨우려면 B의 마지막 run이 `completed`여야 한다).
   A에 표시가 든 글을 보내고, responder가 그 표시를 보면 `notify_session`을 `{ toSession: B, body, delivery:
   "wake" }`로 부르게 한다("테스트의 본보기"의 responder 방식). `wakeNotifications`는 밖에서 부를 수 없으므로
   이 길뿐이다. 기다린다: B의 그 행이 `delivered`가 된다. B의 대화에 그 `body`를 전하는 orchestrator 메시지가
   하나 있다. B의 run이 둘이다(사용자 turn, 깨워진 run).
2. `"a message for the next run starts no run"`: 같은 준비에서 `delivery` 없이 보낸다. 300ms 뒤에도 B의 run이
   하나이고 행이 `waiting`이다.
3. `"in ask mode a wake waits for the user's approval and a plain message does not"`: 권한 모드 `ask`. A의
   모델이 `notify_session`을 `wake`로 부른다. A의 run이 승인을 기다리며 멈춘다(`interrupted`, 기다리는
   interrupt 하나). B에는 행이 없다. 이어서 다른 A·B 쌍에서 `delivery` 없이 부르면 run이 끝까지 가고 B에 행이
   `waiting`으로 있다. 승인 대기는 `openPage`, `page.send`, `page.pending()`으로 본다
   (`tests/permission/approval.test.ts`). 기다리는 것의 `metadata`가 `kind: "approval"`, `toolName:
   "notify_session"`이고 `input`에 `delivery: "wake"`가 있다. `ask`는 프로젝트의 기본 모드인지 확인하고, 아니면
   `setPermissionMode(project.id, "ask")`를 부른다. 이 테스트는 1·2번과 다른 `testAgent` block에 둔다.
4. `"a subagent's wake goes to the parent's approval, not to a stopped child"`: 만들 수 있으면 쓴다. `ask`
   모드에서 하위 agent가 `notify_session`을 `wake`로 부르면 child의 run이 멈춰 끝나지 않고, 부모 대화에 넘겨진
   승인이 하나 기다린다(`relayed.pending(sessionId)`나 그것을 읽는 테스트의 방식. `rg -n 'relayed' packages/memory-agent/tests | head`).
   본보기가 없어 만들 수 없으면 건너뛰고 보고한다. 그 경우에도 `subagents.toolsFor`에 넘어가는 목록의
   `notify_session`이 `needsApproval`이 아닌 것을 unit으로 확인한다(목록을 만드는 곳을 테스트가 읽을 수 없으면
   보고에 적는다).

1번이나 3번을 위의 `call <도구> <JSON>` 방식으로 만들 수 없으면, 무엇을 해 봤고 어디서
막혔는지 보고에 적고 그 테스트만 건너뛴다. `src/`의 조건을 테스트에 맞추려고 바꾸지 않는다. 2번과 Step 1의
unit 테스트는 건너뛸 수 없다.

**Verify**:

```
vp run memory-agent#typecheck        # exit 0
vp run agent#typecheck               # exit 0
vp lint                              # exit 0
cd packages/memory-agent && vp test run --maxWorkers=4 <고른 서버 테스트>
```

commit 2: `feat(agent): notify_session이 승인을 거쳐 상대 대화를 깨운다`

### Step 3: 승인 카드, 검토 모델의 안내, 문서

**3-1. 승인 카드** (`apps/agent/app/entry/chat/approval.tsx`)

인자는 카드 안에서 `Schema.Struct({ toSession: Schema.String, body: Schema.String })`로 푼다
(`decodeDelegation`의 방식). **`NotifySessionInput`을 `tools/definitions.ts`에서 다시 내보내지 않는다**
(`sessions/dispatches.ts`는 서버 코드를 import한다. 브라우저 번들에 들어가면 안 된다).

- 지금 이 파일에는 계획 044가 더한 `run_code`의 것이 있다: `GatedCall`(`32-45`)의 `run_code` variant(`37`),
  `decodeProgram`(`51-53`), `decodeCall`(`58-93`)의 `Match.when("run_code", …)`(`76-78`), `describe` 안의
  `run_code:` key(`253` 근처). `notify_session`의 것을 그 옆에 같은 모양으로 더한다.
- `GatedCall`에 `{ readonly tool: "notify_session"; readonly toSession: string; readonly body: string }`을 더한다.
- `decodeCall`에 `Match.when("notify_session", ...)`을 더한다.
- 카드(`CallView`): `title`은 `msg`\`다른 대화를 깨워 메시지를 전할까요?\``, `modelReason`은 `undefined`,
  `icon`은 이 파일이 이미 import한 `ShieldQuestionIcon`. `body`에 받는 대화의 id(`<code>`), 메시지
  (`<pre className={codeBlock}>`), 안내 문장 `<Trans>승인하면 그 대화가 이 메시지를 읽는 실행을 바로
  시작합니다. 거부하면 메시지를 남기지 않습니다.</Trans>`를 넣는다. `CallView`에 `note` 필드는 없다.
- 받는 대화의 제목을 보이려면 대화 목록을 읽어야 한다. 이 파일의 컴포넌트가 이미 대화 목록 query를 쓰지
  않으면 id만 보인다. 새 query를 붙이지 않는다.

`vp run agent#i18n:extract`로 `.po`를 다시 뽑고 `vp run agent#i18n:check`가 통과하는지 본다.

**3-2. 검토 모델의 안내** (`packages/memory-agent/src/permissions/classifier.ts`)

검토 모델의 안내(`classifier.ts:18-40`)는 도구마다 한 문단이다(`save_code_skill` `29-31`, `run_command`
`33`, `run_code` `35`). `run_code` 문단 뒤, "Only the user's own messages express intent." 앞에 문단 하나를 같은
모양으로 더한다(앞에 `- `를 붙이지 않는다): "notify_session
with delivery \"wake\" starts a run in another conversation of the same project to read the message. Allow it
when it hands over work the user asked this conversation to coordinate; ask when nothing the user said calls
for waking another conversation." 이 글자를 고정한 golden은 없다(테스트는 머리말 "You review one tool call"만
찾는다).

**3-3. `docs/decisions.md`의 끝에 항목을 더한다.**

```md
## notify_session이 상대 대화를 깨울 수 있고, 서로 깨우는 고리는 막는다 (2026-11-28)

- 계기: 사용자가 다른 대화가 보낸 메시지도 상대 대화를 깨울 수 있다고 정했다(2026-11-21, "T1"). 깨우는 것의
  승인자는 권한 모드가 정한다. 깨우기가 끝없이 이어지는 것은 순환을 감지해 막기로 했다(2026-11-28, 사용자:
  "그냥 circular 를 감지할수 있으면되는거고 노드간의 간선의 순환참조를 감시하는건 충분히 가능해보이는데").
- 결정:
  - `notify_session`의 입력에 `delivery`가 있다. `next_run`(기본값)은 지금처럼 승인 없이 남긴다. `wake`는
    받는 대화의 run을 시작한다.
  - `wake`는 승인이 걸리는 호출이다. `ask`는 보내는 대화에서 사용자에게 묻고, `auto`는 검토 모델이 판단하고,
    `full`은 바로 깨운다.
  - 대화가 보낸 메시지는 깨우든 아니든 지나온 대화의 목록(`path`)을 payload에 가진다. 대화의 지금 사슬은
    자기와, 자기에게 온 메시지 가운데 자기의 마지막 사용자 턴 뒤에 만들어진 것의 `path`를 합친 것이다(전해진
    것도 센다). 사슬에 있는 대화를 깨우려는 호출은 고리다. 깨우지 않고 `next_run`으로 남기고 모델에게 그렇게
    알린다. 승인도 묻지 않는다.
  - 깨우지 않는 메시지도 사슬에 넣는 까닭: 낮춰진 메시지를 받은 대화가 하위 작업의 끝으로 다시 돌 때 그
    메시지를 읽고 상대를 다시 깨우면 사람 없이 끝없이 돈다.
  - 그래서 B가 A에 무엇이든 보낸 뒤에는 사용자가 A에 말할 때까지 A가 B를 깨우지 못한다. 남길 수는 있다.
  - 사용자가 그 대화에 말하면 그 대화의 사슬이 끊긴다. 그 뒤의 일은 사용자가 시킨 것이다.
- 대체하는 결정: "대상 세션의 다음 run에 전달한다"(2026-11-13)의 "세션에 대기 dispatch만 있으면 run을 자동으로
  기동하지 않는다". `wake`로 남긴 것은 기동한다. "세션 dispatch는 표에 영속으로 저장한다 (2026-11-13)"의
  "승인 게이트(`gatedToolNames`) 대상도 아니다"도 대체한다: `wake`는 게이트의 대상이다.
- 달라지는 동작 하나 더: `ask`·`auto` 모드에서 `external_notify_session`을 적은 프로그램은 `next_run`으로만
  남겨도 돌기 전에 승인이나 검토를 받는다(검토 대상 도구의 이름을 적었기 때문이다).
- 조언자가 정한 기본값(사용자가 바꿀 수 있다): 고리는 거절하지 않고 `next_run`으로 낮춘다. 승인은 보내는
  대화에서 묻는다(하위 agent가 부르면 부모 대화로 넘겨 묻는다). 지금 run을 시작할 수 없는 받는 쪽(run이 한
  번도 없던 대화, 마지막 run이 끝까지 가지 못한 대화, 외부 에이전트 대화, 보관된 대화, 모델이 없는 대화)에도
  `wake`로 남기고, 그 대화의 다음 사용자 run이 전한다.
- 프로그램(`run_code`)의 호출: `ask`와 `auto` 모드에서 `notify_session`을 적은 프로그램은 돌기 전에 코드를
  검토받는다. `next_run`은 만든 글로도 남기고, `wake`는 인자의 문자열 값과 key가 모두 코드에 적혀 있을 때만 깨운다(값 `"wake"` 포함. "프로그램이 검토 대상 도구를
  부르고, 그 코드를 돌기 전에 검토한다"의 규칙). `full` 모드에서는 그대로 부른다.
- 남은 것: 판단 대기 함(R2)이 생기면 `ask` 모드의 승인이 거기에도 뜬다. 지금은 보내는 대화의 승인 카드다.
- 구현: 계획 042.
```

실행하며 달라진 것이 있으면(건너뛴 테스트, 더하지 않은 검토 안내) 항목을 사실대로 고친다.

**3-4. README**

- `packages/memory-agent/src/sessions/README.md`: `SessionDispatches` 줄에 `delivery`, 사슬(`path`), 고리의
  처리, `closesLoop`를 적는다. `OrchestratorNotifications` 줄의 `waitingSessions(sender, delivery)`를 고친다.
  `ConversationMessage`의 필드 목록에 `path`를 더한다.
- `packages/memory-agent/src/agent/README.md`: 자동 follow-up을 적은 줄에 "다른 대화가 `wake`로 남긴 메시지도
  대화를 깨운다. 앱이 시작할 때도 깨운다"를 한 문장으로 더한다.

**Verify**: 두 typecheck, 루트 `vp lint`, 고른 서버 테스트.

commit 3: `feat(chat): 대화를 깨우는 승인 카드와 문서를 더한다`

## Test plan

- unit(`tests/sessions/dispatches.test.ts`): 사슬과 고리 여섯 가지.
- 통합(`tests/agent/notify-session-wake.test.ts`): 깨우면 run이 시작해 전한다, `next_run`은 시작하지 않는다,
  `ask` 모드에서 `wake`만 승인을 기다린다.
- 기존 테스트가 그대로 통과한다: `dispatch-delivery`, `notify-session-record`, `tests/chat`, `tests/golden`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`가 exit 0이다.
- [ ] 고른 서버 테스트가 통과한다.
- [ ] `rg -n '"notify_session"' packages/memory-agent/src/tools/definitions.ts`가 한 줄을 찍는다.
- [ ] `rg -n 'waitingSessions\(' packages/memory-agent/src`가 찍는 호출이 모두 인자 둘을 준다.
- [ ] `rg -n 'started for them: they wait' packages/memory-agent/src`가 아무것도 찍지 않는다.
- [ ] `rg -n 'This is an automatic task completion follow-up, not a new user request or approval\.' packages/memory-agent/src/agent/chat.ts`
      가 한 줄을 찍는다(머리말이 그대로다).
- [ ] golden의 차이가 Step 2-4의 한 문장(`named-subagent` 둘)과 `tool-schema.json`의 `notify_session`뿐이다.
- [ ] `rg -n 'dispatches' packages/memory-agent/src/tools/definitions.ts`가 아무것도 찍지 않는다(서버 코드를
      브라우저 모듈에 들이지 않았다).
- [ ] `git diff --stat 8ca8840b..HEAD`의 파일이 모두 "In scope" 안이다.
- [ ] `docs/decisions.md`의 끝에 새 항목이 있다.

## STOP conditions

- Drift check에서 발췌와 실제 코드의 뜻이 다르다.
- `auto` 모드에서 `notify_session`의 `wake` 호출이 gate를 거치지 않는 길이 있다(프로그램은 계획 044의 규칙으로
  거친다).
- 계획 044가 `main`에 없다.
- 하위 agent에 `needsApproval: true`인 `notify_session`이 넘어간다.
- `nodes`의 user 행이 사용자의 메시지마다 생기지 않거나, orchestrator의 메시지에도 생긴다(사슬을 끊는 기준이
  틀어진다).
- `nodes.created_at`과 `orchestrator_notifications.created_at`의 글자 모양이 달라 글자 비교가 맞지 않는다.
- golden에 기대한 것 밖의 차이가 있다.
- 동작이나 사양을 정해야 하는 일이 나온다. 스스로 정하지 말고 `NEEDS-DECISION: <질문과 선택지>`로 보고한다.

## Maintenance notes

- 사슬은 `wake` 행에만 실린다. 다른 보낸 쪽(작업의 끝, 보드)은 사슬에 들지 않는다. 대화가 깨워 놓은 대화가
  하위 작업을 띄우고 그 끝으로 다시 도는 것은 그 대화 안의 일이고, 다른 대화를 깨우려 할 때 사슬이 막는다.
- 행은 지워지지 않으므로 사슬 읽기는 "마지막 사용자 턴 뒤"로 좁힌다. 한 대화가 받은 `wake` 행이 아주
  많아지면 `(session_id, sender, delivery, created_at)` 색인을 생각한다.
- 대화를 지우면 그 대화의 알림 행도 지워진다(`ON DELETE CASCADE`). 다른 행의 `path`에 남은 그 id는 해가 없다.
- 판단 대기 함(R2)을 만들 때 이 승인을 거기에 띄운다.
- `dispatch-notifications.ts`의 `ended`는 `heard`의 실패를 기록만 한다. 계속 실패하면 행이 `waiting`으로 남아
  run이 끝날 때마다 자동 run이 다시 시작한다. 작업 알림에 이미 있던 위험이 대화의 `wake`로 넓어진다.
- import된 대화의 user node는 원본의 시각을 가진다. 과거 시각이라 사슬을 끊는 기준에는 영향이 없다.
- `docs/decisions.md`(722줄)는 `notify_session`을 "메인 채팅 run의 도구 목록에만 둔다"고 적지만 실제로는
  하위 agent도 받는다. 이 계획은 실제에 맞췄다.
- 검토에서 볼 것: `Ungated`로 가는 두 갈래(`next_run`, 고리)가 깨우지 않는가. `handler`가 고리를 다시 검사하는가
  (`plan`과 `handler` 사이에 사슬이 바뀔 수 있다).
