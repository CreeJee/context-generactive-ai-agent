# Plan 058: 바깥 원인으로 끊긴 대화 run을 다시 돌리고, 진행이 없으면 멈춘다 (메인 대화와 Goal)

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> 라우트 핸들러는 점 폴더 `apps/agent/app/.server`에 있다. **`git stash`를 쓰지 않는다**(worktree 사이에
> 공유된다). 옛 코드는 `git show <rev>:<path>`로 읽는다.
>
> **Drift check (먼저 실행)**: 계획 053과 054가 merge된 뒤에 시작한다.
> `rg --hidden -g '!.git' -g '!node_modules' -n "InternalFollowup" packages/memory-agent/src/agent/chat.ts`
> 에 053의 `restarted` 갈래가 없으면 STOP이다.

## Status

- **Priority**: P1
- **Effort**: L
- **Risk**: MED–HIGH (서버가 사용자 없이 run을 다시 시작한다. 멈추는 규칙이 틀리면 끝없이 돈다)
- **Depends on**: 053, 054
- **Category**: feature (결정 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 ⑥ 앞부분)
- **Planned at**: commit `1d1f77d0`, 2026-12-04

## Why this matters

`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다"에서 사용자가 정한 것:

- 바깥 원인으로 끊긴 작업(연결 끊김, 서버 종료)은 자동으로 이어 간다.
- 재시도를 횟수로 끊지 않는다. 원인(바깥 원인만 자동)과 진행(지난번보다 나아가지 못하고 같은 자리에서 다시
  끊기면 멈추고 실패로 알림)으로 가른다. provider 연결 끊김의 자동 재시도는 멈추는 규칙과 함께 한다.
- 2026-12-04: 진행은 대화에 저장된 단계 수로 잰다. 다시 돌린 시도가 단계를 하나도 더 저장하지 못하고 끊기면
  멈추고 실패로 알린다. provider에 요청을 보내지 못한 실패도 예외가 아니다(잠깐 기다렸다 한 번 더 보내고, 또
  끊기면 멈춘다). 횟수나 시간 한도를 두지 않는다. Goal의 보내지 못한 요청 재시도에 있던 24시간 한도도 이
  규칙으로 바꾼다. 사용자: "저장된 단계 수, 예외 없음".

지금은 이렇다.

- 메인 대화 run이 provider 실패로 끝나면 화면에 실패가 보이고 멈춘다. 다시 돌리지 않는다.
- Goal run만 "보내지 못한 요청"(`RequestNotSent`)을 다시 보낸다(`model/unsent-retry.ts`의 `unsentRetried`, durable
  대기 `workflow/provider-retry.ts`, 2초부터 두 배씩 최대 30분, 24시간 한도).
- 재시작에 끊긴 run을 이어 가는 길(계획 053의 일반 대화, 054의 Goal `retrying`)에는 멈추는 규칙이 없다.

## 정한 것 (바꾸지 않는다)

- **바깥 원인**: provider에 닿지 못함(`provider_unreachable`, `RequestNotSent`), 응답 중 끊김
  (`ResponseInterrupted`, `RequestOutcomeUnknown`), provider의 5xx(`provider_failed`), 요청 한도
  (`provider_rate_limited`), 서버 재시작(`server_restarted`). 인증 실패, 할당량 소진, 모델의 답을 읽지 못함,
  반복 호출, 컨텍스트 초과, 사용자의 취소는 바깥 원인이 아니다. 지금처럼 멈춘다.
- **진행**: run 하나가 대화에 저장한 단계 수(`saveStep` 횟수. 끊길 때 부분 답을 저장하는 것은 세지 않는다).
- **규칙**: 바깥 원인으로 끊긴 run이 자동 재시도 run이 아니거나, 자동 재시도 run이지만 단계를 하나 이상 저장했으면
  서버가 잠깐 기다린 뒤 같은 대화에 자동 재시도 run을 시작한다. 자동 재시도 run이 단계를 하나도 저장하지 못하고
  바깥 원인으로 끊기면 멈추고 지금처럼 실패를 보인다. 재시작에 끊겨 053/054로 이어 가는 run도 같은 규칙이다:
  이어 가던 run이 단계를 하나도 저장하지 못하고 또 재시작에 끊기면 다음 시작에서는 이어 가지 않는다.
- **기다림**: provider가 다시 시도할 시각을 주면(예: rate limit의 retry-after) 그 시각까지, 아니면 짧게(지금
  `providerRetryLimits.initialDelayMs`). 기다림은 재시작을 넘어 남는다(지금의 durable 대기를 쓴다). 기다림의 길이는
  멈추는 규칙이 아니다.
- 자동 재시도 run은 사용자 글을 새로 넣지 않는다. 049의 끊긴 호출 알림과 053의 "이어 가라" 메시지(이름은 재시도에
  맞게)로 이어 간다. 서버는 어떤 도구 호출도 다시 실행하지 않는다.
- 사용자가 그사이 새 글을 보내거나 취소하면 자동 재시도는 하지 않는다(대기를 취소한다. 지금의
  `cancelProviderRetries` 길).
- 서브에이전트와 카드는 계획 059다.

## Current state

- 실패의 모양: `src/loop/run.ts:68-74`(`RunFailed {message, code?}`), `modelFailureOf`(약 555-560),
  `src/model/shown-failure.ts:11-56`(AiError → code), `src/oauth/protocol.ts:39-62`(`ProviderStreamFailed`의
  `RequestNotSent`, `ProviderStatusRejected`, `ResponseInterrupted`, `RequestOutcomeUnknown`),
  `src/model/subscription.ts:66-120, 305-334, 1230-1244`(subscription 실패와 code), `src/runtime/shown-failure.ts:76-97`
  (`RunFailureCode` 목록. `server_restarted`는 `agent/run-state.ts:30-32`에 있고 목록에 없다).
- run의 끝: `run.ts`의 `stopped`(약 1188-1201), `failedWith`(약 1168-1178) → `stoppedAt`(부분 답을 `stopReason:"error"`로
  `saveStep`, 약 1163) → `endRun(Failed{message, code})` → `RUN_ERROR`. `saveStep`은 약 797, 929(단계 끝)와 1163(멈춤).
- `chat_runs`(migrations.ts 약 1264-1277): status, error, `error_code`, usage. 단계 수는 없다.
- Goal 재시도: `src/model/unsent-retry.ts`(`unsentStage` 21-31, `unsentRetried`), `chat.ts` 약 2345-2356
  (`goalRun ? unsentRetried(runModel.model, sentAgain) : runModel.model`, `goalRun`은 약 2224), durable 대기
  `src/workflow/provider-retry.ts`(`providerRetryLimits` 31-40, 대기 payload 46-58, `Exhausted` 결과), 시작할 때
  `chat.ts` 약 3406-3421(`retryingSessions` → `providerRetries.awaitRun` → `wakeNotifications`).
- 후속 run: `chat.ts`의 `InternalFollowup`(약 401-408, 053 뒤에는 `restarted`도), `automatic`/`nextAutomatic`(약
  3199-3270).
- 화면: `apps/agent/app/entry/chat/run-failure.tsx:13-29`, `session/run-notice.ts`(`resuming`, `restarted`),
  `session/run-state.tsx:54-90`, `chat/workflow-panel.tsx:375`.
- 테스트: `tests/model/unsent-retry.test.ts:84, 100, 120`, `tests/workflow/provider-retry.test.ts:186, 231`,
  `tests/loop/run.test.ts:548, 588`, `tests/model/subscription.test.ts`, `tests/model/compatible.test.ts`,
  `apps/agent/app/entry/session/run-notice.test.ts`.

## 이 저장소의 규칙 (지킨다)

- `AGENTS.md`의 `## 코드 규칙 (ratchet)`(계획 052)을 지킨다. 커밋 hook이 `ratchet check --staged`로 막는다.
- Effect v4 방식, 태그 있는 오류와 태그 유니온, `Match.exhaustive`. 줄바꿈만 바꾸는 편집 금지. 주석은 영어로.
- 재시도 횟수나 시간 한도를 새로 두지 않는다. 숫자 상수를 새로 만들지 않는다(기다림은 기존 값을 쓴다).
- 새 migration은 배열 끝에. 화면 글은 Lingui 합니다체, `vp run agent#i18n:check`.
- 테스트를 지우거나 고칠 때는 만든 commit의 뜻을 먼저 읽고 commit 메시지에 적는다.
- commit 메시지는 한국어 conventional commit, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  push, merge 하지 않는다.

