# Plan 054: Goal run의 "확인했으니 이어서 진행"과 결과 모르는 run의 거절을 없앤다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 1d1f77d0..HEAD -- packages/memory-agent/src/workflow packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/api apps/agent/app/entry/chat apps/agent/app/entry/session apps/agent/app/entry/api.ts apps/agent/app/.server/api/sessions.ts`
> 계획 053의 변경(chat.ts의 `automatic`, `InternalFollowup.restarted`, chat-state의 끊긴 run 목록)은 예상한
> 것이다. 그 밖에 뜻이 다른 변경이 있으면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: M–L
- **Risk**: MED (Goal 실행의 시작 거절 규칙을 바꾼다. 서버, API, 화면에 걸쳐 있다)
- **Depends on**: 053
- **Category**: removal (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ③ 뒷부분)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29)": 메인 대화의 "확인했으니 이어서
진행"을 없앤다. 끝났는지 모르는 도구 호출은 서버가 다시 실행하지 않고, 다음 run의 모델이 알림(계획 049의
`cutCallsMessage`)을 받아 확인한다. 사람은 평소의 도구 승인만 본다. 사용자: "A"(메인 대화와 카드도 같은
방식으로).

지금 Goal에 묶인 run이 결과 모르는 도구 호출을 남기고 끝나면(재시작, 실패, 취소) 다음이 일어난다.

- 재시작이면 `execution.afterRestart`가 `retrying` 대신 `blocked{server_restarted}`로 멈춘다.
- 다음 Goal run의 시작(admission)이 `run_outcome_uncertain`으로 거절된다.
- 새 Goal로 바꾸는 요청이 `owner_effect_uncertain`으로 거절된다.
- 화면의 `UncertainRuns` 판이 run과 도구를 늘어놓고 "확인했으니 이어서 진행" 버튼으로
  `workflow_uncertain_acknowledgements`에 확인을 적게 한다.

049 이후로 같은 대화의 다음 run은 끊긴 호출을 알림으로 받으므로, 이 확인과 거절은 필요 없다.

## 정한 것 (바꾸지 않는다)

- 결과 모르는 run이 있어도 다음 Goal run과 새 Goal 요청을 거절하지 않는다.
- 재시작으로 끊긴 Goal run은 결과를 알든 모르든 `retrying`으로 이어 간다(provider 재시도 대기가 있으면 그
  시각, 없으면 곧바로).
- `owner_rpc_operations`(원장)의 **쓰기와 표**는 이 계획에서 지우지 않는다. 카드의 `fencedRun`이 아직 읽는다.
  원장을 없애는 것은 계획 056이다. 이 계획은 원장을 **읽어서 거절하거나 묻는 곳**만 없앤다.
- 운영자 읽기 복구(`read-recoveries.ts`, `owner_read_recoveries`)는 거절을 풀어 주는 데만 쓰였다. 거절이
  없어지면 읽는 곳이 없어진다. 표는 남기고(056에서 지운다) 코드는 지운다.

## Current state

- `execution.afterRestart`: `packages/memory-agent/src/workflow/execution.ts:180-214`.

  ```ts
  return (yield* endedWithKnownEffects(runId))
    ? yield* save(sessionId, cases.retrying.make({ ...Struct.pick(previous, executionKeys), retryAt: resumeAt ?? now }))
    : yield* save(sessionId, cases.blocked.make({ runId, reason: "server_restarted", detail: i18n._(msg`결과가 확인되지 않은 도구 실행 중 서버가 다시 시작돼 자동으로 이어가지 않았습니다. 실행 결과를 확인한 뒤 다시 보내 주십시오.`), evidence: [...] }));
  ```

  (줄을 줄여 옮겼다.) `endedWithKnownEffects`(120-124행)는 `run-bindings.ts`의 `endedWithKnownEffectsSql`을 쓴다.

- 시작할 때 Goal execution 정리: `packages/memory-agent/src/agent/chat.ts` 약 3343-3376행. `unsettledEffect(runId)`
  (약 580-586행)가 원장 행을 찾으면 `GoalExecutionErrorReason.SideEffectUncertain`으로, 아니면
  `ExecutionFailed{server_restarted}`로 `goalExecutions.fail`한 뒤 `afterRestart`를 부른다.
