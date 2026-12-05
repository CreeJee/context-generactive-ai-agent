# Plan 061: agent가 run을 남기기 전에 끊긴 카드 재배달도 진행 규칙으로 멈춘다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작할 때 기록**: `BASE=$(git rev-parse HEAD)`. 아래의 diff와 ratchet은 모두 `$BASE`를 쓴다(`7c676cf0`이나
> `HEAD~N`을 쓰지 않는다. 그 뒤에 `plans/`만 바꾼 commit `a7d43cf9`가 있다).
>
> **Drift check (먼저 실행)**:
> `git diff --stat 7c676cf0..HEAD -- packages/memory-agent/src/kanban packages/memory-agent/src/db/migrations.ts packages/memory-agent/src/loop/store.ts`
> 바뀐 파일이 있으면 아래 "Current state" 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP. 공백 차이나 ±3행의
> 줄 번호 차이는 drift가 아니다.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: MED (카드가 사람 없이 다시 도는 길의 끝을 바꾼다. DB 열 2개 추가)
- **Depends on**: 059 (merge `ae20bcdf`)
- **Category**: bug (059가 남긴 빚 (1))
- **Planned at**: commit `7c676cf0`, 2026-12-05

## Why this matters

계획 059가 카드 큐의 배달 한도(`cardDeliveryLimit = 3`)를 없앴다. 그 대신 "끊긴 일을 이어 가던 시도가 진행 없이
또 끊기면 멈춘다"는 진행 규칙이 끝없는 재배달을 막는다. 그런데 이 규칙은 카드 agent가 **run을 등록하고 그 run의
`chat_runs` 행이 생긴 뒤에만** 작동한다. 배달이 시작된 뒤 agent의 run이 기록되기 전에(설정 읽기, worktree lease,
`runAttempt`의 attempt 만들기, `register`와 `startRun` 사이) 프로세스가 죽으면, 다음 배달은 앞선 배달을 모르고
처음처럼 돈다. 그 자리에서 죽는 일이 되풀이되면(예: 그 카드의 worktree lease가 네이티브 crash를 낸다) 같은 queue
항목이 서버가 뜰 때마다 끝없이 다시 배달된다. 3번 한도가 막던 길이다. 다시 배달되는 원인은 crash만이 아니다.
`persisted-queue-store.ts:108-123`의 `settlementOf`는 handler가 interrupt만으로 끝나면 `Release`, 그 밖의 실패(결과
기록 실패, 저장소 실패)는 `Retry`로 같은 항목을 다시 낸다. 이 계획의 멈춤은 그 모든 다시 배달에 같다. 이 계획은 횟수 한도를 되살리지 않고, 같은
진행 규칙을 "run을 남기지 못한 배달"에도 적용한다.

## 정한 것 (바꾸지 않는다)

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"(6326행부터)에서 사용자가 정한 것:

> - 재시도를 횟수로 끊지 않는다. 원인(바깥 원인만 자동)과 진행(지난번보다 나아가지 못하고 같은 자리에서 다시
>   끊기면 멈추고 부모 대화에 실패로 알림)으로 가른다.
> - 진행은 대화에 저장된 단계 수로 잰다 (2026-12-04). 바깥 원인으로 끊긴 run을 다시 돌린 시도가 지난 시도보다
>   단계를 하나도 더 저장하지 못하고 끊기면 멈추고 실패로 알린다. … 잠깐 기다렸다 한 번 더 보내고, 또 끊기면
>   멈춘다. 횟수나 시간 한도를 두지 않는다
> - 카드는 바깥 원인으로 끊긴 것만 이 규칙으로 이어 간다 (2026-12-04). … 큐 배달의 3번 한도는 없앤다.

이 계획의 규칙(검토자가 정함):

1. 한 attempt의 **첫 배달**이 끊기면(재시작) 다음 배달은 언제나 이어 간다. 첫 배달은 "이어 가던 시도"가 아니므로
   진행을 따지지 않는다. 지금과 같다.
2. **다시 배달된 배달**이 끊겼는데(crash, 결과 기록 실패, 저장소 실패 어느 것이든) 그 배달이 run을 남기지 못했으면(등록한 run이 없거나, 등록한 run의 `chat_runs`
   행이 없으면) 진행이 없던 것이다. 그 다음 배달은 agent를 부르지 않고
   `Failed { failure: Agent { code: "not_started" } }`로 끝난다. 이 결과는 지금의 agent 실패처럼 사다리에 들어간다
   (다시 함 → 기다렸다 다시 함 → 계획 다시 짜기 → 사람에게 묻기). 사다리는 이미 끝이 있다.
