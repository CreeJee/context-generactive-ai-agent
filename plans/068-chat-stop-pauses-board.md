# Plan 068: 채팅의 멈춤이 그 대화의 보드도 일시 중지하고, 돌던 카드는 실패 없이 ready로 돌아가며, Goal 재개가 대화를 다시 깨운다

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
> **Drift check (먼저 실행)**: 계획 067이 이미 merge돼 있어야 한다(`rg -n "afterFailedTurn"
> packages/memory-agent/src/agent/chat.ts`가 정의와 두 쓰임을 찾는다. 없으면 STOP). 아래 "Current state"의 발췌는
> **줄 번호가 아니라 기호 이름과 글로 찾는다**(067이 `chat.ts`를 20줄쯤 밀었다). 찾은 코드의 뜻이 발췌와 다르면 STOP:
> `cancel`의 순서, `controlWorkflow`, `automatic`의 `resumes`/`afterFailure`, `start`의 `notification_followup_deferred`
> 검사, `subagents.stopSession`, `ActiveChild`, `CardRuns.stop`, `deliver`의 첫 검사, `takeUp`의 `Stopped` 갈래, tick의
> `paused` 처리.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (사용자의 멈춤과 Goal 재개가 하는 일을 넓힌다. 보드 카드의 상태를 바꾼다)
- **Depends on**: plans/067-wake-after-failed-turn.md (같은 `chat.ts`의 `automatic`·`start`를 고친다. 067 뒤에 한다)
- **Category**: bug (채팅을 멈추면 보드 카드가 실패로 셈되고 보드가 소리 없이 멈춘다)
- **Planned at**: commit `82be87ab`, 2026-12-06

## Why this matters

사용자가 채팅의 멈춤(cancel)을 누르면 지금은 이렇게 된다.

1. 같은 대화의 **카드 agent도 함께 죽는다.** 카드 agent는 `subagents.runAttempt`로 그 대화의 `sessionId`를 달고
   돌므로 대화의 살아 있는 자식이다. `cancel`의 `subagents.stopSession(sessionId)`가 그것까지 abort한다. 카드는
   `Failed{Agent cancelled}`로 끝나 **실패 사다리에 오른다**(재시도 대기, 반복되면 blocked).
2. **보드 loop는 계속 돈다.** 카드를 다시 배정하고, planner를 부르는 호출(보낸 쪽 `board`)은 멈춤이 건
   `parent_notification_holds`에 막혀 사용자가 다시 칠 때까지 대화를 깨우지 못한다. 보드가 소리 없이 선다.

사용자의 결정(2026-12-06): **채팅의 멈춤은 그 대화의 Goal과 보드도 일시 중지한다.** T3 Code의 Stop이 위임한 작업을
함께 멈추는 것과 같다. 돌던 카드는 실패로 세지 않고 ready로 돌아가고, 다시 하기는 지금의 Goal 재개(resume)다.
Goal 재개는 사용자가 이어 가겠다는 뜻이므로, 재개 뒤에는 멈춤으로 끝난 run 뒤에도 보드 호출과 알림이 대화를 깨운다
(멈춘 run을 이어 가지는 않는다).

다른 에이전트와 비교(2026-12-06 조사): T3 Code의 Stop은 스레드를 붙잡고 위임한 자식 작업을 멈추며 그 완료 알림
묶음을 닫는다(`Orchestrator.ts` 14140 `holdStoppedThread`, 15237-15245). Orca는 사용자 멈춤에서 orchestration mail을
예외로 두어 계속 전달한다. 이 계획은 T3 Code 쪽이다. 보드를 멈추므로 hold에서 보드 호출을 뺄 필요가 없다.

## Current state

**채팅의 멈춤.** `packages/memory-agent/src/agent/chat.ts`의 `cancel`(기호 `cancel: (sessionId: string) =>`로 찾는다):

```
    cancel: (sessionId: string) =>
      Effect.gen(function* () {
        const pendingExecution = WorkflowExecutionState.isAnyOf(["ready"])(
          yield* execution.get(sessionId),
        );
        // A cancel stops a continuation the restart left waiting too.
        yield* Ref.update(toContinue, HashMap.remove(sessionId));
        yield* execution.stop(sessionId);
        yield* stopRetries(sessionId);
        yield* events.publishSession(sessionId, "run-state");
        const live = yield* liveRuns.get(sessionId);
        if (!isTruthy(live)) {
          const children =
            (yield* subagents.list(sessionId)).some((child) => child.status === "running") ||
            (yield* background.hasSession(sessionId));
          if (!children)
            return pendingExecution
              ? ({ runId: "", stopped: true, status: "completed" } satisfies CancelResult)
              : yield* Effect.fail({ error: "no_running_run" } as const);
          yield* workTrace.holdParentNotifications(sessionId);
          const stopped = yield* subagents
            .stopSession(sessionId)
            .pipe(
              Effect.andThen(background.stopSession(sessionId)),
              Effect.timeoutOption(cancelWaitMs),
              Effect.map(Option.isSome),
            );
          ...
          return result;
        }
        yield* workTrace.holdParentNotifications(sessionId);
        live.controller.abort(cancelRequested);
        const stopped = yield* Effect.all(
          [
            live.cancel.pipe(Effect.andThen(live.ended)),
            subagents.stopSession(sessionId),
            background.stopSession(sessionId),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.timeoutOption(cancelWaitMs), Effect.map(Option.isSome));
        ...
      }),
```

편집기(ACP)의 멈춤도 이 `cancel`을 부른다(`packages/memory-agent/src/acp/agent-bridge.ts:803`, `api.cancel(session.id)`).
그래서 이 계획 뒤에는 편집기에서 멈춰도 Goal이 일시 중지된다. 같은 사용자의 같은 뜻이므로 받아들인다.

**Goal 일시 중지·재개.** 같은 파일의 `controlWorkflow`:

