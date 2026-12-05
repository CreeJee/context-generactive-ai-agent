# Plan 065: 서브에이전트 재시도가 조용히 멈추지 않고, 카드의 새 generation 첫 run은 "이어 가는 run"으로 적히지 않는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작할 때 기록**: `BASE=$(git rev-parse HEAD)`. 아래의 모든 diff와 `ratchet --base`는 `$BASE..HEAD`를 쓴다.
> `7c676cf0`을 쓰지 않는다(061·063이 이 계획보다 먼저 merge된다).
>
> **Drift check (먼저 실행)**:
> `git diff --stat 7c676cf0..$BASE -- packages/memory-agent/src/subagents/subagents.ts packages/memory-agent/src/work-trace/store.ts packages/memory-agent/src/kanban/subagent-card-agent.ts packages/memory-agent/src/kanban/card-queue.ts packages/memory-agent/src/kanban/card-attempts.ts packages/memory-agent/src/kanban/card-agent.ts packages/memory-agent/src/db/migrations.ts`
> 바뀐 파일이 있으면 아래 "Current state" 발췌와 지금 코드를 맞춰 본다. 뜻이 다르면 STOP이다. 계획 061(카드의 진행
> 없는 재배달)과 063(검증자·충돌 해결자의 바깥 원인 끊김)이 같은 파일 근처를 고친다. 그 계획이 먼저 merge되어
> 줄 번호만 바뀐 것은 drift가 아니다. 061에서 예상되는 변화(drift 아님): `card-queue.ts`의 `deliver`에서 `Stopped`
> 검사 뒤에 `startDelivery` 호출이 생기고, `card-attempts.ts`의 `registerRun`이 `kanban_card_attempts`도 UPDATE하는
> transaction이 된다. Step 2의 `registerRun(key, generation, run)`은 그 061의 transaction 본문 위에 generation 열을
> 더한다. 그 밖에 061·063이 `previousRun`·`lastRun`의 모양을 바꿨으면 Step 2를 그 모양 위에 맞춘다(뜻은 그대로:
> "같은 generation의 run을 이어 갈 때만 `continuesCut`").

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (서브에이전트 재시도의 DB 쓰기 순서를 바꾼다, `kanban_card_runs`에 열 하나를 더한다)
- **Depends on**: 059(DONE). 061과 같은 파일을 고치므로 061 뒤에 실행한다.
- **Category**: bug (계획 059의 남은 빚 (2), (3))
- **Planned at**: commit `7c676cf0`, 2026-12-05

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"(2026-12-04)에서 사용자가 정한 것: 바깥 원인(서버
재시작, provider 장애)으로 끊긴 일은 사람에게 묻지 않고 자동으로 이어 가고, 이어 가던 run이 진행(저장된 단계 수)
없이 또 끊기면 멈추고 부모에게 실패로 알린다. 계획 059가 이것을 서브에이전트와 카드에 넣었는데 두 빈 곳이 남았다.

1. **서브에이전트 재시도의 조용한 멈춤 (059 빚 (3))**: 자식 run이 provider 실패로 끝나 다시 돌릴 때, 코드는
   (a) attempt를 `failed`로 적고(부모에게 알리지 않음) (b) 별도 transaction으로 다음 attempt(`queued`)를 연다.
   (a)와 (b) 사이에 프로세스가 강제 종료되면, 다음 시작의 `recoveredAttempts`는 살아 있는 attempt
   (`queued|running|waiting|blocked`)만 보므로 이 task를 찾지 못한다. task는 `failed`로 끝났고 부모는 아무것도 듣지
   못한다. 같은 일이 (a) 앞에서 멈춤이나 서비스 종료가 올 때도 일어난다: `runsAgain`이면서 abort된 경우 `finish`로
   가지만 실패 기록의 `deliveredImmediately`가 참이라 부모 알림이 없다.
2. **카드 reassign 뒤 첫 run의 잘못된 표시 (059 빚 (2))**: 카드 agent는 앞선 배달의 run이 바깥 원인으로 끊겼으면 새
   run을 "끊긴 run을 이어 가는 run"(`continuesCut`)으로 적는다. 그런데 사람이 카드를 새로 맡기거나(reassign, `fresh`
   amend) 사다리가 새 generation을 열면 새 run은 **새 대화**(`card-<id>-g<N+1>`)로 시작한다. 이어 가는 것이 아닌데도
   `continuesCut`이 붙으므로, 이 첫 run이 단계를 저장하기 전에 바깥 원인으로 끊기면 `madeProgress`가 거짓이 되어
   곧바로 실패 사다리로 간다. 새 대화의 첫 끊김은 처음 끊긴 것처럼 한 번은 다시 돌아야 한다.

## Current state

### 진행 판단 (`packages/memory-agent/src/loop/store.ts:118-130`)

