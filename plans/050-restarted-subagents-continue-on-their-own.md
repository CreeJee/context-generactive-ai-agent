# Plan 050: 서버가 다시 뜨면 끊긴 서브에이전트가 혼자 이어 간다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다.** stash는 worktree 사이에 공유되어 다른 세션의 checkout에 꺼내질 수 있다.
> 옛 코드와 견줄 때는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat fc9380f0..HEAD -- packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/subagents packages/memory-agent/src/work-trace packages/memory-agent/src/runtime/run-cancellation.ts packages/memory-agent/tests/agents`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: MED (부모 run의 도구를 만드는 코드를 함수로 꺼낸다. 모든 대화 run이 지나는 코드다)
- **Depends on**: 049 (merge됨 `a22194e3`. 같은 thread의 다음 run이 끊긴 도구 호출을 알림 메시지로 받는다)
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ②)
- **Planned at**: commit `fc9380f0`, 2026-12-02

## Why this matters

`docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다"에서 사용자가 정한 것:

- 바깥 원인(서버 종료)으로 끊긴 서브에이전트 작업은 자동으로 이어 간다. 판단 대기 함이나 알림에 올리지 않는다.
- 서버가 다시 뜨면 끊긴 서브에이전트는 혼자 이어 간다(2026-12-02, 사용자: "A"). 부모 대화를 깨우지 않는다.
  부모 대화의 모델·도구·권한 설정으로 서버가 서브에이전트를 다시 띄운다. 끝나면 평소처럼 결과가 부모에게 간다.
- 서버를 정상 종료할 때 돌던 서브에이전트도 "취소"가 아니라 강제 종료와 같이 "끊김"으로 남겨 다음 시작 때
  이어 간다.
- 서버는 끝났는지 모르는 도구 호출을 다시 실행하지 않는다. 049로 다음 run의 첫머리에 그 호출들을 알리는
  메시지가 들어간다. 서브에이전트의 재시도는 같은 thread(`subagentThreadId(row.id)`)에서 새 run으로 돌므로
  그 알림을 받는다.

지금은 이렇다.

- 강제 종료 뒤 시작할 때 `recoveredAttempts`(`src/work-trace/store.ts`)가 살아 있던 attempt를 `interrupted`로
  바꾼다. 작업은 `resumable`, 끝나지 않은 도구 호출(`attempt_pending_tool_calls`)이 있으면 `blocked`가 되고,
  부모 대화에 `interrupted` 알림이 남는다. 아무것도 다시 시작하지 않는다.
- 정상 종료(SIGTERM 등)에서는 부모 run의 controller가 `"service_shutdown"`으로 abort되고, 부모가 이미 끝난
  아이는 FiberMap이 interrupt될 때 `work`의 `onInterrupt`가 controller를 이유 없이 abort한다. 어느 쪽이든
  `runChild`가 `controller.signal.aborted`를 보고 `cancelled`로 적는다. 사용자가 멈춘 것과 구별되지 않는다.
- 재시도는 부모 대화의 다음 run이 시작될 때(`retryForRun`, `started` hook)만 붙는다. Goal이 없는 일반 대화는
  재시작 뒤 깨워지지 않는다(`chat.ts`의 시작 부분은 `sender='task'` 알림을 깨우지 않는다).

## 정한 것 (바꾸지 않는다)

1. 이어 가는 대상은 **이번 시작에서 끊긴 것으로 정리한 attempt**뿐이다: `recoveredAttempts`가 이번 시작에
   `interrupted`로 바꾼 attempt 가운데 보드 run(`isBoardRun(parent_run_id)`)이 아니고, `origin_session_id`와
   `agent_id`가 있는 것. 예전 시작에서 `resumable`로 남은 작업은 건드리지 않는다(업그레이드 직후 오래된 작업이
   갑자기 돌지 않게).