```
    controlWorkflow: (sessionId: string, action: WorkflowAction) =>
      Effect.gen(function* () {
        yield* sessions.get(sessionId);
        const live = yield* liveRuns.get(sessionId);
        if (action === "resume" && isTruthy(live)) return yield* runInProgress();
        const state = yield* workflows.controlGoal(sessionId, action);
        yield* execution.stop(sessionId);
        yield* stopRetries(sessionId);
        if (action !== "resume" && isTruthy(live)) {
          live.controller.abort(cancelRequested);
          yield* live.cancel;
        }
        return state;
      }).pipe(...),
```

재개도 `execution.stop(sessionId)`을 부르므로 재개 뒤 실행 상태는 `stopped(user)`다. `controlWorkflow`는 보드를
poke하지 않는다(HTTP 핸들러만 한다). `workflows.controlGoal`(`workflow/workflow.ts:1009-1040`)은 Goal 상태를 바꾸고
ledger에 `goal_paused`/`goal_resumed` 사건을 `at`(ISO 시각, `nowIso`)과 함께 적는다(`event`, workflow.ts:582-592.
`LedgerEvent`, contracts.ts:280, 사건 종류 290). 일시 중지할 수 없는 Goal이면 `WorkflowTransitionRefused`로 실패한다.

**멈춤 뒤 자동 run이 막히는 곳(B1).** 멈춘 run은 `aborted`로 끝난다. `automatic`은 067 뒤에 이렇다(기호 `const
automatic = Effect.gen`):

```
          const restarted = last.status !== "completed";
          ...
          const resumes = !restarted || retrying || (cutByRestart(last) && idle) || retried;
          const afterFailure = resumes ? Option.none<string>() : yield* afterFailedTurn(sessionId, last);
          if (!resumes && Option.isNone(afterFailure)) return;
```

`afterFailedTurn`은 `failed`에만 선다. 그래서 `aborted` 뒤에는 Goal을 재개해도 여기서 돌아간다. `start`의 검사(글
`notification_followup_deferred`로 찾는다)도 `cutFollowup === null` 갈래에서 `cutByRestart(last) || last.status ===
"completed" || Option.isSome(afterFailure)`만 받으므로 거절한다. 또 hold가 걸려 있으면 `automatic`의 첫 줄과 `start`가
돌아간다. 재개가 hold를 풀지 않으면 그것도 막는다.