```
/** Whether something outside the run cut it off: a restart, or a failure on the way. */
export const cutOutside = (run: StoredRun) =>
  run.status === "failed" && cutFromOutside(run.error?.code);

export const madeProgress = (run: StoredRun) => !run.continuesCut || run.savedSteps > 0;

/** Whether the server runs a run cut off from outside again. */
export const retriedAfter = (run: StoredRun) => cutOutside(run) && madeProgress(run);
```

이 정의는 바꾸지 않는다.

### 대상 1: 서브에이전트 (`packages/memory-agent/src/subagents/subagents.ts`)

`runChild`(약 891-1004)의 끝, 실패 기록과 다음 attempt(약 958-992):

```
      const runsAgain =
        status === "failed" &&
        !isBoardRun(binding.runId) &&
        Option.exists(yield* runStore.run(handle.chatRunId), retriedAfter);
      yield* status === "interrupted"
        ? Effect.void
        : trace
            .transitionAttempt(
              handle,
              binding.sessionId,
              status,
              attemptEnds[status].event,
              attemptEnds[status].summary,
              Option.getOrNull(Option.map(ran.failure, (reason) => ({ reason }))),
              notifyParentImmediately || runsAgain,
              optionalProperty("messageId", Option.getOrUndefined(answerMessageId)),
            )
            .pipe(
              // A stop that came while the failure was recorded still stops the task: it is read
              // again here, just before the next attempt would start.
              Effect.andThen(
                Effect.suspend(() =>
                  runsAgain && !controller.signal.aborted
                    ? continueCut(
                        binding,
                        { taskId: handle.taskId, attemptId: handle.id },
                        "failure",
                      )
                    : finish(status, answer, failureCode, row.id),
                ),
              ),
            );
```

- `transitionAttempt`의 7번째 인자 `deliveredImmediately`가 참이면 부모 알림을 남기지 않는다
  (`work-trace/store.ts:907-975`). `runsAgain`이면 참이므로 실패 알림이 없다. `runsAgain`인데 abort되어 `finish`로 가는
  경우에도 알림이 없다.
- `transitionAttempt`도, 다음 attempt를 여는 `trace.claimResume`(`work-trace/store.ts:1111-1189`)도 각자
  `.pipe(sql.withTransaction)`이다. 둘은 **다른 transaction**이다.
- 같은 상태로의 전이(`failed → failed`)는 허용된다(`work-trace/contracts.ts:294-295`).
- `leftForRestart(binding, controller)`(약 417): 사람이 아니라 서비스 종료가 대화의 자식을 멈췄는지. 종료는
  `controller.abort(serviceShutdown)`(약 1053)로 같은 signal을 abort한다.
- `launch`의 `catchCauseIf`(약 1059-1072): 자식 run이 결과를 적기 전에 죽으면 `AgentCrashed`를 부모 알림과 함께 적고
  `finish`한다.
- `startAgain`(약 497)은 subagents 행을 `running`으로 둔다. `finish(..., row.id)`가 행을 끝낸다.
- `continueCut`(약 1324-1385):

```
  const continueCut = (
    binding: SubagentBinding,
    { taskId, attemptId }: { readonly taskId: string; readonly attemptId: string },
    by: CutBy,
  ): Effect.Effect<
    void,
    SqlError.SqlError | Schema.SchemaError | WorkTraceRejected | SubagentOperationFailed
  > =>
    Effect.gen(function* () {
      const start: ChildStart = {
        continuesCut: true,
        delay: by === "failure" ? yield* providerRetryDelay : Duration.zero,
      };
      const claim = yield* trace.claimResume({
        sessionId: binding.sessionId,
        taskId,
        expectedAttemptId: attemptId,
        parentRunId: binding.runId,
        parentToolCallId: `${by}:${attemptId}`,
      });
      yield* ResumeClaim.$match(claim, {
        started: (started) =>
          startClaimed(binding, started, start).pipe( ... AgentCrashed on failure ... ),
        blocked: ({ reason }) =>
          HashSet.has(continuedElsewhere, reason)
            ? Effect.void
            : Effect.asVoid(trace.notifyParent({ ... kind: "resume_blocked", ... })),
      });
    });
```

- 재시작 길: `work-trace/store.ts:633-712`의 `recoveredAttempts`는
  `WHERE a.status IN ('queued', 'running', 'waiting', 'blocked')`인 attempt만 `interrupted`로 바꾸고 이어 갈 목록에
  넣는다(636-643). `agent/chat.ts:3620-3660`의 `continueRestarted`가 그 목록마다 `subagents.continueAfterRestart`를
  부른다. `continueAfterRestart`(subagents.ts 약 1393-1407)는 run 행이 없으면(run이 시작도 못 했으면) 이어 간다.
- `subagents.ts:432`에 `const sql = yield* SqlClient.SqlClient;`가 이미 있다. `transitionAttempt` 안에서
  `appendEvent`(역시 `sql.withTransaction`)를 부르므로, 이 저장소의 SQL client는 transaction 안의 transaction을
  savepoint로 받는다.