3. 다시 배달된 배달이 run을 남겼으면 지금처럼 card agent가 그 run의 `madeProgress`로 가른다
   (`subagent-card-agent.ts:387-404`, 바꾸지 않는다).
4. 결과 종류의 선택 이유: 059는 "진행 없이 또 끊기면 그때는 지금의 agent 실패로 사다리에 들어간다"로 정했다.
   `CutOff`는 진행한 바깥 끊김에만 쓰고(사다리 밖), `blocked`(사람에게 바로)는 사다리를 건너뛴다. 그래서 `Agent`
   실패다. code는 run이 시작조차 못 했으므로 `not_started`(이미 있는 값, `runAttempt`가 register 실패로 null을
   돌려줄 때 쓰는 값)를 쓴다. 새 code를 만들지 않는다.
5. 횟수를 세지 않는다. attempt 행에 "지금 배달이 첫 배달인지 다시 배달인지"와 "그 배달이 등록한 run"만 남긴다.

## Current state

- `packages/memory-agent/src/kanban/card-queue.ts` — 카드 큐. `deliver`(167행부터)가 한 배달을 돌린다. `handleCardRun`
  (261행 근처)이 기록된 결과가 있으면 돌려주고 없으면 `deliver`. 큐 factory는 카드 큐에 배달 한도를 두지 않는다
  (131행 `maxAttempts: Number.MAX_SAFE_INTEGER`).

  ```
  // card-queue.ts:177-189
  if ((yield* workflows.goalInstanceId(payload.sessionId)) !== payload.goalInstanceId)
    return CardAttemptOutcome.cases.Superseded.make({});
  const goal = yield* attempts.goal(payload.goalInstanceId);
  const card = (yield* workflows.get(payload.sessionId)).plan?.steps.find(
    (step) => step.id === payload.cardId,
  );
  if (Option.isNone(goal) || !goal.value.active || card?.status !== "in_progress")
    return CardAttemptOutcome.cases.Stopped.make({ cardStatus: card?.status ?? null });
  const continuation = yield* attempts.hasRuns(payload.goalInstanceId, payload.cardId);
  const previousRun = Option.map(
    yield* attempts.lastRun(payload.goalInstanceId, payload.cardId),
    ({ runId, attemptNo }) => ({ runId, redelivered: attemptNo === payload.attemptNo }),
  );
  ```

  그 뒤 `workspace.lease(cardRef)`(worktree), `agent.run({... register: (run) => attempts.registerRun(key, run) })`.
  `deliver`의 끝(198-255행)은 이렇다:

  ```
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worktree = yield* workspace.lease(cardRef);
      ...
    }),
  ).pipe(
    Effect.catchTag("CardWorktreeFailed", (failure) =>
      failure.pipe(worktreeFailure, failedWith, Effect.succeed),
    ),
    // The lease is closed: a Goal that ended while the card ran left its worktree to this delivery.
    Effect.tap(() => janitor.settleDelivered(payload.goalInstanceId, payload.cardId)),
  );
  ```

  `cardQueueFactoryLayer`의 doc(113-121행):

  ```
  /**
   * PersistedQueueFactory for the owner: the card queue gets its gate and no delivery limit, other
   * queues are made as the store makes them. A handler's own failure completes the attempt instead
   * of retrying it, so only a crash and a failure to record the result deliver an item again. A
   * delivery after a crash goes on with the run the crash cut off only while that run got somewhere
   * (`CardAgentRun.previousRun`); otherwise the card climbs its ladder (decisions.md "끊긴 실행은
   * 사람에게 묻지 않고 이어 간다", 2026-12-04). An item whose payload cannot be read is still
   * dead-lettered.
   */
  ```