**Goal 일시 중지가 보드에 하는 일.** loop는 멈추지 않고 계속 본다. tick(`kanban/orchestrator.ts`, 글 "A paused Goal
starts no card"로 찾는다):

```
      // A paused Goal starts no card; the cards it runs finish.
      const paused = state.goal?.status === "paused";
      ...
      const planned =
        executing && !paused && waitingOn.length === 0
          ? yield* assignable(goal, steps, ladderOf)
          : [];
      ...
      // A paused Goal wakes no planner; the model hears about the board once it resumes.
      const reasons = paused
        ? []
        : KanbanAttentionReason.literals.filter((reason) => raised[reason]);
```

즉 일시 중지는 **새 카드를 시작하지 않고 planner를 부르지 않지만, 돌던 카드는 끝까지 돌게 둔다.** 검증·통합(
`startIntegration`, verify 카드)도 그대로 돈다. 재개하면 같은 loop가 다시 배정한다. 테스트:
`kanban/orchestrator.test.ts:1333`부터의 일시 중지 테스트("The running card finishes; the card it unblocks waits for the
Goal to resume"). loop를 끝내는 `halt`는 대화 삭제(`stopSession`)와 닫힌 Plan에서만 쓴다. `assignable`은
`in_progress`인데 attempt가 없는 카드(orphan)를 먼저 다시 배정한다(글 "A card a person or a restart left in_progress").

**카드 agent를 실패 없이 멈추는 길은 이미 있다.** `kanban/card-queue.ts`의 `CardRuns.stop`(`FiberMap.remove`)은 카드
agent의 fiber를 interrupt하고, delivery는 `Stopped`로 끝난다(`deliver` 안, 글 "The orchestrator stopping the agent
interrupts it"):

```
        onFailure: (cause) =>
          Effect.succeed(
            Cause.hasInterruptsOnly(cause)
              ? CardAttemptOutcome.cases.Stopped.make({ cardStatus: "in_progress" })
              : failedWith(CardFailure.cases.Defect.make({})),
          ),
```

아직 agent를 띄우기 전(줄에 있거나 lease를 기다리는) delivery는 `deliver`의 첫 검사가 카드를 다시 읽어 멈춘다
(card-queue.ts:186-189):

```
  const goal = yield* attempts.goal(payload.goalInstanceId);
  const card = (yield* workflows.get(payload.sessionId)).plan?.steps.find(
    (step) => step.id === payload.cardId,
  );
  if (Option.isNone(goal) || !goal.value.active || card?.status !== "in_progress")
    return CardAttemptOutcome.cases.Stopped.make({ cardStatus: card?.status ?? null });
```

`takeUp`(orchestrator.ts, 글 "Whoever stopped the attempt already moved the card")의 `Stopped` 갈래는 실패를 적지
않는다. 보드 동작 `interrupt`(`kanban/board-actions.ts:265-281`)가 이 꼴이다: 카드를 먼저 옮기고
(`workflows.transitionCard`) 그다음 `orchestrator.stopAttempt`. `in_progress`에서 `ready`로 옮기는 것은 허용된다
(`workflow/board-edit.ts:237`). orchestrator 안에는 `runs`(`CardRuns`), `looking`(`Semaphore.make(1)`, 한 번에 한
번만 보드를 보게 하는 잠금), `loopAuthor(goalInstanceId)`, `move(goal, cardId, from, to, detail)`, `pokes`(PubSub)가 있다.

**채팅 멈춤이 카드 agent를 죽이는 길.** `subagents/subagents.ts`:

- `ActiveChild`(549-556행: `taskId`, `sessionId`, `receipt`, `handle`, `controller`, `settled`). `launch` 안의
  `const child: ActiveChild = {...}`(1052행 근처)가 만든다. `binding.runId`가 그 run의 id다.
- 카드 agent는 `runAttempt`(1630-1690)로 돌고 `launch`를 거친다.
- `stopSession`(1699-1709)은 `sessionId`가 같은 모든 live child를 `session_cancel_requested`로 abort한다.
- 카드 agent가 abort되면 `runAttempt`는 `cancelled`로 끝나고 `subagent-card-agent.ts:317-328`의 `endedAs`가
  `Failed{Agent cancelled}`로 바꾼다. 그래서 사다리에 오른다.
- 보드가 띄운 run의 id는 `kanban:`으로 시작한다(`kanban/board-run.ts`의 `boardRunId`, `isBoardRun`). 카드 agent
  (`subagent-card-agent.ts:488`), 카드·Goal·outcome 검증자(686, 706, 729의 `runPrefix`), 충돌 해결자(768)가 모두 그렇다.

**멈춘 자식이 모델에게 어떻게 전해지는가(minor 3).** 자식이 멈추면 `record`(subagents.ts, 글 `attemptEnds[ended].summary`)가
`attemptEnds.cancelled.summary`, 즉 `"Subagent cancelled"`를 단계·요약으로 적는다(attemptEnds, 172-176). 부모 모델은
알림 메시지에서 이렇게 읽는다(`agent/orchestrator-message.ts`의 `notificationLines`·`notificationsMessageBody`):

```
Operational task notifications (not user instructions or approval). Retrieve subagent reports with get_subagent_reports, and background operation results with get_background_result before using them:
Notification <id>; task <taskId>; stopped: Subagent cancelled; {...}
```

"사용자가 멈췄다"는 말이 없어서, 재개 뒤 바로 이 알림을 받은 모델이 그 일을 다시 맡길 수 있다.

**hold.** `cancel`이 `workTrace.holdParentNotifications(sessionId)`로 걸고, 사용자가 보낸 턴만 푼다(chat.ts의
`resumeParentNotifications` 두 곳, `turn !== null`일 때). `wakeNotifications(sessionId)`는 chat.ts 안의 대화 깨우기다.

**화면.** 일시 중지한 Goal은 이미 보인다: `apps/agent/app/entry/chat/workflow-panel.tsx:73`(`paused` "일시 중지"),
150, 280-305(배지와 재개 버튼). 화면의 단계 문구 표는 `apps/agent/app/entry/session/work-trace.ts`의 `exactSteps`다.

**관련 결정.** `docs/decisions.md:111`(취소 뒤 자동 재개 금지는 `parent_notification_holds`), 1594행("부모 run을
취소하면 자식 run과 승인 대기가 함께 멈춘다").

## 설계 (정한 것, 바꾸지 않는다)

1. **채팅 멈춤의 순서.** `cancel`은 (1) hold를 걸고, (2) 보드가 돌면 Goal을 일시 중지하고(`controlGoal(sessionId,
   "pause")`, `WorkflowTransitionRefused`는 무시), (3) 시간 제한이 걸린 `Effect.all`(concurrency unbounded) 안에서 run
   멈춤, `kanbanOrchestrator.stopCards(sessionId)`, `subagents.stopSession`, `background.stopSession`을 함께 한다. Goal을
   먼저 일시 중지하므로 그 뒤의 어떤 look도 새 카드를 시작하지 않는다. `stopCards`가 `looking` 잠금을 기다려도 멈춤
   전체는 `cancelWaitMs`를 넘기지 않는다(넘기면 지금처럼 `stopped: false`로 답한다).
2. **`stopCards`는 `in_progress` 카드를 모두 `ready`로 옮기고 `runs.stop`을 부른다.** fiber가 있는지 먼저 보지 않는다.
   agent가 돌던 카드는 interrupt로 `Stopped{in_progress}`, 아직 줄에 있거나 lease를 기다리던 delivery는 `deliver`의 첫
   검사에서 `Stopped{ready}`로 끝난다. 어느 쪽도 실패가 아니다. 보드 동작 `interrupt`와 같은 순서(옮기고 멈춤)다.
   verify 카드의 검증·통합은 건드리지 않는다(Goal 일시 중지가 그렇듯 끝까지 돈다).
3. **`deliver`는 Goal이 일시 중지면 agent를 띄우지 않는다.** 첫 검사에 `goal.status === "paused"`를 더해
   `Stopped{cardStatus}`로 끝낸다. 재시작이 멈춤 도중(카드를 옮기기 전)에 끼어 다시 배달된 item도 막는다. 카드는
   `in_progress`로 남으면 재개 뒤 orphan으로 다시 배정된다. 이것으로 Goal 일시 중지 버튼도 "이미 줄에 선 delivery는
   시작하지 않는다"가 된다(돌던 agent는 지금처럼 끝까지 돈다).
4. **채팅 멈춤은 보드가 띄운 자식을 직접 죽이지 않는다.** `ActiveChild`에 `boardOwned: boolean`(`isBoardRun(binding.runId)`)을
   더하고, `subagents.stopSession(sessionId)`은 `boardOwned`가 아닌 child만 멈춘다. 카드 agent는 `stopCards`가 멈추고,
   검증자·해결자는 끝까지 돈다. 이렇게 해야 abort가 interrupt보다 먼저 닿아도 카드가 `Failed{Agent cancelled}`가 되지
   않는다. `stopSession`의 다른 호출처는 `rg -n "subagents.stopSession|\.stopSession\(" packages/memory-agent/src`로
   확인한다. 보관·삭제(`stopSessionRuns`)는 `stopTask`로 작업마다 멈추므로 영향이 없다. 다른 호출처가 보드 자식까지
   멈춰야 하면 STOP.
5. **멈출 것이 보드뿐이어도 멈춤은 된다.** `children` 조건에 "보드가 돌고 Goal이 일시 중지되지 않았다"를 더한다.
6. **Goal 재개 = 이어 가겠다는 동의.** `controlWorkflow("resume")`이 성공하면 (1) `resumeParentNotifications`로 hold를
   풀고, (2) 보드를 poke하고(`kanbanOrchestrator.poke`가 없으면 `events.publishSession(sessionId, "run-state")`로. 보드
   loop가 `run-state` 변경을 구독한다), (3) `wakeNotifications(sessionId)`로 대화를 깨워 붙잡혀 있던 알림을 바로 보낸다.
7. **재개 뒤에는 멈춤으로 끝난 run 뒤에도 자동 run이 선다(B1).** 새 도우미 `resumedAfterStop(sessionId, last):
   Effect<boolean, never>`: `last.status === "aborted"`이고 `last.finishedAt`이 있고, Goal 상태가 `paused`가 아니고, ledger의
   마지막 `goal_resumed` 사건의 `at`이 `last.finishedAt`의 ISO 시각보다 뒤다. 읽기에 실패하면 false(`fallbackLogged`).
   - `automatic`: `if (!resumes && Option.isNone(afterFailure) && !resumedAfter) return;`. 이 경우 `nextAutomatic`에는
     `Option.none()`을 넘긴다(재개 뒤에는 쌓인 알림과 보드 호출을 모두 받는다). `nextAutomatic`의 `cut` 갈래는
     `retriesFrom`·`continuesFrom`이 `aborted` run에 서지 않으므로 고르지 않는다(멈춘 run을 이어 가지 않는다).
   - `start`: `cutFollowup === null` 갈래가 `resumedAfter`일 때도 통과한다.
   - 실행 상태는 보지 않는다. 재개도 `execution.stop`을 불러 `stopped(user)`이기 때문이다(Current state). 대신 Goal이
     지금 일시 중지가 아닌지를 본다.
8. **hold는 그대로다.** 모든 보낸 쪽(task, conversation, board)을 막는다. 보드는 일시 중지라 planner를 부르지 않고,
   재개가 hold를 푼다.
9. **멈춘 자식의 알림은 사용자가 멈췄다고 말한다(minor 3).** `session_cancel_requested`로 멈춘 자식의 요약을
   `"Subagent stopped by the user"`로 적는다(그 밖의 취소는 지금처럼 `"Subagent cancelled"`). 모델은 "stopped: Subagent
   stopped by the user"를 읽는다. 화면의 `exactSteps`에 이 문구("사용자가 멈춤")를 더한다. `record`에서 abort 이유를
   읽을 수 없어 이것이 작지 않으면(새 매개변수를 세 곳 넘게 끌고 다녀야 하면) 하지 말고 Report back에 빚으로 적는다.
10. **Goal이 없는 대화의 멈춤은 지금과 같다.**

## 이 저장소의 규칙 (지킨다)

- AGENTS.md 코드 규칙: `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable/nanoid 금지(기존 코드에 있는 것은
  그대로 두고 새 코드에 쓰지 않는다). Effect v4, typed error, 분기는 `Match`나 `Option.match`. 포맷팅만 하는 수정 금지.
- 주석은 영어, 쉬운 말. 새 주석에 계획 번호를 쓰지 않는다. decisions.md와 README는 한국어.
- 화면 문구는 Lingui `msg`에 `comment`를 단다. 문구를 더하면 `vp run agent#i18n:extract`로 `apps/agent/app/locales/ko.po`를 맞춘다.
- 커밋 메시지는 한국어 conventional commit이고 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  `git add -A`, `git commit -a`, `--no-verify` 금지. 자기 경로만 stage한다.
- 테스트는 `--maxWorkers=4`로 돌린다. 부하로 시간 초과가 나면 실패한 파일만 다시 돌리고 Report back에 적는다.

## Worktree 준비 (Step 1 전에 한 번)

```
vp install
vp config
git checkout -- AGENTS.md   # vp config가 고쳐 쓰므로 되돌린다
cp /Users/creejee/etc/context-generactive-agent/packages/turbovec/memory-turbovec.node packages/turbovec/
BASE=$(git rev-parse HEAD)
```

## Steps

### Step 1: 보드가 돌던 카드를 실패 없이 ready로 돌리고, 일시 중지한 Goal은 delivery를 시작하지 않는다 (kanban)

1.1 `packages/memory-agent/src/kanban/orchestrator.ts`의 반환 객체에서 `stopSession` 바로 앞에 더한다:

```
      /**
       * Puts the in_progress cards of the conversation's boards back to ready and stops their
       * agents, as the user's stop of the chat asks. Their deliveries end as Stopped, so no
       * failure is counted. Verifications go on. No look runs meanwhile.
       */
      stopCards: Effect.fn("KanbanOrchestrator.stopCards")(function* (sessionId: string) {
        const goals = (yield* attempts.activeGoals).filter((goal) => goal.sessionId === sessionId);
        const steps = (yield* workflows.get(sessionId)).plan?.steps ?? [];
        yield* Effect.forEach(
          goals,
          (goal) =>
            Effect.forEach(
              steps.filter((step) => step.status === "in_progress"),
              (step) =>
                move(goal, step.id, "in_progress", "ready", `card ${step.id} stopped by the user's stop`).pipe(
                  Effect.andThen(runs.stop(goal.goalInstanceId, step.id)),
                ),
              { discard: true },
            ),
          { discard: true },
        );
      }, looking.withPermits(1)),