## Steps

### Step 1: 바깥 원인과 진행을 기록한다

1. 실패 code가 바깥 원인인지 가르는 함수 하나를 둔다(위 "정한 것"의 목록. code 리터럴을 `Schema.Literal`로 두고
   표는 `satisfies Record<…, boolean>` 객체 리터럴로). `RunFailed`에 code가 없는 바깥 원인(예: subscription의
   `ResponseInterrupted`가 code 없이 오는 경우)이 있으면 code를 주게 고친다.
2. `chat_runs`에 run이 저장한 단계 수와 그 run이 자동 재시도(또는 재시작 뒤 이어 가기) run인지를 남긴다(열 둘,
   migration 하나). 단계 수는 단계 끝의 `saveStep`에서만 올린다(멈출 때의 부분 저장은 세지 않는다). 053의
   `restarted` 후속 run도 "자동" run으로 표시한다.
3. 테스트: 단계 끝마다 수가 오르고 멈출 때의 저장은 세지 않는 것, 분류 표의 경우.

**Verify**: `vp run memory-agent#typecheck`, 루트 `vp lint`,
`cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop tests/model tests/*migration*.test.ts`

**Commit**: `feat(agent): run이 저장한 단계 수와 자동 run인지를 남긴다`

### Step 2: 메인 대화와 Goal의 바깥 원인 끊김을 다시 돌린다

