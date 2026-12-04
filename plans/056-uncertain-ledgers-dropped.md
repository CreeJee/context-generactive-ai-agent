# Plan 056: 결과 모르는 호출을 따로 적던 장부들을 없앤다 (`owner_rpc_operations`, `attempt_pending_tool_calls` 등)

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**: 계획 054와 055가 merge된 뒤에 시작한다.
> `rg --hidden -g '!.git' -g '!node_modules' -n "uncertainRuns|UncertainSideEffect|fencedRun|run_outcome_uncertain" packages/memory-agent/src apps/agent/app`
> 가 `src/db/migrations.ts` 말고 무엇이든 내면 STOP이다(앞 계획이 아직 merge되지 않았다).

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (표를 지우는 migration. 되돌릴 수 없다)
- **Depends on**: 054, 055
- **Category**: removal (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 마무리: "같은 호출이 두 곳에 적힌다")
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 계획 049 항목: 기존의 확인 셋과 그 장부
(`owner_rpc_operations`, `attempt_pending_tool_calls`)는 아직 그대로라서 같은 호출이 두 곳에 적힌다. 뒤의 계획이
하나씩 이 바탕(`run_tool_calls`)으로 옮기고 없앤다.

계획 051, 054, 055로 장부를 읽어 묻거나 거절하는 곳이 모두 없어졌다. 남은 것은 아무도 읽지 않는 쓰기와 표다.

## 정한 것 (바꾸지 않는다)

- 결과 모르는 도구 호출을 적는 곳은 `run_tool_calls` 하나다. 다른 장부의 쓰기와 표를 없앤다.
- 표와 열을 지우는 migration은 배열 끝에 더하고, SQL 주석에 이 결정의 이름을 적는다.
- 지우는 것이 아직 읽히고 있으면 지우지 않고 STOP이다.

## Current state (계획 054, 055 merge 뒤에 다시 확인한다)

- `owner_rpc_operations` 쓰기: `src/workflow/tool-ledger.ts`(`reserve` 68-82, `settle` 85-87, `settledOf` 48-57),
  Goal run에서만 `chat.ts` 약 2467-2473(`goalLedger.forRun`). 지우기: `work-trace/store.ts` 약 1322-1323
  (`purgeGoalHistory`).
- `owner_rpc_operations`를 아직 읽을 수 있는 곳: `run-bindings.ts`의 `endedWithKnownEffectsSql`,
  `toolOperationSql`(054, 055 뒤에 쓰는 곳이 없어야 한다), `workflow/execution.ts`의 `endedWithKnownEffects`(054에서
  지웠어야 한다).
- 확인과 복구 표: `workflow_uncertain_acknowledgements`(migrations.ts 약 2595), `owner_read_recoveries`,
  `owner_read_recovery_revocations`(054에서 읽는 코드를 지웠다).
- `attempt_pending_tool_calls`: 쓰기는 서브에이전트의 `traceHook`(`subagents.ts` 약 716-735: `admit` →
  `toolStarted`, `answered` → `callSettled` → `toolSettled`), `work-trace/store.ts` 약 765-798. 읽기는
  `pendingToolCallIdsSql`(store.ts 약 108-109, attempt view의 `pendingToolCallIds` — `contracts.ts:370`)와
  `stageOf`(약 613-635, 실패 단계를 `tool`로 고른다).
- `kanban_card_runs.acknowledged_at`(migrations.ts 약 2743-2752): 055 뒤에 쓰는 곳이 없어야 한다.
- `work_tasks.retry_requested_at`, `retry_confirm_uncertain`: 계획 051 뒤로 쓰지 않는다.
- migration 패턴: 표 지우기는 결정 이름을 적은 SQL 주석 다음 `DROP TABLE x;`(예: migrations.ts 약 3266-3276).
  열은 `ALTER TABLE … DROP COLUMN`(약 3263, 3283, 3457). CHECK가 열을 이름으로 부르면 SQLite가 열을 지우지
  못하므로 `notificationClaimsDropMigration`(약 914)처럼 `_v2`로 다시 만든다(테스트
  `tests/notification-claims-drop-migration.test.ts`).
- 테스트: `tests/owner-rpc-ledger-migration.test.ts`, `tests/goal-history-migration.test.ts`,
  `tests/goal/parallel-tools.test.ts:32`, `tests/work-trace-lifecycle.test.ts:105, 591`,
  `tests/work-trace-migrations.test.ts:322-403`, `tests/attempt-pending-tool-calls-migration.test.ts`,
  `tests/agents/subagents.test.ts:271, 387, 507`, `tests/golden/rows.ts:242`과
  `tests/golden/__golden__/named-subagent.json`, `apps/agent/server/tests/dev-agent-chat-boundary.test.ts:146, 221`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 줄바꿈만 바꾸는 편집 금지, 주석은 영어로 지금의 이유만.