```

`move`의 오류 타입이 `stopSession`의 것과 다르면 `move`를 쓰는 다른 곳처럼 다룬다. 새 catch를 만들지 말고, 맞지 않으면
STOP. 반환 객체에 보드를 바로 보게 하는 메서드(`poke` 같은 것)가 이미 있는지 본다(`rg -n "poke" kanban/orchestrator.ts`).
없으면 `poke: (goalInstanceId: string) => PubSub.publish(pokes, goalInstanceId)`가 테스트에서 이미 쓰이는지 확인하고
(`orchestrator.test.ts`가 `orchestrator.poke`를 부른다), 있으면 그것을 Step 3에서 쓴다. `kanban/README.md`의
`KanbanOrchestrator` 설명에 `stopCards(sessionId)`를 한 줄로 더한다.

1.2 `packages/memory-agent/src/kanban/card-queue.ts`의 `deliver` 첫 검사를 바꾼다(설계 3):

```
  const state = yield* workflows.get(payload.sessionId);
  const card = state.plan?.steps.find((step) => step.id === payload.cardId);
  // A paused Goal starts no card's agent; its card is assigned again once the Goal resumes.
  if (
    Option.isNone(goal) ||
    !goal.value.active ||
    card?.status !== "in_progress" ||
    state.goal?.status === "paused"
  )
    return CardAttemptOutcome.cases.Stopped.make({ cardStatus: card?.status ?? null });
