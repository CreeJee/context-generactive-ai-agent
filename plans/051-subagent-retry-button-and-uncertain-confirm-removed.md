# Plan 051: 서브에이전트의 다시 시도 버튼과 "끝났는지 모르는 도구 실행" 확인을 없앤다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 3ce6991e..HEAD -- packages/memory-agent/src/subagents packages/memory-agent/src/work-trace packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/api apps/agent/app/entry/chat apps/agent/app/entry/api.ts apps/agent/app/entry/queries apps/agent/app/.server/api/trace.ts`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW–MED (기능을 지운다. 지울 길이 서버, API, 화면에 걸쳐 있다)
- **Depends on**: 049 (`a22194e3`), 050 (`043a0a59`)
- **Category**: removal (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ②의 나머지)
- **Planned at**: commit `3ce6991e`, 2026-12-02

## Why this matters

`docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다"에서 사용자가 정한 것:

- 끊긴 서브에이전트 작업의 "다시 시도" 버튼과 "끝났는지 알 수 없는 도구 실행이 있습니다" 확인을 없앤다.
  사용자: "다시시도하면 그냥 수동얼럿을 매뉴얼하게 재시도하기 버튼을 관성적으로 누르는게 너무 불편하긴했어",
  "나만해도 무지성 재시작눌러서 좀 번별력이 없는것같기도해".
- 끝났는지 모르는 도구 호출은 서버가 다시 실행하지 않고 모델에게 알린다. 모델이 상태를 확인하고 필요하면 그
  호출을 다시 낸다. 다시 낸 호출은 평소의 승인을 거친다. 사람은 평소의 도구 승인만 본다.

049로 같은 thread의 다음 run이 끊긴 도구 호출을 알림 메시지로 받는다. 050으로 재시작에 끊긴 서브에이전트는
서버가 혼자 이어 간다. 남은 것은 사람에게 묻는 길과, 그 길이 쓰던 값이다.

- 화면: 작업 카드(`TaskSummaryCard`)의 "다시 시도" 버튼, 두 번째 누름의 "위험 확인 후 다시 시도", 경고 글.
- API: `PATCH`의 `intent: "resume"`(`confirmUncertain` 포함), `ResumeTaskResult`.
- 서버: `AgentChat.requestTraceResume` → `WorkTraceStore.requestResume`(`retry_requested_at`,
  `retry_confirm_uncertain`) → 부모의 다음 run이 시작할 때 `claimRetries` → `retryForRun`.
- 모델 도구: `resume_subagent`의 `confirmUncertain`. `claimResume`이 끝나지 않은 도구 호출이 있으면
  `uncertain_side_effect`로 막는다. 모델이 사용자에게 묻도록 하는 것은 인자 설명뿐이다.
- 아이에게 가는 `retryMessage`의 "Tool calls that may have run …: <id 목록>". 049의 알림이 이름·인자·결과까지
  알리므로 id 목록은 겹친다.

부모 모델이 `resume_subagent`로 다시 시도하는 길은 남는다. 실패한(예: provider 오류) 서브에이전트를 다시 돌리고
싶으면 사용자는 부모 대화에 말한다.

## 정한 것 (바꾸지 않는다)

1. 사용자가 화면에서 서브에이전트 작업을 다시 시도하는 길을 통째로 없앤다: 버튼, 상태(`requesting`,
   `queued`, `confirm-uncertain`, `failed`), 알림 글, mutation, API의 `resume` intent, `ResumeTaskResult`,
   `requestTraceResume`, `requestResume`, `claimRetries`, `retryForRun`과 그것을 부르는 `started` hook.
   보관·복원·삭제(`LifecycleIntent`)는 그대로다.
2. `resume_subagent`에서 `confirmUncertain`을 없앤다. `claimResume`은 끝나지 않은 도구 호출로 막지 않는다
   (`confirmUncertain` 인자와 `uncertain_side_effect` 검사 삭제). `ResumeBlocker`에서 `"uncertain_side_effect"`를
   없앤다(DB에 저장되지 않는 값이다. `work_recovery_jobs`의 CHECK에 같은 글자가 있지만 다른 표다. 건드리지
   않는다).
3. `retryMessage`의 id 줄을 없앤다. 끊긴 호출은 049의 알림이 알린다. "Old approvals are expired …" 줄과 원래
   작업 줄은 둔다. `ResumeContext.uncertainToolCallIds`도 없앤다.
4. `attempt_pending_tool_calls` 표와 그 쓰기(`toolStarted`/`toolSettled`), `stageOf`, 카드의 `fencedRun`은
   그대로다(카드는 계획 ④). `TraceAttemptView.pendingToolCallIds`도 그대로다.
5. `work_tasks.retry_requested_at`, `retry_confirm_uncertain` 열은 지우지 않는다(migration 없음). 코드가 더는
   읽고 쓰지 않는다. 이미 저장된 요청은 버려진다(작업은 `resumable` 등 그대로 남는다).
6. 작업 카드의 `resumable` 글 "실행이 중단됐습니다. 이 작업을 새로 다시 시도할 수 있습니다."는 버튼이 없으므로
   "실행이 중단됐습니다."만 남긴다. 상태 뱃지와 "이전 실행을 새로 다시 시도함"은 그대로다.
7. 메인 대화의 `uncertainRuns`, 카드의 `UncertainSideEffect`는 이 계획에서 건드리지 않는다(계획 ③, ④).

## Current state

`apps/agent/app/entry/chat/message.tsx`:

```tsx
/** A subagent task that ended without completing can be rerun as a new attempt. */
const retryableTaskStatuses: readonly TraceTaskView["status"][] = [
  "blocked", "interrupted", "resumable", "failed", "cancelled",
];
...
      {task.status === "resumable" && (
        <p className="mt-1 text-xs text-destructive">
          <Trans>실행이 중단됐습니다. 이 작업을 새로 다시 시도할 수 있습니다.</Trans>
        </p>
      )}
      {resumeState === "confirm-uncertain" && (
        <p className="mt-1 text-xs text-destructive">
          <Trans>
            끝났는지 알 수 없는 도구 실행이 있습니다. 다시 시도하면 같은 변경이 두 번 일어날 수
            있으니 먼저 확인해 주십시오.
          </Trans>
        </p>
      )}
      ...
        {retryableTaskStatuses.includes(task.status) &&
          task.agentId !== null &&
          task.latestAttemptId && (
            <Button ... onClick={() => void resume(resumeState === "confirm-uncertain")}>
```

`apps/agent/app/entry/chat/chat-panel.tsx`의 `resumeTask(task, confirmUncertain)`(590행 근처):
`resumeTrace({ taskId, attemptId, confirmUncertain })`, 알림 "다시 시도 요청을 저장했습니다. …" 등.

`apps/agent/app/entry/queries/mutations/session.ts`의 `useResumeTraceTaskMutation`(212행 근처),
`apps/agent/app/entry/api.ts`의 `resumeWorkTraceTask`(917행 근처, payload `{ intent: "resume",
expectedAttemptId, confirmUncertain }`).

`packages/memory-agent/src/api/app-api/trace.ts`:

```ts
export const TraceTaskChange = Schema.Union([
  Schema.Struct({
    intent: Schema.Literal("resume"),
    expectedAttemptId: Schema.String,
    /** The user accepts that the attempt's unsettled tool calls may run again. */
    confirmUncertain: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ intent: LifecycleIntent, idempotencyKey: Schema.optionalKey(Schema.String) }),
]);
...
const ResumeBlocked = ResumeTaskResult.cases.blocked.pipe(HttpApiSchema.status(409));
...
        ResumeTaskResult.cases.queued.pipe(HttpApiSchema.status(202)),
```

`apps/agent/app/.server/api/trace.ts`(23행 근처): `if (payload.intent === "resume") return yield* chat.requestTraceResume(...)`.

`packages/memory-agent/src/subagents/subagents.ts`:

```ts
const ResumeSubagentInput = Schema.Struct({
  taskId: ...,
  expectedAttemptId: ...,
  confirmUncertain: Schema.Boolean.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(false))).annotate({
    description: "True only after the user accepts possible duplicate side effects from uncertain tool calls.",
  }),
});
...
  description:
    "Retry one failed or interrupted subagent task as a new background attempt in the same conversation and immediately return its running receipt. Completed tool calls are not rerun, unfinished tool calls require explicit user confirmation, and old approvals are not carried over.",
