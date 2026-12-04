# Plan 053: 재시작에 끊긴 일반 대화를 서버가 이어 가고, 서브에이전트가 끝나면 부모 대화가 깨어난다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 1d1f77d0..HEAD -- packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/chat-state packages/memory-agent/src/loop apps/agent/app/entry/session`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (서버가 사용자 없이 run을 시작한다. 잘못 고르면 끝난 대화를 다시 돌린다)
- **Depends on**: 049, 050 (merged), 052 (ratchet 검사)
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ③ 앞부분)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29, 방향만 정함)"에서 사용자가 정한 것:

- 바깥 원인(연결 끊김, 서버 종료)으로 끊긴 작업은 자동으로 이어 간다. 메인 대화도 같은 방식이다.
- 2026-12-04: 서버가 다시 뜨면 끊긴 일반 대화(Goal이 없는 메인 대화)도 혼자 이어 간다. 이번 시작에서 끊긴
  run만 이어 가고, 새 run은 끊긴 호출 알림을 받는다. 서브에이전트가 끝나면 부모 대화는 마지막 run이 끊겼어도
  깨어난다. 사용자: "혼자 이어 감".

지금은 둘 다 안 된다.

1. 일반 대화: 시작할 때 `chat_runs`의 `running`/`interrupted`를 모두 `failed`(`server_restarted`)로 바꾸고
   끝난다. 화면은 "재시작됨" 알림과 다시 보내기만 보인다. 사용자가 말을 걸 때까지 멈춰 있다.
2. 부모 깨우기(계획 050이 남긴 빚): 050으로 끊긴 서브에이전트는 재시작 뒤 혼자 이어 가지만, 끝나도 부모
   대화가 깨지 않는다. 부모의 마지막 run이 `failed`로 바뀌었기 때문에 `automatic`의 검사가 돌려보낸다.

## 정한 것 (바꾸지 않는다)

- 이어 가는 것은 **이번 시작에서** `running` 또는 `interrupted`였다가 `failed`(`server_restarted`)로 바뀐 run의
  대화뿐이다. 그 전부터 끊겨 있던 대화는 건드리지 않는다(050의 `recoveredAttempts`와 같은 기준).
- 서버는 어떤 도구 호출도 다시 실행하지 않는다. 새 run의 첫 모델 단계가 049의 끊긴 호출 알림(`cutCallsMessage`)을
  받는다. 모델이 확인하고 필요하면 다시 부른다. 다시 부른 호출은 평소 승인을 거친다.
- Goal에 묶인 대화(`workflow_run_bindings`가 있는 run)는 이 계획에서 바꾸지 않는다. 그쪽은 이미
  `execution.afterRestart`가 `retrying`으로 이어 가거나 `blocked`로 멈춘다. `blocked`를 없애는 일은 계획 054다.
- 사용자가 취소한 run(`aborted`), 승인 대기, provider 실패로 끝난 run은 지금처럼 깨우지 않는다. 깨우는 조건에서
  예외로 다루는 것은 `error_code = server_restarted`인 `failed`뿐이다.
- 재시도 횟수나 시간 한도를 두지 않는다. 진행이 없으면 멈추는 규칙은 계획 058이 더한다.

## Current state

- 시작할 때의 run 정리: `packages/memory-agent/src/chat-state/chat-state.ts:84-110`. 한 트랜잭션에서
  `chat_interrupts`의 pending을 `cancelled`로, `chat_runs`의 `running`/`interrupted`를 `failed`로 바꾼다.

  ```ts
  sql`
  UPDATE chat_runs
  SET status = 'failed', finished_at = ${restartedAt},
      error = ${serverRestartedMessage},
      error_code = ${serverRestartedCode}
  WHERE status IN ('running', 'interrupted')`,
  ```

  어떤 run을 바꿨는지는 어디에도 남기지 않는다.

- 내부 후속 run의 종류: `packages/memory-agent/src/agent/chat.ts:401-408`.

  ```ts
  type InternalFollowup = Data.TaggedEnum<{
    notification: {};
    /** The next turn is the message at the head of the queue, sent with no page needed. */
    queued: {};
    /** The kanban loop needs the model's judgement on the board. */
    kanban: { readonly calls: ReadonlyArray<WaitingBoardCall> };
  }>;
  ```