2. 정상 종료는 강제 종료와 같은 길로 간다: 종료 때 보드 run이 아닌 아이의 attempt와 `subagents` 줄을 고치지
   않고 살아 있는 상태로 남긴다. 다음 시작의 `recoveredAttempts`와 `subagents`의 시작 UPDATE가 강제 종료와
   똑같이 정리한다. 대화와 끊긴 호출은 run loop가 이미 저장한다(049의 `stoppedAt`). 보드 run(카드)은 지금처럼
   `cancelled`로 적는다(카드는 뒤의 계획 ④에서 다룬다).
3. 이어 갈 attempt는 `blocked`로 두지 않고 `resumable`로 두며, 부모 대화에 `interrupted` 알림을 남기지 않는다.
   이어 가기를 시작하지 못하면(아래 6) 그때 부모에게 알린다.
4. 이어 가기는 기존의 resume 길을 쓴다: `trace.claimResume`(`confirmUncertain: true`. 서버는 사람에게 묻지
   않는다), 새 attempt, `startAgain`, `launch(..., retryMessage(claim.context), claim.handle)`. 새 길을 만들지
   않는다. `parentToolCallId`는 `restart:<이전 attemptId>`다.
5. 아이의 binding은 **부모 run이 아이에게 주는 것과 같은 함수**로 만든다. 부모 run의 도구·프롬프트·gated 목록을
   만드는 코드를 함수로 꺼내 부모 run과 재시작 길이 함께 쓴다. 목록을 두 곳에 따로 쓰지 않는다.
   - 대화마다 binding 하나. `runId`는 새 uuid(`crypto.uuidV4()`), `selection`은 `sessionModel(sessionId)`,
     abort는 `cancellations.allocate(serviceShutdown)`의 controller(서비스가 끝날 때 abort된다). 그 대화의
     사용자 취소는 지금처럼 `subagents.stopSession`이 아이의 controller를 직접 abort한다.
   - 메모리 도구의 `answers.replyTo`는 user node가 없으므로 `Effect.succeedNone`이다.
6. 이어 갈 수 없는 대화(보관됨, 외부 에이전트 대화 `session.agent !== null`, 모델 선택 없음, binding을 만들다
   실패)는 그 대화의 이어 갈 작업마다 `trace.notifyParent`로 `interrupted` 알림을 남긴다(지금 재시작이 남기는
   알림과 같은 summary와 `detail: { attemptId, failure }`). 작업은 `resumable`로 남는다.
7. 다시 시도 버튼, `confirmUncertain`, `attempt_pending_tool_calls`, `retryMessage`의 id 목록, provider 연결
   끊김의 자동 재시도는 이 계획에서 바꾸지 않는다(뒤의 계획).
8. 재시도 횟수나 시간 한도를 두지 않는다.

## Current state

`packages/memory-agent/src/work-trace/store.ts`의 `recoveredAttempts`(648행 근처):

```ts
  // Attempts the previous process left live failed with it. Retrying is the user's or the
  // parent's call, never automatic.
  const recoveredAttempts = yield* Effect.gen(function* () {
    ...
    yield* Effect.forEach(
      attempts,
      (row) =>
        Effect.gen(function* () {
          const uncertain = (yield* pendingToolsOf(row.id)).length > 0;
          const retryable = row.origin_session_id !== null && row.agent_id !== null;
          yield* run(sql`UPDATE agent_run_attempts
            SET status = 'interrupted', resume_reason = 'server_restarted', failure = ${encodedFailure},
            ...
          const { status, summary } = isBoardRun(row.parent_run_id)
            ? { status: "failed", summary: "Board execution was interrupted by a server restart; ..." }
            : !retryable
              ? { status: "interrupted", summary: "Execution was interrupted by a server restart." }
              : uncertain
                ? { status: "blocked", summary: "Subagent execution was interrupted by a server restart. A tool call may have run; check its effects before retrying." }
                : { status: "resumable", summary: "Subagent execution was interrupted by a server restart and can be retried." };
          ...
          yield* Option.match(Option.fromNullishOr(row.origin_session_id), {
            onNone: () => Effect.void,
            onSome: (sessionId) => taskStatus.putOnce({ id: `recovery:${row.id}:interrupted`, ... kind: "interrupted", ... }),
          });
        }),
      { discard: true },
    );
    return attempts.length;
  }).pipe(sql.withTransaction);
