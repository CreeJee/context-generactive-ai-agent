# Plan 059: 서브에이전트와 카드도 바깥 원인으로 끊기면 진행이 있는 동안 이어 간다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**: 계획 058이 merge된 뒤에 시작한다. 058이 더한 "바깥 원인" 분류 함수와 run의
> 단계 수 열이 없으면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M–L
- **Risk**: MED (서브에이전트와 카드가 사람 없이 다시 돈다)
- **Depends on**: 058, 055
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ⑥ 뒷부분)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"에서 사용자가 정한 것: 바깥 원인으로 끊긴 작업은
자동으로 이어 가고, 진행(저장된 단계 수)이 없으면 멈추고 부모 대화에 실패로 알린다. 2026-12-04: 카드는 바깥
원인으로 끊긴 것만 이 규칙으로 이어 가고, 그런 끊김은 실패 사다리의 횟수에 세지 않는다. 모델이나 작업 자체의
실패는 지금 사다리를 둔다. 큐 배달의 3번 한도는 없앤다. 사용자: "바깥 원인만 새 규칙".

계획 058이 메인 대화와 Goal에 이 규칙을 넣었다. 남은 것은 다음과 같다.

- 서브에이전트: provider 실패로 자식 run이 끝나면 attempt가 `ModelStreamFailed`/`ModelRunError`로 실패하고 부모에게
  알린다. `childFailureOf`(`subagents.ts:326-342`)는 `RUN_ERROR` code 가운데 `repeated_tool_call`과
  `context_limit_exceeded`만 알고 나머지(provider 실패 포함)를 `ModelRunError`로 합친다. 다시 돌리지 않는다.
  050의 재시작 이어 가기(`continueAfterRestart`)에는 멈추는 규칙이 없다.
- 카드: 실패 원인을 가리지 않고 `failCard`(`kanban/orchestrator.ts:423-470`)가 `failureStreak`를 올리고
  `failureStep`(144-150)이 다시 함 → 기다렸다 다시 함 → 계획 다시 짜기 → 사람에게 묻기로 간다. agent 실패를
  `CardFailure.Agent{code}`로 바꾸는 곳(`subagent-card-agent.ts:298-316`, code 목록 `kanban/failures.ts:40-47`)에서
  provider 실패의 종류가 사라진다. 큐는 `cardDeliveryLimit = 3`번 배달 뒤 dead-letter한다(`card-queue.ts:70-75,
  132`, `orchestrator.ts:886-897`).

## 정한 것 (바꾸지 않는다)

- 바깥 원인과 진행은 058의 정의(분류 함수, run이 저장한 단계 수)를 그대로 쓴다. 새 정의를 만들지 않는다.
- 서브에이전트: 자식 run이 바깥 원인으로 끝나면, 그 attempt가 자동 재시도 attempt가 아니거나 단계를 하나 이상
  저장했으면 잠깐 기다린 뒤 같은 task의 새 attempt를 연다(`claimResume` + `startClaimed`, 050과 같은 길, 새 attempt는
  끊긴 호출 알림을 받는다). 부모에게는 알리지 않는다. 자동 재시도 attempt가 단계를 하나도 저장하지 못하고 바깥
  원인으로 끝나면 지금처럼 실패로 부모에게 알린다. 050의 재시작 이어 가기도 같은 규칙이다.
- 카드: agent가 바깥 원인으로 끝나면 `failureStreak`를 올리지 않고, 위와 같은 규칙으로 같은 카드를 다시 배달한다.
  진행 없이 또 끊기면 그때는 지금의 agent 실패로 사다리에 들어간다. 모델이나 작업 자체의 실패는 지금 사다리
  그대로다.
- 큐 배달 한도(`cardDeliveryLimit`)와 그 dead-letter를 없앤다. 배달이 끝없이 되풀이되지 않는 것은 위의 진행 규칙과
  사다리가 맡는다. 이미 dead-letter된 카드를 어떻게 할지는 Step 3에서 본다.
