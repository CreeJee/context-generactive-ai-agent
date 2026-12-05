# Plan 063: 검증자와 충돌 해결자도 바깥 원인으로 끊기면 진행이 있는 동안 다시 돌린다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 7c676cf0..HEAD -- packages/memory-agent/src/kanban packages/memory-agent/src/loop/store.ts packages/memory-agent/src/subagents/subagents.ts packages/memory-agent/src/workflow/provider-retry.ts`
> 바뀐 파일이 있으면 아래 "Current state"의 발췌와 지금 코드를 맞춰 본다. 계획 061·065가 먼저 merge됐으면
> `subagent-card-agent.ts`의 `agent.run`(카드 작업 에이전트) 부분이 바뀌어 있을 수 있다. 이 계획이 고치는
> `runVerifier`·`resolveConflict`가 발췌와 다르면 STOP이다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED (검증자와 충돌 해결자가 사람 없이 한 번 더 돈다. 판정 자체는 바꾸지 않는다)
- **Depends on**: 059 (merge `ae20bcdf`)
- **Category**: bug (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 빈 곳, 059의 빚 (4))
- **Planned at**: commit `7c676cf0`, 2026-12-05

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"(6326행부터)에서 사용자가 정한 것: 바깥 원인으로
끊긴 실행은 사람에게 묻지 않고 이어 가고, 이어 간 run이 단계를 하나도 저장하지 못하면 멈춘다. 계획 058이 메인
대화와 Goal, 059가 서브에이전트와 카드 작업 에이전트에 넣었다. 카드의 검증자, Goal 검증자, 결과(outcome)
검증자, Goal 충돌 해결자는 빠졌다. 지금 이들의 run이 provider 장애(5xx, 연결 끊김, rate limit)로 끝나면:

- **카드 검증자**: 판정이 `VerdictFailure.NotFinished`가 되고, `failCard`가 카드의 실패 사다리(`failureStreak`)를
  올린 뒤 카드를 `ready`로 돌려 **작업 에이전트부터 다시** 돌린다. 공급자 한 번의 장애가 사다리 한 칸과 작업
  run 하나를 쓴다.
- **Goal 검증자**: merge 상태가 `VerifyFailed { head, NotFinished }`로 남고, Goal 브랜치에 새 commit이 생길 때까지
  다시 검증하지 않는다. Goal이 멈춘다. 실제로 일어났다: `docs/decisions.md` 5393-5394행 "Goal 레벨 머지 검증
  에이전트가 ModelRunError로 두 번 연속 중단해 판정이 NotFinished가 됐다".
- **결과 검증자**: 판정 없이 끝난 검사는 메모리의 `unjudged`에 들어가 같은 outcome·head·카드로는 프로세스가
  다시 시작할 때까지 돌리지 않는다.
- **충돌 해결자**: `Failed`가 `Unresolved`로 바뀌어 `conflictTries`(3) 가운데 한 번을 쓰고, 다 쓰면 사람에게
  `MergeConflict`로 묻는다.

이 계획 뒤에는 네 경우 모두, 바깥 원인으로 끊기고 진행이 있는 동안 같은 검증·해결을 새 run으로 다시 돌린다.
진행 없이 또 끊긴 뒤에야 지금의 결과(`NotFinished`, `Failed`)를 낸다.

## 정한 것 (바꾸지 않는다)

- "바깥 원인"과 "진행"은 058·059의 정의를 그대로 쓴다. `packages/memory-agent/src/loop/store.ts`의
  `cutOutside`, `madeProgress`, `retriedAfter`. 새 정의, 새 횟수 한도, 새 숫자 상수를 만들지 않는다.
- 대기 길이는 059가 카드와 서브에이전트에 쓴 `providerRetryDelay`(`workflow/provider-retry.ts`)다.
- 다시 돌리는 곳은 `kanban/subagent-card-agent.ts`의 검증자·해결자 구현 **안**이다. 계약(`card-agent.ts`의
  `CardVerdict`, `CardAgentOutcome`)과 호출하는 쪽(`orchestrator.ts`, `merge-queue.ts`)은 바꾸지 않는다. 이유:
  검증자는 매번 새 agent·새 thread·새 판정 기록기로 도는 짧은 run이라, 기다렸다가 같은 자리에서 다시 돌리면
  카드·merge·outcome 세 호출자의 상태 기계를 건드리지 않고 네 경우가 한꺼번에 풀린다.