- 후속 run을 고르는 곳: `chat.ts`의 `followup` 안 `nextAutomatic`(약 3199행)과 `run`의 `automatic`(약 3239행).

  ```ts
  const automatic = Effect.gen(function* () {
    if ((yield* workTrace.parentNotificationsHeld(sessionId)) || session.agent !== null)
      return;
    // Never resume approval waits, cancelled runs, or failed parent turns automatically, except
    // a run a restart cut off before it ran any tool.
    const restarted = last.status !== "completed";
    if (
      restarted &&
      !WorkflowExecutionState.isAnyOf(["retrying"])(yield* execution.get(sessionId))
    )
      return;
  ```

  `retrying`이면 `startBoard`로만 이어 가고 약 3267행에서 돌아간다("continues only through its Plan's board").
  그래서 `restarted`인 대화에는 `nextAutomatic`이 닿지 않는다. 서브에이전트가 끝나 `completions`가
  `wakeNotifications(sessionId)`를 불러도(약 761-764행) 여기서 막힌다.

- 시작 순서(`chat.ts` 약 3336-3510): Goal execution 정리 → `readySessions` 깨우기 → board/conversation 알림
  깨우기 → `retryingSessions`의 provider 재시도 대기 → 마지막에 `continueRestarted`(050, 서브에이전트)를
  `forkScoped`로.
- 화면: `apps/agent/app/entry/session/run-notice.ts:55-58`.

  ```ts
  if (lastRun.error?.code === serverRestartedCode)
    return WorkflowExecutionState.$is("retrying")(state.execution)
      ? RunNotice.resuming({ at: state.execution.retryAt })
      : RunNotice.restarted();
  ```

  `restarted`는 다시 보내기를 권한다(`run-state.tsx:54-80`).

- 049의 알림: `loop/run.ts` 약 855-885행의 `modelStep`이 같은 thread의 `run_tool_calls`에서 끊긴 호출을 읽어
  `cutCallsMessage`(`agent/orchestrator-message.ts:194-223`)로 첫 모델 단계 앞에 넣는다.
- 관련 테스트: `tests/agents/async-subagents.test.ts:576`("a held parent notification stays out of automatic
  follow-up after restart"), `tests/work-trace-lifecycle.test.ts:219`("only the end of a task a chat run started
  wakes its session"), `tests/agents/subagents.test.ts:368, 533`, `tests/loop/run.test.ts:387, 588`,
  `tests/upgrade-0.0.17.test.ts:92`, `apps/agent/app/entry/session/run-notice.test.ts:52, 64`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052): `let`, `while`, `throw`, `switch`, `"key" in obj`, lint 끄기
  주석, nanoid를 새 줄에 쓰지 않는다. 커밋 hook이 `ratchet check --staged`로 막는다. `unknown`은 경고다.
- Effect v4 방식: 분기는 `Match`나 `Effect.when`, null은 `Option`, 오류는 태그 있는 오류. 함수 참조를 익명
  함수로 감싸지 않는다. 줄바꿈만 바꾸는 편집을 하지 않는다.
- 주석은 영어로, 지금의 코드가 왜 그런지만 쓴다.
- 화면 글은 Lingui 메시지(평서문은 합니다체). 바꾸면 `vp run agent#i18n:extract` 후 `vp run agent#i18n:check`.
- 문서는 한국어 평서문.
- commit 메시지는 한국어 conventional commit이고 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  commit마다 build가 되고 동작이 앞뒤가 맞아야 한다. push하지 않는다. merge하지 않는다.

## Steps

### Step 1: 부모 대화가 재시작 뒤에도 알림으로 깨어난다

1. `automatic`의 검사를 고친다. 마지막 run이 `failed`이고 `error_code`가 `server_restarted`이면 "끊김"으로 보고
   `retrying`이 아니어도 `nextAutomatic`까지 간다. 그 밖의 끝나지 않은 run(취소, 승인 대기, 그 밖의 실패)은
   지금처럼 돌아간다. `lastRun`이 `error_code`를 주지 않으면 읽게 고친다.
2. `retrying`인 Goal 대화의 board 길(`startBoard` 후 돌아가는 곳)은 그대로 둔다.
3. 테스트: 부모의 마지막 run이 재시작으로 끊기고, 050으로 이어 간 서브에이전트가 끝나면 부모 대화에 새 run이
   시작되는 테스트를 더한다. `async-subagents.test.ts:576`의 hold 테스트가 여전히 통과해야 한다(hold가
   먼저다).

**Verify**:

```sh
vp run memory-agent#typecheck
vp lint          # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/async-subagents.test.ts tests/agents/subagents.test.ts tests/work-trace-lifecycle.test.ts
```

새 worktree에서는 `vp run agent#typecheck`를 lint보다 먼저, `vp run turbovec#build`를 서버 테스트보다 먼저 돌린다.

**Commit**: `fix(agent): 재시작으로 끊긴 대화도 서브에이전트가 끝나면 깨어난다`

### Step 2: 이번 시작에서 끊긴 일반 대화를 서버가 이어 간다