- 실패 이유를 부모에게 정확히 알리도록, provider 실패를 `ModelRunError`에 합치지 않고 바깥 원인임을 알 수 있는
  이유로 남긴다(예: `AttemptFailureReason`에 `ProviderUnavailable { code }` 하나).

## Current state

- 서브에이전트: `runChild`(`subagents.ts` 약 812-905; 스트림 실패 `ModelStreamFailed` 845-851, `RUN_ERROR` →
  `childFailureOf` 355, `transitionAttempt(... "failed" ...)` 877-889), 런타임 결함 → `AgentCrashed`(953-966),
  `continueAfterRestart`(1214-1262), `startClaimed`(1186-1208), `retryMessage`(292-297). 실패 이유 유니온
  `work-trace/contracts.ts:133-150`, 단계 121-128. `resume_reason` 값 `server_restarted | connection_lost |
  provider_failed | …`(migrations.ts:1574-1577)에서 `connection_lost`는 쓰이지 않는다. `store.ts:1192-1193`이 이전
  attempt 상태로 `server_restarted`나 `provider_failed`를 고른다.
- 자식 run의 chat run: `agent_run_attempts.chat_run_id`. 058이 `chat_runs`에 단계 수를 더했으므로 attempt의 진행은
  그 run의 단계 수다.
- 카드: `failCard`(orchestrator.ts:423-470), `failureStep`(144-150, `backoff` 옵션 172), `card-attempts.ts:103,
  225-234, 558`(`attempt_no`, `failure_streak`, `replans`), agent 결과 → `CardFailure.Agent`(subagent-card-agent.ts:298-316),
  큐 배달 한도(card-queue.ts:70-75, 132), dead-letter(orchestrator.ts:886-897, `CardHoldReason.DeadLettered`).
- 테스트: `tests/agents/subagents.test.ts:327, 368, 461, 493, 533`, `tests/agents/async-subagents.test.ts:576`,
  `tests/work-trace-stream.test.ts:239`, `src/kanban/orchestrator.test.ts`, `src/kanban/persisted-queue-store.test.ts:65,
  129`(dead-letter), `src/kanban/kanban-flow.test.ts`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 태그 유니온, 숫자 상수를 새로 만들지 않는다. 줄바꿈만 바꾸는 편집 금지. 주석은 영어로.
- 저장된 실패 이유를 바꾸면 옛 행이 디코드되는지 본다. 새 migration은 배열 끝에.
- 테스트를 지우거나 고칠 때는 만든 commit의 뜻을 먼저 읽고 commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다.

## Steps

### Step 1: 서브에이전트의 provider 실패를 바깥 원인으로 남긴다

1. `childFailureOf`가 058의 분류로 바깥 원인 code를 가려 새 이유(`ProviderUnavailable { code }` 등)로 남긴다.
   스트림 자체의 실패(`ModelStreamFailed`)도 원인이 바깥이면 같은 이유로. 화면이 이유를 글로 보이면 글을 더한다.
2. attempt가 자동 재시도 attempt인지 남긴다(`resume_reason`에 `connection_lost`를 쓰거나 058과 같은 표시).
3. 테스트: provider 5xx로 끝난 자식의 이유.

**Verify**: `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/work-trace-stream.test.ts`

**Commit**: `feat(subagents): 서브에이전트의 provider 실패를 바깥 원인으로 남긴다`

### Step 2: 서브에이전트를 진행이 있는 동안 다시 돌린다

1. `runChild`가 바깥 원인으로 끝난 attempt에 "정한 것"의 규칙을 적용한다. 다시 돌리면 부모에게 실패를 알리지 않고,
   기다린 뒤 새 attempt를 연다. 기다림은 058과 같은 대기를 쓴다(재시작을 넘어 남는다. 재시작 뒤에는 050의 길이 이어
   간다).
