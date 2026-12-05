# Plan 064: 시작하다 실패한 Goal run의 binding이 같은 프로세스에서 대화를 막지 않게 한다 ('시작 중' 집합)

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작 기준점 (가장 먼저)**: `BASE=$(git rev-parse HEAD)`를 적어 둔다. 아래의 ratchet, diff, commit 수 검사는
> 모두 이 `$BASE`를 쓴다(`7c676cf0`을 쓰지 않는다. 그것은 drift check에만 쓴다).
>
> **Drift check (먼저 실행)**:
> `git diff --stat 7c676cf0..HEAD -- packages/memory-agent/src/workflow/run-bindings.ts packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/agent/live-runs.ts packages/memory-agent/src/layers.ts packages/memory-agent/src/testing/kanban.ts packages/memory-agent/tests/workflow/run-journal.test.ts packages/memory-agent/tests/goal/run-binding.test.ts`
> 바뀐 것이 있으면 아래 "Current state" 발췌와 지금 코드를 비교한다. `inProgress`의 SQL이나 `admitGoalRun`
> 둘레(admission → 사용자 글 → `liveRuns.claim`)의 순서가 달라졌으면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: MED (같은 대화의 동시 시작을 막는 거절 규칙을 바꾼다. 잘못하면 두 run이 함께 돌거나, 대화가 막힌다)
- **Depends on**: 054 (DONE). 059·060과 겹치는 파일 없음(chat.ts는 다른 곳).
- **Category**: bug (계획 054의 남은 빚)
- **Planned at**: commit `7c676cf0`, 2026-12-05

## Why this matters

계획 054의 검토 수정(`3456c031`)이 같은 대화에서 두 시작(사용자의 요청과 자동 후속)이 겨룰 때 진 쪽을
`run_in_progress`로 거절하게 했다. "다른 시작이 아직 시작 중"을 DB로만 판단하려고, **run 행이 없는 binding 가운데
`created_at`이 이 프로세스의 시작 시각 이후인 것**을 시작 중으로 본다.

그런데 admission(binding INSERT) 뒤, run 행(`chat_runs`)이 생기기 전에 시작이 끝나면(거절, 실패, 중단) binding은
run 행 없이 남는다. 이 binding은 `created_at >= startedAt`이므로 **같은 서버 프로세스가 끝날 때까지 그 대화의
모든 새 Goal run과 채팅 요청이 `run_in_progress`로 거절된다**. 사용자는 서버를 다시 켜야만 그 대화를 쓸 수 있다.

예: Goal 대화에서 사용자의 시작이 `chat.ts:1805`의 `liveRuns.get` 검사를 지난 뒤, 자동 후속 run(binding이 없는
run)이 먼저 `liveRuns.claim`을 잡으면 사용자의 시작은 admission을 지나 binding을 남기고 `chat.ts:2598`에서
`run_in_progress`로 거절된다. 그 뒤로 그 대화는 막힌다.

고칠 방향(README 054 줄에 적힌 빚): 시작 중인 run을 **메모리의 '시작 중' 집합**으로 안다. admission이 binding을
만들 때 집합에 넣고, 그 시작이 실패하면 곧바로, 성공하면 run의 출력이 끝날 때 뺀다. 프로세스 시작 시각 비교는
없앤다. 이전 프로세스의 binding은 집합이 비어 있으므로 저절로 막지 않는다(지금과 같은 뜻).

## Current state

`packages/memory-agent/src/workflow/run-bindings.ts:26-30, 59-69` (지금의 판정):

```
/** A central-owner-only durable claim; it cannot authorize a worker or a tool on its own. */
export const workflowRunBindings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Bindings made from now on are this process's own.
  const startedAt = DateTime.formatIso(yield* DateTime.now);
  ...
  /**
   * Another run of the session is starting or running: a binding this process made that has no
   * run yet, or a run still going. The resumed run is not "another". A binding an earlier process
   * left without a run never started and never will, so it does not hold the session.
   */
  const inProgress = (sessionId: string, resumeRunId: string) => sql<{ readonly run_id: string }>`
    SELECT b.run_id FROM workflow_run_bindings b
    LEFT JOIN chat_runs r ON r.run_id = b.run_id
    WHERE b.session_id = ${sessionId} AND b.run_id <> ${resumeRunId}
      AND (r.status = 'running' OR (r.run_id IS NULL AND b.created_at >= ${startedAt}))
    LIMIT 1`;
```

