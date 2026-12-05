# Plan 062: 재시작에 다시 끊긴 Goal은 board의 카드 진척까지 보고 멈출지 정하고, `retrying` 동안에도 planner를 부른다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `rg --hidden -g '!.git' -g '!node_modules' -n "A Goal an earlier start left retrying|if \(restarted && retrying\) return" packages/memory-agent/src/agent/chat.ts`
> 가 두 줄(약 3476, 3406)을 내야 한다. 하나라도 없으면 다른 작업이 이 길을 바꾼 것이니 STOP이다. 공백 차이나
> 줄 번호가 ±3 정도 다른 것은 drift가 아니다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (서버가 사용자 없이 Goal을 이어 간다. 진척을 잘못 세면 끝없이 돌거나 진행 중인 Goal을 멈춘다)
- **Depends on**: 058, 059 (둘 다 main에 있다)
- **Category**: bug (058 검토 수정 `710e540e`의 빚, 059 빚 (5), 058 빚 "`retrying` 동안 planner run이 시작되지 않는다")
- **Planned at**: commit `7c676cf0`, 2026-12-05

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"(2026-12-04, 계획 058)의 규칙: 바깥 원인으로 끊긴 일은
**진행이 있는 동안** 서버가 이어 가고, 이어 가던 일이 단계를 하나도 더 저장하지 못하고 또 끊기면 멈춘다. 횟수나
시간 한도는 두지 않는다. run의 진행은 `madeProgress`(`packages/memory-agent/src/loop/store.ts:127`)가 잰다:

```
// packages/memory-agent/src/loop/store.ts:122-130
/**
 * Whether the run got somewhere: a run that went on with a cut run did only when it saved a step.
 * A run that did not is not run again, so the retries stop where they no longer get anywhere
 * (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다", 2026-12-04).
 */
export const madeProgress = (run: StoredRun) => !run.continuesCut || run.savedSteps > 0;

/** Whether the server runs a run cut off from outside again. */
export const retriedAfter = (run: StoredRun) => cutOutside(run) && madeProgress(run);
```

재시작에 끊긴 Goal run은 execution을 `retrying`으로 두고 **board로만** 이어 간다(새 Goal run을 시작하지 않는다).
그런데 `retrying`은 Goal이 board로 도는 동안 내내 남는다. `retrying`에서 나가는 길은 사용자의 글(`execution.start`),
멈추기, Goal 끝(`finish`/`stop`)뿐이고, board의 카드 run과 planner 후속 run은 execution을 바꾸지 않는다
(`chat.ts:2226-2231`의 `execution.start`는 후속 run이면 부르지 않는다). 그래서 지금 두 문제가 있다.

1. **두 번째 재시작이 진행 중인 Goal을 멈춘다.** `710e540e`는 "앞선 시작이 둔 `retrying`이 다음 시작까지 남아 있으면
   그사이 진행이 없었다"고 보고 Goal을 `stopped(run_failed)`로 둔다. 하지만 그사이 카드 agent들이 단계를 여러 번
   저장하고 카드를 끝냈어도 `retrying`은 그대로 남는다. 재시작에 한 번 끊긴 Goal은 사용자가 글을 보내기 전까지
   **다음 재시작에서 무조건 멈춘다.** 결정("진행이 있는 동안 이어 간다")과 어긋난다.
2. **`retrying` 동안 planner가 불리지 않는다.** `automatic`이 board를 시작한 뒤 `if (restarted && retrying) return;`
   으로 끝나서, board가 planner를 부르는 호출(`AutomaticRun.board`: 재계획, 결과 확인 등)이 run으로 이어지지 않는다.
   카드가 다 끝나도 Goal이 planner를 기다리며 서 있고, 다음 재시작에서 1번 때문에 멈춘다. 두 문제는 같은 길
   (`automatic`의 `retrying` 갈래와 시작할 때의 `retrying` 정리)에 있어 함께 고친다.

## 정한 것 (바꾸지 않는다)