...
const retryMessage = (context: ResumeContext) =>
  [
    "Retry this task as a new execution attempt. ...",
    `Original task:\n${context.originalRequest}`,
    context.uncertainToolCallIds.length > 0
      ? `Tool calls that may have run (check their effects before repeating): ${context.uncertainToolCallIds.join(", ")}`
      : "No tool call was left unfinished.",
    "Old approvals are expired. Request fresh approval for any gated action.",
  ].join("\n\n");
```

그리고 `retryForRun`, `parent.retry`(`Effect.forkIn(retryForRun(binding) ...)`), `toolsFor`의
`const hook: RunHook = { started: () => parent.retry };`, `resumeTask`의 `confirmUncertain: input.confirmUncertain`,
050이 더한 `continueAfterRestart`의 `confirmUncertain: true`.

`packages/memory-agent/src/work-trace/store.ts`: `claimResume`의 `confirmUncertain` 인자와
`if (uncertain.length > 0 && !input.confirmUncertain) return resumeBlocked("uncertain_side_effect");`,
`context: { originalRequest: task.request, uncertainToolCallIds: uncertain }`, `requestResume`(1800행 근처),
`claimRetries`(1840행 근처), `retry_requested_at = NULL, retry_confirm_uncertain = 0`.

`packages/memory-agent/src/work-trace/contracts.ts`: `ResumeBlocker`, `ResumeTaskResult`.

`packages/memory-agent/src/agent/chat.ts`: `requestTraceResume`(1640행 근처).

## 이 저장소의 규칙 (지킨다)

- `let`, `while`, `throw`, `unknown`, lint-disable 주석을 쓰지 않는다. 줄바꿈만 바꾸는 편집을 하지 않는다.
- 주석은 영어로, 지금의 코드가 왜 그런지만 쓴다. 변경 이력을 주석에 쓰지 않는다.
- 화면 글은 Lingui 메시지다. 지운 메시지는 `vp run agent#i18n:extract`로 카탈로그에서도 빠지게 하고
  `vp run agent#i18n:check`가 통과해야 한다. 바꾼 글은 합니다체다.
