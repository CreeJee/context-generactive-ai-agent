# Plan 068: 채팅의 멈춤이 그 대화의 보드도 일시 중지하고, 돌던 카드는 실패 없이 ready로 돌아간다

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
> packages/memory-agent/src/agent/chat.ts`가 찾는다. 없으면 STOP). 아래 "Current state"의 발췌를 지금 코드와 맞춰
> 본다. 공백·줄바꿈의 차이와 ±10줄의 위치 차이는 drift가 아니다(067이 chat.ts의 줄을 옮겼다). `cancel`의 순서,
> `controlWorkflow`, `subagents.stopSession`, `ActiveChild`, `CardRuns.stop`, `takeUp`의 `Stopped` 갈래, tick의
> `paused` 처리가 달라졌으면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (사용자의 멈춤이 하는 일을 넓힌다. 보드 카드의 상태를 바꾼다)
- **Depends on**: plans/067-wake-after-failed-turn.md (같은 `chat.ts`를 고친다. 067 뒤에 한다)
- **Category**: bug (채팅을 멈추면 보드 카드가 실패로 셈되고 보드가 소리 없이 멈춘다)
- **Planned at**: commit `c856de3b`, 2026-12-06

## Why this matters

사용자가 채팅의 멈춤(cancel)을 누르면 지금은 이렇게 된다.

1. 같은 대화의 **카드 agent도 함께 죽는다.** 카드 agent는 `subagents.runAttempt`로 그 대화의 `sessionId`를 달고
   돌므로 대화의 살아 있는 자식이다. `cancel`의 `subagents.stopSession(sessionId)`가 그것까지 abort한다. 카드는
   `Failed{Agent cancelled}`로 끝나 **실패 사다리에 오른다**(재시도 대기, 반복되면 blocked).
2. **보드 loop는 계속 돈다.** 카드를 다시 배정하고, planner를 부르는 호출(보낸 쪽 `board`)은 멈춤이 건
   `parent_notification_holds`에 막혀 사용자가 다시 칠 때까지 대화를 깨우지 못한다. 보드가 소리 없이 선다.

사용자의 결정(2026-12-06): **채팅의 멈춤은 그 대화의 Goal과 보드도 일시 중지한다.** T3 Code의 Stop이 위임한 작업을
함께 멈추는 것과 같다. 돌던 카드는 실패로 세지 않고 ready로 돌아가고, 다시 하기는 지금의 Goal 재개(resume)다.

다른 에이전트와 비교(2026-12-06 조사): T3 Code의 Stop은 스레드를 붙잡고 위임한 자식 작업을 멈추며 그 완료 알림
묶음을 닫는다(`Orchestrator.ts` 14140 `holdStoppedThread`, 15237-15245). Orca는 사용자 멈춤에서 orchestration mail을
예외로 두어 계속 전달한다. 이 계획은 T3 Code 쪽이다. 보드를 멈추므로 hold에서 보드 호출을 뺄 필요가 없다.

## Current state

**채팅의 멈춤.** `packages/memory-agent/src/agent/chat.ts`의 `cancel`(067 전 기준 2680-2730행. 067 뒤에는 조금
밀렸을 수 있다):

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

**Goal 일시 중지.** 같은 파일의 `controlWorkflow`(067 전 3036-3055):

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
      }).pipe(
        Effect.catchTags({
          WorkflowTransitionRefused: ({ reason }) => Effect.fail({ error: reason }),
          SessionNotFound: unknownSession,
        }),
      ),
```

`workflows.controlGoal`(`workflow/workflow.ts:1009-1040`)은 Goal의 상태를 `paused`로 바꾸고 ledger에 `goal_paused`
"Paused by the user"를 적는다. 일시 중지할 수 없는 Goal이면 `WorkflowTransitionRefused`로 실패한다.

**Goal 일시 중지가 보드에 하는 일.** loop는 멈추지 않고 계속 본다. tick(`kanban/orchestrator.ts:1171-1180`, 1243-1245,
1296-1299):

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
`kanban/orchestrator.test.ts:1340-1385`("The running card finishes; the card it unblocks waits for the Goal to resume").
loop를 끝내는 `halt`(orchestrator.ts:903-921)는 대화 삭제(`stopSession`, 1549-1553)와 닫힌 Plan에서만 쓴다.