- commit 전에 밖으로 나가는 것은 trace 깨우기 publish(`work-trace/store.ts:731`)뿐이다. DB 연결이 직렬이므로
  (`db/database.ts:295`) 깨어난 읽기는 commit 뒤의 상태를 본다. 해롭지 않다.
- 사용자 멈춤: `stopTask`(약 1665-1678)는 살아 있는 자식의 `controller`를 abort하고 그 자식의 `settled`를 기다린다.
  계획 059의 검토 수정 `57f0c209`가 "실패를 적는 사이에 온 멈춤"을 위해 `!controller.signal.aborted`를 다시 읽는다.
  이 보호는 그대로 남아야 한다.

### 대상 2: 카드 (`packages/memory-agent/src/kanban/`)

`card-queue.ts:185-189`, 배달마다 앞선 run을 넘긴다:

```
  const continuation = yield* attempts.hasRuns(payload.goalInstanceId, payload.cardId);
  const previousRun = Option.map(
    yield* attempts.lastRun(payload.goalInstanceId, payload.cardId),
    ({ runId, attemptNo }) => ({ runId, redelivered: attemptNo === payload.attemptNo }),
  );
  const { generation } = yield* attempts.ladder(payload.goalInstanceId, payload.cardId);
```

`card-queue.ts:215`: `register: (run) => attempts.registerRun(key, run),`

`card-attempts.ts:450-490`, run 기록과 마지막 run:

```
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
    ...
    lastRun: (goalInstanceId: string, cardId: string) =>
      sql`SELECT run_id, attempt_no FROM kanban_card_runs
          WHERE goal_instance_id = ${goalInstanceId} AND card_id = ${cardId}
          ORDER BY created_at DESC, rowid DESC LIMIT 1`.pipe( ... ({ runId, attemptNo }) ... ),
```

`kanban_card_runs`에는 generation이 없다(`db/migrations.ts` 약 2907-2916의 `CREATE TABLE kanban_card_runs`,
1184의 `DROP COLUMN acknowledged_at`).

`card-agent.ts:31-35`:

```
  /**
   * The agent run the card's latest delivery started. `redelivered`: it was this attempt's own
   * earlier delivery, which a restart cut off.
   */
  readonly previousRun: Option.Option<{ readonly runId: string; readonly redelivered: boolean }>;
```

`subagent-card-agent.ts:387-446`:

```
            // A restart cut this attempt's earlier delivery off. One that went on with a cut run
            // and saved no step is not run again: the card climbs its ladder.
            if (
              Option.exists(
                previous,
                ({ stored, redelivered }) => redelivered && !madeProgress(stored),
              )
            )
              return failed("failed");
            ...
                agent: `card-${run.card.id}-g${run.generation}`,
                ...
                // It goes on with a run a restart or a failure on the way cut off.
                continuesCut: Option.exists(
                  previous,
                  ({ stored, redelivered }) => redelivered || cutOutside(stored),
                ),
```

generation이 바뀌는 곳: `board-actions.ts:283-300`의 `note(goal, cardId, text, fresh ? 1 : 0)`
(`current.generation + generation`, `attempts.updateLadder`). 새 generation은 새 agent 이름 `card-<id>-g<N>`, 곧 새
대화다.

### 지금 테스트

- `packages/memory-agent/tests/agents/subagent-cut-retry.test.ts` — 서브에이전트의 바깥 원인 재시도. `attemptsOf`,
  `toldOf`, `delegate`, `send`, `env.reopen`, `sqlRun`, `sqlGet`을 쓴다. 이 파일을 본보기로 삼는다.
- `packages/memory-agent/tests/agents/card-cut-retry.test.ts` — 카드 agent의 재배달. `deliveries(id)`가 `deliver(attemptNo,
  previousRun)`을 돌려준다(지금 `generation: 1` 고정). responder는 thread마다 script 위치를 센다.
- `tests/agents/card-cut-calls.test.ts:103`, `tests/kanban-skills.test.ts:86,114,147`이 `previousRun: Option.none()`을
  넘긴다.
- `src/kanban/orchestrator.test.ts`(약 928-970)에 generation을 보는 배달 테스트가 있다.

## 정한 것 (바꾸지 않는다)

- 진행과 바깥 원인의 정의(`cutOutside`, `madeProgress`, `retriedAfter`)는 그대로 쓴다. 횟수 한도나 새 숫자 상수를
  만들지 않는다.
- **대상 1**: 실패 기록과 다음 attempt 열기를 **한 transaction**으로 묶는다. 그러면 강제 종료가 어디서 오든 DB는 둘 중
  하나다. (i) 둘 다 없음: 옛 attempt가 `running`으로 남아 다음 시작의 `recoveredAttempts`가 이어 간다(지금 길).
  (ii) 둘 다 있음: 새 attempt가 `queued`로 남아 다음 시작이 이어 간다(run이 시작도 못 했으므로 `continueAfterRestart`가
  이어 감). 시작할 때 "실패했고 다음이 없는 task"를 찾는 새 검색은 만들지 않는다.