```

반환값(`attempts.length`)을 읽는 곳은 없다.

`packages/memory-agent/src/subagents/subagents.ts`:

- 시작 때(389행 근처): `UPDATE subagents SET status = 'interrupted' ... WHERE status = 'running'`, 주석
  "A child cut off by a restart is not rerun on its own (R18)."
- `runChild`(803행 근처): `const status = controller.signal.aborted ? "cancelled" : ...` 뒤에
  `trace.transitionAttempt(...)`와 `finish(status, ...)`.
- `launch`(890행 근처): `const stop = () => controller.abort(binding.abortSignal.reason);`,
  `work`의 `Effect.onInterrupt(() => Effect.sync(() => controller.abort()))`, 그리고 `job`의 `ensuring`에서
  시작하지 못한 attempt를 `cancelled`로 적는 `onNone` 가지와 `finish("cancelled", ...)`.
- `resumeStarted`(1120행 근처)와 `retryForRun`(1159행 근처): claim이 `started`면
  `startAgain(...)` → `launch(binding, row, retryMessage(claim.context), claim.handle)`.
- `claimRetries`(store.ts 1822행 근처)는 막힌 claim을 `notifyParent({ kind: "resume_blocked", ... })`로 알린다.

`packages/memory-agent/src/agent/chat.ts`:

- 432행: `const serviceShutdown = "service_shutdown";`, 3252행 근처: `live.controller.abort(new Error("service_shutdown"));`
- 1752행 근처: `const cancellation = yield* cancellations.allocate(serviceShutdown);`
- 2050–2215행 근처: 부모 run이 도구를 만든다(`answers`, `webTools`/`mcp`/`skills`/`delegation`/`situation`,
  `gated`, `gateBindings`, `phaseApproved`, `notifyTool`, `allSharedTools`, `sharedTools`, `standingPrompts`)
  그리고 `subagents.toolsFor({ project, sessionId, runId, selection, abortSignal, tools: [...], systemPrompts:
  promptLayout(...), gated })`.
- 3290–3351행 근처: 시작 때 깨우는 것들(`execution.readySessions()`, 보드·대화 `wake` 알림,
  `retryingSessions`).

## 이 저장소의 규칙 (지킨다)

- `let`, `while`, `throw`, `unknown`, lint-disable 주석을 쓰지 않는다. 줄바꿈만 바꾸는 편집을 하지 않는다.
- Effect v4 스타일. 실패는 typed error로. tagged union은 `Schema.TaggedUnion` 또는 저장소에 이미 있는 방식.
- 주석은 영어로, 지금의 코드가 왜 그런지만 쓴다. 변경 이력을 주석에 쓰지 않는다.
- 문서(`docs/decisions.md`, README)는 한국어 평서문으로 쓴다. 새로 만든 말을 쓰지 않는다.
- 테스트를 고칠 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고(`git log -L` 또는 `git log -S`), 이번 결정에
  맞게 고친다. commit 메시지에 바뀐 결정(위 "Why this matters")을 적는다.
- commit 메시지는 한국어 conventional commit이다. 끝에 다음 줄을 붙인다:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- commit마다 build가 되고 동작이 앞뒤가 맞아야 한다. push하지 않는다. merge하지 않는다.

## Steps

### Step 1: 부모 run이 아이에게 주는 것을 함수로 꺼낸다 (동작 변화 없음)

`chat.ts`에서 부모 run이 도구·프롬프트·gated 목록을 만드는 부분(2050–2215행 근처)을 함수로 꺼낸다. 이름 예:
`runTooling`. 이 함수는 부모 run이 지금 쓰는 값(예: `sharedTools`, `gated`, `gate`, `standingPrompts`,
`skills`, `situation`, `phaseApproved`, `notifyTool`, 아이에게 주는 `tools`와 `systemPrompts`)을 돌려준다.
부모 run은 이 함수의 결과로 지금과 똑같이 `subagents.toolsFor(...)`와 나머지를 부른다.

- 입력은 부모 run이 지금 쓰는 값을 그대로 받는다(`project`, `sessionId`, `runId`, `selection`, abort
  controller, `answers`, `memoryScope`, `linked`, `reportSource`, 워크플로 `phase`, image provider 도구 여부 등).
  함수 안에서 새로 읽어야 하는 값(예: `runContext`가 닫아 쓰는 값)이 있으면 그것도 입력이나 함수 안의 읽기로
  옮긴다. 부모 run이 읽던 값과 같은 값이어야 한다.
- 함수는 `make`의 클로저 안에 둔다(지금 쓰는 서비스를 그대로 쓴다). 새 파일로 빼지 않는다.
- 두 번째 쓰임(재시작)을 위해 "아이에게 줄 binding"(`SubagentBinding`에서 `abortSignal`을 뺀 값과 같은 모양)을
  결과에 함께 넣는다. Step 3이 이것을 쓴다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp lint          # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/golden tests/workflow/execution.test.ts
```