- 시작 거절(admission): `packages/memory-agent/src/workflow/run-bindings.ts`의 `bind`(약 129-153행).
  `previous`(완료되지 않았고 `resolvedRunSql`도 아닌 묶인 run)나 `unresolved`(원장의 pending/불확실 행)가
  있으면 `Admission.refused({ reason: "run_outcome_uncertain" })`. `resolvedRunSql`(70-77행) =
  `recoveredReadRunSql OR endedWithKnownEffectsSql OR acknowledgedRunSql`.
- 그 밖의 거절: `chat.ts`의 `unresolvedSessionBinding`(약 554-566, 1791-1796), `run_outcome_uncertain`을 내는
  곳(약 1796, 1812, 2179), settle의 `unresolvedOperation`(약 531-536, 1135: `SideEffectUncertain`으로 실패),
  `workflow/workflow.ts` 약 670-700, 780, 1074(`owner_effect_uncertain`).
- 확인 판: 서버 `workflow/uncertain-runs.ts`(`uncertainRuns`, `list`, `acknowledge`), `workflow/contracts.ts:594-623`
  (`UncertainToolState`, `UncertainTool`, `UncertainRun`, `UncertainContinueRequest`, 재수출은
  `tools/definitions.ts:36-40`, `src/index.ts:27`), `agent/run-state.ts:130`(`uncertainRuns`), `chat.ts` 약 516,
  2628-2639(`continuePastUncertain`), 2907(run state 채우기).
- API: `api/app-api/sessions.ts:254, 309, 555-559`(`POST /api/sessions/:session/uncertain`,
  `UncertainRunsChanged`), `apps/agent/app/.server/api/sessions.ts:293-294`, `apps/agent/app/entry/api.ts:108, 238,
  699-705`.
- 화면: `apps/agent/app/entry/chat/uncertain-runs.tsx`(전체), `chat/chat-panel.tsx:57, 1007-1012`,
  `session/use-run-state.ts:79`, `chat/refusals.ts:21`(`run_outcome_uncertain` 글). 테스트 fixture의
  `uncertainRuns: []`(`use-run-state.test.tsx:30`, `run-notice.test.ts:13`, `chat/chat-panel.browser.tsx:69`).
- 테스트: `tests/goal/run-binding.test.ts:123, 135, 272`, `tests/workflow/run-journal.test.ts:72, 134, 207, 242-267,
  276`, `tests/golden/scenarios.ts:214`("a Goal run cut by a restart is confirmed by the user", snapshot
  `tests/golden/__golden__/goal-restart.json`, helper `tests/golden/driver.ts:277-285`, `rows.ts:283-297`),
  `tests/workflow/goal-transition.test.ts:239-253, 369, 539`, `tests/upgrade-0.0.17.test.ts:119`,
  `tests/workflow/provider-retry.test.ts:186`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 태그 있는 오류, 줄바꿈만 바꾸는 편집 금지, 주석은 영어로 지금의 이유만.
- 화면 글은 Lingui. 지운 메시지는 `vp run agent#i18n:extract`(서버 글이면 memory-agent의 추출도)로 빠지게 하고
  `vp run agent#i18n:check`가 통과해야 한다.
- 테스트를 지우거나 고칠 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고, commit 메시지에 바뀐 결정을 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  서버의 API를 지우는 commit과 화면에서 그 호출을 지우는 commit은 하나다. push, merge 하지 않는다.

## Steps

### Step 1: 재시작으로 끊긴 Goal run은 언제나 이어 간다

1. `afterRestart`의 `blocked` 갈래를 없앤다. 결과를 모르는 호출이 있어도 `retrying`이다. 쓰는 곳이 없어지는
   `endedWithKnownEffects`와 Lingui 메시지를 지운다.
2. 시작할 때의 정리에서 `SideEffectUncertain` 갈래를 없애고 언제나 `ExecutionFailed{server_restarted}`로 닫는다.
   `unsettledEffect`를 쓰는 곳이 없어지면 지운다. `GoalExecutionErrorReason.SideEffectUncertain`은 이미 저장된
   행을 디코드해야 하면 남기고(그렇다면 이유를 보고), 아니면 지운다.
