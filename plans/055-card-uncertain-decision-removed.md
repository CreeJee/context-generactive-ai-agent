# Plan 055: 카드의 "결과를 알 수 없는 도구 실행" 판단을 없애고, 카드의 새 thread도 끊긴 호출 알림을 받는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 1d1f77d0..HEAD -- packages/memory-agent/src/kanban packages/memory-agent/src/subagents packages/memory-agent/src/loop packages/memory-agent/src/db/migrations.ts apps/agent/app/entry/chat apps/agent/app/entry/navigation`
> 계획 053, 054의 변경은 예상한 것이다. 그 밖에 뜻이 다른 변경이 있으면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M–L
- **Risk**: MED (카드가 사람에게 묻던 길을 없앤다. 저장된 판단 행이 있다)
- **Depends on**: 054 (같은 결정의 순서. 코드는 독립적이다)
- **Category**: removal + fix (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ④)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29)": 카드의 `UncertainSideEffect`
판단(이어서 진행 / 다시 시도 / 카드 멈춤)을 없앤다. 끝났는지 모르는 호출은 다음 run의 모델이 알림으로 받아
확인한다. 사용자: "A". 알고 받아들인 것: `full` 프로젝트의 카드는 지켜보는 사람 없이 돈다.

지금 카드는 이렇게 움직인다.

- 카드를 다시 배달할 때 `card-queue.ts`의 `deliver`가 `attempts.fencedRun`으로 앞 run을 본다. 앞 run의 원장
  (`owner_rpc_operations`)이 깨끗하지 않거나 trace attempt에 `attempt_pending_tool_calls`가 남았으면 `Fenced`를
  돌려주고 agent를 돌리지 않는다. orchestrator가 카드를 `UncertainEffect`로 잡고 사람에게 `UncertainSideEffect`를
  묻는다.
- 같은 세대(generation)의 다음 attempt는 같은 thread(`subagent-${row.id}`)를 쓰므로 049의 끊긴 호출 알림을
  받는다. 하지만 **새 세대, 검증자(verifier), merge 해결자는 매번 새 thread**를 쓰므로 앞 thread에 남은 끊긴
  호출을 알지 못한다. 그 줄은 표에 영영 남는다.

## 정한 것 (바꾸지 않는다)

- 카드 다시 배달은 앞 run의 결과를 몰라도 agent를 돌린다(`continuation`은 지금처럼 `hasRuns`).
- 카드의 새 thread가 시작될 때, 같은 대화(session)에서 **같은 카드의 같은 역할**이 앞서 쓴 thread들에 남은 끊긴
  호출 줄을 새 thread로 옮긴다. 그러면 049의 길(`cutCalls` → `cutCallsMessage`)이 그대로 새 thread의 첫 모델
  단계에 알린다. 역할은 agent 이름으로 가린다:
  - 카드 작업: `card-${cardId}-g${generation}` → 같은 `card-${cardId}-g` 접두
  - 카드 검증: `card-${cardId}-verify-${uuid}` → 같은 `card-${cardId}-verify-` 접두
  - Goal 검증: `goal-verify-${uuid}` → `goal-verify-` 접두(같은 session)
  - 결과 검증: `outcome-${id}-verify-${uuid}` → 같은 `outcome-${id}-verify-` 접두
  - merge 해결: `goal-merge-${uuid}` → `goal-merge-` 접두(같은 session)
    이 이름들의 실제 모양은 `subagent-card-agent.ts`에서 확인한다. 다르면 STOP이다.
- 원장 표, `attempt_pending_tool_calls`, `kanban_card_runs.acknowledged_at`의 쓰기와 표는 이 계획에서 지우지
  않는다(계획 056).
- 실패 사다리(다시 함 → 기다렸다 다시 함 → 계획 다시 짜기 → 사람)는 이 계획에서 바꾸지 않는다(계획 058).

## Current state

- 판단의 정의: `src/kanban/human-decision-schema.ts:14-17`(`UncertainSideEffect { runId, toolNames }`),
  `src/kanban/contracts.ts:20`(답 `continue | retry | stop`), `src/kanban/human-decision.ts:53, 70, 81, 96, 112,
  130, 143`(이름, 주제, 답 이름, 선택지, 답에 따른 카드 상태, occasion, occasion 키
  `uncertain_side_effect:${runId}:${attemptNo}`).
- 잡는 이유: `src/kanban/failures.ts:110`(`CardHoldReason.UncertainEffect { runId }`). attempt 결과:
  `src/kanban/card-attempts.ts:44`(`CardAttemptOutcome.Fenced { runId }`).
- 만드는 곳: `src/kanban/card-queue.ts:184-185`(`deliver`가 `fencedRun`이면 `Fenced`),
  `src/kanban/orchestrator.ts:711-726`(`takeUp`이 `Fenced`를 받아 `askPerson(... UncertainSideEffect ...)`,
  `toolNames`는 언제나 빈 배열).
- 답 처리: `orchestrator.ts:766-800`(`acknowledge` → `attempts.acknowledgeRun`, `continue`/`retry`는 메모만,
  `stop`은 `blocked`).