- 재시작(`server_restarted`)은 따로 다루지 않는다. 검증자·해결자는 프로세스 안의 fiber에서만 돌고, 재시작 뒤에는
  호출자가 이미 처음부터 다시 돌린다(카드: `orchestrator.ts` 1155-1167행의 "Cards in verify that no integration
  is working on … are verified again", outcome: 메모리의 `unjudged`가 비어 다시 판정, 충돌: 메모리의
  `triedConflicts`가 비어 다시 해결). 그러므로 이 계획이 보는 바깥 원인은 실제로는 provider 쪽 code다.
- 검증자가 판정을 이미 기록(`record_card_verdict`)한 뒤에 끊겼으면 다시 돌리지 않고 그 판정을 쓴다(지금 코드도
  status와 관계없이 기록된 판정을 쓴다).

## Current state

### 바깥 원인과 진행의 정의 — `packages/memory-agent/src/loop/store.ts:118-130`

```ts
/** Whether something outside the run cut it off: a restart, or a failure on the way. */
export const cutOutside = (run: StoredRun) =>
  run.status === "failed" && cutFromOutside(run.error?.code);

/**
 * Whether the run got somewhere: a run that went on with a cut run did only when it saved a step.
 * A run that did not is not run again, so the retries stop where they no longer get anywhere
 * (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다", 2026-12-04).
 */
export const madeProgress = (run: StoredRun) => !run.continuesCut || run.savedSteps > 0;

/** Whether the server runs a run cut off from outside again. */
export const retriedAfter = (run: StoredRun) => cutOutside(run) && madeProgress(run);
```