- `packages/memory-agent/src/kanban/card-attempts.ts:451-462` — `registerRun`은 `kanban_card_runs`에만 적는다.

  ```
  /** Names an agent run a delivery started, before the agent can do anything. */
  registerRun: Effect.fn("CardAttempts.registerRun")(function* (
    key: CardAttemptKey,
    run: { readonly runId: string; readonly traceAttemptId: string | null },
  ) {
    const at = yield* now;
    yield* sql`INSERT OR IGNORE INTO kanban_card_runs
        (run_id, goal_instance_id, card_id, attempt_no, trace_attempt_id, created_at)
        VALUES (${run.runId}, ${key.goalInstanceId}, ${key.cardId}, ${key.attemptNo},
          ${run.traceAttemptId}, ${at})`.pipe(Effect.mapError(failed("run")));
  }),
  ```

  `lastRun`(473행)은 카드의 모든 attempt 가운데 가장 늦게 등록된 run을 준다. 그래서 다시 배달된 배달이 run을 남기기
  전에 죽으면, 다음 배달의 `previousRun`은 그 전 배달의 run(진행 있음)을 가리키고 멈추지 않는다.

- `packages/memory-agent/src/kanban/subagent-card-agent.ts:387-404` — 지금의 멈춤은 run이 있을 때만이다.

  ```
  const previous = yield* Option.match(run.previousRun, {
    onNone: () =>
      Effect.succeed(Option.none<{ stored: StoredRun; redelivered: boolean }>()),
    onSome: ({ runId, redelivered }) =>
      Effect.map(
        runStore.run(runId),
        Option.map((stored) => ({ stored, redelivered })),
      ),
  });
  // A restart cut this attempt's earlier delivery off. One that went on with a cut run
  // and saved no step is not run again: the card climbs its ladder.
  if (
    Option.exists(
      previous,
      ({ stored, redelivered }) => redelivered && !madeProgress(stored),
    )
  )
    return failed("failed");
  ```

  `runStore.run`이 `None`(등록은 했지만 `chat_runs` 행이 없음)이면 멈추지 않는다.

- 서브에이전트 서비스의 `runAttempt`(`packages/memory-agent/src/subagents/subagents.ts:1583-1640`)는 `namedAttempt`
  → `register(handle)` → `launch(...)` 순서다. `chat_runs` 행은 `launch` 안에서 생긴다. 그래서 등록과 `chat_runs` 행
  사이에도 틈이 있다. **사실**: `register`는 transaction 밖에서 불린다(`subagents.ts:1615`, `yield* register(handle)`).

- `packages/memory-agent/src/loop/store.ts:119-130` — 진행의 정의(바꾸지 않는다).

  ```
  export const madeProgress = (run: StoredRun) => !run.continuesCut || run.savedSteps > 0;
  export const retriedAfter = (run: StoredRun) => cutOutside(run) && madeProgress(run);
  ```

- 표 `kanban_card_attempts`(`src/db/migrations.ts:2890-2902`에서 만들고 뒤 migration이 고침): 키
  `(goal_instance_id, card_id, attempt_no)`, `outcome_json`, `handled`, `queue_item_id` 등. **사실**: `chat_runs`도 같은
  DB에 있다(같은 migration 목록, `migrations.ts:1297`의 `ALTER TABLE chat_runs`). `kanban_card_runs`(`migrations.ts:2907-2916`)는
  `chat_runs`에 FK가 없다. 그래서 등록된 run id가 `chat_runs`에 없을 수 있다.
- `reopen`(`card-attempts.ts:553-558`)은 사람이 dead-letter된 attempt를 다시 넣을 때(`orchestrator.ts:1574`) 그 attempt를
  다시 연다:

  ```
  reopen: Effect.fn("CardAttempts.reopen")(function* (key: CardAttemptKey) {
    const at = yield* now;
    yield* sql`UPDATE kanban_card_attempts SET handled = 0, outcome_json = NULL, updated_at = ${at}
        WHERE goal_instance_id = ${key.goalInstanceId} AND card_id = ${key.cardId}
          AND attempt_no = ${key.attemptNo}`.pipe(Effect.mapError(failed("attempt")));
  }),
  ```

- 카드가 done이 되면 사다리의 `failureStreak`는 0으로 돌아간다(`orchestrator.ts:631-636`). 테스트는 done 전에 본다.
- 마지막 migration은 `runProgressMigration`(`migrations.ts:1292`, 목록의 3633행 근처). 새 migration은 그 뒤 배열 끝에.
- `AgentFailureCode`(`src/kanban/failures.ts:41-48`): `model_selection_required | not_started | failed | cancelled |
  unavailable`.