1. `chat-state.ts`의 정리가 바꾼 run을 돌려주게 한다(`UPDATE … RETURNING session_id, run_id`나 같은
   트랜잭션의 SELECT). `ChatState` 서비스에 그 목록을 값으로 둔다(050의 `workTrace.recoveredAttempts`와 같은
   모양). 대화마다 마지막 run 하나만 남긴다.
2. `InternalFollowup`에 `restarted` 갈래를 더한다. 이 후속 run은 사용자 글을 새로 넣지 않고, 오케스트레이터
   메시지로 "서버가 다시 시작되어 앞의 답이 끊겼다. 대화가 서 있는 자리에서 사용자의 마지막 요청을 이어
   가라"는 뜻을 모델에게 준다(영어로, `orchestrator-message.ts`의 다른 메시지와 같은 방식). 끊긴 호출 알림은
   049가 따로 넣으므로 여기에 다시 적지 않는다.
3. `nextAutomatic`(또는 `automatic`)이 이 대화를 고른다. 조건: 그 run이 1의 목록에 있고, 대화의 마지막 run이
   아직 그 run이며, Goal에 묶이지 않았고(`execution`이 `idle`), 보관되지 않았고, hold가 없다. board와 알림이
   같이 기다리면 지금 순서(board → 알림)를 지키고, `restarted`는 그다음이다. 한 번 시작하면 다시 고르지
   않는다(마지막 run이 바뀌므로).
4. 시작할 때 1의 목록의 대화를 `wakeNotifications`로 깨운다. 위치는 `retryingSessions` 처리 다음,
   `continueRestarted` fork 앞이다. 깨우기가 시작을 붙잡지 않게 한다.
5. 화면: 이어 가는 일반 대화는 "재시작됨" 대신 이어 간다는 알림을 보인다. 서버가 이어 가는지를 run state로
   알려야 하면 가장 작은 값 하나를 더한다(예: 마지막 run이 이번 시작에서 끊겨 이어 갈 차례인지). 새 run이
   시작되면 그 알림은 사라진다. 글은 Lingui 합니다체로, 기존 `resuming` 글을 쓸 수 있으면 그것을 쓴다.
6. 테스트(서버): 이번 시작에서 끊긴 일반 대화가 새 run으로 이어 가고 그 run의 첫 모델 입력에 끊긴 호출
   알림이 있는 것, 그 전부터 끊겨 있던 대화와 취소된 대화는 이어 가지 않는 것, Goal에 묶인 대화는 이 길로
   가지 않는 것. 화면: `run-notice.test.ts`에 경우 하나.
7. `docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다" 항목 끝에 한 항목을 더한다: 재시작에
   끊긴 일반 대화를 서버가 이어 가고 부모 대화가 알림으로 깨어난다(2026-12-04, 계획 053). README
   (`packages/memory-agent/src/chat-state/README.md`, `src/agent/README.md`가 시작 순서나 R10을 적으면)도 맞춘다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/loop/run.test.ts tests/upgrade-0.0.17.test.ts tests/workflow/provider-retry.test.ts tests/golden
cd ../../apps/agent && vp test run --maxWorkers=4 app/entry/session
```

**Commit**: `feat(agent): 재시작에 끊긴 일반 대화를 서버가 이어 간다`

## Scope

- **In**: `src/chat-state/chat-state.ts`, `src/agent/chat.ts`, `src/agent/orchestrator-message.ts`,
  `src/agent/run-state.ts`(값 하나를 더할 때만), `apps/agent/app/entry/session/**`, 그 테스트,
  `apps/agent/app/locales/*.po`(추출), `docs/decisions.md`, 위 README.
- **Out**: Goal의 `uncertainRuns`와 `afterRestart`(계획 054), 카드(`src/kanban/**`, 계획 055), 원장 표,
  provider 재시도와 진행 규칙(계획 058), `plans/**`.

## Done criteria

- 두 Verify가 모두 통과한다.
- `ratchet check --base 1d1f77d0 --head HEAD --color never; echo $?`가 `0`을 낸다(경고는 보고에 적는다).
- commit은 둘이다.

## STOP conditions

- 끊긴 run이 어느 대화의 것인지, 또는 그 대화의 마지막 run인지 알 수 없다.
- 새 run의 첫 모델 입력에 049의 끊긴 호출 알림이 들어가지 않는다(thread가 다르다 등).
- 일반 대화와 Goal에 묶인 대화를 가르는 값이 run state에 없고, 만들려면 Goal 쪽 코드를 고쳐야 한다.
- `automatic`의 검사를 바꾸면 기존 테스트가 "취소된 run이나 승인 대기를 다시 돌린다"는 이유로 실패한다.

## Report back

commit hash, Verify 결과(통과한 테스트 수), 계획과 달리 한 것, 더한 run state 값과 화면 글, 확인하지 못한 것
(실제 화면, 실제 모델), `ratchet check`의 경고.