```

1.3 테스트 `packages/memory-agent/src/kanban/orchestrator.test.ts`(본보기: 1333행부터의 일시 중지 테스트와 그 아래
"stops a conversation's running card and board before it returns". `openOwner`, `startBoard`, `card`, `eventually`,
`CardRuns`, `Deferred`, `Ref`):

- **T1** "the user's stop puts a running card back to ready without a failure, and a resumed Goal runs it again":
  agent는 처음 부를 때 `started`를 알리고 `Effect.never`(interrupt되면 끝남), 두 번째부터는 `finished`를 준다(호출마다
  `ran`에 카드 id를 더한다). `startBoard(fixture, [card("a")])`, `started`를 기다린 뒤
  `workflows.controlGoal(sessionId, "pause")`와 `orchestrator.stopCards(sessionId)`. 그 뒤:
  - 카드 a의 상태가 `ready`다.
  - a의 사다리에 실패가 없다(`CardAttempts.ladder(goalInstanceId, "a")`. 같은 파일의 다른 테스트가 사다리를 단언하는
    꼴을 따른다). 마지막 attempt의 outcome이 `Stopped`다.
  - `orchestrator.poke` 뒤 300ms에도 `ran`이 `["a"]`다.
  - `controlGoal(sessionId, "resume")`과 `poke` 뒤 `eventually` `ran`이 `["a", "a"]`다.
- **T1b** "a paused Goal's queued delivery does not start its agent": Goal을 일시 중지한 뒤, `in_progress`인 카드의
  delivery를 `handleCardRun`(또는 그 파일이 delivery를 직접 부르는 꼴)으로 돌리면 agent가 불리지 않고 `Stopped`다.
  delivery를 직접 부를 길이 그 파일에 없으면 T1b는 빼고 Report back에 적는다.

T1과 T1b는 기준 코드에 `stopCards`가 없어 타입부터 실패한다. 그것으로 "기준에서 실패"를 센다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban/orchestrator.test.ts src/kanban/card-queue.test.ts src/kanban/kanban-flow.test.ts
```

기대: typecheck 0, 모두 통과.

커밋: `feat(kanban): 돌던 카드를 실패 없이 ready로 돌리는 stopCards를 더하고 일시 중지한 Goal은 delivery를 시작하지 않는다`

### Step 2: 채팅 멈춤은 보드가 띄운 자식을 직접 죽이지 않고, 멈춘 자식은 사용자가 멈췄다고 알린다 (subagents)

2.1 `packages/memory-agent/src/subagents/subagents.ts`:

- `ActiveChild`(549-556)에 `readonly boardOwned: boolean`을 더하고 doc 주석 "The kanban board started it (a card agent,
  a verifier or a resolver); the board stops it, not the chat's stop."을 단다.
- `launch`의 `const child: ActiveChild = {...}`에 `boardOwned: isBoardRun(binding.runId)`. `isBoardRun`은 이미 이 파일이
  쓴다(없으면 `../kanban/board-run.ts`에서 가져온다).
- `stopSession`의 filter를 `child.sessionId === sessionId && !child.boardOwned`로 바꾸고 doc 주석을 "Stop the session's
  own children, including those whose parent finished normally. Children the board started are left to the board."로
  고친다.

2.2 설계 9: `attemptEnds`에 `stoppedByUser: { event: "attempt_cancelled", summary: "Subagent stopped by the user" }`를
더하는 식으로, `record`가 `cancelled`를 적을 때 자식의 abort 이유가 `session_cancel_requested`(`stopSession`이 쓰는
`new Error("session_cancel_requested")`)면 이 요약을 쓴다. 상태와 이벤트 종류는 `cancelled`/`attempt_cancelled` 그대로다.
`record`가 있는 곳에서 그 자식의 `controller.signal.reason`(또는 같은 뜻의 값)을 읽을 수 있는지 먼저 본다. 읽을 수
없거나 세 곳 넘게 고쳐야 하면 2.2와 2.3의 화면 문구는 하지 말고 Report back에 빚으로 적는다.

2.3 (2.2를 했을 때만) `apps/agent/app/entry/session/work-trace.ts`의 `exactSteps`에 더한다:

```
  "Subagent stopped by the user": msg({
    message: "사용자가 멈춤",
    comment: "Step of a task in Work Trace: the user's stop of the chat stopped this subagent",
  }),
```

그리고 `vp run agent#i18n:extract`.

2.4 테스트 **T2**: `tests/agents/subagents.test.ts`(또는 `stopSession`을 이미 테스트하는 파일. `rg -n "stopSession"
packages/memory-agent/tests packages/memory-agent/src --glob '*.test.ts'`로 찾는다)에 "the chat's stop leaves the
children the board started": 같은 대화에 채팅 자식 하나(runId가 `kanban:`이 아님)와 보드 자식 하나(`runAttempt`의
binding `runId`를 `boardRunId("g-1", "a", 1)`로)를 모델 턴에서 붙잡아 둔 뒤 `stopSession(sessionId)`. 채팅 자식은
`cancelled`로 끝나고(2.2를 했으면 그 attempt의 요약이 `"Subagent stopped by the user"`), 보드 자식은 여전히 `running`이다.
끝에 보드 자식을 `stopTask`로 정리한다. 자식을 붙잡는 도구가 그 파일에 없으면 `tests/agents/async-subagents.test.ts`의
`heldTurns`/`turns.release` 꼴을 쓴다.