- `fencedRun`: `card-attempts.ts:481-494`. `kanban_card_runs`와 `chat_runs`를 잇고, `endedWithKnownEffectsSql`이
  아니거나 `attempt_pending_tool_calls`가 남으면 펜스.
- 화면: `apps/agent/app/entry/chat/decision-prompt.tsx:30-36`(제목과 설명), `:68-84`(세 버튼), 공용 렌더러는 판단
  대기 함(`navigation/decision-inbox.tsx`), `board-panel.tsx`, `board/project-board.tsx`, `board/card-peek.tsx`.
  잡는 이유 글: `chat/board/hold-reason.ts:76, 109`. Lingui(`apps/agent/app/locales/ko.po`): 1310, 2272, 4902,
  2788, 2793, 4914행 근처. "카드 멈춤"은 다른 판단도 쓰므로 남는다.
- 저장: 판단은 workflow payload와 `human_decision_facts.kind_json`(`src/kanban/human-decision-migration.ts:13,
  35`)에 남는다. 유니온에서 갈래를 지우면 저장된 행을 디코드하지 못한다.
- thread: 모든 카드 단계는 `subagents.runAttempt` → `namedAttempt`(`subagents.ts` 약 1079-1124)로 같은 이름의
  subagent 행을 다시 쓰거나 새로 만든다. thread id는 `subagent-${row.id}`(`subagents.ts:231`). 자식은
  `loopChildRun`(약 666-811)에서 `runChat`과 `cutCallsMessage`로 돈다. 카드 작업 이름은
  `subagent-card-agent.ts:359-379`, 검증은 `:430-515`, `verifyGoal` `:539-559`, `verifyOutcome` `:561-578`,
  merge `:581-629`.
- `run_tool_calls`: `src/db/migrations.ts:1007-1033`, 기본 키 `(thread_id, tool_call_id)`. `loop/store.ts`의
  `cutCalls`(약 377-389)는 그 thread에서 `run_id != runId`인 줄을 읽는다.
- 테스트: `src/kanban/card-queue.test.ts:85`, `src/kanban/orchestrator.test.ts:359-402`,
  `src/kanban/kanban-flow.test.ts:605-677, 769-835`, `src/kanban/human-decision.test.ts`(fixture가
  `UncertainSideEffect`를 쓴다: 46-47, 85, 117-121, 159, 192, 268, 357, 381, 396), helper
  `src/testing/kanban.ts:510-527`(`uncertainCardRun`), `tests/human-decision-migration.test.ts`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 태그 유니온은 생성자·match·guard로만 다룬다. 줄바꿈만 바꾸는 편집 금지. 주석은 영어로.
- 하위 호환의 기준은 GitHub 릴리스다(`AGENTS.md`). 지운 유니온 갈래가 릴리스된 DB에 저장됐을 수 있으면
  migration으로 정리한다.
- 새 migration은 `src/db/migrations.ts` 배열 끝에 더한다("Append new steps; never edit an applied one"). SQL
  주석에 결정 이름(decisions.md "… (날짜)")을 적는다.
- 화면 글은 Lingui. 지운 메시지는 `vp run agent#i18n:extract`로 빠지게 하고 `vp run agent#i18n:check`가 통과해야
  한다.
- 테스트를 지우거나 고칠 때는 만든 commit의 뜻을 먼저 읽고 commit 메시지에 바뀐 결정을 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  유니온 갈래를 지우는 commit과 그 갈래를 쓰는 화면을 고치는 commit은 하나다. push, merge 하지 않는다.

## Steps

### Step 1: 카드의 새 thread가 앞 thread의 끊긴 호출을 넘겨받는다

1. `loop/store.ts`(또는 `RunStore`)에 "앞 thread들의 끊긴 줄을 새 thread로 옮기기"를 더한다. 같은 트랜잭션에서
   옛 thread의 `run_tool_calls` 줄의 `thread_id`를 새 thread로 바꾼다. 새 thread에 같은
   `tool_call_id`가 이미 있으면 옛 줄을 지운다(기본 키 충돌을 피한다).
2. 카드 단계가 새 subagent 행(새 thread)을 만들 때, 위 "정한 것"의 역할 접두로 같은 session의 앞 subagent
   행들을 찾아 그 thread들의 줄을 옮긴다. 자리는 `namedAttempt`에서 새 행을 넣은 직후, 자식 run이 시작되기
   전이다. 같은 행을 다시 쓰는 경우(같은 세대)는 옮길 것이 없다.
3. 테스트: 카드 검증 run이 끊긴 뒤 다음 검증 run의 첫 모델 입력에 끊긴 호출 알림이 있는 것, 새 세대 카드 작업도
   같은 것, 다른 카드의 줄은 옮겨지지 않는 것.

**Verify**: `vp run memory-agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop src/kanban tests/agents`

**Commit**: `fix(kanban): 카드의 새 thread가 앞 thread의 끊긴 도구 호출을 알림으로 받는다`

### Step 2: 카드의 `UncertainSideEffect` 판단과 펜스를 없앤다 (서버·화면·migration을 한 commit으로)

