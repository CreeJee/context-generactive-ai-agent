# Plan 060: 서버를 정상 종료해도 돌던 run을 끊긴 채로 남겨, 다음 시작이 이어 가게 한다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git log --oneline -1 --grep "재시작에 끊긴 일반 대화를 서버가 이어 간다"` 가 커밋 하나를 보여야 한다(계획 053).
> 없으면 STOP이다.
> `git diff --stat <그 커밋>..HEAD -- packages/memory-agent/src/loop/run.ts packages/memory-agent/src/runtime/run-cancellation.ts packages/memory-agent/src/chat-state/chat-state.ts`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다.

## Status

- **Priority**: P1 (053의 빈 곳. 개발 서버를 다시 띄우는 일은 거의 다 정상 종료다)
- **Effort**: S–M
- **Risk**: MED (run을 끝내지 않고 둔다. 서버가 살아 있는데 이렇게 두면 대화가 영원히 "도는 중"으로 보인다)
- **Depends on**: 053 (merged)
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ③)
- **Planned at**: main after 053 merge, 2026-12-05

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"에서 사용자가 정했다: 서버가 다시 뜨면 끊긴 일반
대화도 혼자 이어 간다(사용자: "혼자 이어 감").

계획 053이 이것을 만들었다. 시작할 때 `ChatState`가 마지막 run이 `running`/`interrupted`인 대화를 고르고
(`cutConversations`), `AgentChat`이 그 대화를 `InternalFollowup.restarted`로 이어 간다.

그런데 **정상 종료**(SIGINT/SIGTERM으로 서비스 scope가 닫힐 때)에는 옛 프로세스의 loop가 돌던 run을 스스로
`failed`(`server_restarted`)로 적고 끝난다. 그러면 다음 시작에는 그 run이 `running`이 아니라서
`cutConversations`에 걸리지 않고, 대화는 이어 가지 않는다. 강제 종료(crash, kill -9)만 이어 간다.
개발 서버를 다시 띄우는 일은 대부분 정상 종료이므로, 결정의 핵심 경우가 빠져 있다.

서브에이전트는 계획 050에서 이미 같은 문제를 풀었다: 서비스 종료가 멈춘 child는 attempt와 row를 살아 있는 채로
두고(crash와 같은 모양), 다음 시작이 이어 간다(`subagents.ts`의 `leftForRestart`). 이 계획은 메인 대화의 run에
같은 원칙을 쓴다.

## 정한 것 (바꾸지 않는다)

- **서비스 종료로 멈춘 run만** 끝내지 않고 둔다. 사용자가 취소한 run(`cancelled`), 오류로 끝난 run, 그 밖의 이유로
  interrupt된 run은 지금처럼 끝낸다. 서비스 종료인지는 run의 AbortSignal로 안다:
  `abortedByShutdown(signal)`(`packages/memory-agent/src/runtime/run-cancellation.ts:20`).
- 끝내지 않고 둘 때도 **대화는 저장한다**: 그때까지의 메시지와 쓰던 답(`partial`)을 `store.saveStep`으로 저장한다.
  다음 run이 거기서 이어 가야 하기 때문이다. `store.endRun`, `ended` hook, `RUN_ERROR` emit은 하지 않는다.
  run 행은 `running`으로 남고, 다음 시작의 `ChatState` 정리가 crash 때와 똑같이 `failed`(`server_restarted`)로 바꾼다.
- Goal run도 같은 규칙을 따른다. 다음 시작의 Goal 정리(`chat.ts`의 `goalExecutions.unsettled` 반복,
  "A Goal run the previous process was still running never reached `settle`")가 crash 때처럼 다룬다.
  Goal run의 처리를 따로 고치지 않는다.
- 재시도 횟수나 시간 한도 같은 숫자 규칙을 더하지 않는다.

## Current state

`packages/memory-agent/src/loop/run.ts` (계획 053 merge 뒤):