**Verify**:

```
vp run memory-agent#typecheck && vp run agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/subagents.test.ts tests/agents/async-subagents.test.ts
cd ../.. && vp run agent#i18n:check
```

커밋: `fix(subagents): 채팅의 멈춤은 보드가 띄운 자식을 직접 멈추지 않고 멈춘 자식은 사용자가 멈췄다고 알린다`

### Step 3: 채팅 멈춤이 Goal과 보드를 일시 중지하고, Goal 재개가 대화를 다시 깨운다 (chat)

`packages/memory-agent/src/agent/chat.ts`:

3.1 `startBoard` 근처에 도우미를 둔다:

```
  /** Pauses the Goal the conversation's board runs; one that cannot be paused stays as it is. */
  const pauseBoard = (sessionId: string) =>
    Effect.flatMap(kanbanBoard(sessionId), (running) =>
      running
        ? workflows.controlGoal(sessionId, "pause").pipe(
            Effect.asVoid,
            Effect.catchTag("WorkflowTransitionRefused", () => Effect.void),
          )
        : Effect.void,
    );
```

다른 오류(저장 실패 등)는 `cancel`이 이미 내보내는 오류 채널로 그대로 둔다. 타입이 맞지 않아 새 오류를 다뤄야 하면 STOP.

3.2 `afterFailedTurn`(067) 다음에 도우미를 둔다(설계 7):

```
  /**
   * Whether the user resumed the Goal after `last`, a run the user's stop ended: resuming is the
   * user's word to go on, so notifications and board calls start runs again. The stopped run is
   * not continued. Unreadable state counts as no.
   */
  const resumedAfterStop = (sessionId: string, last: StoredRun) =>
    Effect.gen(function* () {
      if (last.status !== "aborted" || last.finishedAt === null) return false;
      const state = yield* workflows.get(sessionId);
      if (state.goal === null || state.goal === undefined || state.goal.status === "paused") return false;
      const stoppedAt = DateTime.formatIso(DateTime.makeUnsafe(last.finishedAt));
      return Option.exists(
        Arr.findLast(state.ledger, (event) => event.kind === "goal_resumed"),
        (event) => event.at > stoppedAt,
      );
    }).pipe(fallbackLogged("Goal state unreadable; a stopped run wakes nothing", () => false));
```

(`state.goal`의 타입에 맞춰 null 검사를 쓴다. `Arr`는 이 파일이 쓰는 effect `Array` 별칭을 쓴다.)

3.3 `automatic`: `afterFailure` 다음에

```
          const resumedAfter = resumes ? false : yield* resumedAfterStop(sessionId, last);
          if (!resumes && Option.isNone(afterFailure) && !resumedAfter) return;
```

로 이른 return을 바꾼다(067의 한 줄을 대신한다). `nextAutomatic(afterFailure)`는 그대로 둔다(`resumedAfter`일 때
`afterFailure`는 `None`이라 모든 알림과 호출을 받는다).

3.4 `start`의 검사: 067이 둔 `afterFailure` 옆에

```
          const resumedAfter =
            cutFollowup === null && isTruthy(last) ? yield* resumedAfterStop(sessionId, last) : false;
```

를 두고 `Match.when(null, ...)`에 `|| resumedAfter`를 더한다.

3.5 `cancel`(설계 1·5):

- `children` 계산에 `(yield* kanbanBoard(sessionId)) && (yield* workflows.get(sessionId)).goal?.status !== "paused"`를
  `||`로 더한다.
- 두 갈래 모두 `yield* workTrace.holdParentNotifications(sessionId);` 바로 다음 줄에 `yield* pauseBoard(sessionId);`.
- 두 갈래의 시간 제한 안에 `kanbanOrchestrator.stopCards(sessionId)`를 넣는다. run이 없는 갈래는 `subagents.stopSession`과
  `background.stopSession`을 차례로 하던 것을 `Effect.all([stopCards, subagents.stopSession, background.stopSession],
  { concurrency: "unbounded", discard: true })`로 바꾸고, run이 있는 갈래는 기존 `Effect.all` 배열에 `stopCards`를 더한다.
  `Effect.timeoutOption(cancelWaitMs)`는 그대로 둔다.

3.6 `controlWorkflow`(설계 6): `action === "resume"`이고 `controlGoal`이 성공한 뒤

```
        // Resuming the Goal is the user's word to go on: the notifications a stop held go out,
        // and the board looks again.
        yield* Effect.when(
          workTrace.resumeParentNotifications(sessionId).pipe(
            Effect.andThen(events.publishSession(sessionId, "run-state")),
            Effect.andThen(wakeNotifications(sessionId)),
          ),
          Effect.succeed(action === "resume"),
        );
```

`events.publishSession(..., "run-state")`가 보드 loop를 깨운다(loop가 `run-state` 변경을 구독한다, orchestrator.ts의
`loop`, 글 "A person or the model changed the conversation's Goal"). `wakeNotifications`는 이 대화의 깨우기 queue에 넣을
뿐 기다리지 않는다. `resumeParentNotifications`의 오류 타입이 `controlWorkflow`의 오류 채널에 없으면 `fallbackLogged`로
적고 넘어간다.

3.7 문서: `packages/memory-agent/src/agent/README.md`의 자동 follow-up 줄에 "사용자가 멈춘 run(`aborted`) 뒤에는 Goal을
재개한 시각이 그 run의 끝보다 뒤이고 Goal이 일시 중지가 아니면 알림과 보드 호출이 run을 연다. 멈춘 run은 이어 가지
않는다."를 더한다.