새 worktree에서는 서버 테스트 전에 `vp run turbovec#build`가 필요하다. 테스트는 모두 통과하고 golden 파일은
바뀌지 않는다(`git status`에 `tests/golden` 아래 변경이 없다).

**Commit**: `refactor(agent): 부모 run이 아이에게 주는 도구와 프롬프트를 함수로 꺼낸다`

### Step 2: 재시작으로 끊긴 서브에이전트를 서버가 이어 띄운다 (한 commit)

이 단계의 변경은 한 commit에 둔다. 나눠 두면 "알림은 없는데 아무도 이어 가지 않는" commit이 생긴다.

1. **정상 종료를 강제 종료와 같게 남긴다** (`subagents.ts`, `chat.ts`)
   - 종료 이유를 한 곳에 둔다: `serviceShutdown` 값과 "abort 이유가 서비스 종료인가"를 보는 함수를 한 모듈에서
     export한다(예: `src/runtime/run-cancellation.ts`). `chat.ts`의 `"service_shutdown"` 문자열 둘(432행 상수와
     3252행 `new Error("service_shutdown")`)이 이것을 쓴다. 두 모양(문자열, 같은 message의 `Error`)을 모두
     서비스 종료로 본다.
   - `launch`의 `work`가 interrupt될 때(서비스 scope가 닫힐 때) controller를 서비스 종료 이유로 abort한다.
     이미 다른 이유로 abort된 controller는 첫 이유를 그대로 가진다.
   - 보드 run이 아닌 아이(`isBoardRun(binding.runId)`가 거짓; `isBoardRun`이 store 밖에서 쓸 수 없으면 export
     한다)의 controller가 서비스 종료 이유로 abort되었으면, `runChild`는 attempt를 옮기지 않고(`transitionAttempt`
     없음), `finish`도 부르지 않는다. 시작하지 못한 attempt를 `cancelled`로 적는 `job`의 가지와
     `finish("cancelled", ...)`도 같은 경우에는 건너뛴다. 메모리 안의 기다림(`settled`, `done`, `completions`)은
     지금처럼 풀린다.
   - 보드 run의 아이는 지금처럼 `cancelled`로 적는다.
2. **`recoveredAttempts`가 이어 갈 attempt를 돌려준다** (`store.ts`)
   - 보드 run이 아니고 `retryable`인 attempt는 작업을 `resumable`로 두고 알림을 남기지 않는다. `uncertain`
     가지(`blocked`)를 없앤다. 보드 run과 `!retryable`은 지금 그대로다(알림 포함).
   - 반환값을 수 대신 이어 갈 attempt의 목록 `{ sessionId, taskId, attemptId, failure }`로 바꾼다. 서비스 값
     `recoveredAttempts`로 그대로 노출한다(시작 때 한 번 계산된 값이다).
   - 위의 주석("Retrying is the user's or the parent's call, never automatic.")을 지금의 뜻으로 고친다.
   - `subagents.ts` 시작 UPDATE의 주석("not rerun on its own")도 고친다.