**카드 agent를 실패 없이 멈추는 길은 이미 있다.** `kanban/card-queue.ts:143-161`의 `CardRuns.stop`은 카드 agent의
fiber를 interrupt하고, delivery는 `Stopped`로 끝난다(`card-queue.ts:228-240`):

```
        // The orchestrator stopping the agent interrupts it; anything else that ends it is a failure.
        onFailure: (cause) =>
          Effect.succeed(
            Cause.hasInterruptsOnly(cause)
              ? CardAttemptOutcome.cases.Stopped.make({ cardStatus: "in_progress" })
              : failedWith(CardFailure.cases.Defect.make({})),
          ),
        onSuccess: Match.valueTags({
          Failed: ({ failure }) => Effect.succeed(failedWith(failure)),
```

`takeUp`(orchestrator.ts:711-735)의 `Stopped` 갈래는 아무 실패도 적지 않는다("Whoever stopped the attempt already moved
the card"). 보드 동작 `interrupt`(`kanban/board-actions.ts:265-281`)가 이 꼴이다: 카드를 먼저 옮기고
(`workflows.transitionCard`) 그다음 `orchestrator.stopAttempt`. `in_progress`에서 `ready`로 옮기는 것은 허용된다
(`workflow/board-edit.ts:237`). orchestrator 안에는 `runs`(`CardRuns`), `looking`(`Semaphore.make(1)`, 263행, 한 번에
한 번만 보드를 보게 하는 잠금), `loopAuthor(goalInstanceId)`(214-215), `move(goal, cardId, from, to, detail)`(283-306)가
있다. `CardRuns.running`은 `FiberMap<string, CardAgentOutcome>`이고 키는 `` `${goalInstanceId}:${cardId}` ``다.

**채팅 멈춤이 카드 agent를 죽이는 길.** `subagents/subagents.ts`:

- 카드 agent는 `runAttempt`(1630-1690)로 돌고, 그 안의 `launch`가 `ActiveChild`(1052-1059: `taskId`, `sessionId`,
  `receipt`, `handle`, `controller`, `settled`)를 `childMetadata`에 넣는다(1163).
- `stopSession`(1699-1709)은 `sessionId`가 같은 모든 live child를 `session_cancel_requested`로 abort한다. 보드가 띄운
  child인지 보지 않는다.
- 카드 agent가 abort되면 `runAttempt`는 `cancelled`로 끝나고(fiber interrupt가 아니다), `subagent-card-agent.ts:317-328`의
  `endedAs`가 `failed("cancelled")`, 즉 `Failed{Agent cancelled}`로 바꾼다. 그래서 사다리에 오른다.
- 보드가 띄운 run의 id는 `boardRunId(...)`로 `kanban:`으로 시작한다(`kanban/board-run.ts`, `isBoardRun`). 카드 agent
  (`subagent-card-agent.ts:488`), 카드·Goal·outcome 검증자(686, 706, 729행의 `runPrefix`), 충돌 해결자(768)가 모두 그렇다.
  `launch`의 `binding.runId`가 그 값이다.

**hold.** `cancel`이 `workTrace.holdParentNotifications(sessionId)`로 걸고, 사용자가 보낸 턴만 푼다(chat.ts의
`resumeParentNotifications` 두 곳, 067 전 2093, 2243행, `turn !== null`일 때). Goal 재개(`controlWorkflow("resume")`)는
풀지 않는다. 그래서 멈춤 → 페이지에서 Goal 재개 순이면 재개된 보드의 planner 호출이 여전히 hold에 막힌다.

**화면.** 일시 중지한 Goal은 이미 보인다: `apps/agent/app/entry/chat/workflow-panel.tsx:73`(`paused` "일시 중지"),
150, 280-305(배지와 재개 버튼). 재개 동작은 `workflow/actions.ts:97`의 `controls.resume`이다. 화면은 바꾸지 않는다.

**관련 결정.** `docs/decisions.md:111`(취소 뒤 자동 재개 금지는 `parent_notification_holds`), 1594행("부모 run을
취소하면 자식 run과 승인 대기가 함께 멈춘다").

## 설계 (정한 것, 바꾸지 않는다)

1. **채팅 멈춤 = Goal 일시 중지 + 돌던 카드를 ready로.** `cancel`은 다른 무엇보다 먼저(hold를 건 직후, run을 abort하기
   전) `stopBoard(sessionId)`를 부른다:
   - 대화의 Goal이 보드로 돌고 있으면(`kanbanBoard(sessionId)`) `workflows.controlGoal(sessionId, "pause")`.
     `WorkflowTransitionRefused`(이미 일시 중지 등)는 무시한다(멈춤 자체는 계속한다).
   - 그다음 `kanbanOrchestrator.stopCards(sessionId)`(새 메서드): `looking` 잠금 안에서, 그 대화의 활성 Goal마다
     `in_progress`이고 `CardRuns.running`에 fiber가 있는 카드를 `move(goal, cardId, "in_progress", "ready",
     "card <id> stopped by the user's stop")`로 옮긴 뒤 `runs.stop(goalInstanceId, cardId)`. 보드 동작 `interrupt`와
     같은 순서(옮기고 멈춤)다. delivery는 `Stopped`로 끝나고 `takeUp`은 실패를 적지 않는다.
   - verify 카드의 검증·통합은 건드리지 않는다. Goal 일시 중지가 그렇듯 끝까지 돈다.
2. **채팅 멈춤은 보드가 띄운 자식을 직접 죽이지 않는다.** `ActiveChild`에 `boardOwned: boolean`(`isBoardRun(binding.runId)`)을
   더하고, `subagents.stopSession(sessionId)`은 `boardOwned`가 아닌 child만 멈춘다. 카드 agent는 1의 `stopCards`가
   멈추고, 검증자·해결자는 끝까지 돈다. 이렇게 해야 순서가 어긋나도(abort가 먼저 닿아도) 카드가 `Failed{Agent
   cancelled}`가 되지 않는다. `stopSession`의 다른 호출처를 `rg -n "subagents.stopSession|\.stopSession\(" packages/memory-agent/src`로
   확인한다. 대화 보관·삭제(`stopSessionRuns`)는 `stopTask`로 작업마다 멈추므로 영향이 없다. 다른 호출처가 보드 자식까지
   멈춰야 하는 곳이면 STOP.
3. **왜 이 자리인가.** `controlGoal`은 workflow 층이라 보드(orchestrator)를 모른다. `controlWorkflow("pause")`는 사용자가
   Goal 일시 중지를 눌렀을 때 "돌던 카드는 끝까지"라는 지금의 뜻을 지킨다. 채팅의 멈춤만 "지금 돌던 것도 멈춤"이므로,
   Goal 상태는 같은 `controlGoal`로 바꾸고 카드 멈춤만 `cancel`에서 더한다. 카드를 옮기고 멈추는 일은 `CardRuns`와
   `looking` 잠금을 가진 orchestrator에 둔다. 잠금 안에서 하므로 사이에 tick이 새 카드를 시작하지 않는다(그 뒤의 tick은
   `paused`라 시작하지 않는다).
4. **멈출 것이 보드뿐이어도 멈춤은 된다.** 지금 `cancel`은 run도 자식도 없으면 `no_running_run`으로 거절한다. 보드가
   돌고 Goal이 일시 중지되지 않았으면 그것도 멈출 것으로 센다(`children` 조건에 더한다).
5. **다시 하기는 Goal 재개다.** `controlWorkflow("resume")`이 성공하면 `workTrace.resumeParentNotifications(sessionId)`를
   부른다. 재개 버튼은 사용자가 돌아온 것이다. 이것이 없으면 재개된 보드의 planner 호출이 hold에 막힌다.
6. **hold는 그대로다.** 모든 보낸 쪽(task, conversation, board)을 막는다. 보드는 일시 중지라 planner를 부르지 않는다.
7. **Goal이 없는 대화의 멈춤은 지금과 같다.**

## 이 저장소의 규칙 (지킨다)

- AGENTS.md 코드 규칙: `let`/`while`/`throw`/`switch`/`"key" in`/lint-disable/nanoid 금지(기존 코드에 있는 것은
  그대로 두고 새 코드에 쓰지 않는다). Effect v4, typed error, 분기는 `Match`나 `Option.match`. 포맷팅만 하는 수정 금지.
- 주석은 영어, 쉬운 말. 새 주석에 계획 번호를 쓰지 않는다. decisions.md는 한국어.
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

### Step 1: 보드가 돌던 카드를 실패 없이 ready로 돌린다 (orchestrator)

`packages/memory-agent/src/kanban/orchestrator.ts`의 반환 객체에서 `stopSession` 바로 앞에 더한다:

```
      /**
       * Stops the cards whose agents run on the conversation's boards and puts them back to ready,
       * as the user's stop of the chat asks. Their deliveries end as Stopped, so no failure is
       * counted. Verifications go on. No look runs meanwhile.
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
                Effect.when(
                  move(goal, step.id, "in_progress", "ready", `card ${step.id} stopped by the user's stop`).pipe(
                    Effect.andThen(runs.stop(goal.goalInstanceId, step.id)),
                  ),
                  FiberMap.has(runs.running, `${goal.goalInstanceId}:${step.id}`),
                ),
              { discard: true },
            ),
          { discard: true },
        );
      }, looking.withPermits(1)),