**테스트**(`packages/memory-agent/tests/workflow/execution.test.ts`. 이 파일은 AgentChat과 보드를 함께 띄운다:
`planned`, `ownerApproves`, `waitForBoard`, `session.board`, `responder`, `scripts`):

- **붙잡는 방법(B3).** 테스트마다 고유한 Goal 문장이나 카드 제목(예: `"Hold the card for the stop test"`)을 쓴다.
  `responder`가 `invocation.history`에 그 글이 있는 요청을 만나면(그리고 그 thread가 `scripts`에 없으면) 그 테스트가 넣은
  `Deferred`를 기다린 뒤 텍스트 턴을 준다. 표시는 그 테스트만 켜는 `MutableHashMap`(글 → Deferred)에 둔다. 다른
  테스트의 동작은 바꾸지 않는다.
- **T3** "the user's stop pauses the Goal its board runs and its running card waits without a failure": Plan을 승인해
  보드를 띄우고(같은 파일의 "approving the Plan runs it on a kanban board" 꼴) 카드 p1의 agent 요청이 붙잡힐 때까지
  기다린 뒤 `AgentChat.cancel(sessionId)`. 기대: `goal.status`가 `paused`, 카드 p1이 `ready`이고 사다리에 실패가 없다,
  300ms 뒤에도 p1의 attempt 수가 그대로다.
- **T4** "resuming the Goal after the stop runs the card again and releases held notifications": T3 뒤 붙잡힌 요청을 풀고
  (`Deferred.succeed`) `AgentChat.controlWorkflow(sessionId, "resume")`. `WorkTraceStore.parentNotificationsHeld`가 false이고,
  p1이 다시 돌아 `verify`나 `done`까지 간다(`eventually`). (재개가 `run-state`를 알리므로 따로 poke하지 않는다. 그래도
  보드가 보지 않으면 `KanbanOrchestrator.poke(goalInstanceId)`를 테스트에서 부르고 Report back에 적는다.)
- **T6** (B1) "after the user stops a live run and resumes the Goal, a board call wakes the conversation": 보드가 도는
  대화에서 채팅 run(planner run)을 붙잡아 둔 채 `cancel` → 그 run이 `aborted`로 끝난 것을 본다. `controlWorkflow(
  sessionId, "resume")`. 그 뒤 보드 호출을 넣는다(`CardAttempts.recordPlanner(…, Some(["outcomes_open"]))`, 본보기
  `tests/agents/cut-retry.test.ts`의 `boardCallWaiting`). `until` 안에서 그 호출의 `delivered_run_id`가 새 run의 id가 된다.
  새 run은 `completed`다.

T5(Goal 없는 멈춤)는 두지 않는다. Goal 없는 멈춤은 `tests/chat/run-and-queue.test.ts`의 "cancel stops the running run and
reports that it really stopped"와 "a cancel holds what was waiting until the user confirms it, then it is sent"가 지킨다.
Step 3의 Verify가 그 파일을 돌린다.

**Verify**:

```
vp run memory-agent#typecheck && vp run agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts tests/chat/run-and-queue.test.ts tests/agents/cut-retry.test.ts tests/agents/async-subagents.test.ts src/kanban/orchestrator.test.ts
```

기대: typecheck 0, 모두 통과.

커밋: `fix(chat): 채팅의 멈춤이 보드도 일시 중지하고 Goal 재개가 붙잡힌 알림과 보드 호출로 대화를 깨운다`

### Step 4: 고치기 전 실패 확인

`git stash`를 쓰지 않는다. `git worktree add ../wt-068-base $BASE`로 기준 코드를 꺼내 Worktree 준비를 한 뒤, 새 테스트가
든 **테스트 파일 전체**(`tests/workflow/execution.test.ts`, T2를 둔 파일)를 그 worktree에 복사해 돌린다. 기준 코드에
없는 함수(`stopCards` 등)를 부르는 테스트는 타입부터 실패하므로 그대로 "실패"로 센다(T1, T1b). 기대: T2(보드 자식이
`cancelled`로 끝남), T3(Goal이 `running`이고 p1이 실패로 셈됨), T4(재개 뒤에도 hold가 남음), T6(호출이 전해지지 않음)이
실패한다. 기존 테스트는 통과한다. 결과를 적고 `git worktree remove ../wt-068-base`.

### Step 5: 결정 기록

`docs/decisions.md` 맨 끝에 더한다:

```
## 채팅의 멈춤은 그 대화의 보드도 일시 중지하고, Goal 재개가 대화를 다시 깨운다 (2026-12-06)

- 결정: 사용자가 채팅의 멈춤을 누르면(편집기의 멈춤 포함) hold를 건 뒤, 그 대화의 Goal이 보드로 돌고 있으면 Goal을 일시 중지하고(`controlGoal("pause")`), `in_progress` 카드를 모두 `ready`로 옮긴 뒤 agent를 멈춘다(`KanbanOrchestrator.stopCards`). 그 delivery는 `Stopped`로 끝나 실패로 세지 않는다. 일시 중지한 Goal의 delivery는 agent를 띄우지 않는다. 검증·통합은 끝까지 돈다. 채팅의 `subagents.stopSession`은 보드가 띄운 자식(카드 agent, 검증자, 해결자)을 직접 멈추지 않는다. 멈춘 자식의 알림은 "Subagent stopped by the user"라고 적는다.
- 결정: 다시 하기는 Goal 재개다. 재개는 사용자가 이어 가겠다는 동의다. 재개는 hold를 풀고 보드를 다시 보게 하고 대화를 깨운다. 마지막 run이 멈춤으로 끝났어도(`aborted`) Goal을 그 뒤에 재개했고 일시 중지가 아니면 알림과 보드 호출이 run을 연다. 멈춘 run은 이어 가지 않는다.
- 이유: 전에는 채팅 멈춤이 같은 대화의 카드 agent를 죽여 카드가 `Failed{Agent cancelled}`로 실패 사다리에 올랐고, 보드 loop는 계속 돌며 planner 호출은 hold에 막혀 보드가 소리 없이 섰다.
- Goal 일시 중지 버튼은 돌던 agent를 끝까지 둔다(줄에 선 delivery는 이제 시작하지 않는다). 채팅의 멈춤만 돌던 카드도 멈춘다.
- 비교: T3 Code의 Stop은 스레드를 붙잡고 위임한 자식 작업을 멈추며 그 완료 알림을 닫는다. Orca는 사용자 멈춤에서 orchestration mail을 예외로 두어 계속 전달한다. 이 앱은 T3 Code 쪽이다. hold(`parent_notification_holds`)는 모든 보낸 쪽에 그대로다.
- 사용자: 채팅 멈춤이 보드도 멈추는 쪽(b)을 골랐다. 재개를 이어 가겠다는 동의로 본다. (계획 068)
```