`run-bindings.ts:90-104` (`bind` 안: 검사 뒤 commit 모드에서만 INSERT):

```
        if ((yield* inProgress(sessionId, resumeRunId ?? "")).length > 0)
          return Admission.refused({ reason: "run_in_progress" });
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.when(
          sql`
            INSERT INTO workflow_run_bindings
              (run_id, session_id, goal_instance_id, goal_version, plan_version, workflow_revision_id, created_at)
            VALUES (${runId}, ${sessionId}, ${goal.value.goal_instance_id}, ${state.goal_version},
              ${state.plan_version}, ${state.id}, ${at})`,
          Effect.succeed(mode === "commit"),
        );
```

`run-bindings.ts:117-126` (밖에 내는 것): `bind`, `inProgress(sessionId, resumeRunId = "")`(Option<runId>),
`preview`.

`workflowRunBindings`는 서비스가 아니라 `yield*`할 때마다 새로 만드는 Effect다. 쓰는 곳:
`src/agent/chat.ts:525`(`const runBindings = yield* workflowRunBindings;`), `src/testing/kanban.ts:482`
(`replaceGoal`), 테스트 `tests/workflow/run-journal.test.ts`, `tests/workflow/goal-transition.test.ts:113`,
`tests/goal/run-binding.test.ts:75`.

`packages/memory-agent/src/agent/chat.ts` 시작의 흐름(한 `Effect.gen`이 `Effect.scoped`로 닫힌다, 1783-2640):

- 1786-1795: 일찍 끝날 때 되돌릴 것을 Ref에 담고 finalizer로 건다. 이 계획은 같은 방식을 쓴다:

  ```
        const claimedNext = yield* Ref.make<string | null>(null);
        const cancellationToRelease = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const stopSteeringOnExit = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        ...
        yield* Effect.addFinalizer(() => Effect.flatten(Ref.get(stopSteeringOnExit)));
        yield* Effect.addFinalizer(() => Effect.flatten(Ref.get(cancellationToRelease)));
  ```

- 1805-1806: `liveRuns.get(sessionId)`가 있으면 `run_in_progress`.
- 1871-1876: `runBindings.inProgress(sessionId, resumeRunId)`가 다른 run을 내면 `run_in_progress`.
- 2260-2300 `admitGoalRun`: `goalExecutions.admitAndStart(payload, runBindings.bind(sessionId, runId, workflowRevisionId, resumeRunId))`.
  `admitAndStart`(`src/workflow/goal-execution.ts:94`)는 bind와 첫 durable 요청을 한 트랜잭션으로 commit한다.
  bind 뒤의 `subjects.record` 등이 실패하면 트랜잭션은 되돌려진다.
- 2531-2551: 새 Goal run이면 `admitCurrent`(최대 2번 다시)를 돌리고 거절이면 `refused`, 아니면 `persistUserTurn`.
- 2588-2598: `liveRuns.claim(...)`이 null이면 `refused({ error: "run_in_progress" })` ← admission 뒤의 거절.
- 2599-2627: 성공 길. `cancellationToRelease`를 claim의 해제로 바꾸고, `delivered = claim.track(chunks).pipe(Stream.ensuring(settleWorkflow), ...)`를
  `filledLog`로 fork한 뒤 `Ref.set(cancellationToRelease, Effect.void)`, `Ref.set(stopSteeringOnExit, Effect.void)`로
  finalizer가 할 일을 비우고 `ChatStart.Following`을 돌려준다. run 행은 `runChat` 스트림이 시작하며 만든다(fork 안,
  시작의 scope가 닫힌 뒤일 수 있다).

서비스 모양의 본보기 `src/workflow/durable-stream.ts:38-53`:

```
export class RunLogSignals extends Context.Service<
  RunLogSignals,
  {
    readonly written: (runId: string) => Effect.Effect<void>;
    readonly subscribe: Effect.Effect<PubSub.Subscription<string>, never, Scope.Scope>;
  }
>()("memory-agent/workflow/durable-stream/RunLogSignals") {
  static readonly layer = Layer.effect(
    RunLogSignals,
    Effect.map(PubSub.unbounded<string>(), (written) =>
      RunLogSignals.of({ ... }),
    ),
  );
}
```