- 테스트 본보기:
  - `src/kanban/orchestrator.test.ts:483` "delivers a card again after its owner died during its third delivery" —
    `openOwner(fixture, agent, crashedScope)`로 owner를 열고 scope를 닫아 crash를 흉내 낸다. 그 테스트의 가짜 agent는
    `register`를 부르지 않는다. **이 테스트는 이 계획 뒤에도 그대로 통과해야 한다**(첫 배달의 끊김은 이어 간다).
  - `tests/agents/card-cut-retry.test.ts` — 실제 card agent의 `previousRun` 규칙. 바꾸지 않는다.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
  `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable 금지, `unknown` 피하기. Effect v4, 태그 유니온, `Match`.
- 숫자 상수나 횟수 정책을 새로 만들지 않는다. 줄바꿈만 바꾸는 편집 금지. 코드 주석은 영어로.
- 새 migration은 배열 끝에만. 이미 적용된 migration은 고치지 않는다.
- 테스트를 고치거나 지울 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고 commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다. `git add -A`, `git commit -a`, `--no-verify` 금지. 자기 파일만 `git add <path>`.

## Commands you will need

worktree를 처음 열었으면 먼저(저장소 루트에서):

```sh
vp install && vp config && git checkout -- AGENTS.md
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/  # 테스트가 native vector를 찾지 못하면
```

| 목적        | 명령 (저장소 루트)                                                                                                                          | 성공      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 타입 (엔진) | `vp run memory-agent#typecheck`                                                                                                             | exit 0    |
| 타입 (앱)   | `vp run agent#typecheck`                                                                                                                    | exit 0    |
| lint        | `vp lint`                                                                                                                                   | 오류 0    |
| 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts` | 모두 통과 |
| ratchet     | `ratchet check --base $BASE --head HEAD --color never; echo $?`                                                                             | `0`       |

## Scope

**In scope**

- `packages/memory-agent/src/db/migrations.ts` (끝에 migration 하나)
- `packages/memory-agent/src/kanban/card-attempts.ts` (`startDelivery`, `registerRun`, `reopen`)
- `packages/memory-agent/src/kanban/card-queue.ts` (`deliver`, 위쪽 주석)
- `packages/memory-agent/src/kanban/orchestrator.test.ts` (새 테스트, 기존 requeue 테스트에 확인 한 줄)
- 마이그레이션 스키마 검사가 있으면 그 기대값(`assertDatabaseSchema` 등. `rg -n "kanban_card_attempts" packages/memory-agent/src packages/memory-agent/tests`로 찾는다)
- 문서: `docs/decisions.md`(한 항목), `packages/memory-agent/src/kanban/README.md` 69행, `docs/kanban-orchestration.md`의 큐 절(있으면)

**Out of scope** (건드리지 않는다)

- `subagent-card-agent.ts`의 `previousRun` 규칙과 `failedRun`/`CutOff` — run이 있을 때의 판단은 그대로 둔다.
- `src/loop/store.ts`의 `madeProgress`/`retriedAfter` 정의.
- 큐 factory의 `maxAttempts`, dead-letter 길(읽지 못하는 payload).
- `orchestrator.ts`의 `failCard`와 사다리.
- 검증자·충돌 해결자(다른 계획), 서브에이전트(`src/subagents/**`).
- `plans/**`.

## Steps

### Step 1: attempt 행에 배달 표시를 남기고, 진행 없는 다시 배달을 멈춘다

1. migration(배열 끝, 이름 예: `cardDeliveryMigration`, 위쪽 `export const`로 두고 `runProgressMigration`처럼 목록에
   넣는다):

   ```sql
   -- decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다": a card delivery that went on with a
   -- delivery a crash cut off and left no run of its agent got nowhere; the next delivery of the
   -- attempt does not run it again. delivery: whether the latest delivery started was the first of
   -- the attempt or a delivery again. delivery_run_id: the agent run that delivery registered.
   ALTER TABLE kanban_card_attempts ADD COLUMN delivery TEXT CHECK (delivery IN ('first', 'again'));
   ALTER TABLE kanban_card_attempts ADD COLUMN delivery_run_id TEXT;
   ```

   옛 행은 `delivery = NULL`이다. 지금 돌던 attempt는 다음 배달을 첫 배달로 본다(한 번 더 이어 간다). 그것으로 됐다.

2. `card-attempts.ts`:
   - `registerRun`이 `kanban_card_runs`에 넣는 것과 같은 transaction에서
     `UPDATE kanban_card_attempts SET delivery_run_id = ${run.runId}, updated_at = ${at} WHERE <키>`를 한다
     (`sql.withTransaction`).
   - 새 메서드 `startDelivery(key: CardAttemptKey)`: 앞선 배달을 읽고 이번 배달을 적은 뒤 결과를 돌려준다.
     결과는 태그 유니온(`Data.taggedEnum` 또는 이 파일의 `Schema.TaggedUnion` 방식에 맞춘다):
     - `First` — `delivery IS NULL`. `delivery = 'first', delivery_run_id = NULL`로 적는다.
     - `Again` — `delivery = 'first'`, 또는 `delivery = 'again'`이고 `delivery_run_id`가 있고 그 run의 `chat_runs`
       행이 있다. `delivery = 'again', delivery_run_id = NULL`로 적는다.
     - `Stalled` — `delivery = 'again'`이고 `delivery_run_id`가 NULL이거나 그 run의 `chat_runs` 행이 없다. 아무것도
       적지 않는다.

     읽기는 한 SQL로: `SELECT a.delivery, a.delivery_run_id, r.run_id AS stored_run FROM kanban_card_attempts a
     LEFT JOIN chat_runs r ON r.run_id = a.delivery_run_id WHERE <키>`. 읽기와 쓰기는 한 transaction에서. 행 디코드는
     이 파일의 `rows(...)`·`Schema.Struct` 방식을 따른다(`CardRunRow`, 181행). 오류는 `failed("attempt")`.
     주석에 왜 `chat_runs`를 읽는지 쓴다: 등록과 run 기록 사이에서 끊긴 배달도 run을 남기지 못한 것이다. 또 이
     표시는 crash, 결과 기록 실패, 저장소 실패로 다시 배달된 모든 경우에 같다고 쓴다.

   - `reopen`의 UPDATE에 `delivery = NULL, delivery_run_id = NULL`을 더한다. 사람이 다시 넣은 attempt는 첫 배달부터
     새로 간다.

3. `card-queue.ts`의 `deliver`: `Stopped` 확인(184행) 바로 뒤, `hasRuns`/`lastRun`/`workspace.lease`보다 **앞에서**
   `const delivery = yield* attempts.startDelivery(key);`를 부른다. 그 뒤 지금의 `Effect.scoped(...)` 본문을 상수
   (예: `const run = Effect.scoped(...)`)로 두고, `Match.valueTags`로 고른 effect에 **지금의 `.pipe(catchTag, tap(janitor))`를
   그대로** 붙인다. `Stalled`도 janitor tap을 지난다(Goal이 그 사이 끝났으면 남은 worktree를 같은 길로 치운다).

   ```
   return yield* Match.valueTags(delivery, {
     // A delivery again that left no run of its agent got nowhere: the card climbs its ladder.
     Stalled: () => Effect.succeed(failedWith(CardFailure.cases.Agent.make({ code: "not_started" }))),
     First: () => run,
     Again: () => run,
   }).pipe(
     Effect.catchTag("CardWorktreeFailed", (failure) =>
       failure.pipe(worktreeFailure, failedWith, Effect.succeed),
     ),
     Effect.tap(() => janitor.settleDelivered(payload.goalInstanceId, payload.cardId)),
   );
   ```

   `Stalled`면 agent도 worktree lease도 건드리지 않는다. 결과 기록은 `handleCardRun`의 `recordOutcome`이 지금처럼 한다.

4. 위쪽 주석 두 곳을 맞춘다: `cardQueueFactoryLayer`의 doc(113-121행)과 `deliver`의 doc. 뜻: "항목은 crash, 결과
   기록 실패, 저장소 실패로 다시 배달된다. 첫 배달이 끊기면 다음 배달이 이어 간다. 다시 배달된 배달이 agent run을
   남기지 못하고 끊기면 다음 배달은 agent를 부르지 않고 agent 실패로 사다리에 들어간다. run을 남겼으면 card agent가
   그 run의 진행으로 가른다."

**Verify**: `vp run memory-agent#typecheck`, `vp run agent#typecheck`, `vp lint` 모두 0.
`cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban` → 모두 통과(특히
`orchestrator.test.ts`의 "delivers a card again after its owner died during its third delivery").

**Commit**: `fix(kanban): agent run을 남기지 못한 카드 재배달은 다시 돌리지 않고 사다리에 넣는다`

### Step 2: 테스트

`src/kanban/orchestrator.test.ts`의 "delivers a card again after its owner died during its third delivery"(483행)를
본보기로, 그 옆에 둘을 더한다. 두 테스트 모두 `gitTimeout`을 쓴다. 끊는 owner마다 **자기 `Scope.make()`와 자기
`Deferred`**를 둔다. 큐는 시작할 때 앞선 owner가 잡았던 항목을 스스로 놓는다(`persisted-queue-store.ts:164`,
`UPDATE persisted_queue_items SET acquired_by = NULL ...`). 그래서 그 테스트의 `sqlRun`처럼 SQL로 지울 필요가 없다.

1. "stops redelivering a card whose delivery again was cut before its agent ran":
   - owner 1(scope 1, Deferred 1): 가짜 agent가 Deferred 1을 채우고 `Effect.never`(`register`를 부르지 않는다).
     `startBoard` 뒤 Deferred 1을 기다리고 scope 1을 닫는다.
   - owner 2(scope 2, Deferred 2): 가짜 agent가 받은 `run.attemptNo`를 Deferred 2에 채우고 `Effect.never`. Deferred 2가
     `1`인지 확인한 뒤(첫 끊김은 이어 간다) scope 2를 닫는다.
   - owner 3(`yield* Effect.scope`): 가짜 agent가 받은 `run.attemptNo`를 `Ref`에 모은다. attempt 2이면 `held`
     Deferred를 채우고 `release` Deferred를 기다린 뒤 `finished`를 돌려준다.
   - owner 3 안에서: `held`를 기다린 뒤
     - `(yield* CardAttempts).attempt({ goalInstanceId, cardId: "a", attemptNo: 1 })`의 outcome이
       `Failed { failure: Agent { code: "not_started" } }`(`CardAttemptOutcome.cases.Failed.make(...)`와 `toEqual`).
     - `(yield* CardAttempts).ladder(goalInstanceId, "a")`의 `failureStreak`가 `1`. (done 뒤에는 0으로 돌아가므로
       반드시 `release` 전에 본다.)
     - `release`를 채우고 `waitForCards(board.sessionId, allDone)`.
   - 끝에: owner 3의 `Ref`가 `[2]`이다(attempt 1로 불리지 않았다).
2. "stops redelivering a card whose delivery again registered a run that never started": 1과 같되 owner 1, 2의 가짜
   agent가 기다리기 전에 `run.register({ runId: <owner마다 다른 문자열>, traceAttemptId: null })`를 부른다
   (`chat_runs` 행은 없다). 기대도 1과 같다.
3. `reopen` 확인(값싸면): 기존 "blocks a card whose item was dead-lettered, and a requeue continues it to done" 테스트
   끝에, 다시 넣은 attempt의 `delivery`가 `'first'`인지 SQL로 본다(그 테스트 파일에 이미 있는 `sqlRun`/`Database.layer`
   방식으로 `sqlGet`). `reopen`이 지우지 않으면 `'again'`이 된다. 넣기 어렵거나 그 테스트의 흐름을 바꿔야 하면 빼고
   보고한다.

**Verify**: `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts` → 모두 통과, 새 테스트 2개 포함.

**Commit**: `test(kanban): 진행 없이 다시 끊긴 카드 배달이 사다리로 가는 것을 본다`

### Step 3: 문서

1. `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 "카드는 바깥 원인으로 끊긴 것만…" 항목 바로 뒤에
   한 항목: "- 카드 agent가 run을 남기기 전에 끊긴 배달도 같은 규칙이다 (2026-12-05, 계획 061). 첫 배달이 끊기면
   다음 배달이 이어 가고, 다시 배달된 배달이 run을 남기지 못하고 또 끊기면 다음 배달은 agent를 부르지 않고 agent
   실패(`not_started`)로 사다리에 들어간다. 059가 없앤 3번 한도가 막던 끝없는 재배달을 횟수 없이 막는다."
2. `packages/memory-agent/src/kanban/README.md` 69행의 delivery 설명에 같은 뜻 한 문장.
3. `docs/kanban-orchestration.md`에 큐 재배달 설명이 있으면(`rg -n "재배달|다시 배달|delivery" docs/kanban-orchestration.md`)
   같은 뜻으로 맞춘다. 없으면 건드리지 않는다.

**Verify**: `vp lint` 0. `git diff --stat $BASE..HEAD`에 In scope 밖의 파일이 없다.

**Commit**: `docs(kanban): run을 남기지 못한 카드 재배달의 멈춤을 적는다`

## Test plan

- 새 테스트 2개(Step 2). 본보기 `src/kanban/orchestrator.test.ts:483`.
- 지금 테스트가 그대로 통과해야 하는 것: `orchestrator.test.ts`의 세 번째 배달 테스트(첫 끊김 이어 가기),
  "runs a card an outside cause cut off again, off its failure ladder", `tests/agents/card-cut-retry.test.ts` 전부,
  `src/kanban/persisted-queue-store.test.ts`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck` exit 0
- [ ] `vp lint` 오류 0
- [ ] `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts` 모두 통과, 새 테스트 2개 포함
- [ ] `rg -n "startDelivery" packages/memory-agent/src/kanban/card-queue.ts` 가 한 줄 이상
- [ ] `rg -n "cardDeliveryLimit|maxAttempts: 3" packages/memory-agent/src` 가 아무것도 내지 않는다(한도를 되살리지 않았다)
- [ ] `ratchet check --base $BASE --head HEAD --color never; echo $?` 가 `0`
- [ ] `rg -n "delivery = NULL" packages/memory-agent/src/kanban/card-attempts.ts` 가 `reopen` 안에서 한 줄 이상
- [ ] commit 셋, In scope 밖 파일 변경 없음(`git diff --stat $BASE..HEAD`)

## STOP conditions

- "Current state"의 발췌가 실제 코드와 뜻이 다르다(공백 차이, ±3행의 줄 번호 차이는 drift가 아니다).
- `chat_runs` join이 실행 중에 "no such table"로 실패한다. (같은 DB라는 것은 위의 사실로 확인했다. 그래도 나면
  보고한다.)
- `Stalled`를 돌려주면 `KanbanCardAttempt` workflow나 orchestrator의 `takeUp`이 `Failed`를 다르게 다뤄 사다리에
  들어가지 않는다.
- 기존 테스트가 이 변경 때문에 깨지고, 고치려면 그 테스트의 뜻을 바꿔야 한다.
- 수정이 Out of scope 파일을 건드려야 한다.

## Maintenance notes

- 배달의 진행은 두 곳이 가른다: run이 없으면 owner(`startDelivery`), run이 있으면 card agent(`previousRun` +
  `madeProgress`). 하나를 바꾸면 다른 쪽과 같은 규칙인지 본다.
- `delivery`는 횟수가 아니다. `'first'`/`'again'` 두 값만 둔다. 숫자 열로 바꾸지 않는다.
- `Stalled`는 crash만이 아니라 결과 기록 실패와 저장소 실패로 다시 배달된 경우도 덮는다
  (`persisted-queue-store.ts:108-123`의 `Release`/`Retry`). 그런 실패가 잦아지면 카드가 사다리로 빨리 간다.
- 알려진 빈 곳(이 계획 밖): 첫 배달이 run을 등록하지 못하고 끊기면, 두 번째 배달의 `lastRun`은 앞선 attempt의 run을
  가리킨다. 그래서 `redelivered = false`가 되고 그 배달의 run에 `continuesCut`이 한 번 빠진다. 멈춤은 owner의
  `delivery` 표시가 맡으므로 끝없이 돌지는 않는다.
- 계획 062와 065도 `src/kanban`과 `src/db/migrations.ts`를 건드린다. migration 배열 끝에서 충돌이 나기 쉽다. merge할 때
  순서를 지켜 이어 붙인다.
- 검증자·충돌 해결자에 같은 규칙을 넣는 계획(059 빚 (4))이 오면, 그 run들도 등록 전에 끊기는 길이 있는지 이
  계획의 방식으로 본다.

## Report back

commit hash, Verify 결과, `Stalled`에서 janitor를 어떻게 다뤘는지, `chat_runs` join이 된 방식, 계획과 달리 한 것,
고치거나 지운 테스트마다 만든 commit과 원래 뜻, 확인하지 못한 것.