```

`move`의 오류 타입이 `stopSession`의 것과 다르면 `move`를 쓰는 다른 곳처럼 다룬다. 새 catch를 만들지 말고, 맞지 않으면
STOP. `FiberMap.has`는 effect의 `FiberMap`이다(이 파일이 이미 쓴다). `kanban/README.md`의 `KanbanOrchestrator` 설명에
`stopCards(sessionId)`를 한 줄로 더한다.

테스트 `packages/memory-agent/src/kanban/orchestrator.test.ts`에 더한다. 본보기: 같은 파일 1340-1385("pause") 테스트와
그 아래의 "stops a conversation's running card and board before it returns"(`openOwner`, `startBoard`, `card`,
`eventually`, `CardRuns`, `Deferred`, `Ref`):

- **T1** "the user's stop puts a running card back to ready without a failure, and a resumed Goal runs it again":
  agent는 처음 부를 때 `started`를 알리고 `Effect.never`(interrupt되면 끝남), 두 번째부터는 `finished`를 준다(호출마다
  `ran`에 카드 id를 더한다). `startBoard(fixture, [card("a")])`, `started`를 기다린 뒤
  `workflows.controlGoal(sessionId, "pause")`와 `orchestrator.stopCards(sessionId)`. 그 뒤:
  - 카드 a의 상태가 `ready`다.
  - a의 사다리에 실패가 없다(`CardAttempts.ladder(goalInstanceId, "a")`의 실패 수/`reason`을 보고, 같은 파일의 다른
    테스트가 사다리를 단언하는 꼴을 따른다). 마지막 attempt의 outcome이 `Stopped`다.
  - `orchestrator.poke` 뒤 300ms에도 `ran`이 `["a"]`다(일시 중지라 새로 시작하지 않는다).
  - `controlGoal(sessionId, "resume")`과 `poke` 뒤 `eventually` a가 다시 돈다(`ran`이 `["a", "a"]`).

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban/orchestrator.test.ts
```