2. `continueAfterRestart`도 같은 규칙: 끊긴 attempt가 자동 attempt이고 그 run이 단계를 하나도 저장하지 못했으면
   이어 가지 않고 부모에게 실패를 알린다.
3. 테스트: (a) 5xx 뒤 새 attempt가 열리고 부모는 알림을 받지 않는다. (b) 단계를 저장한 뒤 또 끊기면 또 연다.
   (c) 저장 없이 또 끊기면 부모에게 실패가 간다. (d) 재시작 길의 같은 규칙. (e) 인증 실패는 다시 돌리지 않는다.

**Verify**: Step 1과 같다.

**Commit**: `feat(subagents): 바깥 원인으로 끊긴 서브에이전트를 진행이 있는 동안 다시 돌린다`

### Step 3: 카드의 바깥 원인 끊김을 사다리 밖에서 다시 돌리고 배달 한도를 없앤다

1. `subagent-card-agent.ts`가 agent 실패의 바깥 원인을 잃지 않게 `CardFailure`에 남긴다.
2. `failCard`가 바깥 원인이면 `failureStreak`를 올리지 않고 "정한 것"의 규칙으로 같은 카드를 다시 배달한다. 진행
   없이 또 끊긴 경우는 지금의 agent 실패로 사다리에 들어간다.
3. `cardDeliveryLimit`과 배달 한도의 dead-letter를 없앤다. `CardHoldReason.DeadLettered`가 다른 이유로도 쓰이면
   그것은 남긴다. 이미 배달 한도로 dead-letter된 카드는 그대로 두고(사람이 본다) 보고한다.
4. 테스트: 카드의 (a)~(c)와 같은 경우, 모델 실패는 지금 사다리를 타는 것, 배달 한도 테스트(`persisted-queue-store.test.ts:129`)는
   뜻이 사라졌으면 지운다.
5. 문서: `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다" 끝에 한 항목: 서브에이전트와 카드도 바깥
   원인 끊김을 진행이 있는 동안 다시 돌리고, 카드의 그런 끊김은 사다리에 세지 않으며, 큐 배달 한도를 없앴다
   (2026-12-04, 계획 059). `src/kanban/README.md`, `src/subagents/README.md`, `docs/work-trace-runtime-contract.md`의
   재시도 절을 맞춘다.

**Verify**: Step 1에 더해 `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban`

**Commit**: `feat(kanban): 바깥 원인으로 끊긴 카드는 사다리에 세지 않고 진행이 있는 동안 다시 돌린다`

## Scope

- **In**: `src/subagents/**`, `src/work-trace/**`(이유와 resume_reason), `src/kanban/**`, `src/agent/chat.ts`(대기와
  깨우기를 함께 쓰면), `src/db/migrations.ts`(끝에, 필요할 때만), 그 테스트, 화면의 이유 글, locales, 문서, README.
- **Out**: 메인 대화와 Goal(058), 058의 정의를 바꾸는 것, 카드 사다리의 모델 실패 갈래, `plans/**`.

## Done criteria

- 세 Verify가 통과한다.
- `rg --hidden -g '!.git' -g '!node_modules' -n "cardDeliveryLimit" packages/memory-agent/src` 가 아무것도 내지 않는다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 셋이다.

## STOP conditions

- 자식 run의 단계 수를 attempt에서 찾을 수 없다(`chat_run_id`가 비는 경우 등).
- 카드 agent의 결과에서 바깥 원인을 되살리려면 card agent 계약을 크게 바꿔야 한다.
- 배달 한도를 없애면 큐가 같은 항목을 끝없이 다시 배달하는 다른 길(예: 결함으로 처리 자체가 실패)이 있다. 그 길을
  보고한다.

## Report back

commit hash, Verify 결과, 새 실패 이유와 화면 글, 배달 한도를 없앤 뒤 남은 dead-letter 길, 계획과 달리 한 것, 고치거나
지운 테스트마다 만든 commit과 원래 뜻, 확인하지 못한 것.
