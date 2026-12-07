# Plan 067: 직전 run이 실패해도 그 뒤에 온 알림과 보드 호출은 대화를 깨운다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작 기준점 (가장 먼저)**: `BASE=$(git rev-parse HEAD)`를 적어 둔다. diff와 "고치기 전 실패" 확인은 이
> `$BASE`를 쓴다.
>
> **Drift check (먼저 실행)**: 아래 "Current state"의 발췌를 지금 코드와 맞춰 본다. 공백·줄바꿈의 차이와 ±5줄의
> 위치 차이는 drift가 아니다. `automatic`의 이른 return 조건, `send`의 `notification_followup_deferred` 검사,
> `nextAutomatic`의 순서, `StoredRun`의 필드, `wakingRow`의 SQL이 달라졌으면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (자동 run을 시작하는 조건을 넓힌다. 잘못하면 실패한 run 뒤에 run이 끝없이 다시 돈다. 설계 2가 그것을 막는다)
- **Depends on**: 없음. 068이 이 계획 뒤에 같은 `chat.ts`를 고치므로 068보다 먼저 한다.
- **Category**: bug (알림이 사용자의 다음 턴까지 밀림)
- **Planned at**: commit `c3a3a52c`, 2026-12-06

## Why this matters

사용자의 말: "그 알람이 다음 채팅에 전송되게 하니까 오케스트레이션 알림도 바로 전송이 안 돼서 불편하다."

대화가 쉬고 있을 때 `wake` 알림(서브에이전트·백그라운드 작업의 끝, 다른 대화의 메시지)과 보드의 호출은 새 run을
연다. 그런데 **직전 run이 실패했으면** 열지 않는다. 그래서 공급자 인증 오류 같은 실패 한 번 뒤에는, 서브에이전트가
끝나도 부모가 사용자가 다시 칠 때까지 모르고, 보드는 planner의 답을 기다리며 멈춘다. 이 규칙은 "실패한 턴을 자동으로
다시 돌리지 않는다"를 지키려고 둔 것인데, 알림 때문에 여는 run은 실패한 턴을 다시 돌리는 것이 아니다.