- `claimResume`이 `blocked`를 내면(보관, 삭제 등) 부모 알림(`resume_blocked`)도 같은 transaction 안에서 남긴다.
- `runChild`의 끝은 다음 갈래로 나눈다:
  - `status === "interrupted"`: 지금 그대로(아무것도 적지 않음).
  - `runsAgain`이고 `leftForRestart(binding, controller)`(서비스 종료): 아무것도 적지 않는다(`interrupted` 갈래와
    같다). attempt는 `running`으로 남고 다음 시작이 이어 간다.
  - `runsAgain`이고 사용자 멈춤(`controller.signal.aborted && !leftForRestart`): 실패를 **부모 알림과 함께** 적고
    (`deliveredImmediately = notifyParentImmediately`) `finish`.
  - `runsAgain`이고 그 밖: transaction. 그 안의 실패 기록은 `deliveredImmediately = true`(다시 돌므로 알리지 않음).
  - `runsAgain`이 아님: 지금처럼 `deliveredImmediately = notifyParentImmediately`로 적고 `finish`.
- transaction이 도는 사이에 멈춤이 오면, commit 뒤 `controller.signal.aborted && !leftForRestart(binding, controller)`를
  읽어 참이면 새로 연 `queued` attempt를 `cancelled`로 끝낸다(부모는 `stopped`를 듣는다). 종료 신호면 `queued`
  attempt를 취소하지 않고 그대로 두어 다음 시작이 이어 가게 한다.
- `continueCut`은 `"started" | "ended"`를 돌려준다. 취소 갈래와 `blocked` 갈래는 `"ended"`다. `runChild`는
  `"ended"`를 받으면 `finish(status, answer, failureCode, row.id)`를 부른다. 그러지 않으면 subagents 행이 `running`으로
  남는다(`startAgain`이 `running`으로 두었으므로).
- 이 수정 전에 이미 조용히 멈춘 task는 고치지 않는다. 세는 SQL만 적어 보고한다(돌리지 않는다). 조건: task의 최근
  attempt `a`가 `failed`이고 이유가 `ProviderUnavailable`, `a.superseded_by_attempt_id IS NULL`,
  `NOT EXISTS (SELECT 1 FROM orchestrator_notifications WHERE id = 'attempt:' || a.id || ':failed')`, 그리고 보드 run의
  task가 아님(`work_tasks.parent_run_id`에 `isBoardRun`과 같은 규칙을 SQL로).
- **대상 2**: 카드 run이 `continuesCut`인 것은 **같은 generation의 run을 이어 갈 때뿐**이다. `kanban_card_runs`에
  `generation` 열을 더하고(새 migration, nullable), `registerRun`이 배달의 generation을 적는다. `previousRun`은 그
  run이 지금 배달과 같은 generation인지(`sameGeneration`) 알린다. 열이 비어 있는 옛 행은 "같은 generation이 아님"으로
  본다(옛 행 뒤의 첫 run이 한 번 더 다시 도는 쪽이 안전하다).
- 재배달 멈춤 검사(subagent-card-agent.ts 약 397-402)에도 `sameGeneration &&`를 붙인다:
  `sameGeneration && redelivered && !madeProgress(stored)`. 다른 generation의 run은 지금 대화가 이어 간 run이 아니므로
  진행 규칙과 맞다.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다. `let`, `while`,
  `throw`, `switch`, `"key" in`, lint-disable 주석, nanoid를 쓰지 않는다. `unknown`을 피한다.
- Effect v4 방식(`Effect.gen`, `Effect.fnUntraced`, `Option.match`, `Match`), 태그 유니온, 타입 있는 오류.
  `continueCut` 주변 코드가 본보기다.
- 줄바꿈이나 배치만 바꾸는 편집 금지. 주석은 영어로, 짧게, 왜를 적는다.
- 새 migration은 `packages/memory-agent/src/db/migrations.ts`의 `migrations` 배열의 **맨 끝**에 더한다. 061·063이 더한
  migration이 있으면 그 뒤다. `runProgressMigration` 바로 뒤에 끼우지 않는다: `PRAGMA user_version`은 위치로 센다
  (`db/database.ts:196, 211, 232`). 이미 적용된 단계는 고치지 않는다. 이름 있는 상수로 둔다(`runProgressMigration`
  1292-1300이 본보기).
- 테스트를 고치거나 지울 때는 그 테스트를 만든 commit의 뜻을 먼저 읽고(`git log -S`) commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  `git add -A`, `git commit -a`, `--no-verify`를 쓰지 않는다. push, merge 하지 않는다.

## Commands you will need