`RunLogSignals.layer`는 `src/layers.ts:333`에서 `memoryAgentLayer`에 들어가고, 테스트(`tests/support/test-env.ts`)도
`memoryAgentLayer`를 쓴다. 메모리 집합의 본보기는 `src/agent/live-runs.ts`의 `Ref.make({ runs: HashMap..., writers: HashSet... })`
와 `Ref.modify`다.

지금 이 판정을 보는 테스트:

- `tests/workflow/run-journal.test.ts:133` "a run this process bound holds back another start until its run ends":
  first를 bind(run 행 없음) → second 거절, first 행 `running` → 거절, `failed` → second bound.
- `run-journal.test.ts:154` "a binding an earlier process left without a run does not hold the session":
  `created_at = 2000-01-01`인 binding을 SQL로 넣으면 다음 bind가 bound.
- `tests/goal/run-binding.test.ts:144` admission 거절 표의 `{ refusal: "starting", error: "run_in_progress" }`:
  테스트가 `workflowRunBindings`로 reserved를 미리 bind(행 없음)하고, 채팅 요청이 거절되는지 본다.

## 설계 (정한 것, 바꾸지 않는다)

1. **'시작 중' 집합은 서비스다.** `run-bindings.ts`에 `StartingRuns` 서비스(`Context.Service`, `static layer`)를 둔다.
   상태는 `Ref<HashMap<runId, sessionId>>` 하나. 연산:
   - `enter(sessionId, runId)`: 넣는다.
   - `leave(runId)`: 뺀다. 없으면 아무것도 안 한다(여러 번 불러도 된다).
     `workflowRunBindings`가 이 서비스를 `yield*`로 받는다. 서비스로 두는 까닭: `chat.ts`와 테스트·`testing/kanban.ts`가
     각자 `workflowRunBindings`를 만들어도 같은 집합을 봐야 한다(`run-binding.test.ts`의 "starting" 거절이 이것에
     기댄다). `src/layers.ts`의 `memoryAgentLayer` 목록에 `StartingRuns.layer`를 더한다.
2. **판정**: 다른 run이 시작 중이거나 돈다 =
   - binding이 있고 그 run 행이 `running`이다 (지금과 같다), 또는
   - binding이 있고, **run 행이 없고, 그 run id가 '시작 중' 집합에 있다**.
     `resumeRunId`는 지금처럼 "다른 run"에서 뺀다. `startedAt`과 `created_at` 비교는 없앤다(`created_at` 열은 남긴다.
     다른 곳에서 쓰는지와 관계없이 이 계획에서 DB를 바꾸지 않는다).
     run 행이 생긴 뒤에는 행의 상태가 정한다. 그래서 집합에서 늦게 빠져도(출력이 끝날 때) 끝난 run이 대화를 막지
     않고, 테스트가 binding 뒤에 직접 run 행을 넣는 경우도 지금처럼 동작한다.
     **쿼리 모양은 정해져 있다** (`sql.in`을 쓰지 않는다):
     - 첫째: 지금 SQL에서 `created_at` 조건만 뺀 `running` 행 찾기(`... AND r.status = 'running' LIMIT 1`).
     - 둘째(첫째가 비었을 때): 후보 binding을
       `SELECT b.run_id FROM workflow_run_bindings b LEFT JOIN chat_runs r ON r.run_id = b.run_id WHERE b.session_id = ${sessionId} AND b.run_id <> ${resumeRunId} AND r.run_id IS NULL`
       로 읽고, `HashMap.has(starting, id)`인 첫 id를 `Option`으로 낸다.
       결과는 `Option<runId>`다(`inProgress`의 지금 모양). `of(sessionId)` 연산은 쓰지 않으면 두지 않는다.
3. **넣는 때와 주인**: `bind`에 선택 인자 `onEntered?: Ref.Ref<Effect.Effect<void>>`를 더한다. commit 모드의
   `Effect.when` 안, INSERT 뒤에서 순서를 고정한다: **INSERT → `Ref.set(onEntered, leave(runId))`(인자가 있을 때) →
   `enter(sessionId, runId)`**. `preview` 모드는 넣지 않는다. 트랜잭션이 나중에 되돌려져도 집합에 남을 수 있는데,
   그 시작의 finalizer가 뺀다(4). 이 순서 덕분에 finalizer는 **이 시작이 넣은 것만** 뺀다.