`continuesCut`은 run을 시작할 때 `subagents.runAttempt(binding, { …, continuesCut }, register)`로 넘긴다
(`subagents/subagents.ts:1583-1593`. "The board runs it to go on with a run something outside cut off; its run
is marked so."). 보드 run(`kanban:` 으로 시작하는 run id, `kanban/board-run.ts:9`의 `isBoardRun`)의 자식은
서브에이전트 쪽이 다시 돌리지 않는다(`subagents.ts:961-964`의 `!isBoardRun(binding.runId)`). 그래서 보드가 정해야
한다.

### 059가 카드 작업 에이전트에 한 것 (본보기) — `packages/memory-agent/src/kanban/subagent-card-agent.ts`

run id를 `register`에서 잡아 두고(`ranId`), 끝난 뒤 그 run의 기록을 읽어 판단한다:

```ts
// subagent-card-agent.ts:327-358
const failedRun = (stored: Option.Option<StoredRun>): CardAgentOutcome =>
  Option.match(
    Option.flatMap(
      Option.filter(stored, (run) => cutOutside(run) && madeProgress(run)),
      (run) => decodeRunFailureCode(run.error?.code),
    ),
    {
      onNone: () => failed("failed"),
      onSome: (code) =>
        CardAgentOutcome.Failed({ failure: CardFailure.cases.CutOff.make({ code }) }),
    },
  );
/** How a card's working agent ended, read with the record of its run. */
const cardEndedAs = (
  outcome: Effect.Success<ReturnType<Subagents["Service"]["runAttempt"]>>,
  runId: Option.Option<string>,
) =>
  outcome?.status === "failed"
    ? Effect.map(
        Option.match(runId, {
          onNone: () => Effect.succeed(Option.none<StoredRun>()),
          onSome: runStore.run,
        }),
        failedRun,
      )
    : Effect.succeed(endedAs(outcome));
```

```ts
// subagent-card-agent.ts:405 (ranId), 446-452 (register가 run id를 잡는다), 454
            const ranId = yield* Ref.make(Option.none<string>());
            …
              (handle) =>
                Effect.andThen(
                  Ref.set(ranId, Option.some(handle.chatRunId)),
                  run.register({ runId: handle.chatRunId, traceAttemptId: handle.id }),
                ),
            );
            return yield* cardEndedAs(outcome, yield* Ref.get(ranId));
```

카드 작업 에이전트는 orchestrator의 `failCard`가 `CutOff`를 받아 `notBefore`를 두고 다시 배달한다
(`orchestrator.ts:430-452`). 검증자는 그런 길이 없으므로 이 계획은 대기와 재실행을 구현 안에 둔다.

### 검증자 — `subagent-card-agent.ts:501-591` (`runVerifier`, 셋이 함께 쓴다)

```ts
  /** One verifier run that must record a verdict, and does not pass work it changed. */
  const runVerifier = Effect.fnUntraced(
    function* (input: { …; readonly runPrefix: string; readonly agent: string; readonly message: string; readonly instructions: string }) {
      const id = yield* crypto.uuidV7();
      const runId = `${input.runPrefix}:${id}`;
      const { project, mcp, skills, selection } = yield* cardSetting(input.sessionId, input.projectId, input.worktree, "verifier");
      const verified = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const recorder = yield* verdictRecorder;
          const tools: RunTool[] = [...workTools(project, input.projectId, input.sessionId, mcp, skills), recorder.runTool];
          const origin = yield* planOrigin(input.sessionId);
          const before = yield* trackedStateAt(project.root);
          const outcome = yield* subagents.runAttempt(
            { project, sessionId: input.sessionId, origin: Effect.succeed(origin), runId, selection: chosen, tools, systemPrompts: […], gated: mcp.gated },
            {
              agent: `${input.agent}-${id}`,
              message: input.message,
              instructions: input.instructions,
              role: { prefix: `${input.agent}-`, rest: runIdRest },
            },
            () => Effect.void,
          );
          const after = yield* trackedStateAt(project.root);
          const changed = Option.match(Option.all([before, after]), { onNone: () => [], onSome: ([was, now]) => changedBetween(was, now) });
          return Arr.isReadonlyArrayNonEmpty(changed)
            ? rejected(VerdictFailure.cases.ChangedWork.make({ files: changed }))
            : Option.getOrElse(yield* recorder.verdict, () =>
                rejected(
                  outcome?.status === "completed"
                    ? VerdictFailure.cases.NoVerdict.make({})
                    : VerdictFailure.cases.NotFinished.make({}),
                ),
              );
        });
      return yield* Option.match(selection, { onNone: () => Effect.succeed(rejected(VerdictFailure.cases.ModelSelectionRequired.make({}))), onSome: verified });
    },
    Effect.catch((error) => Effect.as(logFailure("Kanban verifier unavailable")(error), rejected(VerdictFailure.cases.Unavailable.make({})))),
    Effect.withSpan("CardAgent.verify"),
  );
```

(발췌는 줄여 적었다. 실제 파일을 열어 맞춰 본다.) `verify`(593-614), `verifyGoal`(616-634), `verifyOutcome`
(636-652)이 모두 `runVerifier`를 부른다. `register`가 `() => Effect.void`라 run id를 모른다. `id`는 한 번만
만든다.

### 충돌 해결자 — `subagent-card-agent.ts:653-707` (`resolveConflict`)

```ts
  const resolveConflict = Effect.fnUntraced(
    function* (input: GoalConflictResolution) {
      const id = yield* crypto.uuidV7();
      const { project, mcp, skills, selection } = yield* cardSetting(input.sessionId, input.projectId, input.checkout, "executor");
      const resolved = (chosen: Option.Option.Value<typeof selection>) =>
        Effect.gen(function* () {
          const origin = yield* planOrigin(input.sessionId);
          const outcome = yield* subagents.runAttempt(
            { …, runId: `${boardRunId(input.goalInstanceId, "goal", "merge")}:${id}`, … },
            {
              agent: `goal-merge-${id}`,
              role: { prefix: "goal-merge-", rest: runIdRest },
              message: […].join("\n"),
              instructions: conflictResolverInstructions,
            },
            () => Effect.void,
          );
          return endedAs(outcome);
        });
      return yield* Option.match(selection, { onNone: () => Effect.succeed(failed("model_selection_required")), onSome: resolved });
    },
    Effect.catch(unavailable),
    Effect.withSpan("CardAgent.resolveGoalConflict"),
  );
```

### 호출하는 쪽이 지금 결과를 다루는 법 (바꾸지 않는다, 확인만)

- 카드 검증: `orchestrator.ts:646-671` `verifyIn` — `Failed`면 `failCard(…, CardFailure.cases.Verification.make({ verdict }))`.
  `failCard`(430-500)는 `CutOff`가 아니면 `failureStreak + 1`과 사다리.
- Goal 검증: `merge-queue.ts:421-441` — `Failed`면 `merge.VerifyFailed { head, verdict }`. 다시 검증은
  `merge-queue.ts:396-398` "Only a new Goal branch commit, from cards added after the failure, is checked again."
- 결과 검증: `merge-queue.ts:548-626` `judgeOutcome` — `Rejected`가 아닌 실패는 `unjudged`에 넣고 다시 돌리지 않는다.
- 충돌: `merge-queue.ts:194-232` — `Failed` → `Unresolved`, `Stream.take(conflictTries)`(82행 `conflictTries = 3`).

### 끊긴 호출 알림

새 thread는 같은 role(`prefix`)의 앞 thread가 끊긴 호출을 넘겨받는다(055, `RunStore.inheritCutCalls`). 검증자의
role은 `{ prefix: \`${input.agent}-\`, rest: runIdRest }`, 해결자는 `{ prefix: "goal-merge-", rest: runIdRest }`라
새 id로 새 agent를 만들면 앞 try의 끊긴 호출을 알림으로 받는다. 따로 할 일은 없다.

### 테스트 본보기 — `packages/memory-agent/tests/agents/card-cut-retry.test.ts`

scripted provider의 `responder`가 user 메시지에 들어 있는 카드 제목(`"Do <id>"`)으로 대본을 고르고, thread마다
몇 번째 요청인지 세어 `outage`(`AiError.InternalProviderError` 503), `listed`(도구 호출 하나 → 단계 하나 저장),
`loginLost`(`AuthenticationError`, 바깥 원인이 아님), `answered`를 돌려준다. `sqlGet`으로 `chat_runs`의
`continues_cut`, `saved_steps`를 읽는다. 이 파일을 그대로 본뜬다. 검증자의 판정 도구 호출은
`{ id, name: "record_card_verdict", arguments: '{"passed":true,"evidence":["checked"]}' }`처럼 쓴다
(`subagent-card-agent.ts:152-166`의 `CardVerdictInput`).

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
  `let`, `while`, `throw`, `switch`, `"key" in`, lint-disable 주석, nanoid를 쓰지 않는다. `unknown`을 피한다.
- Effect v4 방식, `Option`/`Match`, 재귀나 `Effect` 조합으로 되풀이한다(루프 문 금지). 숫자 상수를 새로 만들지
  않는다. 줄바꿈만 바꾸는 편집 금지. 코드 주석은 영어로.
- 테스트를 지우거나 고칠 때는 만든 commit의 뜻을 먼저 읽고(`git log -S`), commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 빈 줄과 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다. `git add -A`, `git commit -a`, `--no-verify`를 쓰지 않는다. 자기가 고친 경로만 add한다.

## Commands you will need

| Purpose       | Command (저장소 루트에서)                                                                  | Expected                                        |
| ------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| worktree 준비 | `vp install && vp config && git checkout -- AGENTS.md`                                     | exit 0. `vp config`가 고친 AGENTS.md는 되돌린다 |
| native 모듈   | `cp <main checkout>/packages/turbovec/memory-turbovec.node packages/turbovec/` (없을 때만) | 테스트가 `NativeOwnerFailed`로 죽지 않는다      |
| Typecheck     | `vp run memory-agent#typecheck` 와 `vp run agent#typecheck`                                | 둘 다 exit 0                                    |
| Lint          | `vp lint`                                                                                  | exit 0                                          |
| 테스트        | `cd packages/memory-agent && vp test run --maxWorkers=4 <files>`                           | 모두 통과                                       |

## Scope

**In scope**

- `packages/memory-agent/src/kanban/subagent-card-agent.ts` (`runVerifier`, `resolveConflict`, 둘이 함께 쓸 도우미)
- `packages/memory-agent/tests/agents/verifier-cut-retry.test.ts` (새로 만든다)
- 문서: `docs/decisions.md`("끊긴 실행은 사람에게 묻지 않고 이어 간다" 절 끝), `packages/memory-agent/src/kanban/README.md`

**Out of scope** (건드리지 않는다)

- `kanban/card-agent.ts`의 계약, `kanban/failures.ts`(새 태그를 만들지 않는다), `orchestrator.ts`, `merge-queue.ts`
  — 호출자 상태 기계를 바꾸지 않는 것이 이 계획의 설계다.
- `subagent-card-agent.ts`의 `agent`(카드 작업 에이전트, `CardAgent.run`), `failedRun`, `cardEndedAs` — 계획 061
  (재배달이 진행 없으면 멈춤)과 065(reassign 첫 run의 `continuesCut`)가 이 부분을 고친다. 같은 파일이라 위치가
  가깝다. 겹치면 그 둘의 변경을 그대로 두고 이 계획의 변경만 더한다.
- `loop/store.ts`의 정의, `subagents/subagents.ts`, `workflow/provider-retry.ts`.
- `conflictTries`, `mergeRounds`, 카드 검증 3라운드 같은 기존 숫자.

## Steps

### Step 1: 끊긴 검증·해결 run을 진행이 있는 동안 다시 돌리는 도우미를 만든다

`subagent-card-agent.ts`의 `make` 안(`cardEndedAs` 아래쯤)에 도우미 하나를 둔다. 모양(이름은 맞게 고쳐도 된다):

```ts
  /**
   * Runs one verifier or resolver try, and again after a short wait while something outside cuts
   * it off and it gets somewhere (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다"). Each try
   * is a run of its own: `attempt` gets whether it goes on with a cut try. A try cut again without
   * saving a step, or ending any other way, is the result.
   */
  const whileCutOff = <A>(
    attempt: (continuesCut: boolean) => Effect.Effect<{ readonly ended: A; readonly runId: Option.Option<string>; readonly retry: boolean }, E, R>,
    continuesCut = false,
  ): Effect.Effect<A, E, R> => …
```

동작:

1. `attempt(continuesCut)`를 돌린다. 결과의 `retry`가 거짓이면 `ended`를 돌려준다.
2. `retry`가 참이면 `runId`로 `runStore.run`을 읽어 `Option.exists(stored, retriedAfter)`일 때만
   `Effect.sleep(yield* providerRetryDelay)` 뒤 `whileCutOff(attempt, true)`로 다시 돈다(재귀. `while` 금지).
   아니면 `ended`.
3. `retry`는 호출하는 쪽이 정한다: 검증자는 "run이 `completed`가 아니고 판정을 기록하지 않았다", 해결자는
   "run이 `failed`다". `cutOutside`가 `status === "failed"`를 이미 보므로 검증자 쪽은 `outcome?.status !== "completed"`
   로 넉넉히 잡아도 된다.

`retriedAfter`는 `../loop/store.ts`에서, `providerRetryDelay`는 `../workflow/provider-retry.ts`에서 import한다
(orchestrator.ts가 같은 것을 import한다: `import { providerRetryDelay } from "../workflow/provider-retry.ts";`).
타입 매개변수가 번거로우면 `Effect.fnUntraced`의 제너레이터 재귀로 써도 된다. `Effect.Effect<…, never, never>`로
좁혀지는지 typecheck로 본다.

**Verify**: `vp run memory-agent#typecheck` → exit 0 (도우미를 아직 아무도 안 쓰면 lint가 unused로 막을 수 있다.
그러면 Step 2와 한 commit으로 묶는다).

### Step 2: `runVerifier`와 `resolveConflict`가 도우미를 쓴다

`runVerifier`:

1. `id`, `runId`, `recorder`, `tools`, `runAttempt` 호출을 try 하나(`(continuesCut) => …`) 안으로 옮긴다. try마다
   새 `crypto.uuidV7()`, 새 `runId = \`${input.runPrefix}:${id}\``, 새 agent `\`${input.agent}-${id}\``, 새
   `verdictRecorder`. (같은 run id로 두 번 돌면 Work Trace가 두 번째 invocation을 거절한다: 525행 주석 "Each
   verification is its own run".)
2. `runAttempt`의 두 번째 인자에 `continuesCut`를, 세 번째 인자 `register`에 `(handle) => Ref.set(ranId,
   Option.some(handle.chatRunId))`를 넘긴다(카드 작업 에이전트 446-452행처럼).
3. `before = trackedStateAt(project.root)`는 **첫 try 앞에서 한 번**, `after`는 **마지막 try 뒤에 한 번** 읽는다.
   끊긴 try가 고친 파일도 `ChangedWork`로 잡히게 하려는 것이다. `cardSetting`, `planOrigin`도 try 밖에서 한 번.
4. try의 `ended`는 `{ outcome, verdict: yield* recorder.verdict }`. `retry`는 `Option.isNone(verdict) &&
   outcome?.status !== "completed"`.
5. 도우미가 돌려준 마지막 `ended`로 지금과 같은 판정을 만든다(`ChangedWork` → 기록된 판정 → `NoVerdict`/`NotFinished`).

`resolveConflict`:

1. `id`와 `runAttempt` 호출을 try 안으로. try마다 새 `id`(새 run id `…merge:${id}`, 새 agent `goal-merge-${id}`).
2. `continuesCut`과 run id를 잡는 `register`를 넘긴다.
3. `retry`는 `outcome?.status === "failed"`. 마지막 `ended`를 `endedAs(outcome)`로 바꾼다.

주석: `runVerifier`와 `resolveConflict`의 doc 주석에 한 줄 — 바깥 원인으로 끊긴 try는 진행이 있는 동안 기다렸다
다시 돌고, 호출자는 마지막 try의 결과만 본다.

**Verify**:

- `vp run memory-agent#typecheck`, `vp run agent#typecheck` → 둘 다 exit 0
- `vp lint` → exit 0
- `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts tests/kanban-skills.test.ts tests/kanban-tools.test.ts` → 모두 통과

**Commit**: `feat(kanban): 바깥 원인으로 끊긴 검증자와 충돌 해결자를 진행이 있는 동안 다시 돌린다`

### Step 3: 테스트를 더한다

새 파일 `packages/memory-agent/tests/agents/verifier-cut-retry.test.ts`. `card-cut-retry.test.ts`를 본뜬다
(`testAgent({ testProvider: { responder } })`, `freshProject("full")`, `selectTestModel()`, `current(CardVerifier)`,
`current(GoalConflictResolver)`). run id는 `register`가 없으므로 `chat_runs`에서 run id가 `kanban:` 로 시작하고
`runPrefix`를 포함하는 행을 `rowid`(또는 시작 시각) 순서로 읽는다. 대본은 thread별 요청 순서다.

검증자(`CardVerifier.verify`, `report: "done"`)로:

1. `[outage, verdictPassed]` → `Passed`. run이 둘이고 첫째 `continues_cut = 0`, 둘째 `continues_cut = 1`.
   카드 사다리와 관계없이 verifier 자체가 다시 돈 것을 본다.
2. `[outage]`만 되풀이(모든 요청이 503) → `Failed { NotFinished }`. run이 정확히 둘(둘째가 단계 없이 끊겨 멈춤).
3. `[outage, listed, outage, verdictPassed]` → `Passed`. 둘째 run은 `saved_steps = 1`로 끊기고 셋째가 판정한다.
4. `[loginLost, …]` → `Failed { NotFinished }`, run 하나(로그인 실패는 바깥 원인이 아니다).
5. 판정을 기록한 뒤 끊김: `[verdictPassedCall, outage]`(도구 호출로 판정 기록 → 다음 요청이 503) → `Passed`, run 하나.

충돌 해결자(`GoalConflictResolver.resolve`, `files: ["a.txt"]`, `notes: []`, `checkout: { toolRoot: project.root,
deniedRoots: [] }`, `goal`은 `src/testing/kanban.ts`나 기존 테스트의 Goal 도우미를 찾아 쓴다)로: 6. `[outage, answered]` → `Finished`. 7. 모든 요청 503 → `Failed { Agent { failed } }`, run 둘.

`OutcomeVerifier`와 `GoalVerifier`는 같은 `runVerifier`를 지나므로 따로 쓰지 않아도 된다. 대기 길이는 실제
`providerRetryDelay`(약 2초)다. 059의 `subagent-cut-retry.test.ts`도 실제 대기를 쓴다. 테스트 시간 초과가 나면
`it.effect(…, { timeout })`을 그 파일의 다른 테스트와 같은 방식으로 늘린다.

**Verify**: `cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/verifier-cut-retry.test.ts` → 7개 통과.
Step 2의 Verify도 다시 통과.

**Commit**: `test(kanban): 끊긴 검증자와 충돌 해결자의 다시 돌리기를 확인한다`

### Step 4: 문서

1. `docs/decisions.md` "## 끊긴 실행은 사람에게 묻지 않고 이어 간다" 절의 마지막 항목(계획 059 항목, "## 판단
   대기 함이 승인을 기다리는 Plan을 보인다" 바로 위) 뒤에 한 항목:
   `- (2026-12-05, 계획 063) 카드 검증자, Goal 검증자, 결과 검증자, Goal 충돌 해결자도 같은 규칙이다. 이들의 run이
   바깥 원인으로 끊기고 진행했으면 같은 대기(2초 ±20%) 뒤 새 run으로 다시 돌린다. 끊긴 try를 이어 가던 run이
   단계 없이 또 끊기면 지금의 결과(검증자는 NotFinished, 해결자는 실패)를 낸다. 판정을 기록한 뒤 끊긴 검증자는
   다시 돌리지 않는다. 다시 돌리는 동안에는 카드 사다리, Goal의 VerifyFailed, outcome의 판정 없음, 충돌 해결
   횟수에 세지 않는다. 재시작으로 끊긴 것은 호출자가 이미 처음부터 다시 돌린다.`
2. `packages/memory-agent/src/kanban/README.md`의 `subagentCardAgentsLayer` 설명(41행 근처) 끝에 한 문장: 검증기와
   충돌 해결 에이전트의 run이 바깥 원인으로 끊기고 진행했으면 `providerRetryDelay` 뒤 새 run으로 다시 돌고,
   호출자는 마지막 run의 결과만 받는다.

**Verify**: `vp lint` → exit 0.

**Commit**: `docs(kanban): 끊긴 검증자와 충돌 해결자의 다시 돌리기를 적는다`

## Test plan

- 새 테스트 7개(Step 3). 본보기 `tests/agents/card-cut-retry.test.ts`.
- 회귀: `src/kanban`(orchestrator·merge-queue의 가짜 검증자 테스트는 계약이 같으므로 그대로 통과해야 한다),
  `tests/agents/card-cut-retry.test.ts`, `tests/agents/card-cut-calls.test.ts`, `tests/kanban-skills.test.ts`,
  `tests/kanban-tools.test.ts`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck` exit 0
- [ ] `vp lint` exit 0
- [ ] `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/verifier-cut-retry.test.ts tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts tests/kanban-skills.test.ts tests/kanban-tools.test.ts` 모두 통과
- [ ] `git diff --name-only 7c676cf0..HEAD`가 In scope 파일만 낸다
- [ ] `rg -nF "() => Effect.void" packages/memory-agent/src/kanban/subagent-card-agent.ts` 가 아무것도 내지 않는다(검증자·해결자가 run id를 잡는다)
- [ ] `ratchet check --base <시작 HEAD> --head HEAD --color never; echo $?` → `0` (ratchet이 없으면 보고만)
- [ ] commit 셋(Step 1+2, 3, 4). Step 1을 따로 commit했으면 넷

## STOP conditions

- `runVerifier`나 `resolveConflict`가 위 발췌와 다르다(계획 061·065 말고 다른 변경으로).
- `subagents.runAttempt`의 `register`에서 run id(`handle.chatRunId`)를 얻을 수 없거나, 그 run이 `chat_runs`에
  없다(`runStore.run`이 `None`).
- 검증자 run이 provider 장애로 끝났는데 `chat_runs.status`가 `failed`가 아니거나 `error_code`가 바깥 원인 code가
  아니다(예: 보드 run 자식이 다른 길로 끝난다). 이 경우 고치지 말고 실제 값을 보고한다.
- 다시 돌리려면 `orchestrator.ts`나 `merge-queue.ts`를 고쳐야 한다.
- 한 Verify가 그럴듯한 수정 두 번 뒤에도 실패한다.

## Maintenance notes

- 검증·해결 중의 대기는 프로세스 안의 `Effect.sleep`이다. 카드 integration fiber와 Goal merge 직렬 키를 그동안
  잡고 있다(약 2초씩). 장애가 길면 진행이 있는 동안 계속 돈다. 멈추는 것은 진행 없는 끊김뿐이다(058의 결정).
- 마지막 결과가 `NotFinished`인 이유가 "바깥 원인으로 진행 없이 끊김"인지는 지금 태그로 구분되지 않는다. 화면에
  따로 보여야 하면 `VerdictFailure`에 태그를 더하는 별도 계획이 필요하다(옛 저장값 디코드 확인 포함).
- 검토할 때: try마다 run id와 agent 이름이 새로 만들어지는지, `ChangedWork` 비교가 첫 try 앞과 마지막 try 뒤인지,
  기록된 판정이 있으면 다시 돌지 않는지.

## Report back

commit hash, Verify 결과, 테스트에서 run 행을 찾은 방법, 계획과 달리 한 것, 확인하지 못한 것(예: 실제 Goal merge
흐름에서의 대기).