worktree에서 처음 한 번(공유 checkout에서는 하지 않는다):

```
vp install && vp config && git checkout -- AGENTS.md
# 네이티브 벡터 모듈이 없어 테스트가 실패하면 main checkout에서 복사한다:
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/
```

| Purpose     | Command (저장소 루트)                                            | Expected       |
| ----------- | ---------------------------------------------------------------- | -------------- |
| Typecheck 1 | `vp run memory-agent#typecheck`                                  | exit 0         |
| Typecheck 2 | `vp run agent#typecheck`                                         | exit 0         |
| Lint        | `vp lint`                                                        | exit 0, 오류 0 |
| Tests       | `cd packages/memory-agent && vp test run --maxWorkers=4 <files>` | 모두 통과      |
| Ratchet     | `ratchet check --base $BASE --head HEAD --color never; echo $?`  | `0`            |

`async-subagents.test.ts`의 "a child continued after a restart wakes the parent…"는 넓게 함께 돌리면 부하로 가끔
시간 초과가 난다. 그 테스트 하나만 실패하면 그 파일만 따로 돌려 통과를 확인하고 보고에 적는다.

## Scope

**In scope**

- `packages/memory-agent/src/subagents/subagents.ts`
- `packages/memory-agent/src/subagents/README.md`(재시도 절의 한 문장)
- `packages/memory-agent/src/kanban/card-agent.ts`, `card-queue.ts`, `card-attempts.ts`, `subagent-card-agent.ts`
- `packages/memory-agent/src/kanban/README.md`(`previousRun` 문장)
- `packages/memory-agent/src/db/migrations.ts`(맨 끝에 migration 하나)
- `packages/memory-agent/tests/agents/subagent-cut-retry.test.ts`, `tests/agents/card-cut-retry.test.ts`
- `src/kanban/orchestrator.test.ts` 또는 `src/kanban/card-queue.test.ts`(Step 2의 실제 계산 테스트)
- `previousRun` 모양이 바뀌어 컴파일이 깨지는 테스트(`tests/agents/card-cut-calls.test.ts`,
  `tests/kanban-skills.test.ts`, `src/kanban/*.test.ts`)의 해당 줄만

**Out of scope**

- `loop/store.ts`의 `cutOutside`/`madeProgress`/`retriedAfter` 정의.
- `work-trace/store.ts`의 `recoveredAttempts`, `claimResume`, `transitionAttempt` 본문(부르는 쪽에서 묶는다. 고쳐야만
  되면 STOP).
- `stopTask`가 같은 taskId의 항목 하나만 멈추는 문제(아래 Maintenance notes의 빚).
- 카드 검증자·결과 검증자·충돌 해결자의 바깥 원인 처리(계획 063), 카드 재배달의 무한 반복(계획 061), Goal의 멈춤 규칙.
- 이미 조용히 멈춘 옛 task를 되살리는 migration.
- `plans/**`.

## Git workflow

- 실행자 worktree의 branch에서 일한다. 단계마다 commit 하나.
- 예: `git log --oneline` 의 `fix(subagents): 실패를 적는 사이에 멈춘 작업은 다시 돌리지 않는다`.

## Steps

### Step 1: 서브에이전트의 실패 기록과 다음 attempt를 한 transaction으로 묶는다

1. `continueCut`에 "claim과 같은 transaction 안에서 할 기록"과 "commit 뒤 읽을 멈춤"을 받는 인자를 더하고, 결과를
   `"started" | "ended"`로 바꾼다. 예:

   ```
   const continueCut = (
     binding: SubagentBinding,
     cut: { readonly taskId: string; readonly attemptId: string },
     by: CutBy,
     /** Written with the claim, so a crash between them cannot leave the task ended unheard. */
     recordCut: Effect.Effect<void, ...> = Effect.void,
     /** Read once the claim is committed: a person's stop that came meanwhile cancels the new attempt. */
     stopped: () => boolean = () => false,
   ): Effect.Effect<"started" | "ended", ...>
   ```

   `providerRetryDelay`는 transaction 밖(앞)에서 구한다. 그다음
   `sql.withTransaction(Effect.andThen(recordCut, trace.claimResume({...})))`처럼 기록과 claim을 묶는다. `blocked` 갈래의
   `trace.notifyParent`(continuedElsewhere가 아닐 때)도 같은 transaction 안에서 한다. `started` 갈래의
   `startClaimed`(자식을 띄움)는 commit **뒤**에 한다.

2. commit 뒤 `started`이면 `stopped()`를 읽는다(`runChild`가 넘기는 것은
   `() => controller.signal.aborted && !leftForRestart(binding, controller)`). 참이면 `startClaimed`를 부르지 않고 claim의
   `handle`을 `trace.transitionAttempt(handle, sessionId, "cancelled", "attempt_cancelled", <짧은 영어 요약>, null, false)`로
   끝내고(`startClaimed`의 `onNone` 갈래가 본보기) `"ended"`. 거짓이면 지금처럼 `startClaimed`하고 `"started"`.
   `blocked` 갈래는 `"ended"`. 종료 신호로 abort된 경우 `stopped()`는 거짓이고, 띄운 자식은 종료에 걸려 `queued`로
   남는다(다음 시작이 이어 감). `continueAfterRestart`는 결과를 버린다.