1. 릴리스 확인: `UncertainSideEffect`를 들인 commit을 찾고(`git log -S "UncertainSideEffect" --reverse --oneline
   | head -1`) `git tag --contains <commit>`으로 릴리스 태그에 들어갔는지 본다. 결과를 보고에 적는다.
2. `card-queue.ts`의 `deliver`에서 `fencedRun` 검사와 `Fenced`를 없앤다. `CardAttemptOutcome.Fenced`,
   `orchestrator.ts`의 `takeUp` 갈래, `CardHoldReason.UncertainEffect`, `askPerson`의 이 occasion,
   `followAnswer`의 `acknowledge`/`continue`/`retry` 처리 가운데 이 판단에만 쓰인 것을 없앤다.
   `fencedRun`과 `acknowledgeRun`은 쓰는 곳이 없어지면 지운다(표와 열은 056).
3. `UncertainSideEffect`를 `human-decision-schema.ts`, `contracts.ts`(답 `continue | retry`가 이 판단에만
   쓰이면 함께), `human-decision.ts`의 표들에서 없앤다.
4. migration 하나를 더한다: 아직 답하지 않은 `UncertainSideEffect` 판단을 닫고, 그 판단으로 잡혀 있던 카드를 잡기
   전 상태로 놓아 다음 배달이 이어 가게 한다(이 판단의 `continue`와 같은 결과). 닫은 판단과 이미 답한 판단의
   저장된 행이 더 이상 디코드되지 않으면, 그 행을 지우거나 이 판단 종류를 읽는 곳에서 빼는 방법을 고른다.
   어느 쪽인지와 이유를 보고한다. 1에서 릴리스에 들어가지 않았다고 나왔으면 migration 없이 개발 DB의 행만
   보고한다.
5. 화면: `decision-prompt.tsx`의 이 판단의 제목, 설명, 세 버튼, `hold-reason.ts`의 `UncertainEffect` 글을 없앤다.
6. 테스트: `card-queue.test.ts:85`, `orchestrator.test.ts:359`는 지운다(뜻이 사라졌다). `kanban-flow.test.ts`의
   두 테스트는 "끊긴 run 뒤에도 묻지 않고 이어 간다"로 고친다. `human-decision.test.ts`의 공용 fixture는 다른
   판단 종류로 바꾼다. `uncertainCardRun` helper는 쓰는 곳이 없으면 지운다. migration 테스트를 하나 더한다.
7. `vp run agent#i18n:extract`.
8. 문서: `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다" 끝에 한 항목: 카드의 결과 모르는 도구
   실행 판단을 없앴고, 카드의 새 thread(새 세대, 검증, merge)는 같은 카드·역할의 앞 thread에 남은 끊긴 호출을
   넘겨받는다(2026-12-04, 계획 055). 2026-10-18 "칸반 human_decision 대기와 통합 inbox" 항목 끝에 이 결정으로
   `UncertainSideEffect`가 없어졌다는 한 줄. "기존의 확인 셋 … 아직 그대로다" 줄을 맞춘다. README
   (`src/kanban/README.md:23, 37` 등)를 고친다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/human-decision-migration.test.ts tests/agents tests/golden
cd ../../apps/agent && vp test run --maxWorkers=4 app/entry/chat app/entry/navigation
```

**Commit**: `feat(kanban): 카드의 결과 모르는 도구 실행 판단을 없앤다`

## Scope

- **In**: 위 Current state의 파일, `src/loop/store.ts`, `src/subagents/subagents.ts`(`namedAttempt` 근처),
  `src/db/migrations.ts`(배열 끝에 하나), 그 테스트, README, `docs/decisions.md`, `apps/agent/app/locales/*.po`.
- **Out**: 원장(`owner_rpc_operations`)과 `attempt_pending_tool_calls`의 쓰기와 표, `kanban_card_runs.acknowledged_at`
  열(계획 056), 실패 사다리와 큐 배달 한도(계획 058), 다른 판단 종류, `plans/**`.

## Done criteria

- `rg --hidden -g '!.git' -g '!node_modules' -n "UncertainSideEffect|UncertainEffect|Fenced|fencedRun|uncertainCardRun" packages/memory-agent/src apps/agent/app`
  가 `src/db/migrations.ts`의 줄 말고는 아무것도 내지 않는다.
- 두 Verify가 모두 통과한다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 둘이다.

## STOP conditions

- 카드 단계의 agent 이름이 위 "정한 것"의 모양과 다르다.
- 같은 카드·역할의 앞 thread를 이름으로 가릴 수 없다(이름이 session 밖에서 겹치는 등).
- 저장된 `UncertainSideEffect` 판단을 정리하는 방법이 둘 다(지우기, 읽는 곳에서 빼기) 다른 판단 종류를 깨뜨린다.
- `fencedRun`을 카드 말고 다른 곳이 쓴다.

## Report back

commit hash, Verify 결과(통과한 테스트 수), 릴리스 확인 결과, 저장된 판단 행을 어떻게 정리했는지, 계획과 달리
한 것, 지우거나 고친 테스트마다 만든 commit과 원래 뜻, Done criteria의 `rg`에 남은 줄, 확인하지 못한 것.