- **진척의 정의 (검토자 권장 기본값, 사용자 확인 전)**: `retrying`이 된(또는 마지막으로 이어 가기로 정한) 시각
  `retryAt` 이후에 **시작한** run 가운데 단계를 하나 이상 저장한(`chat_runs.saved_steps > 0`) run이 그 Goal에 하나라도
  있으면 진척이 있다. 그 Goal의 run은 (a) 대화 자신의 thread run(`chat_runs.thread_id = sessionId`: planner·알림 후속
  run), (b) 대화의 **지금 Goal instance**(`Workflows.goalInstanceId(sessionId)`)에 속한 카드 agent run
  (`kanban_card_runs.goal_instance_id = <그 id>`)이다. 세션의 옛 Goal instance의 카드 run은 세지 않는다.
  카드 검증자·결과 검증자·충돌 해결자·서브에이전트 run은 세지 않는다(이 계획의 범위 밖. 보고에 적는다).
  이 정의는 `madeProgress`와 같은 잣대(저장된 단계 수)이고 새 횟수·시간 한도·숫자 상수를 만들지 않는다.
- 진척이 있으면 그 시작도 Goal을 `retrying`으로 이어 가고, **`retryAt`을 이번 시작의 시각으로 옮긴다.** 다음 재시작은
  이번 시작 이후의 진척만 본다(그래야 진척이 멈춘 Goal이 언젠가 멈춘다).
- 진척이 없으면 지금처럼 `stopped(run_failed)`로 두고, 화면은 지금의 "재시작됨"(다시 보내기)을 보인다.
- `retrying`인 Goal도 board가 부르는 planner 호출, 알림 후속 run, 바깥 원인 재시도(`retriesFrom`)는 `ready`인 Goal과
  같이 돈다. 재시작에 끊긴 Goal run을 새 Goal run으로 "이어 가라"고 다시 돌리지는 않는다(지금처럼 board로만 이어 간다.
  `continuesFrom`은 execution이 `idle`일 때만 참이라 저절로 막힌다: `chat.ts:792-800`).
- 서버는 어떤 도구 호출도 다시 실행하지 않는다.

## Current state

### 시작할 때 `retrying` 정리 (`710e540e`)

```
// packages/memory-agent/src/agent/chat.ts:3476-3487
  // A Goal an earlier start left retrying went on only through its board: the Goal's runs stay
  // where that start found them, so no run saved a step since, and this restart cut the
  // continuation again. It is not continued again; the user sends the request again (decisions.md
  // "끊긴 실행은 사람에게 묻지 않고 이어 간다"). Read before this start's own cut runs retry.
  yield* Effect.forEach(
    yield* execution.retryingSessions(),
    ({ sessionId }) =>
      execution
        .stop(sessionId, "run_failed")
        .pipe(Effect.catch(logFailure("Uncontinued Goal stays retrying", { sessionId }))),
    { discard: true },
  );
```

그 바로 뒤(약 3492-3520)가 이번 시작이 끊은 Goal run을 `retriedAfter`로 갈라 `execution.afterRestart`(→ `retrying`,
`retryAt = now`) 또는 `execution.stop(..., runId)`로 둔다. 순서가 중요하다: 위 정리는 **이번 시작이 만든 `retrying`보다
먼저** 돌아야 한다(이번 시작이 만든 것은 이번 시작 이후 진척이 아직 없으니 정리하면 안 된다). 약 3548-3554는 남은
`retrying` 세션을 `wakeNotifications`로 깨우고, 그 `automatic`이 `startBoard`(약 3397-3403)로 실제 board를 돌린다.

### `automatic`의 `retrying` 갈래

```
// packages/memory-agent/src/agent/chat.ts:3366-3406 (발췌)
          const restarted = last.status !== "completed";
          const executionState = yield* execution.get(sessionId);
          const retrying = WorkflowExecutionState.isAnyOf(["retrying"])(executionState);
          const idle = WorkflowExecutionState.isAnyOf(["idle"])(executionState);
          // A run a failure on the way cut off runs again once its wait fired, in a Goal or not.
          const retried = yield* retriesFrom(sessionId, last);
          if (restarted && !retrying && !(cutByRestart(last) && idle) && !retried) return;
          ...
          if ((!restarted || retrying) && executesPlan(workflow)) {
            const refused = yield* startBoard(sessionId);
            ...
          }
          // A retrying Goal run continues only through its Plan's board, above.
          if (restarted && retrying) return;
          yield* Option.match(yield* nextAutomatic, { ... board / notifications / cut ... });
```