4. **빼는 때** (`chat.ts`):
   - `leaveStarting = yield* Ref.make<Effect.Effect<void>>(Effect.void)`를 만들고
     `yield* Effect.addFinalizer(() => Effect.flatten(Ref.get(leaveStarting)))`를 건다. **위치는 `chat.ts:1786-1795`의
     다른 finalizer들 옆이다.** 처음 값이 `Effect.void`라 `runId`가 필요 없다(`runId`는 `chat.ts:1838`의
     `} = request.input;` 뒤에야 있다).
   - `admitGoalRun`이 `runBindings.bind(...)`에 `leaveStarting`을 `onEntered`로 넘긴다. **admission 결과를 보고
     finalizer를 걸지 말지 정하지 않는다**: `goal_workflow_admission_failed` 같은 거절은 commit 뒤에 올 수 있고,
     그때 집합에는 이미 이 run이 있다.
   - 왜 이렇게: 처음 값을 `leave(runId)`로 두면, 같은 run id로 온 요청(예: `run_id_conflict`로 거절되는 요청)의
     finalizer가 **다른 시작이 넣은** 항목을 빼서 그 시작을 보이지 않게 만든다.
   - 성공 길에서는 `delivered`에 `Stream.ensuring(startingRuns.leave(runId))`를 더하고, `cancellationToRelease`를
     비우는 줄 옆에서 `Ref.set(leaveStarting, Effect.void)`를 한다. 출력이 끝날 때까지 집합에 남는 까닭: 시작의
     scope가 닫힌 뒤에도 run 행은 아직 없을 수 있다. 그 사이에 다른 시작이 admission을 지나면 그 시작이 사용자
     글을 남기고 `claim`에서 거절된다(`3456c031`이 막으려던 일).
   - `startingRuns`는 `chat.ts`의 서비스 생성부(`const runBindings = yield* workflowRunBindings;` 옆)에서 `yield* StartingRuns`로 받는다.
5. **external agent 갈래**(`chat.ts:1993` 이후)는 `admitGoalRun`을 부르지 않으므로 바꾸지 않는다. 다만 finalizer는
   공통 부분에 걸리므로 그 갈래에서도 돌고, 아무것도 하지 않는다.
6. `testing/kanban.ts`의 `replaceGoal`은 bind 뒤 run 행을 직접 넣으므로 판정 2 덕분에 그대로 둬도 된다. 그래도
   집합에 쓰레기가 남지 않게 run을 `completed`로 바꾼 뒤 `leave(runId)`를 부른다(한 줄).

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
  `let`, `while`, `throw`, `switch`, `"key" in`, lint 끄기 주석, nanoid를 쓰지 않는다. `unknown`을 피한다.
- Effect v4 방식, 태그 있는 오류, `Match`. 줄바꿈만 바꾸는 편집 금지. 주석은 영어로 지금의 이유만.
- 테스트를 고칠 때는 그 테스트를 만든 commit(`3456c031`)의 뜻을 먼저 읽고, commit 메시지에 바뀐 판정을 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 빈 줄 뒤 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다. `git add -A`, `git commit -a`, `--no-verify`를 쓰지 않는다. 바꾼 파일만 add한다.

## Worktree 준비 (Step 1 전에 한 번)

worktree에는 `.vite-hooks/_`가 없다. 다음을 worktree 루트에서 돌린다.

```
vp install
vp config
git checkout -- AGENTS.md          # vp config가 AGENTS.md를 다시 쓴다. 되돌린다
git status --short                 # 아무것도 나오지 않아야 한다
```

테스트가 `memory-turbovec.node`가 없다고 실패하면 main checkout의
`packages/turbovec/memory-turbovec.node`를 같은 경로로 복사한다(추적되지 않는 파일이다. add하지 않는다).

## Steps

### Step 1: `StartingRuns` 서비스와 새 판정 (run-bindings)