3. `runChild`의 끝을 "정한 것"의 갈래대로 바꾼다. 실패 기록을 `deliveredImmediately`를 받는 함수 `record(delivered)`로
   만들어 두고:
   - `status === "interrupted"`: 지금 그대로.
   - `runsAgain && leftForRestart(binding, controller)`: 아무것도 적지 않는다.
   - `runsAgain && controller.signal.aborted`: `record(notifyParentImmediately)` 뒤 `finish(...)`.
   - `runsAgain`(그 밖): `continueCut(binding, ids, "failure", record(true), stopped)`. `"ended"`이면
     `finish(status, answer, failureCode, row.id)`.
   - 그 밖: `record(notifyParentImmediately)` 뒤 `finish(...)`.
     `continueAfterRestart`의 `continueCut(binding, attempt, "restart")`는 인자를 더하지 않는다(기록할 것이 없음).
4. 주석: 왜 한 transaction인지 한 줄(실패만 남고 다음이 없으면 부모가 영영 듣지 못한다).
5. `src/subagents/README.md` 42줄 근처 재시도 문장에 한 구절을 더한다: 실패 기록과 새 attempt는 함께 적히므로 그
   사이의 강제 종료는 다음 시작이 이어 간다. 종료 신호로 끝난 재시도 자식은 적히지 않고 다음 시작이 이어 간다.
6. 테스트(`tests/agents/subagent-cut-retry.test.ts`, 기존 것을 본보기로):
   - (a) **기록과 claim은 함께 되돌려진다**. trigger는 강제 종료가 아니라 "한 transaction인가"를 대신 보는 장치다.
     trigger가 공유 env로 새지 않게 이 테스트는 **자기 `testAgent(...)` 블록** 안에 둔다. `sqlRun`으로
     `CREATE TRIGGER crash_before_retry BEFORE INSERT ON agent_invocations WHEN NEW.kind = 'resume'
      BEGIN SELECT RAISE(ABORT, 'crash between record and retry'); END`를 건 뒤
     `delegate(sessionId, 'call run_subagent {"task":"child outage"}')`. 부모가 `failed`를 듣는 것만으로는 고치기 전과
     구별되지 않는다(같은 상태 전이가 허용되고 `launch`의 `catchCauseIf`가 `AgentCrashed`를 적으므로 고치기 전에도
     부모가 듣는다). 대신 다음을 단언한다:
     - `SELECT count(*) FROM run_events WHERE attempt_id = <첫 attempt> AND kind = 'attempt_failed'`가 `1`(고치기 전에는 `2`),
     - 그 event의 payload에 `ProviderUnavailable`이 없다,
     - 그 task의 attempt 수가 `1`.
       고치기 전 코드에서 이 테스트가 실패하는 것을 먼저 확인하고 보고에 적는다. 다른 결과가 나오면 STOP.
   - (b) **commit 뒤 시작 전 종료는 다음 시작이 이어 간다**(회귀 보호: 고치기 전에도 통과한다). `cutRetry`와 비슷한
     도움 함수로 DB를 "실패한 attempt + `queued` 새 attempt(run 행 없음)" 상태로 만든 뒤 `env.reopen`. 기대: 새
     attempt가 이어져 `completed`가 되고 부모는 `failed`를 듣지 않는다. 이 상태를 테스트 SQL로 만들기 어려우면 건너뛰고
     이유를 보고한다.
   - (c) **종료 신호로 끝난 재시도 자식은 조용히 끝나지 않는다**: 바깥 원인으로 실패한 자식의 끝에서 서비스가 종료되는
     경우(예: 재시도 대기 중이나 run 끝 무렵에 `env.reopen`). 기대: 첫 attempt가 알림 없는 `failed`로 남지 않고, 다음
     시작 뒤 task가 이어져 `completed`가 되거나 부모가 듣는다. 이 순간을 테스트에서 안정적으로 만들 수 없으면 이유를
     보고한다.
   - (d) 기존 "a child a provider failure cut off runs again…"과 "a retry that saved a step and was cut again runs
     again"이 그대로 통과한다.

**Verify**: `vp run memory-agent#typecheck`, `vp run agent#typecheck`, `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/subagent-cut-retry.test.ts tests/agents/subagents.test.ts tests/agents/async-subagents.test.ts tests/work-trace-stream.test.ts`
→ 모두 통과.

**Commit**: `fix(subagents): 끊긴 자식의 실패 기록과 다음 attempt를 함께 적어 강제 종료에도 조용히 멈추지 않는다`