기대: typecheck 0, 모두 통과.

커밋: `feat(kanban): 돌던 카드를 실패 없이 ready로 돌리는 stopCards를 더한다`

### Step 2: 채팅 멈춤은 보드가 띄운 자식을 직접 죽이지 않는다 (subagents)

`packages/memory-agent/src/subagents/subagents.ts`:

- `ActiveChild` 타입(정의를 찾는다)에 `readonly boardOwned: boolean`을 더하고 doc 주석 "The kanban board started it (a
  card agent, a verifier or a resolver); the board stops it, not the chat's stop."을 단다.
- `launch`의 `const child: ActiveChild = {...}`(1052행 근처)에 `boardOwned: isBoardRun(binding.runId)`.
  `isBoardRun`은 `../kanban/board-run.ts`에서 가져온다(이 파일이 이미 가져오면 그대로).
- `stopSession`의 filter를 `child.sessionId === sessionId && !child.boardOwned`로 바꾸고 doc 주석을 "Stop the session's
  own children, including those whose parent finished normally. Children the board started are left to the board."로
  고친다.

테스트 **T2**: `tests/agents/subagents.test.ts`(또는 `stopSession`을 이미 테스트하는 파일. `rg -n "stopSession"
packages/memory-agent/tests packages/memory-agent/src --glob '*.test.ts'`로 찾는다)에 "the chat's stop leaves the
children the board started": 같은 대화에 채팅 자식 하나(일반 `run_subagent`/`runAttempt`, runId가 `kanban:`이 아님)와
보드 자식 하나(`runAttempt`의 binding `runId`를 `boardRunId("g-1", "a", 1)`로)를 둘 다 모델 턴에서 붙잡아 둔 뒤
`stopSession(sessionId)`. 채팅 자식은 `cancelled`로 끝나고 보드 자식은 여전히 `running`이다. 끝에 보드 자식을
`stopTask`로 정리한다. 이런 자식을 붙잡는 도구가 그 파일에 없으면, `tests/agents/async-subagents.test.ts`의
`heldTurns`/`turns.release` 꼴을 쓴다.

