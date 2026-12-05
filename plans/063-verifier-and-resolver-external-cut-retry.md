# Plan 063: 검증자와 충돌 해결자도 바깥 원인으로 끊기면 진행이 있는 동안 다시 돌린다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> **`git stash`를 쓰지 않는다**(worktree 사이에 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **시작할 때 가장 먼저**: `BASE=$(git rev-parse HEAD)`를 적어 둔다. 이 계획의 모든 diff와 `ratchet --base`는
> `$BASE..HEAD`를 쓴다. 계획을 쓴 commit 번호를 diff 기준으로 쓰지 않는다.
>
> **Drift check (먼저 실행)**: 아래 "Current state"의 발췌를 지금 코드(`subagent-card-agent.ts`,
> `loop/store.ts`, `subagents/subagents.ts`, `workflow/provider-retry.ts`, `merge-queue.ts`, `orchestrator.ts`)와
> 맞춰 본다. 계획 061·065가 먼저 merge됐으면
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

```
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

```
// subagent-card-agent.ts:327-358 (요약 발췌)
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

```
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

### 검증자 — `subagent-card-agent.ts:502-588` (`runVerifier`, 셋이 함께 쓴다. 507행이 "Each verification is its own run" 주석)

```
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

(발췌는 줄여 적었다. 실제 파일을 열어 맞춰 본다.) `verify`(590), `verifyGoal`(612), `verifyOutcome`
(634)이 모두 `runVerifier`를 부른다. `register`가 `() => Effect.void`라 run id를 모른다. `id`는 한 번만
만든다.

### 충돌 해결자 — `subagent-card-agent.ts:653-707` (`resolveConflict`)

```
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

scripted provider의 `responder`가 user 메시지에 들어 있는 카드 설명(`"Do <id>"`, `src/testing/kanban.ts`의 `card(id)`)으로 대본을 고르고, thread마다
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

`subagent-card-agent.ts`의 `make` 안(`cardEndedAs` 아래쯤)에 도우미 하나를 둔다. 모양:

```
  /**
   * Runs one verifier or resolver try, and again after a short wait while something outside cuts
   * it off and it gets somewhere (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어 간다"). Each try
   * is a run of its own: `attempt` gets whether it goes on with a cut try. The last try's result
   * is the result.
   */
  const whileCutOff = <A, E, R>(
    attempt: (continuesCut: boolean) => Effect.Effect<
      { readonly ended: A; readonly runId: Option.Option<string>; readonly recorded: boolean },
      E,
      R
    >,
    goesOn: Effect.Effect<boolean, E, R>,
  ) => {
    const go = (continuesCut: boolean): Effect.Effect<A, E | RunStoreReadError, R> =>
      Effect.gen(function* () {
        const { ended, runId, recorded } = yield* attempt(continuesCut);
        if (recorded) return ended;
        const stored = yield* Option.match(runId, {
          onNone: () => Effect.succeedNone,
          onSome: runStore.run,
        });
        if (!Option.exists(stored, retriedAfter)) return ended;
        yield* Effect.sleep(yield* providerRetryDelay);
        // Read after the wait: a Goal stopped or replaced meanwhile, or a stopped task, ends here.
        return (yield* goesOn) ? yield* go(true) : ended;
      });
    return go(false);
  };