```ts
  /** The user cancelled the run. A run interrupted without it was stopped by the server. */
  const cancelled = yield* Ref.make(false);

  const stopped = (cause: Cause.Cause<RunFailed>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.flatMap(Ref.get(cancelled), (byUser) =>
          byUser
            ? aborted
            : failedWith(
                RunFailed.make({ message: serverRestartedMessage, code: serverRestartedCode }),
              ),
        )
      : failedWith(...);
```

`stoppedAt(stopReason, end)`는 `saveStep` → `endRun` → `ended(end, saved)` 순서로 한다(같은 파일, `stoppedAt`).

`packages/memory-agent/src/runtime/run-cancellation.ts`:

```ts
export const serviceShutdown = "service_shutdown";
export const abortedByShutdown = (signal: AbortSignal) =>
  signal.aborted &&
  (signal.reason === serviceShutdown ||
    (Predicate.isError(signal.reason) && signal.reason.message === serviceShutdown));
```

`packages/memory-agent/src/agent/chat.ts`는 run마다 `cancellations.allocate(serviceShutdown)`으로 controller를 만들고
(두 곳), 자동 follow-up의 `onInterrupt`에서 `live.controller.abort(new Error(serviceShutdown))`을 부른다.
이 controller의 signal이 `runChat`(loop)에 어떻게 들어가는지는 실행자가 확인한다(Step 1).

이 동작을 고정한 테스트:

- `packages/memory-agent/tests/loop/run.test.ts` "records a run interrupted without a cancel as stopped by the server"
  — signal 없이 fiber를 interrupt하면 `failed`/`server_restarted`. **이 테스트는 그대로 통과해야 한다**(서비스 종료가
  아닌 interrupt는 지금처럼 끝낸다).
- 계획 053이 바꾼 `tests/permission/approval.test.ts`, `tests/chat/run-and-queue.test.ts`는 "정상 종료로 끊긴 답은
  이어 가지 않는다"를 확인하는 부분이 있다. 이 계획 뒤에는 이어 가야 하므로 그 기대를 뒤집는다.
- 계획 053의 `tests/agents/restart-continuation.test.ts`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 규칙과 `## 코드 규칙 (ratchet)`: 새 줄에 `let`/`while`/`throw`/`switch`/`"key" in`/lint 끄기/nanoid를
  쓰지 않는다. `unknown`을 피한다. Effect v4 스타일, 타입 있는 오류. 포맷팅만 바꾸는 수정은 하지 않는다.
- 분기는 삼항이나 `Match`로 쓴다. 기존 `stopped`의 모양을 따른다.

## Steps

### Step 1 — signal이 loop에 닿는지 확인

`runChat`의 입력에서 AbortSignal(또는 같은 정보)을 찾는다. `chat.ts`가 `cancellation.controller`를 어떻게 넘기는지
따라간다(`rg -n "abortSignal|controller.signal" packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/loop/run.ts`).

- 이미 loop에 들어가면 그것을 쓴다.
- 안 들어가면 `runChat`의 입력에 선택 항목으로 signal을 더하고, `chat.ts`의 메인 대화 run(사용자 run과 자동 follow-up
  run 모두)에서 넘긴다. 서브에이전트 child loop(`subagents.ts`)는 이미 자기 방식이 있으니 바꾸지 않는다.

Verify: `vp run memory-agent#typecheck` 오류 0.

### Step 2 — 서비스 종료면 run을 끝내지 않고 둔다

`stopped`의 interrupt 갈래를 셋으로 나눈다: 사용자 취소 → `aborted`(지금 그대로), 서비스 종료 → 새 `leftOpen`,
그 밖 → `failedWith(server_restarted)`(지금 그대로).

`leftOpen`은 `stoppedAt`의 앞부분만 한다: `backgroundWritesDone`을 기다리고, 대화와 `partial`(stopReason `"aborted"`)을
`store.saveStep`으로 저장한다. `endRun`, `ended`, emit은 하지 않는다. 오류는 지금처럼 `Effect.ignore({ log: "Warn" })`.
`stoppedAt`과 겹치는 부분은 작은 함수로 뽑아 둘이 같이 쓴다.