3. 테스트: `provider-retry.test.ts:186`의 뜻(결과를 아는 run은 이어 간다)은 그대로 통과해야 한다. 결과 모르는
   도구가 있던 run도 `retrying`으로 이어 가는 테스트를 더한다. golden의 "a Goal run cut by a restart is confirmed
   by the user"는 Step 2에서 함께 고친다.

**Verify**: `vp run memory-agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow tests/goal`

**Commit**: `refactor(workflow): 재시작에 끊긴 Goal run은 결과를 몰라도 이어 간다`

### Step 2: 결과 모르는 run의 거절과 확인 판을 없앤다 (서버·API·화면을 한 commit으로)

1. admission `bind`에서 `previous`와 `unresolved` 검사, `run_outcome_uncertain` 거절을 없앤다. 다른 거절
   (`legacy_unbound`, `workflow_changed`, `run_id_conflict`)은 둔다. `resumeRunId` 인자가 이 검사에만 쓰였으면
   지우고 부르는 곳을 맞춘다.
2. `chat.ts`의 `unresolvedSessionBinding`, `unresolvedOperation`, 그것들이 내는 `run_outcome_uncertain`과
   `SideEffectUncertain` 실패를 없앤다. `workflow.ts`의 `owner_effect_uncertain` 거절을 없앤다. 거절 이유
   유니온과 API 거절 목록(`chat-api.ts:46`, `workflow.ts:196-198`, `goal-execution.ts:34`,
   `goal-execution-contracts.ts:43, 49`, `run-bindings.ts:22`)에서 그 값을 뺀다.
3. `resolvedRunSql`, `acknowledgedRunSql`, `recoveredReadRunSql`과 `read-recoveries.ts`는 쓰는 곳이 없어지면
   지운다. `endedWithKnownEffectsSql`과 `toolOperationSql`은 카드의 `card-attempts.ts`(`fencedRun`)가 아직 쓰면
   남긴다(056에서 지운다).
4. 확인 판을 없앤다: `workflow/uncertain-runs.ts`, `contracts.ts`의 네 타입과 재수출, run state의
   `uncertainRuns`, `continuePastUncertain`(서버, API endpoint, `UncertainRunsChanged`, `.server` 핸들러, 앱의
   `api.ts` 메서드와 재수출), `uncertain-runs.tsx`, `chat-panel.tsx`의 렌더, `use-run-state.ts`, `refusals.ts`의
   `run_outcome_uncertain` 글, 테스트 fixture의 `uncertainRuns: []`.
5. DB: `workflow_uncertain_acknowledgements` 표와 `owner_read_recoveries` 계열 표는 이 계획에서 지우지 않는다
   (056이 원장과 함께 지운다). 새 migration을 만들지 않는다.
6. 테스트: 지운 기능만 보던 테스트를 지운다(`run-journal.test.ts:72`, admission의 거절 경우,
   `run-binding.test.ts:135`, `goal-transition.test.ts`의 `owner_effect_uncertain` 경우,
   `upgrade-0.0.17.test.ts:119`). golden 시나리오 "a Goal run cut by a restart is confirmed by the user"는 "a Goal
   run cut by a restart continues on its own"으로 바꾸고 snapshot을 다시 만든다(바뀐 것이 이 뜻뿐인지 diff를
   읽는다). 지운 테스트마다 만든 commit과 원래 뜻을 보고에 적는다.
7. `vp run agent#i18n:extract`, memory-agent의 추출(`packages/memory-agent`의 i18n 스크립트가 있으면).
8. 문서: `docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다" 항목 끝에 한 항목: 메인 대화의 "확인했으니
   이어서 진행"과 결과 모르는 run의 거절(`run_outcome_uncertain`, `owner_effect_uncertain`)을 없앴다. 재시작에
   끊긴 Goal run은 언제나 이어 간다. 원장 표는 카드가 읽어서 남는다(2026-12-04, 계획 054). 같은 항목의 "기존의
   확인 셋 … 아직 그대로다" 줄을 맞춘다. 2026-10-14 "승인된 Plan의 서버 자동 진행"의 고침 항목 끝에 이 결정으로
   바뀌었다는 한 줄을 더한다. README(`src/workflow/README.md`, `src/agent/README.md`, `src/api/README.md`,
   `apps/agent/app/entry/chat/README.md`, `apps/agent/app/entry/session/README.md` 등)에서 지운 것을 적은 줄을
   고친다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow tests/goal tests/golden tests/upgrade-0.0.17.test.ts tests/agents
cd ../../apps/agent && vp test run --maxWorkers=4 app/entry/chat app/entry/session
```