1. run이 바깥 원인으로 끝나면(`settle`이나 run 끝의 hook에서) 위 규칙으로 다시 돌릴지 정한다. 다시 돌리면 durable
   대기를 만들고, 대기가 끝나면 그 대화를 깨워 `InternalFollowup`의 재시도 갈래(053의 `restarted`를 넓히거나 새
   갈래)로 run을 시작한다. 깨울 때 대화의 마지막 run이 아직 그 run인지 다시 본다(사용자가 그사이 보냈으면 하지
   않는다).
2. Goal: `unsentRetried`를 없애고 Goal run도 1의 길을 쓴다. `providerRetryLimits.maxElapsedMs`와 `Exhausted`를
   없앤다. 대기 workflow의 다른 부분(대기 시각을 저장하고 재시작 뒤 이어 기다리기)은 1이 쓴다. Goal의 `retrying`
   상태가 이 대기를 가리키면 그대로 쓴다.
3. 재시작 길: 053의 "이번 시작에서 끊긴 run을 이어 간다"와 054의 Goal `retrying`이, 끊긴 run이 자동 run이고 단계를
   하나도 저장하지 못했으면 이어 가지 않게 한다. 이때 화면은 지금의 "재시작됨"(다시 보내기)을 보인다.
4. 화면: 자동 재시도를 기다리는 동안은 기다린다는 알림(기존 `resuming` 글과 시각)을 보이고, 멈췄으면 지금의 실패
   글을 보인다. 필요한 run state 값은 가장 작게 더한다.
5. 테스트: (a) provider 5xx로 끊긴 run 뒤에 자동 재시도 run이 시작된다. (b) 자동 재시도 run이 단계를 하나 저장한
   뒤 또 끊기면 또 다시 돌린다. (c) 단계를 저장하지 못하고 또 끊기면 멈추고 실패가 보인다. (d) 인증 실패는 다시
   돌리지 않는다. (e) 사용자가 대기 중에 글을 보내면 재시도하지 않는다. (f) 재시작 길의 같은 규칙. (g) 대기가
   재시작을 넘어 남는다. 지금의 `unsent-retry.test.ts`와 `provider-retry.test.ts`는 뜻에 맞게 고치거나 지운다.
6. 문서: `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다" 끝에 한 항목: 메인 대화와 Goal run의 바깥
   원인 끊김을 다시 돌리고, 저장된 단계 수로 진행을 잰다. Goal의 보내지 못한 요청 재시도와 24시간 한도를 이
   규칙으로 바꿨다(2026-12-04, 계획 058). 2026-10-13 "승인된 Plan의 서버 자동 진행"의 provider 재시도 한도
   항목 끝에 바뀌었다는 한 줄. README를 맞춘다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint          # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop tests/model tests/workflow tests/goal tests/agents tests/golden tests/upgrade-0.0.17.test.ts
cd ../../apps/agent && vp test run --maxWorkers=4 app/entry/session app/entry/chat
```

**Commit**: `feat(agent): 바깥 원인으로 끊긴 대화 run을 진행이 있는 동안 다시 돌린다`

## Scope

- **In**: `src/loop/**`, `src/agent/chat.ts`, `src/agent/run-state.ts`, `src/agent/orchestrator-message.ts`,
  `src/chat-state/**`, `src/model/unsent-retry.ts`(지우기), `src/workflow/provider-retry.ts`, `src/workflow/execution.ts`
  (`retrying`이 쓰면), `src/runtime/shown-failure.ts`, `src/db/migrations.ts`(끝에 하나), 그 테스트, 화면의
  `apps/agent/app/entry/session/**`, `chat/run-failure.tsx`, `chat/workflow-panel.tsx`, locales, `docs/decisions.md`, README.
- **Out**: 서브에이전트와 카드(계획 059), 원장, `plans/**`.

## Done criteria

- 두 Verify가 통과한다.
- `rg --hidden -g '!.git' -g '!node_modules' -n "unsentRetried|maxElapsedMs|Exhausted" packages/memory-agent/src` 가
  `src/db/migrations.ts` 말고는 아무것도 내지 않는다(남기면 이유를 보고).
- `ratchet check --base <이 계획을 시작한 HEAD> --head HEAD --color never; echo $?`가 `0`을 낸다.
- commit은 둘이다.

## STOP conditions

- 바깥 원인인 실패가 code 없이 끝나고, code를 주려면 provider 어댑터를 크게 고쳐야 한다.
- 자동 재시도 run과 사용자의 새 글이 동시에 시작될 수 있는 틈이 있고, 막는 방법이 지금의 직렬화(`serializeNotification`)로
  안 된다.
- Goal의 durable 대기를 메인 대화에도 쓰려면 workflow 실행 모델을 크게 바꿔야 한다. 이 경우 Goal만 먼저 하고 보고한다.

## Report back

commit hash, Verify 결과, 바깥 원인 표, 더한 열과 run state 값, Goal 재시도에서 지운 것, 계획과 달리 한 것, 고치거나
지운 테스트마다 만든 commit과 원래 뜻, 확인하지 못한 것(실제 provider 장애).