다른 에이전트와 비교(2026-12-06 조사): T3 Code는 직전 턴이 실패해도 새 알림이 쉬는 스레드를 바로 깨운다(실패로
붙잡는 것은 이미 줄에 있던 run뿐. `Orchestrator.ts` 2739-2788, 8320-8328. 테스트 "wakes the idle thread when a task
outlives a turn that failed on a live process"). Orca는 채팅 coordinator면 실패한 턴 뒤 사람이 이어 갈 때까지 붙잡고
(사용량 한도면 예약된 자동 재개 뒤 전달), 터미널 coordinator면 붙잡지 않는다. 이 계획은 T3 Code 쪽을 따른다.
공급자 장애는 이미 `providerRetries`의 대기로 따로 다루므로 Orca가 붙잡는 이유(사용량 한도)는 여기서 대기가 맡는다.

## Current state

**자동 run의 이른 return.** `packages/memory-agent/src/agent/chat.ts:3387-3401`:

```
        const automatic = Effect.gen(function* () {
          if ((yield* workTrace.parentNotificationsHeld(sessionId)) || session.agent !== null)
            return;
          // Never resume approval waits, cancelled runs, or failed parent turns automatically. A Goal
          // run a restart cut off continues its Plan, whether or not it ran a tool. Any other run a
          // restart cut off still wakes its conversation for what waits on it, as a finished run
          // does, unless its execution waits on something else, such as a blocker the user
          // resolves.
          const restarted = last.status !== "completed";
          const executionState = yield* execution.get(sessionId);
          const retrying = WorkflowExecutionState.isAnyOf(["retrying"])(executionState);
          const idle = WorkflowExecutionState.isAnyOf(["idle"])(executionState);
          // A run a failure on the way cut off runs again once its wait fired, in a Goal or not.
          const retried = yield* retriesFrom(sessionId, last);
          if (restarted && !retrying && !(cutByRestart(last) && idle) && !retried) return;
```

그 뒤(3402-3436)는 `workflows.reconcile`, Plan 승인(`!restarted && ownerApproves && ...`일 때만
`workflows.move(sessionId, "run")`), 보드 시작(`(!restarted || retrying) && executesPlan(workflow)`일 때만
`startBoard`)이고, 3437에서 `nextAutomatic`의 결과로 run을 하나 연다:

```
          yield* Option.match(yield* nextAutomatic, {
            onNone: () => Effect.void,
            onSome: AutomaticRun.$match({
              board: ({ calls }) => ... send(followupRunId, InternalFollowup.kanban({ calls })) ...,
              notifications: () =>
                Effect.flatMap(send(followupRunId, InternalFollowup.notification()), drain),
              cut: ({ by }) => ... continueCut / retryCut ...,
            }),
          });
```

**다음 자동 run 고르기.** `chat.ts:3282-3328` (요약 없이):

```
    const untoldBoardCalls = Effect.gen(function* () {
      const goalInstanceId = yield* workflows.goalInstanceId(sessionId);
      if (goalInstanceId === null || !(yield* kanbanBoard(sessionId))) return [];
      const waiting = (yield* orchestratorNotifications.untold(
        sessionId,
        "board",
        HashSet.empty(),
      )).filter((entry) => entry.payload.goalInstanceId === goalInstanceId);
      if (waiting.length === 0) return [];
      const { told } = toldIn(yield* runStore.thread(sessionId));
      return waiting.flatMap((entry): WaitingBoardCall[] =>
        HashSet.has(told, entry.id) ? [] : [{ id: entry.id, reasons: entry.payload.reasons }],
      );
    });
    /**
     * Which waiting reason the next automatic run answers. A run a failure on the way cut off runs
     * again first: no other automatic run starts after a failed run, and once another run ends the
     * cut run is no longer the last. ...
     */
    const nextAutomatic = Effect.gen(function* () {
      const last = yield* lastRun(sessionId);
      if (yield* retriesFrom(sessionId, last))
        return Option.some(AutomaticRun.cut({ by: "failure" }));
      // The board's loop executes the Plan, so the planner runs only when the loop needs it, and
      // not past a message waiting in the queue or an approval waiting for the user.
      const calls = yield* untoldBoardCalls;
      if (
        calls.length > 0 &&
        NextDelivery.$is("empty")((yield* queue.snapshot(sessionId)).nextDelivery) &&
        (yield* relayed.pending(sessionId)).length === 0
      )
        return Option.some(AutomaticRun.board({ calls }));
      if (yield* continuesFrom(sessionId, last))
        return Option.some(AutomaticRun.cut({ by: "restart" }));
      if (
        (yield* notifications.wakes(sessionId)) &&
        (yield* runStore.pendingInterrupts(sessionId)).length === 0
      )
        return Option.some(AutomaticRun.notifications());
      return Option.none<AutomaticRun>();
    });
```

`notifications`는 `taskNotifications(...)`(`agent/task-notifications.ts:46-85`)의 값이고 `wakes:
notifications.wakes`(59행)로 `OrchestratorNotifications.wakes`를 그대로 내보낸다.

**run 시작의 같은 검사.** `chat.ts:2185-2208` (`api.start` 안, 자동 run일 때):

```
        if (notificationFollowup || kanbanFollowup !== null || cutFollowup !== null) {
          const current = yield* sessions.get(sessionId);
          const last = yield* lastRun(sessionId);
          // A run the restart cut off wakes for its notifications as a finished one does. Only a
          // run something outside it cut off is continued, and one a failure cut off only while
          // its retry is still due: a cancel since the retry was sent took it back.
          const due = Option.exists(
            HashMap.get(yield* Ref.get(toRetry), sessionId),
            (runId) => runId === last?.runId,
          );
          const ready =
            isTruthy(last) &&
            Match.value(cutFollowup).pipe(
              Match.when(null, () => cutByRestart(last) || last.status === "completed"),
              Match.when("restart", () => cutOutside(last)),
              Match.when("failure", () => cutOutside(last) && due),
              Match.exhaustive,
            );
          if (
            current.archivedAt !== null ||
            (yield* workTrace.parentNotificationsHeld(sessionId)) ||
            !ready
          )
            return refused({ error: "notification_followup_deferred" });
        }
```

`cutByRestart`(chat.ts:392-393)는 `run.status === "failed" && run.error?.code === serverRestartedCode`다.

**run이 끝난 뒤의 순서.** `settleQueue`(chat.ts:1118-1145)는 `settleQueueAfter`(실패·aborted면
`queue.holdWaiting`으로 기다리던 사용자 메시지를 붙잡는다, 1060-1074) → `retryLater`(`retriedAfter(run)`이면
공급자 재시도 대기를 저장한다, 1107-1111) → 마지막에 `wakeNotifications(sessionId)` 순이다. 그래서 깨울 때는 재시도
대기가 이미 저장돼 있다. 재시도 대기는 재시도 run이 끝날 때까지 `providerRetries.pending(sessionId)`(workflow/
provider-retry.ts:170-178)에 남는다.

**사용자 메시지 줄.** 자동 run은 기다리던 사용자 메시지를 먼저 보낸다(chat.ts:3466-3475):

```
        // A run waiting for approvals goes on with their answers first. After a cancel or a failure
        // waiting messages are held, so one waiting now was confirmed by the user since.
        yield* Effect.when(
          queued,
          Effect.map(
            queue.snapshot(sessionId),
            (snapshot) =>
              last.status !== "interrupted" && NextDelivery.$is("server")(snapshot.nextDelivery),
          ),
        ).pipe(
          Effect.flatMap(Option.match({ onSome: () => Effect.void, onNone: () => automatic })),
        );
```

실패 뒤 붙잡힌 메시지는 `server`가 아니므로 이 계획 뒤에도 보내지지 않는다. 이 부분은 고치지 않는다.

**run 기록.** `packages/memory-agent/src/loop/store.ts:109-116`의 `StoredRun`에는 끝난 시각이 없다:

```
export interface StoredRun {
  readonly runId: string;
  readonly threadId: string;
  readonly status: RunStatus;
  readonly error: { readonly message: string; readonly code?: string } | null;
  readonly savedSteps: number;
  readonly continuesCut: boolean;
}
```

`RunRow`(132-140), `storedRun`(141-151), 그리고 SELECT 두 곳(`runRow` 569행, `lastRunRow` 580행:
`SELECT run_id, thread_id, status, error, error_code, saved_steps, continues_cut`)이 이 모양을 만든다.
`chat_runs.finished_at`(INTEGER ms, 끝나지 않았으면 NULL)은 표에 있다(db/migrations.ts:1449). `StoredRun`을 손으로
만드는 코드는 `src`·`tests`에 없다(`rg "savedSteps:"`로 확인함: `tests/workflow/execution.test.ts:425`의 `storedRun`은
SQL 행을 쓰는 도우미라 이 타입이 아니다. 실행자가 다시 확인한다).

**깨우는 행.** `packages/memory-agent/src/sessions/orchestrator-notifications.ts:269-282`:

```
  const wakingRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ waking: Schema.Finite }),
    execute: (sessionId) => sql`
      SELECT 1 AS waking FROM orchestrator_notifications n
      WHERE n.session_id = ${sessionId} AND n.state = 'waiting'
        AND n.delivery = 'wake' AND n.sender <> 'board'
        AND NOT EXISTS (
          SELECT 1 FROM parent_notification_holds h WHERE h.session_id = n.session_id
        )
      LIMIT 1`,
  });
```

`wakes`(356-361)가 이것을 부른다. `created_at`은 `isoNow`(128-130, `DateTime.formatIso(DateTime.makeUnsafe(ms))`)로
적은 ISO 문자열이라 같은 꼴의 문자열끼리는 문자열 비교로 순서가 맞다. `NotificationEntry`는 `createdAt`을 가진다(75-87).

**관련 결정.** `docs/decisions.md:111`: "취소 뒤 자동 재개 금지는 Work Trace의 `parent_notification_holds`에
영속화한다. 다음 명시적 사용자 턴이 실행 권한을 얻으면 hold를 지운다." 실패 뒤의 금지는 decisions.md에 따로 적힌
줄이 없고 위 코드 주석("Never resume ... failed parent turns automatically")에만 있다.

**run이 live 목록에서 빠지는 때와 재시도 대기가 저장되는 때 사이의 틈.** `agent/live-runs.ts:80-88`의 `release`는
run을 live 목록에서 먼저 빼고 그다음 `settle`(= `settleQueue`)을 돌린다:

```
      const release = (options.releaseResources ?? Effect.void).pipe(
        Effect.ensuring(
          Ref.update(held, (state) =>
            Option.exists(HashMap.get(state.runs, sessionId), (current) => current === run)
              ? { ...state, runs: HashMap.remove(state.runs, sessionId) }
              : state,
          ),
        ),
        Effect.andThen(options.settle ?? Effect.void),
```

그래서 `settleQueue`가 `providerRetries.wait`를 저장하기 전에, 다른 곳에서 온 깨우기가 이 대화를 볼 수 있다. 그런
깨우기는 세 곳에서 온다: 서브에이전트·백그라운드 작업의 끝(chat.ts:763-766), `notify_session`(chat.ts:1600), 보드의
attention(chat.ts:773-774). 그 틈에서는 "재시도 대기가 없다"가 "아직 저장되지 않았다"일 수 있다.

**한 run의 대기를 상태와 상관없이 찾는 법.** `workflow/provider-retry.ts:131-138`의 `wait`가 이미 그렇게 읽는다:

```
        const runWaits = yield* waitsOf(
          storage.executionsWith(providerRetryWorkflow, { runId: request.runId }),
        );
```

`storage.executionsWith`(`workflow/owner-workflow-storage.ts:131-134`, 362)는 payload 필드로 거른 실행을 상태와
상관없이(대기 중, 끝남, 중단됨) 준다. `pending(sessionId)`(170-178)은 대화의 **모든** run의 대기 중인 것을 준다.
`status`(chat.ts:2992-2998)는 그중 마지막 run의 것만 본다(`wait.runId === last?.runId`).

**실패 뒤 보드 시작.** `automatic`의 보드 시작(chat.ts:3426-3433):

```
          if ((!restarted || retrying) && executesPlan(workflow)) {
            const refused = yield* startBoard(sessionId);
            ...
          }
```

실패한 Goal run 뒤 실행 상태는 `stopped(run_failed)`다(`workflow/execution.ts:325-331`의 `stop(sessionId, "run_failed",
runId)`, 그리고 재시작 뒤 진척이 없을 때 231행). 알림 run은 실행 상태를 바꾸지 않는다(`execution.start`는 자동 run이
아닐 때만 부른다, chat.ts 2236-2241). 그래서 이 계획 뒤 "실패 → 알림 run(completed) → 다음 깨우기"에서는
`restarted`가 거짓이 되어, 사용자 없이 보드를 시작할 수 있다. 막아야 한다(설계 6).

## 설계 (정한 것, 바꾸지 않는다)

1. **적용 범위.** 직전 run(`last`)이 `status === "failed"`이고, 재시작으로 끊긴 것(`cutByRestart`)이 아니고,
   `finishedAt`이 있을 때만 새 규칙이 선다. 이것을 `afterFailedTurn(sessionId, last): Effect<Option<string>, never>`로 두고,
   서면 `last.finishedAt`의 ISO 문자열(`DateTime.formatIso(DateTime.makeUnsafe(ms))`)을 준다. 다음이면 `None`이다:
   - `last.runId`의 대기가 지금 기다리고 있다(`providerRetries.pending(sessionId)`를 `wait.runId === last.runId`로 거른
     것이 있다). 재시도 run이 먼저 돌고 기다리던 알림을 함께 전한다. 다른 run이 먼저 끝나면 끊긴 run이 마지막 run이
     아니게 되어 재시도가 사라진다. 다른 run의 오래된 대기는 보지 않는다(그것이 뒤의 실패를 막지 않게).
   - `retriedAfter(last)`가 참인데 `last.runId`의 대기가 **한 번도** 저장되지 않았다(새 `providerRetries.waitsFor(runId)`가
     빔). `settleQueue`가 아직 대기를 저장하지 않은 틈이다(Current state의 live-runs 틈). `settleQueue`는 끝에
     `wakeNotifications`를 다시 부르므로, 대기를 저장한 뒤 다시 판단한다.
   - 위 두 읽기가 실패했다. 대기가 있는 것으로 보고(`None`) `fallbackLogged`로 적는다. 오류 채널을 넓히지 않는다.
   - `aborted`(사용자의 취소, Goal 일시 중지·멈춤, 보관·삭제)는 바꾸지 않는다. 그 경우는 068이 다룬다.
2. **실패 뒤에 온 것만 깨운다.** 새 규칙이 선 때는 `created_at > since`인 `wake` 알림(보드 제외)이나 보드 호출이
   있을 때만 run을 연다. 연 run은 지금처럼 기다리던 알림을 모두 전한다(오래된 것도). 이유: run이 끝날 때마다
   `settleQueue`가 대화를 다시 깨운다. 알림 run이 같은 이유로 또 실패하면, 그 알림들은 새 실패보다 먼저 왔으므로
   다시 깨우지 않는다. 이 조건이 없으면 실패하는 run이 끝없이 다시 돈다.
3. **나머지 조건은 그대로다.** hold(`parentNotificationsHeld`), 외부 에이전트 대화(`session.agent !== null`), 보관,
   승인 대기(`pendingInterrupts`), 보드 호출의 줄·승인 조건, 실패 뒤 붙잡힌 사용자 메시지는 지금과 같다.
4. **Plan 승인은 바꾸지 않는다.** `!restarted`일 때만 한다.
5. **`send`의 검사도 같은 규칙을 따른다.** `cutFollowup === null` 갈래가 `afterFailedTurn`이 `Some`일 때도 통과한다.
   "실패 뒤에 온 것만" 검사는 `nextAutomatic`이 하고 `send`는 하지 않는다(`send`는 어떤 run인지 고르지 않는다).
6. **실패로 멈춘 실행은 알림 run 뒤에도 보드를 시작하지 않는다.** `automatic`의 보드 시작 조건에 "실행 상태가
   `stopped`이고 `reason`이 `run_failed`가 아니다"를 더한다. 실패로 멈춘 Goal의 보드를 다시 켜는 일은 사용자의 턴
   (`execution.start`가 실행 상태를 바꾼다)이나 재시도가 한다. 이 조건이 지금의 흐름을 깨는지는 Step 3의 Verify에 있는
   `tests/workflow/execution.test.ts`와 `tests/agents/cut-retry.test.ts`가 본다.

## 이 저장소의 규칙 (지킨다)

- AGENTS.md 코드 규칙: `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable/nanoid 금지(기존 코드에 있는 것은
  그대로 두고 새 코드에 쓰지 않는다). Effect v4, typed error, 분기는 `Match`나 `Option.match`. 포맷팅만 하는 수정 금지.
- 주석은 영어, 쉬운 말. 새 주석에 계획 번호를 쓰지 않는다. decisions.md와 README는 한국어.
- 커밋 메시지는 한국어 conventional commit이고 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  `git add -A`, `git commit -a`, `--no-verify` 금지. 자기 경로만 stage한다.
- 테스트는 `--maxWorkers=4`로 돌린다. 머신 부하가 높으면 시간 초과가 날 수 있다. 실패한 파일만 다시 돌려 통과하면
  flaky로 보고 Report back에 적는다.

## Worktree 준비 (Step 1 전에 한 번)

```
vp install
vp config
git checkout -- AGENTS.md   # vp config가 고쳐 쓰므로 되돌린다
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/
BASE=$(git rev-parse HEAD)
```

## Steps

### Step 1: run 기록에 끝난 시각을 싣는다

`packages/memory-agent/src/loop/store.ts`:

- `StoredRun`에 `readonly finishedAt: number | null;`을 더하고 doc 주석에 "`finishedAt` is when it ended, in
  milliseconds; null while it runs."를 붙인다.
- `RunRow`에 `finished_at: Schema.NullOr(Schema.Finite)`, `storedRun`에 `finishedAt: row.finished_at`.
- SELECT 두 곳(569, 580)에 `finished_at`을 더한다. `RunRow`를 쓰는 다른 SELECT가 있으면(`rg "Result: RunRow"
  packages/memory-agent/src/loop/store.ts`) 모두 더한다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/cut-retry.test.ts tests/workflow/execution.test.ts
```

기대: typecheck 0, 테스트 모두 통과(동작은 바뀌지 않았다).

### Step 2: "그 시각 뒤에 온" 깨우는 알림과 run의 대기 기록을 묻는다

2.1 `packages/memory-agent/src/sessions/orchestrator-notifications.ts`:

- `wakingRow`의 Request를 `Schema.Struct({ sessionId: Schema.String, since: Schema.NullOr(Schema.String) })`로 바꾸고
  WHERE에 `AND (${since} IS NULL OR n.created_at > ${since})`를 더한다.
- `wakes(sessionId)`는 `wakingRow({ sessionId, since: null })`를 부른다(동작 같음).
- 새 메서드 `wakesSince(sessionId: string, since: string)`: `wakingRow({ sessionId, since })`. doc 주석: "As `wakes`,
  counting only rows stored after `since`, an ISO time."
- `chat.ts`는 이 메서드를 `orchestratorNotifications.wakesSince`로 바로 부른다. `task-notifications.ts`는 고치지 않는다.

2.2 `packages/memory-agent/src/workflow/provider-retry.ts`의 반환 객체에 `pending` 다음으로 더한다:

```
    /** Every wait stored for the run, pending or ended, oldest first. */
    waitsFor: (runId: string) =>
      Effect.map(
        waitsOf(storage.executionsWith(providerRetryWorkflow, { runId })),
        (waits) => waits.toSorted((left, right) => left.sequence - right.sequence).map(view),
      ),
```

(`toSorted`가 lint나 대상 버전에 걸리면 `pending`이 쓰는 꼴을 따른다.)

2.3 테스트:

- `packages/memory-agent/tests/sessions/orchestrator-notifications.test.ts`(같은 파일의 `target`·`putTask`를 쓴다):
  `putTask("t-1", "wake")`로 행을 넣고 그 행의 `createdAt`을 읽는다. `wakesSince(to.id, createdAt)`은 false,
  `"2000-01-01T00:00:00.000Z"`를 주면 true다. hold를 걸면(`WorkTraceStore.holdParentNotifications`) 둘 다 false다.
- `waitsFor`는 `tests/agents/cut-retry.test.ts`의 C에서 쓴다(아래).

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/sessions/orchestrator-notifications.test.ts tests/agents/cut-retry.test.ts
```

기대: typecheck 0, 모두 통과.

커밋(Step 1·2 함께): `refactor(notifications): run이 끝난 시각, 그 뒤에 온 깨우는 알림, run의 대기 기록을 읽는다`

### Step 3: 실패한 run 뒤에도 그 뒤에 온 알림과 보드 호출로 run을 연다

`packages/memory-agent/src/agent/chat.ts`:

3.1 `retriesFrom`(811행 근처) 다음에 도우미를 둔다:

```
  /**
   * When `last`, the conversation's newest run, failed and nothing runs it again, the time it ended:
   * a notification or a board call that came after it starts a run, as after a finished run. None
   * while a retry of it waits, and while one it should get is not stored yet: the retry run goes
   * first and tells what waits. A wait that cannot be read counts as one.
   */
  const afterFailedTurn = (sessionId: string, last: StoredRun) =>
    Effect.gen(function* () {
      if (last.status !== "failed" || cutByRestart(last) || last.finishedAt === null)
        return Option.none<string>();
      const waiting = (yield* providerRetries.pending(sessionId)).some(
        (wait) => wait.runId === last.runId,
      );
      const unstored = retriedAfter(last) && (yield* providerRetries.waitsFor(last.runId)).length === 0;
      return waiting || unstored
        ? Option.none<string>()
        : Option.some(DateTime.formatIso(DateTime.makeUnsafe(last.finishedAt)));
    }).pipe(fallbackLogged("Retry waits unreadable; a failed run wakes nothing", () => Option.none<string>()));
```

`DateTime`, `retriedAfter`가 import돼 있지 않으면 더한다(`retriedAfter`는 이미 `../loop/store.ts`에서 온다).
`fallbackLogged`는 `../runtime/logged-failures.ts`에 있고 이 파일이 이미 쓴다. 결과의 오류 채널은 `never`다.

3.2 `untoldBoardCalls`와 `nextAutomatic`을 `since: Option.Option<string>`을 받는 함수로 바꾼다.

- `untoldBoardCalls(since)`: `waiting`(지금 Goal의 호출로 거른 뒤)이 비면 `[]`. `since`가 `Some`인데 `waiting`
  가운데 `entry.createdAt > since.value`인 것이 없으면 `[]`. 그 밖에는 지금처럼 told가 아닌 호출을 **모두** 준다.
- `nextAutomatic(since)`: 보드 호출은 `untoldBoardCalls(since)`. 알림은 `Option.match(since, { onNone: () =>
  notifications.wakes(sessionId), onSome: (value) => orchestratorNotifications.wakesSince(sessionId, value) })`.
  나머지 순서와 조건은 그대로.
- doc 주석의 "no other automatic run starts after a failed run"을 "after a failed run only a notification or a board
  call that came after it starts one, and none while its retry waits or is still to be stored"로 고친다.

3.3 `automatic`의 이른 return을 바꾼다:

```
          const retried = yield* retriesFrom(sessionId, last);
          const resumes = !restarted || retrying || (cutByRestart(last) && idle) || retried;
          // After a failed run nothing runs again, a notification or a board call that came after
          // it still starts a run.
          const afterFailure = resumes ? Option.none<string>() : yield* afterFailedTurn(sessionId, last);
          if (!resumes && Option.isNone(afterFailure)) return;
```

그 아래 `nextAutomatic` 호출을 `nextAutomatic(afterFailure)`로 바꾼다. Plan 승인(`!restarted && ...`)은 그대로 둔다.
맨 위 주석 "Never resume approval waits, cancelled runs, or failed parent turns automatically."를 "Never resume approval
waits, cancelled runs, or failed parent turns automatically; a notification or a board call that came after a failed
turn still starts a run of its own."로 고친다.

3.4 보드 시작(3426-3433)의 조건에 설계 6을 더한다:

```
          // A Goal a failed run stopped starts its board again only with the user's turn or a retry.
          const failedGoal =
            executionState._tag === "stopped" && executionState.reason === "run_failed";
          if ((!restarted || retrying) && !failedGoal && executesPlan(workflow)) {
```

(`executionState`는 위에서 읽은 `execution.get(sessionId)`의 값이다. 태그 비교 대신 이 파일이 쓰는
`WorkflowExecutionState.isAnyOf(["stopped"])`로 좁혀도 된다.)

3.5 `api.start`의 검사(2185-2208)를 바꾼다. `ready`를 계산하기 전에:

```
          const afterFailure =
            cutFollowup === null && isTruthy(last)
              ? yield* afterFailedTurn(sessionId, last)
              : Option.none<string>();
```

`Match.when(null, ...)`을 `cutByRestart(last) || last.status === "completed" || Option.isSome(afterFailure)`로 바꾼다.
주석 첫 줄을 "A run the restart cut off, or a failed run nothing runs again, wakes for its notifications as a finished
one does."로 고친다.

3.6 문서: `packages/memory-agent/src/agent/README.md`의 자동 follow-up 줄(82행 근처, "자동 follow-up은 기다리는 이유…")에
한 문장을 더한다: "마지막 run이 실패했으면(재시작으로 끊긴 것 제외) 그 run의 재시도 대기가 기다리지도 저장될
참이지도 않을 때, 그 run이 끝난 뒤에 온 `wake` 알림과 보드 호출만 run을 연다. 실패로 멈춘 Goal의 보드는 그 run이
다시 시작하지 않는다." `packages/memory-agent/src/sessions/README.md`의 `OrchestratorNotifications` 줄(23행 근처)에
`wakesSince(sessionId, since)`를 `wakes` 설명 다음에 한 문장으로 더한다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/cut-retry.test.ts tests/agents/async-subagents.test.ts tests/agents/background-tasks.test.ts tests/agent/task-status-delivery.test.ts tests/agent/dispatch-delivery.test.ts tests/chat/run-and-queue.test.ts tests/workflow/execution.test.ts
```

기대: typecheck 0, 모두 통과(아직 새 테스트는 없다).

### Step 4: 테스트

새 테스트 A·B·E·F·H는 **고치기 전 코드에서 실패해야** 한다. 확인 방법: 테스트를 쓴 뒤 `git stash`를 쓰지 말고,
`git worktree add ../wt-067-base $BASE`로 기준 코드를 따로 꺼내 같은 테스트 파일을 복사해 돌린다(준비 명령은 위
Worktree 준비와 같다). 기준 코드에는 `wakesSince`·`waitsFor`가 없으므로 그것을 쓰는 단언은 복사본에서 빼거나 SQL로
바꾼다. A·B·E·F·H가 실패하는 것을 보고 그 worktree를 `git worktree remove`로 지운다. C·D·G는 지금도 통과하는
지킴이 테스트다(고친 뒤에도 그대로여야 한다). 결과를 Report back에 적는다.

**깨우는 방법.** `env.reopen`은 쓰지 않는다(재시작이 보드 loop를 띄우고, loop의 첫 look이 `recordPlanner(…, Some([]))`로
기다리던 보드 호출을 지운다: `kanban/orchestrator.ts:1276-1281`, `sessions/orchestrator-notifications.ts:209-231`, 그리고
`cut-retry.test.ts:115`의 주석). 대신 이 도우미로 깨운다:

```
/** Wakes the conversation as a page does when it removes a queued message. */
const wake = (sessionId: string) =>
  current(
    Effect.gen(function* () {
      const item = yield* (yield* MessageQueue).add(sessionId, "poke", [], "wake");
      yield* (yield* AgentChat).editQueued(sessionId, item.id, QueueEdit.remove());
    }),
  );
```

(`MessageQueue`, `QueueEdit`의 import와 `add`의 인자 꼴은 `tests/chat/run-and-queue.test.ts:206-260, 394, 475`을 본다.
`editQueued`의 `remove`는 `wakeNotifications`를 부른다, chat.ts:3237-3241.)

**알림을 넣는 도우미**(cut-retry.test.ts): `OrchestratorNotifications.put({ sessionId, sender: "conversation", delivery:
"wake", payload: { projectId, fromSessionId, fromRunId: "run-1", body } })`. `fromSessionId`는 같은 프로젝트에
`Sessions.create`로 만든 다른 대화다(본보기 `tests/sessions/orchestrator-notifications.test.ts`의 `target`). 넣은 행의
`id`를 돌려준다.

**`delivered_run_id`는 `until(...)` 안에서 읽는다**(run의 기록이 끝난 뒤에야 run이 전한 것을 적는다.
본보기 `async-subagents.test.ts:297-300`).

`packages/memory-agent/tests/agents/cut-retry.test.ts` (본보기: 같은 파일의 `"a failure the user has to fix is not run
again"`, `runsOf`, `settled`, `started`, `boardCallWaiting`, `BoardCallRow`):

- `scripts`에 이 대화들을 더한다: `"login lost then told": [loginLost, answered]`, `"login lost with a held message":
  [loginLost, answered]`, `"login lost then held": [loginLost, answered]`, `"outage then told": [outage, answered]`,
  `"login lost then a board call": [loginLost, answered]`, `"told before login lost": [loginLost, answered]`.
- **A** "a message that comes after a failure the user has to fix wakes the conversation": `started("login lost then
  told")`, `until`로 run이 하나이고 `failed`가 될 때까지 기다린 뒤 `runsOf`가
  `toMatchObject([{ status: "failed", error_code: "provider_auth_failed" }])`. 알림을 넣고 `wake(sessionId)`.
  `settled(sessionId, 2)`, `runsOf`가 `toMatchObject([{ status: "failed" }, { status: "completed", continues_cut: 0 }])`.
  `until` 안에서 알림 행의 `delivered_run_id`가 둘째 run의 id가 될 때까지 기다린다.
- **C** (지킴이) "a message that comes while a failed run waits to run again goes with the retry": `started("outage
  then told")`, `until(status.providerRetry)`, 알림을 넣고 `wake(sessionId)`. `settled(sessionId, 2)`, 1초 더 기다린 뒤
  `runsOf`가 `toMatchObject([{ status: "failed", error_code: "provider_failed", continues_cut: 0 }, { status:
  "completed", continues_cut: 1 }])`이고 길이가 2다. `until` 안에서 알림의 `delivered_run_id`가 재시도 run의 id다.
  첫 run의 `waitsFor`가 하나 이상이다.
- **D** (지킴이) "a stopped conversation is not woken after a failure": `started("login lost then held")`, run이
  `failed`인 것을 본 뒤 `WorkTraceStore.holdParentNotifications(sessionId)`, 알림을 넣고 `wake(sessionId)`, 1초 뒤 run이
  하나뿐이다.
- **E** "a message held after a failure stays held when a notification wakes the conversation": `started("login lost
  with a held message")`, run이 `failed`인 것을 본 뒤 `MessageQueue`의 `add(sessionId, "later", [], "wake")`와
  `holdWaiting(sessionId)`로 실패가 붙잡은 메시지를 흉내 낸다. 알림을 넣고 `wake(sessionId)`(도우미가 넣고 지우는
  "poke"는 hold 뒤에 들어가므로 held가 아니지만 바로 지워진다). `settled(sessionId, 2)`. 단언:
  - 둘째 run의 모델 요청(`TestEnv`의 `provider.invocations`에서 `run.threadId === sessionId`이고 첫 요청이 아닌 것)의
    history에 텍스트가 `"later"`인 user 메시지가 없다.
  - `MessageQueue.snapshot(sessionId)`의 항목 가운데 텍스트가 `"later"`인 것의 `state`가
    `{ _tag: "held", draft: null }`이다(`src/queue/queue-state.ts:30`의 `held: { draft }`).
  - 기준 코드에서는 run이 하나뿐이라 `settled(…, 2)`에서 실패한다.
- **F** "a board call that comes after a failed planner turn wakes the conversation": `boardCallWaiting`을 본떠 Goal과
  보드를 등록하되 `recordPlanner`는 **나중에** 부른다(loop는 띄우지 않는다). `send(sessionId, "login lost then a board
  call")`, run이 `failed`인 것을 본 뒤 `recordPlanner(...)`로 호출을 넣고 `wake(sessionId)`. `settled(…, 2)`, `until` 안에서
  호출의 `delivered_run_id`가 둘째 run의 id다. 보드 대화에 대한 `send`가 거절되면 그 이유를 적고 F만 빼고 계속한다.
- **G** (고리 지킴이) "a message that came before the failure does not wake after it": `current(selectTestModel())`로
  모델을 고르고 `freshSession`으로 대화를 만든 뒤 알림을 먼저 넣고 `send(sessionId, "told before login lost")`. run이
  `failed provider_auth_failed`로 끝난 것을 `until`로 본 뒤 `wake(sessionId)`, 1초 뒤 `runsOf`가
  `toMatchObject([{ status: "failed", error_code: "provider_auth_failed" }])`이고 길이가 1이다.

`packages/memory-agent/tests/agents/async-subagents.test.ts`:

- **B** "a child that ends after its parent's turn failed wakes the parent": 그 파일의 `parentSession`, `receiptFrom`,
  `send`, `followedUp`, `runningRuns`, `deliveredCompletions`, `turns.release`를 쓴다.
  `receiptFrom(yield* send(sessionId, "dispatch only"))`로 아이를 띄우고 `until(runningRuns(sessionId) === 0)`을 기다린
  뒤, 부모의 run을 인증 실패로 끝난 것으로 고친다:
  `UPDATE chat_runs SET status = 'failed', error = 'login lost', error_code = 'provider_auth_failed' WHERE thread_id = ?`
  (`finished_at`은 그대로 둔다. 아이의 끝보다 앞선다). 그 행이 `failed`로 읽히는지 단언한다. `turns.release("nap")` 뒤
  `until(followUp() && running === 0)`과 `until(deliveredCompletions === 1)`.

`packages/memory-agent/tests/workflow/execution.test.ts`:

- **H** "a notification run after a failed Goal run does not start its board": 같은 파일의 "the board takes over an
  approved Plan left without one after the next turn"(143행)이 보드 없이 실행 중인 Plan을 만드는 꼴을 따른다. 그 상태에서
  `WorkflowExecution.stop(sessionId, "run_failed")`로 실패로 멈춘 실행을 만들고, 마지막 run은 completed로 둔다(알림
  run이 끝난 뒤와 같다). `wake(sessionId)`(이 파일에 같은 도우미를 둔다) 뒤 `afterFollowup`을 기다리고
  `session.board`가 false다. 기준 코드에서는 보드가 시작돼 실패한다. 이 상태를 만들 수 없으면 그 이유를 적고 H만
  빼고 계속한다.

**Verify**:

```
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/cut-retry.test.ts tests/agents/async-subagents.test.ts tests/sessions/orchestrator-notifications.test.ts tests/workflow/execution.test.ts
```

기대: 모두 통과. 기준 코드에서는 A·B·E·F·H가 실패.

커밋(Step 3·4 함께): `fix(chat): 실패한 run 뒤에 온 알림과 보드 호출도 대화를 깨운다`

### Step 5: 결정 기록

`docs/decisions.md` 맨 끝에 더한다:

```
## 실패한 run 뒤에 온 알림과 보드 호출은 대화를 깨운다 (2026-12-06)

- 결정: 대화의 마지막 run이 실패했고(서버 재시작으로 끊긴 것 제외) 그 run의 재시도 대기가 기다리지도 저장될 참이지도 않으면, 그 run이 끝난 뒤에 온 `wake` 알림(작업의 끝, 다른 대화의 메시지)과 지금 Goal의 보드 호출이 끝난 run 뒤처럼 새 run을 연다. 연 run은 기다리던 알림을 모두 전한다. 실패 전에 온 것만 있으면 깨우지 않는다. 같은 이유로 또 실패한 run 뒤에 끝없이 다시 돌지 않게 하기 위해서다.
- 그대로 둔 것: 실패한 턴 자체를 자동으로 다시 돌리지 않는다(공급자 재시도 대기는 예외, "끊긴 실행은 사람에게 묻지 않고 이어 간다"). 실패 뒤 붙잡힌 사용자 메시지는 붙잡힌 채로 둔다. 알림 run은 Plan을 승인하지 않고, 실패로 멈춘 Goal(`stopped(run_failed)`)의 보드를 시작하지 않는다. 재시도 대기가 있거나 아직 저장되기 전이면 재시도 run이 먼저 돌고 알림을 함께 전한다. 대기를 읽지 못하면 대기가 있는 것으로 본다. 사용자의 취소(`parent_notification_holds`)와 `aborted`는 바꾸지 않았다.
- 비교: T3 Code는 직전 턴이 실패해도 새 알림이 쉬는 스레드를 바로 깨우고, 실패로 붙잡는 것은 이미 줄에 있던 run뿐이다. Orca는 채팅 coordinator면 실패한 턴 뒤 사람이 이어 갈 때까지 붙잡고, 터미널 coordinator면 붙잡지 않는다.
- 사용자: "그 알람이 다음 채팅에 전송되게 하니까 오케스트레이션 알림도 바로 전송이 안 돼서 불편하다." (계획 067)
```

**Verify**: `vp lint` (루트). 기대: error 0, 새 warning 없음.

커밋: `docs(decisions): 실패한 run 뒤에 온 알림이 대화를 깨운다는 결정을 적는다`

### Step 6: 마지막 확인

```
vp run memory-agent#typecheck && vp run agent#typecheck && vp lint
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/agent tests/sessions tests/chat tests/workflow tests/kanban
```

기대: typecheck 0, lint error 0이고 새 warning 없음, 테스트 모두 통과(부하로 시간 초과가 나면 그 파일만 다시 돌린다).

## Done criteria

- `git diff --stat $BASE..HEAD`가 이 경로만 보인다: `packages/memory-agent/src/loop/store.ts`,
  `packages/memory-agent/src/sessions/orchestrator-notifications.ts`, `packages/memory-agent/src/workflow/provider-retry.ts`,
  `packages/memory-agent/src/agent/chat.ts`, `packages/memory-agent/src/agent/README.md`,
  `packages/memory-agent/src/sessions/README.md`, `packages/memory-agent/tests/agents/cut-retry.test.ts`,
  `packages/memory-agent/tests/agents/async-subagents.test.ts`, `packages/memory-agent/tests/sessions/orchestrator-notifications.test.ts`,
  `packages/memory-agent/tests/workflow/execution.test.ts`, `docs/decisions.md`.
- `rg -n "afterFailedTurn" packages/memory-agent/src/agent/chat.ts`가 정의 하나와 쓰는 곳 둘(automatic, start)을 보인다.
- Step 6의 명령이 모두 기대대로다.
- 기준 코드에서 A·B·E·F·H가 실패하는 것을 확인했다(Report back에 적음. F나 H를 뺐으면 그 이유).

## Out of scope (건드리지 않는다)

- 사용자 취소 뒤의 hold(`parent_notification_holds`), `aborted` run 뒤의 동작, 채팅 멈춤과 보드(068).
- 보드 run이 시작한 작업의 `next_run` 배달(`agent/notification-delivery.ts`).
- 실패 뒤 사용자 메시지 줄의 hold 규칙(`settleQueueAfter`). 같은 live-runs 틈에서 자동 run이 아직 붙잡히지 않은 사용자
  메시지를 먼저 보낼 수 있는 것은 이 계획 전부터 있던 일이다. 고치지 않고 Report back에 관찰만 적어도 된다.
- 화면(`apps/agent`)의 문구와 "다음 답에 함께 전할 알림" 표시.
- `agent/task-notifications.ts`.

## STOP conditions

- Drift check에서 발췌한 코드가 달라졌다.
- 기준 코드에서 A·B·E 가운데 통과하는 것이 있다(테스트가 바뀐 동작을 보지 못한다).
- 고친 뒤 기존 테스트가 실패하고, 실패한 파일만 다시 돌려도 계속 실패한다. 특히 설계 6의 보드 시작 조건이 기존
  흐름(예: 실패 뒤 사용자의 턴이 보드를 다시 켜는 흐름)을 깨면 STOP.
- `wakesSince`의 문자열 비교가 `created_at`의 꼴 때문에 맞지 않는다(예: 밀리초 자릿수가 다른 행이 있다).

## Maintenance note

- 이후 `automatic`의 조건을 바꾸는 계획(068 등)은 `resumes`/`afterFailure` 두 값을 기준으로 생각한다.
- 실패 run 전에 와서 그 run이 전하지 못한 알림은 사용자의 다음 턴이나 다음 새 알림까지 기다린다. 이것은 고리를 막는
  대가다.
- `finished_at`과 같은 밀리초에 들어온 알림은 `>` 비교라 깨우지 않는다(같은 꼴로 끝난 run과 겹친 알림은 드물고, 다음
  새 알림이나 사용자 턴이 전한다).
- 재시도 대기를 다루는 코드(`settleQueue`, `retryLater`, `ProviderRetries`)를 바꾸면 `afterFailedTurn`의 두 읽기가
  여전히 "기다리는 중"과 "저장될 참"을 가르는지 본다.

## Report back

- 각 Step의 Verify 결과(통과 수, typecheck·lint 결과)와 커밋 hash.
- 기준 코드에서 A·B·E·F·H가 실패한 모습(오류 줄 하나씩).
- flaky로 본 테스트와 다시 돌린 결과.
- F나 H를 뺐다면 그 이유.