**Commit**: `feat(workflow): 결과 모르는 Goal run의 확인 판과 거절을 없앤다`

**검토자 보충 (2026-12-05, 첫 실행자가 Step 2 앞에서 STOP한 뒤 정함)**:

- `previous`(`run-bindings.ts`)와 `unresolvedSessionBinding`(`chat.ts`)의 조건 가운데 **승인 대기 갈래는 남긴다**:
  `r.status = 'interrupted' AND EXISTS (pending chat_interrupts) AND r.run_id <> resumeRunId` 같은 뜻만 남기고,
  결과 모르는 run(`failed`/끊긴 run, 원장의 unresolved)을 보는 갈래는 지운다. 남긴 갈래의 거절 이유는 새 값
  `approval_pending`이다. 이 값을 거절 이유 유니온과 API 거절 목록에 더하고(`run_outcome_uncertain`이 있던 자리),
  `apps/agent/app/entry/chat/refusals.ts`에 글을 둔다: `승인을 기다리는 요청이 있어 새 요청을 받지 않았습니다. 먼저
  승인하거나 거절해 주십시오.` `resumeRunId` 인자는 이 갈래가 쓰므로 남긴다. 승인 대기 중 새 turn이
  `approval_pending`으로 거절되고 binding·execution·사용자 글이 남지 않는지 보는 테스트를 하나 둔다(기존 admission
  테스트 옆).
- 같은 run id를 다시 쓰는 두 곳(`chat.ts`의 실패한 runId를 다시 보낸 경우, admission이 `existing`인 경우)은
  `run_outcome_uncertain` 대신 이미 있는 `run_id_conflict`로 거절한다. `refusals.ts`에 그 글이 없으면 둔다:
  `같은 요청이 이미 처리됐습니다. 새로 보내 주십시오.`
- 그 밖의 STOP 조건은 그대로다.

## Scope

- **In**: 위 Current state의 파일, 그 테스트와 golden, README, `docs/decisions.md`, `apps/agent/app/locales/*.po`,
  `packages/memory-agent/src/locales/*.po`.
- **Out**: 원장 쓰기(`workflow/tool-ledger.ts`, `goalLedger`), 원장과 확인 표의 DB migration, 카드
  (`src/kanban/**`, `card-attempts.ts`의 `fencedRun`), `plans/**`.

## Done criteria

- `rg --hidden -g '!.git' -g '!node_modules' -n "uncertainRuns|continuePastUncertain|UncertainRun|run_outcome_uncertain|owner_effect_uncertain|SideEffectUncertain|acknowledgedRunSql|recoveredReadRunSql" packages/memory-agent/src apps/agent/app`
  가 `src/db/migrations.ts`의 줄 말고는 아무것도 내지 않는다(`SideEffectUncertain`을 디코드 때문에 남겼으면 그
  줄과 이유를 보고한다).
- 두 Verify가 모두 통과한다.
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 둘이다.

## STOP conditions

- admission의 `previous` 검사가 결과 모르는 run 말고 다른 것(예: 승인 대기 중인 run의 중복 시작)도 막고 있어서,
  지우면 그 경우가 열린다. 그 경우를 보고한다.
- `GoalExecutionErrorReason.SideEffectUncertain`을 지우면 저장된 행을 읽지 못하는데, 남기는 방법이 분명하지 않다.
- 카드(`src/kanban/**`)가 `uncertainRuns`나 `acknowledge`를 쓴다.

## Report back

commit hash, Verify 결과(통과한 테스트 수), 계획과 달리 한 것, 지우거나 고친 테스트마다 만든 commit과 원래 뜻,
golden snapshot의 diff 요약, Done criteria의 `rg`에 남은 줄, 확인하지 못한 것.