### Step 2: 카드는 같은 generation의 run을 이어 갈 때만 `continuesCut`으로 적는다

1. migration을 배열의 **맨 끝**에 더한다(061·063이 더한 것 뒤):

   ```
   export const cardRunGenerationMigration = `
     -- A card run goes on with a cut run only in the same agent conversation: a new generation
     -- starts a new one (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다", plan 065).
     -- NULL for runs registered before this column: read as another generation.
     ALTER TABLE kanban_card_runs ADD COLUMN generation INTEGER;
   `;
   ```

   `migrations` 배열의 마지막 원소 다음에 `cardRunGenerationMigration,`. 스키마를 검사하는 곳(`assertDatabaseSchema`
   등)이 열 목록을 비교하면 그것도 맞춘다.

2. `card-attempts.ts`: `registerRun(key, generation, run)`이 generation을 적는다(061이 만든 transaction 본문이 있으면
   그 INSERT에 열을 더한다). `lastRun`이 `generation`(`number | null`)을 함께 돌려준다. `CardRunRow` 스키마에
   `generation: Schema.NullOr(Schema.Int)`.
3. `card-queue.ts`의 `deliver`: `generation`을 `lastRun`보다 먼저 읽고, `previousRun`에
   `sameGeneration: ran === generation`(null은 거짓)을 더한다. `register: (run) => attempts.registerRun(key, generation, run)`.
4. `card-agent.ts`의 `previousRun` 타입에 `readonly sameGeneration: boolean`을 더하고 JSDoc에 한 줄: 같은 agent
   대화의 run인지. 새 generation은 새 대화이므로 그 run을 이어 가지 않는다.
5. `subagent-card-agent.ts`: `previous`를 만드는 `Option.match`가 `sameGeneration`을 함께 넘긴다. 두 곳을 바꾼다:

   ```
   // the redelivery stop check
   ({ stored, redelivered, sameGeneration }) =>
     sameGeneration && redelivered && !madeProgress(stored)
   ...
   continuesCut: Option.exists(
     previous,
     ({ stored, redelivered, sameGeneration }) =>
       sameGeneration && (redelivered || cutOutside(stored)),
   ),
   ```

   주석을 고친다: 같은 대화의 끊긴 run을 이어 갈 때만.

6. `src/kanban/README.md` 69줄 근처 `previousRun` 문장에 한 구절: 새 generation의 첫 run은 이어 가는 run이 아니다.
7. 테스트:
   - `tests/agents/card-cut-retry.test.ts`: `deliveries`의 `deliver`에 `generation` 인자를 더한다(기존 호출은 `1`).
     이 파일의 `Option.some({ runId: ..., redelivered: ... })` **네 곳 모두**(`rg -n "redelivered:" tests/agents/card-cut-retry.test.ts`로
     찾는다)에 `sameGeneration: true`를 더하고 그대로 통과하는지 본다.
   - 같은 파일에 새 테스트 "a new generation's first run is not marked as going on with a cut run":
     `deliveries("outage-twice")`, `deliver(1, none, 1)` → `cutOff`. 그다음
     `deliver(2, Option.some({ runId: first.runId, redelivered: false, sameGeneration: false }), 2)` → 새 thread이므로
     script가 처음부터(outage) → 기대 `cutOff`(사다리 아님), 그 run의 marks `{ continues_cut: 0, saved_steps: 0 }`.
   - **실제 계산을 지나는 테스트**(`src/kanban/orchestrator.test.ts` 또는 `card-queue.test.ts`, 있는 본보기에 맞춘다):
     가짜 agent가 `register`를 부르고 받은 `previousRun` 값을 모은다. 첫 배달 뒤 `attempts.updateLadder`로 generation을
     올린다. 다음 배달의 `previousRun`이 `sameGeneration === false`. 같은 generation의 재배달(같은 attemptNo)은
     `sameGeneration === true`. `card-cut-retry`만으로는 `deliver`의 계산을 덮지 못한다.
   - 컴파일이 깨지는 다른 테스트의 `previousRun` 값은 `Option.none()`이면 그대로 둔다.

**Verify**: `vp run memory-agent#typecheck`, `vp run agent#typecheck`, `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts tests/kanban-skills.test.ts src/kanban migration`
(`tests/db`는 없다. `migration` 필터가 `tests/*-migration.test.ts`를 고른다. 위치 확인은 `packages/memory-agent`에서
`rg -l "migrations" tests | head`) → 모두 통과.

**Commit**: `fix(kanban): 새 generation의 첫 카드 run은 끊긴 run을 이어 가는 run으로 적지 않는다`

## Test plan

- Step 1 (a): trigger로 claim을 실패시켜, 첫 attempt의 `attempt_failed` event가 하나이고 `ProviderUnavailable`이 없으며
  attempt가 하나인 것. 고치기 전 코드에서 실패해야 한다. 자기 `testAgent` 블록.
- Step 1 (b): commit 뒤 시작 전 종료 상태에서 재시작이 이어 가는 것. 회귀 보호(고치기 전에도 통과). 어려우면 건너뛰고 보고.
- Step 1 (c): 종료 신호로 끝난 재시도 자식이 알림 없는 `failed`로 남지 않는 것.
- Step 1 (d): 기존 재시도 테스트, 57f0c209의 멈춤 보호를 덮는 테스트(있으면)가 그대로 통과.
- Step 2: 새 generation 첫 run의 `continues_cut = 0`과 `cutOff` 결과, 같은 generation의 기존 테스트 네 곳 통과,
  `deliver`의 실제 계산으로 `sameGeneration`을 확인하는 kanban 테스트.
- 본보기: `tests/agents/subagent-cut-retry.test.ts`, `tests/agents/card-cut-retry.test.ts`, `src/kanban/orchestrator.test.ts`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck` exit 0
- [ ] `vp lint` exit 0
- [ ] 두 Verify의 테스트가 모두 통과한다. 새 테스트: Step 1에 (a)와 (c)(또는 (c)를 못 만든 이유), Step 2에 둘
      (card-cut-retry, kanban의 실제 계산)
- [ ] `rg --hidden -g '!.git' -g '!node_modules' -n "sameGeneration" packages/memory-agent/src/kanban` 이 card-agent.ts,
      card-queue.ts, subagent-card-agent.ts에서 나온다
- [ ] `rg --hidden -g '!.git' -g '!node_modules' -n "cardRunGenerationMigration" packages/memory-agent/src/db/migrations.ts`
      가 정의와 배열의 마지막 원소 두 곳을 낸다
- [ ] `ratchet check --base $BASE --head HEAD --color never; echo $?` 가 `0`
- [ ] commit은 둘이고, In scope 밖의 파일은 바뀌지 않았다(`git diff --stat $BASE..HEAD`)

## STOP conditions

- "Current state" 발췌가 지금 코드와 뜻이 다르다(061·063이 먼저 merge되어 줄만 바뀐 것과 위 drift check가 예상한
  061의 변화는 제외).
- 실패 기록과 claim을 한 transaction으로 묶으려면 `work-trace/store.ts`의 `transitionAttempt`나 `claimResume` 본문을
  고쳐야 한다(예: 중첩 transaction이 savepoint로 동작하지 않아 오류가 난다).
- Step 1 (a)의 테스트가 고치기 전 코드에서도 통과한다(빈 곳을 잘못 짚은 것). 무엇이 일어나는지 보고한다.
- `runChild`의 끝에서 종료 신호(`leftForRestart`)와 사용자 멈춤을 가를 수 없거나, 종료 신호로 끝난 재시도 자식이 다음
  시작에서 이어지지도 부모에게 알려지지도 않는 길이 남는다.
- 멈춤 보호(57f0c209)를 지키면서 묶을 방법이 없다(예: commit 뒤 `cancelled` 전이가 `invalid_transition`으로 거절된다).
- migration을 배열의 맨 끝이 아닌 곳에 두어야만 한다.
- `kanban_card_runs`에 열을 더하는 것 말고 generation을 알 길이 이미 있다(예: 061이 같은 열을 더했다). 그 길을 쓰고
  보고하거나, 뜻이 겹치면 STOP.
- 어느 단계의 Verify가 합리적인 수정 두 번 뒤에도 실패한다.

## Maintenance notes

- 서브에이전트 재시도에서 "실패 기록 → 다음 attempt"를 다시 둘로 나누면 이 빈 곳이 돌아온다. 새 재시도 길을 더할 때도
  부모 알림을 생략하는 기록은 다음 일을 여는 쓰기와 같은 transaction에 둔다.
- 카드 agent 대화의 이름(`card-<id>-g<N>`)과 generation의 관계가 바뀌면 `sameGeneration`의 뜻도 다시 본다.
- 이 수정 전에 조용히 멈춘 옛 task는 남아 있다. 보고한 SQL로 세어 사람이 정한다.
- 남은 빚: `stopTask`(subagents.ts:1665-1678)는 같은 taskId의 살아 있는 항목 가운데 가장 오래된 하나만 abort한다
  (`liveChildren`, 약 560). 옛 attempt와 새 attempt가 잠깐 함께 살아 있으면 새 것은 멈추지 않을 수 있다. 이 계획에서
  고치지 않는다.

## Report back

commit hash, Verify 결과, Step 1 (a) 테스트가 고치기 전 코드에서 어떻게 실패했는지, (b)와 (c)를 썼는지(못 썼으면 이유),
멈춤 보호와 종료 신호 갈래를 어떻게 지켰는지, 옛 조용한 task를 세는 SQL(SQL만), 계획과 달리 한 것, 고친 테스트마다
만든 commit과 원래 뜻, 확인하지 못한 것.