- 문서(`docs/decisions.md`, README)는 한국어 평서문. 새로 만든 말을 쓰지 않는다.
- 테스트를 지우거나 고칠 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고, commit 메시지에 바뀐 결정을 적는다.
- commit 메시지는 한국어 conventional commit이다. 끝에 다음 줄을 붙인다:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- commit마다 build가 되고 동작이 앞뒤가 맞아야 한다(서버의 API를 지우는 commit과 화면에서 그 호출을 지우는
  commit은 하나다). push하지 않는다. merge하지 않는다.

## Steps

### Step 1: 모델 도구와 claim에서 확인을 없앤다

1. `subagents.ts`: `ResumeSubagentInput`에서 `confirmUncertain`을 없앤다. `resumeSubagent.description`을 고친다:
   끝나지 않은 도구 호출은 사람에게 묻지 않고 새 attempt의 아이가 알림으로 받는다는 뜻으로(예: "Unfinished
   tool calls are not rerun; the new attempt is told which calls may have run and checks them itself."). 완료된
   호출을 다시 돌리지 않는다, 옛 승인은 이어지지 않는다는 말은 둔다. `subagentInstructions`나 README가
   `confirmUncertain`을 말하면 같이 고친다.
2. `store.ts`의 `claimResume`: `confirmUncertain` 인자와 `uncertain_side_effect` 검사를 없앤다.
   `ResumeContext.uncertainToolCallIds`를 없애고 `pendingToolsOf`를 여기서 부르지 않는다. 부르는 곳
   (`resumeTask`, `continueAfterRestart`, `claimRetries`)의 인자를 맞춘다.
3. `retryMessage`에서 id 줄과 "No tool call was left unfinished." 줄을 없앤다.
4. `contracts.ts`의 `ResumeBlocker`에서 `"uncertain_side_effect"`를 없앤다. 그 값을 읽는 서버·화면 코드를
   맞춘다(화면의 `chat-panel.tsx`와 `message.tsx`가 이 값을 비교한다. 이 단계에서 화면이 컴파일되도록 그
   비교만 지운다. 버튼 자체는 Step 2에서 지운다).
5. 테스트: `confirmUncertain`을 넘기는 테스트를 맞춘다. `tests/work-trace-resume.test.ts`의
   `"requires explicit confirmation when a requested tool call never settled"`는 이 결정으로 뜻이 사라진다.
   Step 2에서 `requestResume`과 함께 지운다면 여기서는 건드리지 않아도 된다. `claimResume`이 끝나지 않은
   호출이 있어도 시작한다는 것을 보이는 테스트를 하나 둔다(있는 테스트를 고쳐도 된다).

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/work-trace-resume.test.ts tests/agents tests/golden
```

새 worktree에서는 `vp run agent#typecheck`를 lint보다 먼저, `vp run turbovec#build`를 서버 테스트보다 먼저
돌린다. golden 파일(`tests/golden`)이 도구 설명을 담고 있어 바뀌면, 바뀐 것이 이 단계의 설명 변경뿐인지 보고
갱신한다.

**Commit**: `refactor(subagents): 끝나지 않은 도구 호출로 서브에이전트 재시도를 막지 않는다`

### Step 2: 사용자가 화면에서 다시 시도하는 길을 없앤다 (서버·API·화면을 한 commit으로)

1. 화면: `message.tsx`의 다시 시도 버튼, `retryableTaskStatuses`, `resumeState`와 그 상태들, 경고 글,
   `onResume` prop을 없앤다. `resumable` 글을 "실행이 중단됐습니다."로 바꾼다. `chat-panel.tsx`의
   `resumeTask`와 `ResumeActionResult`(다른 곳에서 안 쓰면), `useResumeTraceTaskMutation`, `api.ts`의
   `resumeWorkTraceTask`와 `ResumeTaskResult` 재수출, 관련 README 줄을 없앤다. `message.browser.tsx` 등
   테스트의 `onResumeTask` stub을 맞춘다.
2. API: `TraceTaskChange`에서 `resume` 갈래를 없애고, `ResumeBlocked`/`queued` 응답을 없앤다.
   `.server/api/trace.ts`의 `resume` 분기를 없앤다. `ResumeTaskResult`를 `contracts.ts`에서 없앤다(다른 곳에서
   쓰지 않으면). `packages/memory-agent/src/api/app-api.ts`의 재수출도.
3. 서버: `AgentChat.requestTraceResume`, `WorkTraceStore.requestResume`, `claimRetries`, `ResumeRequest`,
   `retryForRun`, `parent.retry`, `toolsFor`의 `started` hook(`hook`이 다른 일을 하지 않으면 `toolsFor`의
   반환에서 `hook`을 빼고 부르는 곳을 맞춘다. 다른 일을 하면 `started`만 뺀다), `claimResume`의
   `retry_requested_at = NULL, retry_confirm_uncertain = 0` 대입을 없앤다. `startClaimed`는 050의
   `continueAfterRestart`가 쓰므로 둔다.
4. 테스트: 지운 기능만 보던 테스트를 지운다. `tests/work-trace-resume.test.ts`의
   `"only one parent run claims a requested retry"`, `"requires explicit confirmation when a requested tool call
   never settled"`, `"a confirmed server resume request is durably queued and claimed by one parent"`이
   대상일 것이다(각 테스트가 `requestResume`/`claimRetries`만 보는지 확인한다. `claimResume` 자체를 보는
   부분은 남긴다). `tests/work-trace-migrations.test.ts`의 `"keeps … requested retries…"`는 migration이 열을
   옮기는지 보는 테스트이면 그대로 둔다. 지운 테스트마다 만든 commit과 원래 뜻을 보고에 적는다.
5. `vp run agent#i18n:extract`로 지운 메시지를 카탈로그에서 뺀다.
6. 문서: `docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다" 항목 끝에 한 항목을 더한다: 서브
   에이전트의 다시 시도 버튼과 끝나지 않은 도구 호출 확인을 없앴다(2026-12-02, 계획 051). 사용자는 부모 대화에
   말해 다시 시도하게 하고, 부모 모델의 `resume_subagent`는 묻지 않고 새 attempt를 띄운다. 아이는 049의
   알림으로 끊긴 호출을 안다. `retry_requested_at`, `retry_confirm_uncertain` 열은 남지만 쓰지 않는다.
   그리고 같은 항목의 "기존의 확인 셋 … 아직 그대로다" 줄에서 서브에이전트의 다시 시도 경고가 없어졌음을
   반영한다. README(`src/subagents/README.md`, `src/work-trace/README.md`, `src/api/README.md`,
   `apps/agent/app/entry/README.md`, `apps/agent/app/entry/queries/mutations/README.md`,
   `apps/agent/app/entry/chat/README.md` 등)에서 지운 것을 적은 줄을 고친다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/work-trace-resume.test.ts tests/work-trace-migrations.test.ts tests/agents tests/golden
cd ../../apps/agent && vp test run --maxWorkers=4 app/entry/chat
```

**Commit**: `feat(subagents): 서브에이전트의 다시 시도 버튼과 끝나지 않은 도구 호출 확인을 없앤다`

## Scope

- **In**: 위 Current state의 파일, 그 파일을 쓰는 테스트, 위 README, `docs/decisions.md`(위 항목),
  `apps/agent/locales/*.po`(추출 결과).
- **Out**: 메인 대화의 `uncertainRuns`(`src/agent/run-state.ts`, `apps/agent/app/entry/session/**`), 카드의
  `UncertainSideEffect`(`src/kanban/**`), `attempt_pending_tool_calls`의 쓰기와 카드의 `fencedRun`, DB migration,
  `plans/**`.

## Done criteria

- `rg --hidden -g '!.git' -g '!node_modules' -n "confirmUncertain|requestTraceResume|requestResume|claimRetries|retryForRun|resumeWorkTraceTask|useResumeTraceTaskMutation|uncertain_side_effect" packages/memory-agent/src apps/agent/app`
  가 `packages/memory-agent/src/db/migrations.ts`의 줄(옛 migration의 SQL)과 카드 쪽(`src/kanban/**`)의 줄
  말고는 아무것도 내지 않는다. 남는 줄은 보고에 적는다.
- 위 두 Verify가 모두 통과한다.
- commit은 둘이다.

## STOP conditions

- `ResumeTaskResult`나 `ResumeBlocker`의 `uncertain_side_effect`를 DB에서 decode하는 곳이 있다.
- 다시 시도 버튼을 지우면 다른 기능(보관, 삭제, 작업 상세)이 함께 깨진다.
- `toolsFor`의 `hook`이 `started` 말고 다른 일도 하는데, 떼어 내는 방법이 분명하지 않다.
- 카드(`src/kanban/**`)가 `claimResume`의 `confirmUncertain`이나 `requestResume`을 쓴다.

## Report back

commit hash, Verify 결과(통과한 테스트 수), 계획과 달리 한 것, 확인하지 못한 것, 지우거나 고친 테스트마다 만든
commit과 원래 뜻, Done criteria의 `rg`에 남은 줄.