1. `run-bindings.ts`에 설계 1의 `StartingRuns`를 둔다. `workflowRunBindings`가 그것을 받는다. 반환 타입에
   요구 서비스가 늘어나므로 `chat.ts:525`, `testing/kanban.ts:482`, 테스트들의 `yield* workflowRunBindings`가
   그대로 타입 검사를 지나는지 본다(모두 `memoryAgentLayer` 아래에서 돈다).
2. `src/layers.ts`의 목록(`RunLogSignals.layer` 옆)에 `StartingRuns.layer`를 더한다. `memoryAgentLayer`를 거치지
   않는 layer도 있다: `src/testing/kanban.ts:150-172`의 `kanbanOwnerBase`(`card-queue.test.ts:112`,
   `orchestrator.test.ts:1162`가 `replaceGoal`로 쓴다). 그 `Layer.mergeAll(Workflows.layer, ...)`에 `StartingRuns.layer`를
   더한다.
3. 설계 2의 판정으로 `inProgress`를 바꾸고 `startedAt`을 지운다. 위 주석(`Another run of the session is starting or running...`)을
   새 판정에 맞게 고친다: 시작 중 = 이 프로세스의 '시작 중' 집합에 있고 run 행이 아직 없는 binding.
4. 설계 3: `bind`의 commit INSERT 뒤에 `enter`.
5. `testing/kanban.ts` `replaceGoal`: 설계 6.
6. **실패 먼저 확인할 테스트 (코드를 고치기 전에 쓴다)** — `tests/goal/run-binding.test.ts`, `describe`
   "Goal chat run admission" 안:
   "a binding left without a run in this process does not refuse the next start". `withGoal`로 대화를 만들고,
   이 프로세스에서 시작하다 끝난 시작이 남기는 상태를 만든다: `workflow_run_bindings`에 지금 시각
   (`DateTime.formatIso(DateTime.nowUnsafe())`) `created_at`으로 run 행 없는 binding을 SQL로 넣는다
   (`run-journal.test.ts:160`의 INSERT를 본뜬다). 그 뒤 `post(session, \`${session}:next\`)`의 이벤트에
   `"Hello from fast-1"`이 있고 `chat_runs`에 그 run이 `completed`인지 본다. **이 테스트만 먼저 써서 고치지 않은
   코드에서 돌리고, `run_in_progress`로 실패하는 것을 확인해 보고에 적는다.** 그다음 1-5를 한다.
7. 테스트(`tests/workflow/run-journal.test.ts`, 기존 두 테스트 옆):
   - **새**: "a start that ended before its run began does not hold the session": first를 bind → second 거절
     (`run_in_progress`) → `(yield* StartingRuns).leave(first)` (시작이 끝나 finalizer가 뺀 것) → second bound.
     first의 binding 행은 남아 있는지도 본다(`count`가 1). 이 테스트는 `StartingRuns`가 없으면 컴파일되지 않으므로
     실패 먼저 확인하는 테스트가 아니다.
   - 기존 "holds back another start until its run ends"와 "earlier process" 테스트는 바꾸지 않고 통과해야 한다.

**Verify**:

```
vp run memory-agent#typecheck          # 0 errors
vp lint                                # 저장소 루트에서, 0 errors
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/run-journal.test.ts tests/workflow/goal-transition.test.ts tests/goal/run-binding.test.ts
vp test run --maxWorkers=4 src/kanban/card-queue.test.ts src/kanban/orchestrator.test.ts src/kanban/human-decision.test.ts
```

기대: 모두 통과. `run-binding.test.ts`의 `starting` 거절도 통과해야 한다(테스트의 bind가 같은 서비스 집합에 넣으므로).

**Commit**: `fix(workflow): 시작 중인 Goal run을 프로세스 시작 시각 대신 메모리의 '시작 중' 집합으로 안다`
(본문: admission 뒤 run 행 전에 끝난 시작의 binding이 같은 프로세스에서 대화를 막던 것, 판정이 바뀐 것)

### Step 2: 채팅 시작이 끝나면 '시작 중'에서 뺀다 (chat.ts)

1. 설계 3·4대로 고친다: `bind`의 `onEntered` 인자, `chat.ts`의 서비스 받기, `leaveStarting` Ref(처음 값
   `Effect.void`)와 finalizer(1786-1795 옆), `admitGoalRun`이 `leaveStarting`을 넘기기, 성공 길의 `Stream.ensuring`과
   `Ref.set(leaveStarting, Effect.void)`.