이 `return`은 `68d966af`에서 옛 `if (restarted) return;`을 좁힌 것이다. 그때도 `retrying`에서 planner를 막을 이유는
적혀 있지 않다(commit 메시지: "retrying인 Goal 대화의 board 길 … 은 그대로 둔다"). `nextAutomatic`(약 3278-3302)은
`retriesFrom` → board 호출 → `continuesFrom`(idle만) → 알림 순서로 고른다.

### `WorkflowExecution` (`packages/memory-agent/src/workflow/execution.ts`)

- `retryingSessions`(149-164): `retrying`인 세션과 그 `runId`.
- `afterRestart`(171-189): `running`이고 같은 `runId`일 때만 `retrying{retryAt: now}`로 바꾼다. `now`는
  `Clock.currentTimeMillis`(175).
- `stop`(278-287): `runId`를 주지 않으면 무엇이든 `stopped{reason}`로 둔다.
- 쓰기는 `writing`(한 transaction 안에서 읽고 바꾼다), 읽기는 `reading`. 오류는 `WorkflowExecutionFailed{operation}`.
- `retrying`의 `retryAt` 설명: `packages/memory-agent/src/workflow/contracts.ts:526-530`
  ("the time of the provider retry it was waiting for, or the restart itself").
- **`retryAt`은 화면도 읽는다**: `apps/agent/app/entry/chat/workflow-panel.tsx:372`, `apps/agent/app/entry/session/run-notice.ts:63`.
  `retryAt`을 옮기면 화면은 가장 최근 재시작 시각을 보인다. 이것이 맞는 뜻이므로 화면은 고치지 않는다(범위 밖).

### 진척을 셀 때 쓰는 표 (DB 변경 없음)

- `chat_runs(run_id, thread_id, status, started_at, ..., saved_steps, continues_cut)`(migrations.ts 약 1428-1442, 1294-1299).
  `started_at`은 `RunStore.startRun`이 `Clock.currentTimeMillis`로 쓴다(`loop/store.ts:528`). `retryAt`도 같은 시계
  (`execution.ts:175`)이고, 테스트도 실제 시계를 쓴다(`tests/support/test-env.ts:130-135`). **확인됨.**
- `startRun`은 `ON CONFLICT(run_id) DO NOTHING`(`store.ts:528-535`)이라 같은 run id로 다시 이어 간 run은 옛 `started_at`을
  지닌다. 그런 run의 단계는 이 진척에 잡히지 않는다(알려진 빈 곳. 멈추는 쪽으로 틀리므로 그대로 둔다).
- `kanban_card_runs(run_id, goal_instance_id, card_id, attempt_no, trace_attempt_id, created_at)`(migrations.ts 약 2907-2916).
  카드 배달은 agent가 도구를 부르기 전에 `CardAttempts.registerRun`(`kanban/card-attempts.ts:446-455`)으로 이 행을 쓴다.
  부르는 곳은 `kanban/card-queue.ts:215`이고, run id는 `handle.chatRunId`(`kanban/subagent-card-agent.ts:449`)다.
  그 run의 `chat_runs` 행은 `runChat`이 쓴다(`subagents/subagents.ts:857`).
- 선례: `workflow/` 안에서 다른 영역의 표를 읽는 곳이 이미 있다. `workflow/board.ts:131`은 `kanban_goals`를,
  `workflow/workflow.ts:679`와 `workflow/run-bindings.ts:51`은 `chat_runs`를 읽는다. `src/workflow/README.md:85`가
  `workflow.ts`가 조회하는 표를 적어 둔다. 그러니 진척 query를 `execution.ts`에 둔다.

### 테스트

- `packages/memory-agent/tests/agents/restart-continuation.test.ts:176-214`
  "a Goal whose continuation the next restart cut again is not continued again"(`710e540e`): `executingSession`으로
  Goal을 만들고, 실패한 Goal run 행을 넣고, `execution.start` → `afterRestart`로 `retrying`을 만든 뒤 `env.reopen`.
  `stopped(run_failed)`와 run이 늘지 않음을 본다. **이 테스트는 뜻 그대로 남아야 한다(진척 없음 → 멈춤).**
- `packages/memory-agent/tests/workflow/execution.test.ts`: workflow 실행 테스트 파일. Step 1의 단위 테스트를 여기에 둔다.
- board 호출을 기다리게 만드는 본보기는 `packages/memory-agent/tests/agents/cut-retry.test.ts:113-140`(`boardCallWaiting`)이다.
  `CardAttempts.registerGoal`과 `recordPlanner(..., Option.some(["outcomes_open"]))`를 쓴다.
  board 호출이 어느 run에 배달됐는지는 같은 파일 231-260처럼 `orchestrator_notifications.delivered_run_id`로 본다.