```

- `RunStoreReadError`는 자리 표시다. `runStore.run`의 실제 오류 타입을 `E`에 합친다(typecheck가 알려 준다).
- `recorded`: 검증자는 "판정을 기록했다"(`Option.isSome(yield* recorder.verdict)`), 해결자는 언제나 `false`.
- 멈추는 때: `recorded`가 참이거나 `!Option.exists(stored, retriedAfter)`, 또는 `goesOn`이 거짓. `retriedAfter`가
  `status === "failed"`, 바깥 원인 code, 진행을 함께 본다. 되풀이는 재귀(`go`)로, `while`·`let` 금지.
- `goesOn`: 다시 돌기 전에 이 일이 아직 필요한지 본다. 둘 다 참이어야 한다.
  1. `workflows.goalInstanceId(sessionId)`(`workflow/workflow.ts:902`)가 아직 입력의 `goalInstanceId`와 같다. Goal을
     멈추거나 바꿨거나 대화를 지웠으면 다르거나 없다. merge-queue의 `running`은 지워지지 않으므로
     (merge-queue.ts:672, 729) 이 확인이 필요하다. 읽기가 실패하면 다시 돌지 않는다(거짓).
  2. 사용자가 Work Trace에서 검증자 task를 멈추지 않았다. 서브에이전트에서는 `subagents.ts:976-984`가 실패를
     적은 뒤 `controller.signal.aborted`를 다시 읽는다. `runAttempt`는 controller를 밖에 주지 않으므로 같은 뜻의
     신호를 찾는다. 예: `register`가 받는 `handle`(`taskId`, `id`)로 그 task나 attempt의 상태를 Work Trace에서 읽어
     사용자가 멈춘 것(`cancelled`)인지 본다. 찾을 수 없으면 STOP하고 보고한다.
- `retriedAfter`는 `../loop/store.ts`에서, `providerRetryDelay`는 `../workflow/provider-retry.ts`에서 import한다
  (orchestrator.ts가 같은 것을 import한다).

**Verify**: `vp run memory-agent#typecheck` → exit 0 (아직 아무도 안 쓰면 lint가 unused로 막을 수 있다. 그러면
Step 2와 한 commit으로 묶는다).

### Step 2: `runVerifier`와 `resolveConflict`가 도우미를 쓴다

`runVerifier`:

0. 입력에 `goalInstanceId`를 더하고 `verify`·`verifyGoal`·`verifyOutcome`이 넘긴다(셋 다 입력에 이미 있다).
1. `id`, `runId`, `recorder`, `tools`, `runAttempt` 호출을 try 하나(`(continuesCut) => …`) 안으로 옮긴다. try마다
   새 `crypto.uuidV7()`, 새 `runId = \`${input.runPrefix}:${id}\``, 새 agent `\`${input.agent}-${id}\``, 새
   `verdictRecorder`. (같은 run id로 두 번 돌면 Work Trace가 두 번째 invocation을 거절한다: 507행 주석 "Each
   verification is its own run".)
2. `runAttempt`의 두 번째 인자에 `continuesCut`를, 세 번째 인자 `register`에 `(handle) => Ref.set(ranId,
   Option.some(handle.chatRunId))`를 넘긴다(카드 작업 에이전트 446-452행처럼).
3. `before = trackedStateAt(project.root)`는 **첫 try 앞에서 한 번**, `after`는 **마지막 try 뒤에 한 번** 읽는다.
   끊긴 try가 고친 파일도 `ChangedWork`로 잡히게 하려는 것이다. `cardSetting`, `planOrigin`도 try 밖에서 한 번.
4. try는 `{ ended: { outcome, verdict }, runId, recorded: Option.isSome(verdict) }`를 돌려준다
   (`verdict = yield* recorder.verdict`, `runId = yield* Ref.get(ranId)`).
5. 도우미가 돌려준 마지막 `ended`로 지금과 같은 판정을 만든다(`ChangedWork` → 기록된 판정 → `NoVerdict`/`NotFinished`).

`resolveConflict`:

1. `id`와 `runAttempt` 호출을 try 안으로. try마다 새 `id`(새 run id `…merge:${id}`, 새 agent `goal-merge-${id}`).
2. `continuesCut`과 run id를 잡는 `register`를 넘긴다.
3. `recorded`는 언제나 `false`. 마지막 `ended`(outcome)를 `endedAs(outcome)`로 바꾼다. `goesOn`의 Goal 확인은
   `input.goalInstanceId`로 한다.

주석: `runVerifier`와 `resolveConflict`의 doc 주석에 한 줄 — 바깥 원인으로 끊긴 try는 진행이 있는 동안 기다렸다
다시 돌고, 호출자는 마지막 try의 결과만 본다.

**Verify**:

- `vp run memory-agent#typecheck`, `vp run agent#typecheck` → 둘 다 exit 0
- `vp lint` → exit 0
- `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts tests/kanban-skills.test.ts tests/kanban-tools.test.ts tests/goal/card-verifier-conversation.test.ts tests/goal/card-evidence-tools.test.ts` → 모두 통과

**Commit**: `feat(kanban): 바깥 원인으로 끊긴 검증자와 충돌 해결자를 진행이 있는 동안 다시 돌린다`

### Step 3: 테스트를 더한다

새 파일 `packages/memory-agent/tests/agents/verifier-cut-retry.test.ts`. `card-cut-retry.test.ts`를 본뜬다
(`testAgent({ testProvider: { responder } })`, `freshProject("full")`, `selectTestModel()`, `current(CardVerifier)`,
`current(GoalConflictResolver)`).

**responder**: try마다 새 agent라 새 thread다. 그러므로 요청 순서는 thread가 아니라 **대본 key**마다 센다
(`MutableHashMap<key, number>`). 고르는 것은 `includes`이므로 key가 서로의 부분 문자열이 되지 않게 짓는다
(예: `v-outage-pass`, `v-all-down`, `v-progress`, `v-login`, `v-recorded`, `v-goal-moved`, `r-outage-answer`,
`r-all-down`). 대본의 마지막 turn은 넘친 요청에 되풀이되므로(card-cut-retry.test.ts:52) 판정 도구 호출 뒤에는
반드시 `answered`를 둔다. `verdictCall = { toolCalls: [{ id: "call-verdict", name: "record_card_verdict",
arguments: '{"passed":true,"evidence":["checked"]}' }] }`.

**run 찾기**: `chat_runs.run_id`는 uuid라 `kanban:`로 찾을 수 없다. `subagent-cut-retry.test.ts:66-76`의
`attemptsOf`를 본떠 `agent_run_attempts a JOIN work_tasks t ON t.id = a.task_id LEFT JOIN chat_runs r ON r.run_id =
a.chat_run_id`에서 `t.parent_run_id LIKE 'kanban:goal-1:<cardId>:verify:%'`(해결자는
`'kanban:goal-1:goal:merge:%'`)로 고르고 `a.created_at` 순으로 `r.continues_cut`, `r.saved_steps`를 읽는다.
정확한 run id 모양은 `kanban/board-run.ts`의 `boardRunId`로 확인한다.

**시간**: 대기가 있는 테스트는 `it.effect(name, () => …, 20_000)`처럼 세 번째 인자로 숫자 timeout을 준다
(subagent-cut-retry.test.ts:135).

**Goal 준비**: `goesOn`의 Goal 확인이 통과하려면 테스트 세션의 `workflows.goalInstanceId(sessionId)`가 넘기는
`goalInstanceId`와 같아야 한다. `freshProject`가 Goal을 만들지 않으면 세션에 Goal을 세우는 기존 도우미
(`src/testing/kanban.ts`의 `executingPlan` 등)를 쓰고, 넘기는 값과 위 LIKE 패턴의 `goal-1`을 그 id로 바꾼다.
1·3·7번이 다시 돌지 않으면 이 준비가 빠진 것이다.

검증자(`CardVerifier.verify`, `report: "done"`)로:

1. `[outage, verdictCall, answered]` → `Passed`. run 둘, 첫째 `continues_cut = 0`, 둘째 `continues_cut = 1`.
2. 모든 요청 503(`[outage]`) → `Failed { NotFinished }`. run 정확히 둘, 둘째 `continues_cut = 1`, `saved_steps = 0`.
3. `[outage, listed, outage, verdictCall, answered]` → `Passed`. run 셋, 둘째는 `saved_steps = 1`로 끊긴다.
4. `[loginLost, answered]` → `Failed { NotFinished }`, run 하나(로그인 실패는 바깥 원인이 아니다). **고치기 전에도
   통과**하는 회귀 방지 테스트다.
5. `[verdictCall, outage]`(판정을 기록한 뒤 다음 요청이 503) → `Passed`, run 하나. **고치기 전에도 통과**한다.
6. 대기 중 Goal이 바뀜: `[outage, verdictCall, answered]`인데 첫 run이 끊긴 뒤 대기 동안 세션의 Goal instance가
   바뀐다(기존 테스트에서 Goal을 바꾸는 도우미를 찾아 쓴다) → `Failed { NotFinished }`, run 하나. 대기 중에
   바꾸기가 마땅치 않으면 `goalInstanceId`를 세션의 실제 Goal과 다른 값으로 넘겨도 같은 길을 지난다(그렇게
   했으면 보고한다).

충돌 해결자(`GoalConflictResolver.resolve`)로. 입력은 `card-agent.ts:105-118`의 `GoalConflictResolution` 전부:
`sessionId`, `projectId`, `goalInstanceId`, `goal`, `targetBranch: "main"`, `files: ["a.txt"]`,
`checkout: { toolRoot: project.root, deniedRoots: [] }`, `notes: []`. 해결자 메시지에는 `Do <id>`가 없으므로
(subagent-card-agent.ts:686-691) 대본 key를 `goal.statement`에 넣는다: `{ ...goalInput, statement: "Do
r-outage-answer" }`(`src/testing/kanban.ts:364`의 `goalInput`. `GoalArtifact` 타입과 맞지 않으면 필요한 필드를
더한다). 7. `[outage, answered]` → `Finished`. 8. 모든 요청 503 → `Failed { Agent { failed } }`, run 둘.

`OutcomeVerifier`와 `GoalVerifier`는 같은 `runVerifier`를 지나므로 따로 쓰지 않아도 된다.

**Verify**: `cd packages/memory-agent && vp test run --maxWorkers=4 tests/agents/verifier-cut-retry.test.ts` → 8개
통과. Step 2의 Verify도 다시 통과.

**Commit**: `test(kanban): 끊긴 검증자와 충돌 해결자의 다시 돌리기를 확인한다`

### Step 4: 문서

1. `docs/decisions.md` "## 끊긴 실행은 사람에게 묻지 않고 이어 간다" 절의 마지막 항목(계획 059 항목, "## 판단
   대기 함이 승인을 기다리는 Plan을 보인다" 바로 위) 뒤에 한 항목:
   `- (2026-12-05, 계획 063) 카드 검증자, Goal 검증자, 결과 검증자, Goal 충돌 해결자도 같은 규칙이다. 이들의 run이
   바깥 원인으로 끊기고 진행했으면 같은 대기(2초 ±20%) 뒤 새 run으로 다시 돌린다. 끊긴 try를 이어 가던 run이
   단계 없이 또 끊기면 지금의 결과(검증자는 NotFinished, 해결자는 실패)를 낸다. 판정을 기록한 뒤 끊긴 검증자는
   다시 돌리지 않는다. 다시 돌리는 동안에는 카드 사다리, Goal의 VerifyFailed, outcome의 판정 없음, 충돌 해결
   횟수에 세지 않는다. 재시작으로 끊긴 것은 호출자가 이미 처음부터 다시 돌린다.`
2. `packages/memory-agent/src/kanban/README.md`의 `CardFailure.CutOff` 항목("작업 에이전트가 바깥 원인
   (`cutFromOutside`)으로 끊기고…", 70행 근처) 바로 뒤에 한 항목: 검증기와
   충돌 해결 에이전트의 run이 바깥 원인으로 끊기고 진행했으면 `providerRetryDelay` 뒤 새 run으로 다시 돌고,
   호출자는 마지막 run의 결과만 받는다.

**Verify**: `vp lint` → exit 0.

**Commit**: `docs(kanban): 끊긴 검증자와 충돌 해결자의 다시 돌리기를 적는다`

## Test plan

- 새 테스트 8개(Step 3). 4·5번은 고치기 전에도 통과하는 회귀 방지다. 본보기 `tests/agents/card-cut-retry.test.ts`.
- 회귀: `src/kanban`(orchestrator·merge-queue의 가짜 검증자 테스트는 계약이 같으므로 그대로 통과해야 한다),
  `tests/agents/card-cut-retry.test.ts`, `tests/agents/card-cut-calls.test.ts`, `tests/kanban-skills.test.ts`,
  `tests/kanban-tools.test.ts`, `tests/goal/card-verifier-conversation.test.ts`, `tests/goal/card-evidence-tools.test.ts`.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck` exit 0
- [ ] `vp lint` exit 0
- [ ] `cd packages/memory-agent && vp test run --maxWorkers=4 src/kanban tests/agents/verifier-cut-retry.test.ts tests/agents/card-cut-retry.test.ts tests/agents/card-cut-calls.test.ts tests/kanban-skills.test.ts tests/kanban-tools.test.ts tests/goal/card-verifier-conversation.test.ts tests/goal/card-evidence-tools.test.ts` 모두 통과
- [ ] `git diff --name-only $BASE..HEAD`가 In scope 파일만 낸다
- [ ] `rg -nF "() => Effect.void" packages/memory-agent/src/kanban/subagent-card-agent.ts` 가 아무것도 내지 않는다(검증자·해결자가 run id를 잡는다)
- [ ] `ratchet check --base $BASE --head HEAD --color never; echo $?` → `0` (ratchet이 없으면 보고만)
- [ ] commit 셋(Step 1+2, 3, 4). Step 1을 따로 commit했으면 넷

## STOP conditions

- `runVerifier`나 `resolveConflict`가 위 발췌와 다르다(계획 061·065 말고 다른 변경으로).
- 사용자가 Work Trace에서 검증자 task를 멈춘 것을 알 신호(Step 1 `goesOn`의 2)를 찾을 수 없다.
- `subagents.runAttempt`의 `register`에서 run id(`handle.chatRunId`)를 얻을 수 없거나, 그 run이 `chat_runs`에
  없다(`runStore.run`이 `None`).
- 검증자 run이 provider 장애로 끝났는데 `chat_runs.status`가 `failed`가 아니거나 `error_code`가 바깥 원인 code가
  아니다(예: 보드 run 자식이 다른 길로 끝난다). 이 경우 고치지 말고 실제 값을 보고한다.
- 다시 돌리려면 `orchestrator.ts`나 `merge-queue.ts`를 고쳐야 한다.
- 한 Verify가 그럴듯한 수정 두 번 뒤에도 실패한다.

## Maintenance notes

- 끊긴 try가 파일을 고쳤으면 마지막 결과는 어차피 `ChangedWork`인데도 진행이 있는 동안 다시 돈다. 받아들인
  것이고 이 계획 밖이다.
- 카드 검증 중에 카드가 고쳐지거나 보류되면(`orchestrator.ts:655-656`, 판정 뒤 `verifying`이 `undefined`) 판정은
  버려지지만 대기와 다시 돌기는 그 전에 일어난다. `goesOn`의 Goal 확인은 같은 Goal 안의 카드 변경을 잡지
  못한다. 한 번 더 도는 낭비로 받아들인다.
- 검증·해결 중의 대기는 프로세스 안의 `Effect.sleep`이다. 카드 integration fiber와 Goal merge 직렬 키를 그동안
  잡고 있다(약 2초씩). 장애가 길면 진행이 있는 동안 계속 돈다. 멈추는 것은 진행 없는 끊김뿐이다(058의 결정).
- 마지막 결과가 `NotFinished`인 이유가 "바깥 원인으로 진행 없이 끊김"인지는 지금 태그로 구분되지 않는다. 화면에
  따로 보여야 하면 `VerdictFailure`에 태그를 더하는 별도 계획이 필요하다(옛 저장값 디코드 확인 포함).
- 검토할 때: try마다 run id와 agent 이름이 새로 만들어지는지, `ChangedWork` 비교가 첫 try 앞과 마지막 try 뒤인지,
  기록된 판정이 있으면 다시 돌지 않는지.

## Report back

commit hash, Verify 결과, 테스트에서 run 행을 찾은 방법, 계획과 달리 한 것, 확인하지 못한 것(예: 실제 Goal merge
흐름에서의 대기).