**Verify**:

```
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/subagents.test.ts tests/agents/async-subagents.test.ts
```

커밋: `fix(subagents): 채팅의 멈춤은 보드가 띄운 자식을 직접 멈추지 않는다`

### Step 3: 채팅 멈춤이 Goal과 보드를 일시 중지하고, Goal 재개가 hold를 푼다 (chat)

`packages/memory-agent/src/agent/chat.ts`:

3.1 `startBoard`(067 전 682행) 근처에 도우미를 둔다:

```
  /**
   * The user's stop of the chat pauses the Goal its board runs and puts the board's running cards
   * back to ready, as a stop of the work the chat handed out. Verifications go on. A Goal that
   * cannot be paused, already paused for one, stays as it is.
   */
  const stopBoard = (sessionId: string) =>
    Effect.flatMap(kanbanBoard(sessionId), (running) =>
      running
        ? workflows.controlGoal(sessionId, "pause").pipe(
            Effect.asVoid,
            Effect.catchTag("WorkflowTransitionRefused", () => Effect.void),
            Effect.andThen(kanbanOrchestrator.stopCards(sessionId)),
            Effect.andThen(events.publishSession(sessionId, "run-state")),
          )
        : Effect.void,
    );
```

다른 오류(저장 실패 등)는 `cancel`이 이미 내보내는 오류 채널로 그대로 둔다. 타입이 맞지 않아 새 오류를 다뤄야 하면 STOP.

3.2 `cancel`:

- `children` 계산에 "보드가 돌고 Goal이 일시 중지되지 않았다"를 더한다:
  `(yield* kanbanBoard(sessionId)) && (yield* workflows.get(sessionId)).goal?.status !== "paused"`. (설계 4)
- 두 갈래 모두 `yield* workTrace.holdParentNotifications(sessionId);` 바로 다음 줄에 `yield* stopBoard(sessionId);`를
  둔다. run의 abort와 `subagents.stopSession`보다 **먼저**다(설계 1·3).

3.3 `controlWorkflow`: `action === "resume"`이고 `controlGoal`이 성공한 뒤 `workTrace.resumeParentNotifications(sessionId)`를
부른다(`Effect.when(..., Effect.succeed(action === "resume"))`). 주석: "Resuming the Goal is the user coming back: the
notifications a stop held reach the conversation again."