3. **이어 띄우기** (`subagents.ts`, `chat.ts`)
   - `Subagents`에 `continueAfterRestart(binding, { taskId, attemptId })`를 더한다. `trace.claimResume({ sessionId:
     binding.sessionId, taskId, expectedAttemptId: attemptId, parentRunId: binding.runId, parentToolCallId:
     \`restart:${attemptId}\`, confirmUncertain: true })`를 부르고, `started`면 `resumeStarted`와 같은 길로 띄운다
     (가능하면 `resumeStarted`를 그대로 쓴다). `blocked`면 `claimRetries`가 하듯 `notifyParent({ kind:
     "resume_blocked", ... })`로 알린다. 돌려주는 receipt는 쓰지 않아도 된다.
   - `chat.ts` 시작 부분(3290–3351행 근처, 다른 깨우기 옆)에서 `workTrace.recoveredAttempts`를 대화별로 묶어
     대화마다 한 번 binding을 만들고, 그 대화의 attempt마다 `continueAfterRestart`를 부른다. 서비스 scope에
     fork한다(`Effect.forkScoped`처럼 시작을 막지 않게). 대화 사이는 동시에 돌려도 된다.
   - binding은 Step 1의 함수로 만든다(정한 것 5). `cancellations.allocate(serviceShutdown)`의 cancellation은
     서비스가 끝날 때까지 둔다.
   - 정한 것 6의 대화는 attempt마다 `notifyParent`로 `interrupted` 알림을 남긴다(id가 겹치지 않게
     `recovery:<attemptId>:interrupted`를 idempotency key로 쓴다). 실패는 로그로 남기고 시작을 막지 않는다.
4. **테스트** (`packages/memory-agent/tests/agents/`)
   - `subagents.test.ts`의 `"a restart blocks a task whose tool call never settled and never retries it"`:
     이번 결정에 맞게 고친다. 끝나지 않은 도구 호출이 있어도 재시작 뒤 새 attempt가 생기고(attempt 2개),
     `interrupted` 알림이 남지 않는다. 새 attempt의 `resume_reason`은 `server_restarted`다. 이름도 뜻에 맞게
     바꾼다.
   - `subagents.test.ts`의 `"cancelling the parent stops a waiting child, and a restart reruns one only when asked"`:
     앞부분(취소된 아이는 `cancelled`)은 그대로 두고, 재시작 부분은 "재시작 뒤 서버가 혼자 이어 간다"로 고친다.
     예전 기대("nothing reruns it on its own", `interrupted` 알림)를 지운다.
   - `async-subagents.test.ts`의 `"service disposal aborts background children and records them cancelled"`:
     정상 종료 뒤 다시 열면 첫 attempt는 `interrupted`(`resume_reason` `server_restarted`)이고 새 attempt가
     이어 간다. 이름도 고친다.
   - 새 테스트: 예전 시작에서 `resumable`로 남은 작업은 다시 열어도 attempt가 늘지 않는다.
   - 새 테스트: 이어 간 아이의 첫 모델 호출이 끊긴 도구 호출 알림을 받는다. 끊긴 attempt의 thread에
     `run_tool_calls` 줄이 있도록 만든 뒤(049의 `tests/loop/run.test.ts`가 쓰는 방법이나 store의 `callStarted`)
     다시 연다. 이 테스트가 무거우면 빼고 보고한다.
   - 보드 run 테스트(`"a restart ends a task the board started, so it holds no next Goal back"`)는 그대로
     통과해야 한다.