새 테스트(`tests/loop/run.test.ts`, 기존 "records a run interrupted without a cancel..." 옆): signal을
`serviceShutdown`으로 abort하고 fiber를 interrupt하면 `chat_runs`의 행이 `running`으로 남고, 쓰던 답이 대화에
저장된다.

Verify:

- `vp test packages/memory-agent/tests/loop/run.test.ts --maxWorkers=4` 통과(기존 테스트 포함).
- `vp run memory-agent#typecheck` 오류 0.

### Step 3 — 정상 종료 뒤 대화를 이어 가는지 확인

`TestEnv.reopen`(테스트용 재시작)이 서비스 scope를 닫는 정상 종료라면, 계획 053이 "정상 종료로 끊긴 답은 이어 가지
않는다"고 적은 기대를 "이어 간다"로 바꾼다: `tests/permission/approval.test.ts`, `tests/chat/run-and-queue.test.ts`,
`tests/agents/restart-continuation.test.ts`에서 찾는다(`rg -n "graceful|정상 종료|not continue|이어 가지" packages/memory-agent/tests`).
`restart-continuation.test.ts`에 "답을 쓰던 중 정상 종료 → 다음 시작에 새 run이 이어 간다"를 더한다.

`docs/decisions.md`에서 계획 053이 "아직 안 되는 것"으로 적은 정상 종료 줄을 찾아, 이 계획으로 된 것으로 고친다
(날짜 2026-12-05, "계획 060").

`packages/memory-agent/src/loop/README.md`(있으면)와 `src/chat-state/README.md`에 "서비스 종료로 멈춘 run은 끝내지
않고 두고, 다음 시작이 crash와 같이 정리한다"를 한 줄 더한다.

Verify:

- `vp test packages/memory-agent/tests/agents packages/memory-agent/tests/chat packages/memory-agent/tests/permission packages/memory-agent/tests/loop packages/memory-agent/tests/workflow packages/memory-agent/tests/golden --maxWorkers=4` 통과.
- `vp run memory-agent#typecheck`, `vp run agent#typecheck` 오류 0.
- 저장소 루트에서 `vp lint` exit 0.

## Scope

- 고칠 것: `packages/memory-agent/src/loop/run.ts`, 필요하면 `packages/memory-agent/src/agent/chat.ts`(signal 넘기기만),
  위 테스트 파일들, `docs/decisions.md`, README 한 줄씩.
- 고치지 않을 것: `subagents.ts`, `chat-state.ts`의 정리 SQL, Goal 정리 코드, `work-trace`, 화면 코드.

## Done criteria

- Step 3의 Verify가 모두 통과한다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never` exit 0.
- `git status --short`가 비어 있다.

## STOP conditions

- signal을 loop에 넘기려면 `runChat`을 쓰는 다른 곳(서브에이전트, 카드, 외부 에이전트)의 동작까지 바꿔야 한다.
- run을 `running`으로 두자 서버가 살아 있는 동안 영원히 "도는 중"으로 남는 경우를 찾았다(서비스 종료가 아닌데
  `abortedByShutdown`이 참이 되는 길).
- Goal run이 이 변경으로 다음 시작에서 crash와 다르게 다뤄진다.
- 테스트의 재시작(`reopen`)이 서비스 scope를 닫지 않아 정상 종료를 흉내 낼 수 없다.

## Report back

커밋(hash와 제목), 각 Verify와 Done criteria의 실제 출력, signal이 loop에 닿는 길, 계획과 다르게 한 것.

## Maintenance note

run을 끝내는 길이 셋이 된다(취소, 서비스 종료, 그 밖). 나중에 run 끝에 일을 더하는 사람은 서비스 종료 갈래에서는
그 일이 다음 시작의 정리로 옮겨진다는 것을 알아야 한다. 계획 058(진행이 있는 동안 다시 돌리기)이 이 갈래 위에 선다.