2. 테스트(`tests/goal/run-binding.test.ts`, `describe` "Goal chat run admission" 안):
   - **새 (결정적, 주인 회귀)** "a refused request with a started run's id does not free that start": `withGoal`로
     대화를 만들고 `workflowRunBindings`로 `${session}:reserved`를 bind한다(집합에 들어간다, run 행 없음). 같은
     대화에서 `post(session, reserved)`가 `run_id_conflict`로 거절된다. 그 뒤 `post(session, \`${session}:next\`)`가
     **여전히 `run_in_progress`**인지 본다. 처음 값을 `leave(runId)`로 두는 설계에서는 거절된 요청의 finalizer가
     reserved를 빼서 마지막 검사가 실패한다. `run-binding.test.ts:96`의 `foreign-session`경우(다른 대화가 같은
     run id로 요청)도 같은 이유로 finalizer가 reserved를 빼면 안 된다 — 그 표 테스트 뒤에 reserved의 대화에서`${session}:next`가 `run_in_progress`인지 한 줄 더 본다.
   - **새, 시간 제한 30분** "a Goal start refused after admission leaves the session open": admission을 지난 뒤 run 행 전에 끝나는
     시작을 실제로 만든다. 먼저 결정적으로 만들 수 있는 길을 찾는다. 후보: (a) 시작이 `liveRuns.get` 검사를 지난
     뒤 `liveRuns.claim`에서 지는 경우 — 이미지 생성의 `liveRuns.writing`(`chat.ts:2840`)이 대화를 잡고 있는 동안은
     `get`이 비어 있고 `claim`이 null이다. 테스트에서 그 쓰기를 열어 둘 수 있는 gate가 이미 있으면 쓴다;
     (b) `persistUserTurn`(`chat.ts:1974`)이 admission 뒤에 실패하게 만드는, 이미 있는 테스트 수단.
     찾으면: 그 시작이 거절·실패한 뒤 같은 대화의 다음 `post`가 끝까지 도는지 본다. **테스트를 위해 제품 코드에
     훅이나 임시 탐침을 더하지 않는다.** 30분 안에 결정적인 길을 찾지 못하면 이 테스트는 쓰지 않고, 찾아본 길과
     막힌 까닭을 보고한다(Step 1의 두 테스트와 위 주인 회귀 테스트로 뜻을 덮는다).
   - 기존 admission 거절 표(`starting` 포함)와 "a live run has one admission ..."이 통과해야 한다.

**Verify**:

```
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint
cd packages/memory-agent && vp test run --maxWorkers=4 tests/goal tests/workflow tests/chat tests/agents
```

기대: 모두 통과. `tests/agents`의 `async-subagents` "a child continued after a restart wakes the parent…"는 부하에서
가끔 시간 초과가 나는 알려진 flaky다. 그것만 실패하면 그 파일만 따로 돌려 통과를 확인하고 보고에 적는다.

**Commit**: `fix(agent): 끝난 시작은 '시작 중'에서 빼서 같은 대화의 다음 Goal run을 막지 않는다`

### Step 3: 문서

1. `packages/memory-agent/src/workflow/README.md:42`의 "이 프로세스가 묶었는데 run이 아직 시작하지 않았거나"를
   새 판정으로 고친다: 이 프로세스에서 시작 중인 run(메모리의 '시작 중' 집합, 시작이 끝나면 빠진다)이 있거나 run이
   돌고 있으면 `run_in_progress`. 이전 프로세스가 남긴 binding과, 이 프로세스에서 시작하다 끝난 binding은 막지 않는다.
2. `docs/decisions.md` 6449행("남은 거절: ...", `3456c031`이 쓴 문단)의 "(binding의 `created_at`이 프로세스
   시작 시각보다 앞선다)"를 고친다: 시작 중인지는 서버 메모리의 '시작 중' 집합으로 안다. 시작이 거절·실패로 끝나면
   곧바로, run이 돌면 그 출력이 끝날 때 빠진다. 그 문단 끝에 "(2026-12-05, 계획 064)"를 붙인다.