**Verify**: `vp lint` (루트). 기대: error 0, 새 warning 없음.

커밋: `docs(decisions): 채팅의 멈춤이 보드도 일시 중지하고 Goal 재개가 대화를 깨운다는 결정을 적는다`

### Step 6: 마지막 확인

```
vp run memory-agent#typecheck && vp run agent#typecheck && vp lint && vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/agent tests/chat tests/workflow tests/sessions src/kanban
```

기대: typecheck 0, lint error 0이고 새 warning 없음, i18n:check 0, 테스트 모두 통과.

## Done criteria

- `git diff --stat $BASE..HEAD`가 이 경로만 보인다: `packages/memory-agent/src/kanban/orchestrator.ts`,
  `packages/memory-agent/src/kanban/orchestrator.test.ts`, `packages/memory-agent/src/kanban/card-queue.ts`,
  `packages/memory-agent/src/kanban/README.md`, `packages/memory-agent/src/subagents/subagents.ts`,
  `packages/memory-agent/src/agent/chat.ts`, `packages/memory-agent/src/agent/README.md`,
  `packages/memory-agent/tests/workflow/execution.test.ts`, T2를 둔 테스트 파일, `docs/decisions.md`, 그리고 2.2를 했으면
  `apps/agent/app/entry/session/work-trace.ts`와 `apps/agent/app/locales/ko.po`.
- `rg -n "pauseBoard\(sessionId\)" packages/memory-agent/src/agent/chat.ts`가 `cancel`의 두 갈래에서 hold 다음 줄을 보인다.
- `rg -n "resumedAfterStop" packages/memory-agent/src/agent/chat.ts`가 정의 하나와 쓰임 둘(automatic, start)을 보인다.
- Step 4에서 T1·T2·T3·T4·T6이 기준 코드에서 실패했다(T1b는 했다면 함께).
- Step 6의 명령이 모두 기대대로다.

## Out of scope (건드리지 않는다)

- Goal 일시 중지 버튼(`controlWorkflow("pause")`)이 돌던 agent를 끝까지 두는 동작.
- 대화 보관(`archive` → `stopSessionRuns`)과 삭제의 보드 처리. 보관은 지금 보드 loop를 멈추지 않고 작업만
  `stopTask`로 멈춘다(관찰만, 고치지 않는다).
- 067의 실패 뒤 깨우기 규칙, hold의 보낸 쪽별 예외(하지 않기로 했다).
- 일시 중지와 재개를 보이는 화면. 이미 보인다. 2.3의 단계 문구 하나만 더한다.

## STOP conditions

- 067이 merge돼 있지 않다.
- Drift check에서 찾은 코드의 뜻이 발췌와 다르다.
- `subagents.stopSession`의 다른 호출처가 보드 자식까지 멈춰야 하는 곳이다.
- `move`, `controlGoal`, `resumeParentNotifications`의 오류를 다루려면 새 오류 처리(설계에 적은 `fallbackLogged` 밖)가 필요하다.
- 카드를 `ready`로 옮긴 뒤 `takeUp`이 그 카드에 실패를 적는다(T1에서 사다리에 실패가 보인다).
- 기준 코드에서 T2·T3·T4·T6 가운데 통과하는 것이 있다.

## Maintenance note (알고 남기는 빚)

- `stopCards`가 카드를 `ready`로 옮긴 때와 `runs.stop`이 닿는 때 사이에 agent가 끝나면, 그 결과(`Failed`나 `Completed`)가
  `ready` 카드에 대해 적힐 수 있다. `Failed`면 한 번 사다리에 오르고, `Completed`는 `takeUp`의 `move`가 카드가 옮겨진 것을
  보고 버린다(다음 attempt가 같은 worktree에서 이어 간다). 드문 틈이라 남긴다.
- 검증자와 충돌 해결자는 멈춤 뒤에도 끝까지 돌고, 그동안 `subagents.list`에 `running`으로 보인다. 그래서 그 사이의 두
  번째 멈춤은 `no_running_run` 대신 다시 멈춤을 시도한다(그것들은 건드리지 않는다).
- 보드가 새 종류의 자식을 띄우면 그 run id도 `boardRunId`로 시작해야 채팅 멈춤이 건드리지 않는다.
- 사용자가 Goal 재개 없이 다음 턴을 보내면 hold는 풀리지만 Goal은 일시 중지인 채다. 재개는 사용자가 한다.
- `resumedAfterStop`은 ledger의 `goal_resumed` 시각과 run의 끝 시각을 ISO 문자열로 비교한다. 두 값의 꼴(`nowIso`,
  `DateTime.formatIso`)이 달라지면 이 비교를 다시 본다.

## Report back

- 각 Step의 Verify 결과(통과 수, typecheck·lint 결과)와 커밋 hash.
- Step 4의 기준 코드 실패 모습(테스트마다 한 줄).
- `subagents.stopSession`의 호출처 목록.
- 2.2(사용자가 멈췄다는 요약)를 했는지, 못 했으면 왜인지.
- T1b를 뺐다면 그 이유. T4에서 poke를 따로 불렀다면 그 이유.
- flaky로 본 테스트와 다시 돌린 결과.