5. **문서**
   - `docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다" 항목 끝(계획 049의 "바탕을 놓았다" 줄
     목록 뒤)에 한 항목을 더한다: 서버가 다시 뜨면 이번 시작에서 끊긴 것으로 정리한 서브에이전트를 서버가 부모
     대화의 설정으로 이어 띄운다(2026-12-02, 계획 050). 정상 종료도 같은 길로 간다. 보드 run의 아이는 그대로다.
     예전 시작에서 남은 `resumable` 작업은 이어 가지 않는다. 이어 가지 못한 대화는 부모에게 알린다.
   - `packages/memory-agent/src/subagents/README.md`, `packages/memory-agent/src/work-trace/README.md`에서
     재시작 뒤 아무것도 다시 돌지 않는다고 적은 줄이 있으면 고친다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp lint          # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/work-trace-resume.test.ts tests/work-trace-lifecycle.test.ts tests/work-trace-stream.test.ts tests/loop tests/golden
```

**Commit**: `feat(subagents): 서버가 다시 뜨면 끊긴 서브에이전트를 혼자 이어 간다`

## Scope

- **In**: `packages/memory-agent/src/agent/chat.ts`, `packages/memory-agent/src/subagents/subagents.ts`,
  `packages/memory-agent/src/work-trace/store.ts`, `packages/memory-agent/src/runtime/run-cancellation.ts`(종료
  이유를 둘 때), 위에 적은 테스트 파일, `docs/decisions.md`(위 항목), 위 두 README.
- **Out**: `apps/agent/**`(다시 시도 버튼과 경고는 계획 051), `confirmUncertain`·`attempt_pending_tool_calls`·
  `retryMessage`의 내용, 카드(`src/kanban/**`), 메인 대화의 `uncertainRuns`, provider 연결 끊김의 재시도,
  `plans/**`.

## Done criteria

- 위 두 Verify가 모두 통과한다.
- `rg -n "never automatic|not rerun on its own" packages/memory-agent/src`가 아무것도 내지 않는다.
- `git diff --stat fc9380f0..HEAD`가 Scope의 In에 있는 파일만 보인다.
- commit은 둘이다(Step 1, Step 2).

## STOP conditions

- Step 1에서 함수로 꺼내려면 부모 run이 만드는 도구나 프롬프트가 달라져야 한다(golden 파일이 바뀐다, 테스트가
  깨진다).
- Step 1의 함수가 부모 run의 user node(`userNodeId`)나 그 run에만 있는 값 없이는 아이의 도구를 만들 수 없다.
  `answers.replyTo` 말고 그런 값이 있으면 어떻게 할지 정하지 말고 보고한다.
- 정상 종료 때 보드 run이 아닌 아이를 가려내지 못한다(abort 이유가 서비스 종료인지 알 수 없는 길이 있다).
- `claimResume`이 `confirmUncertain: true`로도 이번 시작의 attempt를 막는다(예: `stale_attempt`가 늘 나온다).
- 다시 열기(`env.reopen`)를 쓰는 테스트에서 이어 간 아이가 끝나기를 기다릴 방법이 없다. 기다림을 임의의 시간
  으로 늘리지 말고 보고한다.

## Report back

commit hash, Verify 명령의 결과(통과한 테스트 수), 계획과 달리 한 것, 확인하지 못한 것, 고친 테스트마다 그
테스트를 만든 commit과 원래 뜻.

## 알고 남기는 것 (검토자용)

- 부모 대화의 마지막 run이 재시작으로 끊겼으면, 이어 간 아이가 끝나도 부모는 깨어나지 않는다(follow-up은
  마지막 run이 `completed`일 때만 돈다). 결과는 사용자의 다음 turn에 부모에게 간다. 메인 대화를 다루는 계획
  ③에서 다룬다.
- 아이는 `retryMessage`의 "끝나지 않은 호출" id 목록과 049의 끊긴 호출 알림을 둘 다 받는다. 계획 051에서 id
  목록을 없앤다.