3. 줄바꿈만 바꾸는 편집을 하지 않는다. 고친 문장만 바꾼다.

**Verify**: `vp lint` (0 errors), `git diff --stat`에 두 문서만.

**Commit**: `docs(workflow): Goal run의 '시작 중' 판정이 메모리 집합으로 바뀐 것을 적는다`

## Scope

- **In**: `src/workflow/run-bindings.ts`, `src/layers.ts`, `src/agent/chat.ts`(시작의 finalizer, `admitGoalRun`, 성공 길만),
  `src/testing/kanban.ts`(`replaceGoal` 한 줄과 `kanbanOwnerBase`의 layer 한 줄), `tests/workflow/run-journal.test.ts`, `tests/goal/run-binding.test.ts`,
  `src/workflow/README.md`, `docs/decisions.md`.
- **Out**: `live-runs.ts`의 동작, 자동 후속(binding 없는 run)이 Goal 시작과 겨루는 규칙 자체, `workflow_run_bindings`
  표·migration, `admitAndStart`(`goal-execution.ts`), 화면(`apps/agent`), `plans/**`.
  binding 없는 run(자동 후속)이 Goal admission의 판정에 보이지 않는 것은 이 계획 전부터의 성질이다. 고치지 않는다.

## Done criteria

- `rg --hidden -g '!.git' -g '!node_modules' -n "startedAt|created_at >=" packages/memory-agent/src/workflow/run-bindings.ts`
  가 아무것도 내지 않는다.
- `rg --hidden -g '!.git' -g '!node_modules' -n "StartingRuns" packages/memory-agent/src` 가 `run-bindings.ts`,
  `layers.ts`, `chat.ts`, `testing/kanban.ts`를 낸다.
- Step 2의 Verify가 모두 통과한다(알려진 flaky 말고).
- `ratchet check --base $BASE --head HEAD --color never; echo $?`가 `0`을 낸다(ratchet이 없으면 그렇다고 보고).
- `git rev-list --count $BASE..HEAD`가 `3`을 낸다. `git diff --stat $BASE..HEAD`가 Scope의 In 파일만 낸다.

## STOP conditions

- `bind`가 트랜잭션 안에서 Ref를 바꾸는 것이 막혀 있다(예: `sql.withTransaction`이 다른 fiber에서 돈다)거나,
  두 시작이 동시에 `bind`를 지날 수 있음을 보이는 근거를 찾았다. 그 근거를 보고한다.
- 성공 길에서 `delivered`가 끝나기 전에 run 행이 생긴다는 보장이 없고, 그래서 `Stream.ensuring`의 `leave`가
  run 행보다 먼저 일어날 수 있는 길(예: 스트림이 행을 만들기 전에 끝남)을 찾았는데, 그 길이 다음 시작을 두 run이
  함께 돌게 만든다.
- `StartingRuns`를 `memoryAgentLayer`에 더하면 apps/agent의 layer 구성이 깨지는데(다른 곳에서 `memoryAgentLayer`를
  거치지 않고 chat 서비스를 만든다), 고칠 곳이 이 계획의 In 밖이다.
- 기존 테스트 가운데 `created_at` 비교에 기대는 것이 위에 적은 셋 말고 더 있다. 확인 명령:
  `rg -n "created_at" packages/memory-agent/tests packages/memory-agent/src --glob '*.test.ts'`
  (나온 줄 가운데 `workflow_run_bindings`의 시작 중 판정에 기대는 것만 해당한다).

## Report back

commit hash 셋, 각 Verify 결과(통과한 테스트 수), Step 2 첫 테스트가 고치기 전에 실패했는지, 두 번째 테스트를
결정적으로 만든 길(또는 못 만든 까닭), 계획과 달리 한 것, 확인하지 못한 것.

## Maintenance note

- 시작 중 판정은 이제 메모리와 DB 둘을 본다. 새 시작 길(예: external agent의 Goal run)이 `bind`를 부르게 되면
  그 길도 finalizer로 `leave`해야 한다. 안 하면 그 대화가 프로세스가 끝날 때까지 막힌다(이 계획이 고친 빚이 돌아온다).
- 판정 2의 "run 행이 없는" 조건 때문에, run 행을 만드는 곳(`runChat`)의 순서가 바뀌면 이 판정을 다시 본다.