- 이미 있는 migration을 고치지 않는다. 옛 migration의 테스트는 그 migration이 할 일을 하는지 보는 것이면 둔다.
- 테스트를 지우거나 고칠 때는 만든 commit의 뜻을 먼저 읽고 commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다.

## Steps

### Step 1: 장부 쓰기를 없앤다

1. Goal run의 `goalLedger.forRun`과 `tool-ledger.ts`를 없앤다. `purgeGoalHistory`의 원장 지우기를 없앤다.
2. 서브에이전트 `traceHook`의 `toolStarted`/`toolSettled` 호출과 store의 두 함수를 없앤다. heartbeat를 바꾸는
   부분(`heartbeat_step`)이 같은 함수에 있으면 그것은 남긴다.
3. `pendingToolCallIds`: attempt view와 계약에서 없앤다. 화면이 읽으면 그 표시도 없앤다(같은 commit).
   `stageOf`는 heartbeat로만 단계를 고르게 한다. 실패 단계가 `tool`로 나오던 경우가 heartbeat의 `Running X`로도
   `tool`이 되는지 확인하고, 안 되면 그 차이를 보고한다.
4. `run-bindings.ts`의 `endedWithKnownEffectsSql`, `toolOperationSql`, `readOnlyToolsSql`과 쓰는 곳이 없어진 것을
   지운다.
5. 테스트를 맞춘다. golden snapshot이 바뀌면 바뀐 것이 이 열들뿐인지 diff를 읽는다.

**Verify**: `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/goal tests/workflow tests/golden tests/work-trace-lifecycle.test.ts src/kanban`

**Commit**: `refactor: 결과 모르는 호출을 run_tool_calls에만 적는다`

### Step 2: 표와 열을 지운다

1. migration 하나: `owner_rpc_operations`, `workflow_uncertain_acknowledgements`, `owner_read_recoveries`,
   `owner_read_recovery_revocations`, `attempt_pending_tool_calls`를 지운다. 외래 키 순서에 맞게 지운다.
   `kanban_card_runs.acknowledged_at`, `work_tasks.retry_requested_at`, `work_tasks.retry_confirm_uncertain`을
   지운다. CHECK가 열을 부르면 `_v2` 방식을 쓰고, 그 열이 너무 많이 얽혀 있으면 그 열만 남기고 보고한다.
2. 지운 표를 나열하는 곳(`migrations.ts` 약 3483의 목록, `dev-agent-chat-boundary.test.ts`)을 맞춘다.
3. migration 테스트를 하나 더한다: 옛 표에 행이 있는 DB가 이 migration 뒤에 열리고, 다른 표의 행이 남는다.
4. 문서: `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다" 끝에 한 항목: 결과 모르는 호출은
   `run_tool_calls`에만 적고, 옛 장부와 확인 표를 지웠다(지운 표와 열 나열, 2026-12-04, 계획 056). README
   (`src/workflow/README.md`, `src/work-trace/README.md`, `src/kanban/README.md`, `docs/work-trace-runtime-contract.md`의
   `pending_tool_call_ids` 불변식 5)를 고친다.

**Verify**: Step 1의 Verify에 더해
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/*migration*.test.ts tests/upgrade-*.test.ts`,
`cd apps/agent && vp test run --maxWorkers=4 server/tests/dev-agent-chat-boundary.test.ts`

**Commit**: `feat(db): 결과 모르는 호출의 옛 장부와 확인 표를 지운다`

## Scope

- **In**: 위 Current state의 파일, `src/db/migrations.ts`(배열 끝에 하나), 그 테스트, golden, README, 문서.
- **Out**: `run_tool_calls`와 049의 알림, 서버가 끊긴 호출을 정하는 일(계획 057), `plans/**`.

## Done criteria

- `rg --hidden -g '!.git' -g '!node_modules' -n "owner_rpc_operations|attempt_pending_tool_calls|workflow_uncertain_acknowledgements|owner_read_recover|endedWithKnownEffects|acknowledged_at|retry_confirm_uncertain|retry_requested_at" packages/memory-agent/src apps/agent`
  가 `src/db/migrations.ts`, 옛 migration의 테스트, `kanban/human-decision-migration.ts`(있다면) 말고는 아무것도
  내지 않는다. 남는 줄을 보고한다.
- 두 Verify가 모두 통과한다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 둘이다.

## STOP conditions

- Drift check의 `rg`가 무엇이든 낸다.
- 지울 표나 열을 054, 055 뒤에도 코드가 읽는다.
- 표를 지우면 옛 migration의 테스트가 깨지는데, 그 테스트가 옛 migration 자체를 보는 것인지 판단할 수 없다.

## Report back

commit hash, Verify 결과, 지운 표와 열, 남긴 것과 이유, 계획과 달리 한 것, 지우거나 고친 테스트마다 만든 commit과
원래 뜻, `stageOf`의 차이, 확인하지 못한 것.