테스트 **T3**·**T4**·**T5**: `packages/memory-agent/tests/workflow/execution.test.ts`에 둔다(이 파일은 AgentChat과
보드를 함께 띄운다: `planned`, `ownerApproves`, `waitForBoard`, `session.board`). 카드 agent의 모델 호출은 이 파일의
`responder`가 대화(thread)별 `scripts`로 답하고 모르는 thread면 실패한다. 카드 agent를 붙잡아 두려면 테스트 하나만
쓰는 표를 더한다: thread id가 `scripts`에 없고 그 테스트가 켠 `MutableHashMap`(예: `holdCards`)에 표시가 있으면
`Deferred`를 기다린 뒤 텍스트 턴을 준다. 다른 테스트의 동작은 바꾸지 않는다.

- **T3** "the user's stop pauses the Goal its board runs and its running card waits without a failure": Plan을 승인해
  보드를 띄우고(이 파일의 "approving the Plan runs it on a kanban board" 꼴) 카드 p1의 agent가 붙잡힐 때까지 기다린 뒤
  `AgentChat.cancel(sessionId)`. 기대:
  - `workflows.get(sessionId)`의 `goal.status`가 `paused`.
  - 카드 p1이 `ready`이고 사다리에 실패가 없다(`CardAttempts.ladder`).
  - 300ms 뒤에도 p1의 새 attempt가 없다(`CardAttempts`의 attempt 수가 그대로).
- **T4** "resuming the Goal after the stop runs the card again and releases held notifications": T3 뒤
  `AgentChat.controlWorkflow(sessionId, "resume")`. `WorkTraceStore.parentNotificationsHeld(sessionId)`가 false이고,
  붙잡힌 thread를 풀어(`Deferred.succeed`) p1이 다시 돌아 `verify`나 `done`까지 간다(`eventually`).