- 도우미: `src/testing/kanban.ts`의 `executingSession`(388-415, `goalInstanceId`를 준다), `card`(354).
- **주의(비결정성)**: `env.reopen` 뒤에는 시작 코드가 `startBoard`로 실제 board를 돌린다(chat.ts 약 3397-3403, 3548-3552).
  그 카드 run이 단계를 저장하고 planner가 run을 더할 수 있다. 그래서 에이전트 테스트는 **reopen 직후의 판단만**
  본다(`retrying`이 남았는지, `retryAt`이 옮겨졌는지). 두 번 이어지는 판단, 진척이 없을 때의 판단은 단위 테스트로 본다.

## Commands you will need

```
# Step 0: worktree 준비 (실행자 worktree에서 한 번)
BASE=$(git rev-parse HEAD)          # 기록해 둔다. ratchet --base와 모든 diff는 이 값으로 (7c676cf0이 아니다)
vp install && vp config && git checkout -- AGENTS.md   # vp config가 AGENTS.md를 다시 쓴다
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/  # 테스트가 native 색인을 찾으면

vp run memory-agent#typecheck
vp run agent#typecheck
vp lint                                   # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts tests/agents/restart-continuation.test.ts
```

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
  `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable 금지, `unknown`을 피한다.
- Effect v4 방식, 태그 있는 오류, `Match.exhaustive`. 줄바꿈만 바꾸는 편집 금지. 코드 주석은 영어로.
- 재시도 횟수나 시간 한도, 새 숫자 상수를 만들지 않는다.
- DB 표나 열을 더하지 않는다(필요해 보이면 STOP).
- 테스트를 고칠 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고(`git log -S`) commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 빈 줄 뒤 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  `git add -A`, `git commit -a`, `--no-verify`, `git stash` 금지. push, merge 하지 않는다.

## Scope

- **In**: `packages/memory-agent/src/workflow/execution.ts`, `packages/memory-agent/src/workflow/contracts.ts`(`retrying`
  설명 주석만), `packages/memory-agent/src/agent/chat.ts`(위 두 곳과 그 주석), `packages/memory-agent/tests/workflow/execution.test.ts`,
  `packages/memory-agent/tests/agents/restart-continuation.test.ts`, `packages/memory-agent/src/workflow/README.md`,
  `docs/decisions.md`(아래 Step 3).
- **Out**: 카드 사다리·검증자·충돌 해결자(다른 계획), 서브에이전트, `kanban/**` 소스, DB migration, 화면(`apps/agent/**`,
  `retryAt`을 읽는 두 곳 포함), `plans/**`.

## Steps

### Step 1: `WorkflowExecution`이 재시작마다 `retrying`의 진척을 보고 이어 갈지 정한다

1. `execution.ts`에 메서드 하나를 더한다. 이름 예: `restartedAgain(sessionId, goalInstanceId)`.
   `goalInstanceId: string | null`이고, 부르는 쪽이 `Workflows.goalInstanceId(sessionId)`로 준다. null이면 카드 run 조건은
   빠진다. `writing` 한 transaction 안에서:
   - `read(sessionId)`가 `retrying`이 아니면 그대로 돌려준다.
   - 진척 query(아래)를 `previous.retryAt`으로 돌린다.
   - 진척이 있으면 `cases.retrying.make({ ...Struct.pick(previous, executionKeys), retryAt: now })`로 저장한다
     (`now`는 transaction 밖에서 `Clock.currentTimeMillis`로, `afterRestart`처럼).
   - 없으면 `cases.stopped.make({ reason: "run_failed" })`로 저장한다.
   - 저장한 상태를 돌려준다.

   진척 query는 SqlSchema `findOne`을 쓴다. 결과 Schema는 `execution.ts` 안에 따로 둔다(예: `Schema.Struct({ value: Schema.Int })`).
   kanban의 `NumberRow`를 import하지 않는다.

   ```sql
   SELECT EXISTS (
     SELECT 1 FROM chat_runs r
     WHERE r.started_at >= ${retryAt} AND r.saved_steps > 0
       AND (r.thread_id = ${sessionId}
         OR r.run_id IN (SELECT c.run_id FROM kanban_card_runs c
           WHERE c.goal_instance_id = ${goalInstanceId}))
   ) AS value
   ```

   (`goalInstanceId`가 null이면 `c.goal_instance_id = NULL`은 참이 되지 않으니 그대로 넘겨도 된다.)
   doc 주석에 "진척 = `retryAt` 이후 시작한, 대화나 그 Goal 카드의 run이 단계를 저장했다(decisions.md "끊긴 실행은
   사람에게 묻지 않고 이어 간다")"를 영어로 적는다.

2. `contracts.ts:526-529`의 `retrying` 주석을 고친다: `retryAt`은 provider 재시도 시각, 또는 Goal을 마지막으로 이어
   가기로 정한 시작의 시각이고, 다음 시작은 그 뒤의 진척만 본다. (지금 주석의 "before it ran any tool"은 054 이후 틀린
   말이다. 함께 고친다.)
3. 단위 테스트를 `tests/workflow/execution.test.ts`에 둔다. 아래 네 개의 이름 붙은 사례다. 테스트 파일의 기존 서비스
   읽기 방식을 따른다. 값은 SQL로 정한다: `workflow_executions.retry_at`, `chat_runs.started_at`, `saved_steps`,
   `kanban_card_runs` 행. 또는 두 호출 사이에 2 millis를 기다린다. **`retryAt`이 커졌다고 단언하지 않는다.** 옮겨졌는지는
   SQL로 정한 옛 값과 다르다는 것으로 본다.
   - **"progress keeps the Goal retrying and moves retryAt"**: `retry_at = 1000`인 `retrying` Goal에서, 지금 Goal instance의
     카드 run(`kanban_card_runs` 행과 같은 `run_id`의 `chat_runs` 행, `started_at = 1000`, `saved_steps = 1`)이나 대화
     자신의 run(`thread_id = sessionId`)이 있으면 결과는 `retrying`이고 `retryAt !== 1000`이다. 이어서 같은 메서드를 한 번 더
     부르면 그사이 run이 없으니 `stopped(run_failed)`다. 진척이 멈추면 끝나는지 본다.
   - **"no progress stops the Goal"**: run이 없거나, `retryAt` 뒤에 시작한 카드 run이 `saved_steps = 0`이면
     `stopped(run_failed)`다.
   - **"progress before retryAt is not counted"**: `saved_steps = 1`이지만 `started_at < retry_at`이면 `stopped(run_failed)`다.
     다른 Goal instance의 카드 run도 세지 않는다.
   - **"an execution that is not retrying is unchanged"**: `ready`나 `running`이면 그대로 돌려주고 저장하지 않는다.

**Verify**:

```
vp run memory-agent#typecheck
vp lint
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts tests/agents/restart-continuation.test.ts
```

기대: typecheck·lint 0, 테스트 전부 통과(710e540e 테스트 포함. chat.ts는 아직 그대로다).

**Commit**: `feat(workflow): 재시작에 다시 끊긴 Goal의 진척을 카드 run까지 보고 이어 갈지 정한다`

### Step 2: 시작할 때 진척을 보고, `retrying` 동안에도 planner를 부른다

1. `chat.ts:3476-3487`의 `execution.stop(sessionId, "run_failed")`를
   `execution.restartedAgain(sessionId, yield* workflows.goalInstanceId(sessionId))`로 바꾼다(필요한 Effect 꼴로 맞춘다).
   오류는 지금처럼 `logFailure`로 남긴다(문구는 `"Retrying Goal not checked"` 정도로). 위치는 그대로(이번 시작이 끊은
   Goal run의 `afterRestart`보다 **먼저**). 주석을 새 규칙으로 고친다: 앞선 시작이 둔 `retrying`은 그 뒤 대화나 그
   Goal의 카드 run이 단계를 저장했으면 이어 가고(`retryAt`을 이번 시작으로), 아니면 멈춘다.
2. `chat.ts:3405-3406`의 `// A retrying Goal run continues only through its Plan's board, above.`와
   `if (restarted && retrying) return;`을 없앤다. `nextAutomatic`이 고르게 둔다. 그 위 3393-3396 주석에서 `retrying`을
   말하는 부분이 맞지 않게 되면 함께 고친다. 왜 안전한지 주석 한 줄: 재시작에 끊긴 Goal run을 새 run으로 이어 가는
   `cut: restart`는 execution이 `idle`일 때만 고른다(`continuesFrom`).
3. 에이전트 테스트(`restart-continuation.test.ts`, 710e540e 테스트 옆에 같은 꼴로). reopen 직후의 판단만 본다(위
   "주의(비결정성)").
   - **(a)** `retrying`이 된 뒤 지금 Goal instance의 카드 run이 단계를 저장했다. `kanban_card_runs`에 행 하나를 넣는다.
     같은 `run_id`의 `chat_runs` 행도 넣는다: `thread_id`는 카드 thread 아무 값, `status='completed'`,
     `started_at = <execution.get으로 읽은 retryAt>`, `saved_steps = 1`. 그다음 `env.reopen`한다.
     기대: execution이 `retrying`이고, `retryAt`이 앞 값과 다르다.
   - **(b)** 대화 자신의 run(`thread_id = sessionId`)이 `retryAt` 뒤에 단계를 저장했다 → reopen 직후 `retrying`이고 `retryAt`이
     옮겨졌다.
   - **(f)** `retrying`인 Goal에서 board 호출이 기다리면 planner run이 시작된다. `executingSession`으로 시작한다.
     `CardAttempts.registerGoal`을 부르고, `recordPlanner(..., { rounds: 0, met: 0, situation: "s-1" }, Option.some(["outcomes_open"]))`로
     board 호출을 남긴다(`cut-retry.test.ts:113-140` 본보기).
     Goal run 행을 넣고 `execution.start`와 `afterRestart`로 `retrying`을 만든 뒤 `env.reopen`한다.
     기대: 대화의 `chat_runs`가 **2 이상**이다(`until`로 기다린다). situation `"s-1"`의 board 호출은 `delivered_run_id`가
     채워지고, 그 run의 `started_at`이 reopen 전 `retryAt`보다 뒤다.
   - 기존 710e540e 테스트(진척 없음 → 멈춤)는 바꾸지 않고 통과해야 한다.
   - 기존 테스트 전부(특히 `async-subagents.test.ts`, `cut-retry.test.ts`, `card-cut-retry.test.ts`)가 통과해야 한다.

**Verify**:

```
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/workflow tests/chat src/kanban
```

기대: 전부 통과. `async-subagents.test.ts`의 "a child continued after a restart wakes the parent…"는 부하에서 가끔
timeout이 나는 알려진 flaky다. 실패하면 그 파일만 따로 돌려 통과하는지 보고 보고에 적는다.

**Commit**: `fix(agent): 재시작에 다시 끊긴 Goal은 카드 진척이 있으면 이어 가고, retrying 동안에도 planner를 부른다`

### Step 3: 문서

1. `docs/decisions.md` 약 6511-6513(`retrying`인 Goal은 run 없이 board로만 이어 가므로 …(2026-12-05))을 새 규칙으로
   바꾼다(옛 문장을 지우지 말고 끝에 "(2026-12-05 수정, 계획 062)"로 고친 규칙을 잇는다): 앞선 시작이 둔 `retrying`이
   다음 시작까지 남아 있으면, 그 시작은 그사이(`retryAt` 이후) 대화의 run이나 지금 Goal 카드 agent의 run이 단계를
   하나라도 저장했는지 본다. 저장했으면 이어 가고 `retryAt`을 그 시작으로 옮긴다. 아니면 `stopped`(`run_failed`).
   `retrying` 동안에도 board가 부르는 planner run과 알림 run은 돈다. 검증자·충돌 해결자·서브에이전트 run은 세지 않는다.
2. `packages/memory-agent/src/workflow/README.md`:
   - 30행의 `WorkflowExecution` 설명에 새 메서드와 규칙 한 구절을 더한다.
   - 86행 근처 `execution.ts`의 SQLite 줄(또는 85행의 조회 표 목록)에 `execution.ts`가 `chat_runs`와 `kanban_card_runs`를
     조회한다고 더한다.

**Verify**: `vp lint`, `git diff $BASE --stat -- docs packages/memory-agent/src/workflow/README.md`가 문서 둘만.

**Commit**: `docs(workflow): 재시작에 다시 끊긴 Goal의 진척 규칙을 적는다`

## Test plan

- 단위(`tests/workflow/execution.test.ts`, Step 1): 위 네 사례. 값은 SQL로 정하고, `retryAt`이 커졌다고 단언하지 않는다.
- 에이전트(`tests/agents/restart-continuation.test.ts`, Step 2): (a)(b)(f). reopen 직후의 판단만 본다. 본보기는 같은 파일
  176-214와 `cut-retry.test.ts`.
- 기존: 710e540e 테스트는 바꾸지 않고 통과.

## Done criteria

- 두 Verify가 통과한다(알려진 flaky는 따로 돌려 통과).
- `rg --hidden -g '!.git' -g '!node_modules' -n "if \(restarted && retrying\) return" packages/memory-agent/src`가 아무것도
  내지 않는다.
- `rg --hidden -g '!.git' -g '!node_modules' -n "restartedAgain" packages/memory-agent/src`가 `execution.ts`와 `chat.ts`를 낸다
  (이름을 바꿨으면 그 이름으로).
- `git diff $BASE --stat -- packages/memory-agent/src/db`가 비어 있다(DB 변경 없음).
- `ratchet check --base $BASE --head HEAD --color never; echo $?`가 `0`을 낸다.
- `git rev-list --count $BASE..HEAD`가 `3`이다.

## STOP conditions

- `retrying`인 Goal의 planner 후속 run(`InternalFollowup.kanban`)이 시작 단계에서 거절된다(예: 054의 admission
  `run_in_progress`·`run_active`가 끊긴 Goal run 때문에 막는다). 거절을 풀려면 admission을 고쳐야 하면 Step 2의 2를
  하지 말고 보고한다.
- `if (restarted && retrying) return;`을 없애자 기존 테스트가 "Goal run이 끊긴 뒤 새 Goal run이 이어 가기로 시작됐다"는
  식으로 실패한다(즉 `continuesFrom` 말고도 `retrying`에서 Goal run을 다시 시작하는 길이 있다).
- 진척을 세려면 새 열·표가 필요하다.
- Drift check의 두 줄이 없다(공백 차이나 ±3줄은 drift가 아니다).

## Maintenance notes

- 카드 검증자·충돌 해결자의 바깥 원인 끊김을 사다리에서 빼는 계획(059 빚 (4))이 그 run들을 Goal 진척에 넣고 싶어지면
  이 query 하나에 thread 조건을 더하면 된다.
- 059 빚 (1)(카드 agent가 run을 등록하기 전에 죽는 일이 되풀이됨)은 `kanban_card_runs` 행이 없으니 이 진척에도 잡히지
  않는다. 둘은 독립이다.
- `retryAt`의 뜻이 "마지막으로 이어 가기로 정한 시각"이 된다. 화면 두 곳
  (`apps/agent/app/entry/chat/workflow-panel.tsx:372`, `apps/agent/app/entry/session/run-notice.ts:63`)은 이제 가장 최근
  재시작 시각을 보인다. 이것이 맞는 뜻이다. 나중에 `retryAt`을 대기 시각으로 쓰는 코드를 더하면 이 뜻과 겹치지 않게 한다.
- 알려진 빈 곳: `startRun`이 `ON CONFLICT DO NOTHING`(`store.ts:528-535`)이라 같은 run id로 다시 이어 간 run은 옛
  `started_at`을 지녀 그 단계가 세지지 않는다. 멈추는 쪽으로 틀리므로 받아들인다.
- planner run이 재시작마다 단계 하나씩만 저장해도 Goal은 계속 이어 간다. 재시작을 넘어서만 생기는 일이라 받아들인다.
- 검토 때 볼 것: 이번 시작이 만든 `retrying`(이번 시작이 끊은 Goal run)이 `restartedAgain`에 걸려 멈추지 않는지 — 순서가
  바뀌면 모든 재시작 Goal이 멈춘다.

## Report back

commit hash 셋, Verify 결과(통과 수, flaky 여부), 진척 query를 둔 곳과 이름, `retrying`에서 planner run이 실제로 도는지
본 테스트 이름, 계획과 달리 한 것, 확인하지 못한 것을 적는다. 확인하지 못한 것에는 다음이 들어간다:

- 실제 재시작 두 번 사이의 카드 실행
- 검증자 run을 세지 않음
- 같은 run id로 이어 간 run의 `started_at` 빈 곳