- **T5** (지킴이) "a stop with no Goal behaves as before": Goal 없는 대화에서 run이 없으면 `cancel`이 지금처럼
  `{ error: "no_running_run" }`로 실패한다. (run이 있는 멈춤은 `tests/chat/run-and-queue.test.ts`의 "cancel stops the
  running run and reports that it really stopped"가 지킨다.)

**Verify**:

```
vp run memory-agent#typecheck && vp run agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts tests/chat/run-and-queue.test.ts tests/agents/cut-retry.test.ts tests/agents/async-subagents.test.ts src/kanban/orchestrator.test.ts
```

기대: typecheck 0, 모두 통과.

커밋: `fix(chat): 채팅의 멈춤이 보드도 일시 중지하고 Goal 재개가 붙잡힌 알림을 푼다`

### Step 4: 고치기 전 실패 확인

`git stash`를 쓰지 않는다. `git worktree add ../wt-068-base $BASE`로 기준 코드를 꺼내 Worktree 준비를 한 뒤, T2·T3·T4의
테스트만 그 worktree의 같은 파일에 복사해 돌린다(T1은 기준 코드에 `stopCards`가 없어 타입부터 실패하므로 "실패"로 센다).
기대: T2(보드 자식이 `cancelled`로 끝남), T3(Goal이 `running`이고 p1이 실패로 셈됨), T4(재개 뒤에도 hold가 남음)가
실패한다. T5는 기준 코드에서도 통과한다. 결과를 적고 `git worktree remove ../wt-068-base`.

### Step 5: 결정 기록

`docs/decisions.md` 맨 끝에 더한다:

```
## 채팅의 멈춤은 그 대화의 보드도 일시 중지한다 (2026-12-06)

- 결정: 사용자가 채팅의 멈춤을 누르면 그 대화의 Goal이 보드로 돌고 있을 때 Goal을 일시 중지하고(`controlGoal("pause")`, Goal 일시 중지와 같은 상태), 카드 agent가 돌던 카드는 `ready`로 옮긴 뒤 agent를 멈춘다(`KanbanOrchestrator.stopCards`). 그 delivery는 `Stopped`로 끝나 실패로 세지 않는다. 검증·통합은 끝까지 돈다. 채팅의 `subagents.stopSession`은 보드가 띄운 자식(카드 agent, 검증자, 해결자)을 직접 멈추지 않는다. 다시 하기는 Goal 재개이고, 재개는 멈춤이 건 알림 hold를 푼다.
- 이유: 전에는 채팅 멈춤이 같은 대화의 카드 agent를 죽여 카드가 `Failed{Agent cancelled}`로 실패 사다리에 올랐고, 보드 loop는 계속 돌며 planner 호출은 hold에 막혀 보드가 소리 없이 섰다.
- Goal 일시 중지 버튼은 그대로다: 돌던 카드는 끝까지 돈다. 채팅의 멈춤만 돌던 카드도 멈춘다.
- 비교: T3 Code의 Stop은 스레드를 붙잡고 위임한 자식 작업을 멈추며 그 완료 알림을 닫는다. Orca는 사용자 멈춤에서 orchestration mail을 예외로 두어 계속 전달한다. 이 앱은 T3 Code 쪽이다. hold(`parent_notification_holds`)는 모든 보낸 쪽에 그대로다.
- 사용자: 채팅 멈춤이 보드도 멈추는 쪽(b)을 골랐다. (계획 068)
```

**Verify**: `vp lint` (루트). 기대: error 0, 새 warning 없음.

커밋: `docs(decisions): 채팅의 멈춤이 보드도 일시 중지한다는 결정을 적는다`

### Step 6: 마지막 확인

```
vp run memory-agent#typecheck && vp run agent#typecheck && vp lint
cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents tests/agent tests/chat tests/workflow tests/sessions src/kanban
```

기대: typecheck 0, lint error 0이고 새 warning 없음, 테스트 모두 통과.

## Done criteria

- `git diff --stat $BASE..HEAD`가 이 경로만 보인다: `packages/memory-agent/src/kanban/orchestrator.ts`,
  `packages/memory-agent/src/kanban/orchestrator.test.ts`, `packages/memory-agent/src/kanban/README.md`,
  `packages/memory-agent/src/subagents/subagents.ts`, `packages/memory-agent/src/agent/chat.ts`,
  `packages/memory-agent/tests/workflow/execution.test.ts`, T2를 둔 테스트 파일, `docs/decisions.md`.
- `rg -n "stopBoard\(sessionId\)" packages/memory-agent/src/agent/chat.ts`가 `cancel`의 두 갈래에서 hold 다음 줄을 보인다.
- Step 4에서 T1·T2·T3·T4가 기준 코드에서 실패했다.
- Step 6의 명령이 모두 기대대로다.

## Out of scope (건드리지 않는다)

- Goal 일시 중지 버튼(`controlWorkflow("pause")`)의 "돌던 카드는 끝까지" 동작.
- 대화 보관(`archive` → `stopSessionRuns`)과 삭제의 보드 처리. 보관은 지금 보드 loop를 멈추지 않고 작업만
  `stopTask`로 멈춘다. 이 계획에서 고치지 않는다(Report back에 관찰만 적어도 된다).
- 067의 실패 뒤 깨우기, hold의 보낸 쪽별 예외(하지 않기로 했다).
- 화면. 일시 중지와 재개는 이미 보인다.

## STOP conditions

- 067이 merge돼 있지 않다.
- Drift check에서 발췌한 코드가 달라졌다.
- `subagents.stopSession`의 다른 호출처가 보드 자식까지 멈춰야 하는 곳이다.
- `move`나 `controlGoal`의 오류를 다루려면 `cancel`·`stopCards`에 새 오류 처리가 필요하다.
- 카드를 `ready`로 옮긴 뒤 `takeUp`이 그 카드에 실패를 적는다(T1에서 사다리에 실패가 보인다).
- 기준 코드에서 T2·T3·T4 가운데 통과하는 것이 있다.

## Maintenance note

- 보드가 새 종류의 자식을 띄우면 그 run id도 `boardRunId`로 시작해야 채팅 멈춤이 건드리지 않는다.
- 사용자가 Goal 재개 없이 다음 턴을 보내면 hold는 풀리지만 Goal은 일시 중지인 채다. 재개는 사용자가 한다.

## Report back

- 각 Step의 Verify 결과(통과 수, typecheck·lint 결과)와 커밋 hash.
- Step 4의 기준 코드 실패 모습(테스트마다 한 줄).
- `subagents.stopSession`의 호출처 목록.
- flaky로 본 테스트와 다시 돌린 결과.
