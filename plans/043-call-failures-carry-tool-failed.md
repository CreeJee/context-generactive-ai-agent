# Plan 043: 도구 호출의 실패와 거절이 `ToolFailed` 하나를 싣는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat bc8c5198..HEAD -- packages/memory-agent/src/loop packages/memory-agent/src/permissions/gate.ts packages/memory-agent/src/subagents/subagents.ts packages/memory-agent/src/tools/repeat-guard.ts packages/memory-agent/src/tools/failure.ts packages/memory-agent/src/memory/record.ts`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MEDIUM (모델이 읽는 거절의 모양이 바뀐다. 저장 형식과 화면은 그대로다)
- **Depends on**: 없음
- **Category**: tech-debt (같은 뜻을 여러 모양으로 적는다)
- **Planned at**: commit `bc8c5198`, 2026-11-28

## Why this matters

도구 호출의 답은 `CallResult`(`packages/memory-agent/src/loop/scheduler.ts`)다. 도구가 돌다 실패하면
`Failed`, 돌기 전에 거절되면 `Refused`다. 그런데 두 경우의 내용이 `JsonValue`와 문자열 셋으로 흩어져 있고,
만드는 곳마다 모양이 다르다.

| 만드는 곳                                      | 답의 tag   | 모델이 읽는 `result`                                          | `ToolMessage.error` |
| ---------------------------------------------- | ---------- | ------------------------------------------------------------- | ------------------- |
| 도구가 돌다 실패 (`scheduler.ts` `failedWith`) | `Failed`   | `{ error: code, cause: tag, detail }`                         | code                |
| 응답이 끝까지 오지 않음 (`notStarted`)         | `Refused`  | `{ error: code, cause: tag, detail }`                         | code                |
| loop의 거절 (`run.ts` `refused`, 8가지)        | `Refused`  | `{ error: 문장 }`                                             | 문장 전체           |
| 권한 리뷰가 막음·거부·없음 (`gate.ts`)         | `Returned` | `{ error: "blocked…: 이유" }`, `{ approved: false, message }` | 없음(성공으로 적힘) |
| 하위 작업의 승인 relay (`subagents.ts`)        | `Returned` | 위와 같은 두 모양                                             | 없음                |
| 되풀이 막기 (`repeat-guard.ts`)                | `Returned` | `{ error: code, cause: tag, detail }`                         | 없음                |

그래서 받는 쪽이 `JsonValue`의 모양을 다시 짐작한다. `memory/record.ts`는 `isErrorResult`로
`{ error }`·`{ approved: false }`를 찾아 실패를 가리고, `repeat-guard.ts`는 `decodeErrorResult`로 다시
읽는다. `{ error: 문장 }` 모양은 TanStack AI가 쓰던 것이다. TanStack은 이미 걷어냈다(`@tanstack/ai`는
의존성에 없다). 사용자가 2026-11-28에 정했다: **TanStack의 모양을 지킬 필요가 없다. Effect의 `ToolFailed`
하나로 맞춘다.**

이 계획이 끝나면:

- `Failed`와 `Refused`는 `failure: ToolFailed` 하나를 싣는다. 모델이 읽는 결과, 저장되는 `error`, 사람이 읽는
  글은 모두 그 하나에서 나온다(`failureResult`, `code`, `message`).
- 돌기 전의 모든 거절은 `Refused`이고 `failure.refused`가 `true`다. hook 셋도 거절을 `Returned`로 감추지
  않는다.
- 모델은 모든 실패와 거절을 `{ "error": code, "cause": tag, "detail": 글 }`로 읽는다.
- `ToolMessage.error`는 언제나 code다.

## Current state

경로는 저장소 루트 기준이고 줄 번호는 `bc8c5198`의 것이다.

### 답의 타입 (`packages/memory-agent/src/loop/scheduler.ts:22-72`)

```ts
export type CallResult<Request> = Data.TaggedEnum<{
  Returned: { readonly result: JsonValue };
  Failed: { readonly result: JsonValue; readonly error: string; readonly message: string };
  Refused: { readonly result: JsonValue; readonly error: string };
  Waiting: { readonly request: Request };
}>;
...
const failedWith = (failure: ToolFailed): CallAnswer =>
  CallResult.Failed({ result: failureResult(failure), error: failure.code, message: failure.message });

const notStarted = CallResult.Refused({
  result: failureResult(responseIncomplete),
  error: responseIncomplete.code,
});
```

`responseIncomplete`(`56-60`)는 `ToolFailed`이고 `refused`가 없다.

### loop의 거절 (`packages/memory-agent/src/loop/run.ts`)

- `262-263` `changedSinceAsked`: 글.
- `287-289`:
  ```ts
  /** A call that never reaches its tool, as TanStack answered it: the failure text as its result. */
  const refused = (message: string) =>
    decided(CallResult.Refused({ result: { error: message }, error: message }));
  ```
- `320-330` `invalidInput`: "Input validation failed for tool …" 글을 만든다.
- `642-705` `admission`이 `refused`를 여덟 번 부른다: `Undiscovered`(`ToolLookup`의 글), `Unknown`
  (`Unknown tool: ${name}`), 취소(`Tool execution cancelled`), JSON이 아님(`Failed to parse tool arguments as
  JSON: …`), 사용자 거절(`User declined tool execution`), schema 불일치 두 곳(`invalidInput`), 리뷰 거부 또는
  질문 뒤 바뀜(`User denied this action` / `changedSinceAsked`).
- `361-381` `toolMessage`: `Failed`·`Refused`의 `{ result, error }`로 `content`와 `error`를 만든다.

### hook의 거절

- `packages/memory-agent/src/permissions/gate.ts:40-53` `refusal(review): JsonValue`가 세 모양을 만들고,
  `230`에서 `CallResult.Returned({ result: refusal(decision) })`로 답한다.
- `packages/memory-agent/src/subagents/subagents.ts:558-560`(거부 `{ approved: false, message: "User denied
  this action" }`), `574-578`(막음 `{ error: "blocked_by_permission_review: …" }`)의 `Option<JsonValue>`를
  `705`에서 `CallResult.Returned`로 싼다. `722-728`의 `callSettled`는 `answer.result`를 읽는다(셋 모두에
  `result`가 있어서 된다).
- `packages/memory-agent/src/tools/repeat-guard.ts:70-71` `refusal(detail): ToolFailureResult`,
  `251`에서 `CallResult.Returned({ result })`로 답한다. `207-236`의 `outcomeOf`·`failureOf`가
  `Failed.message`·`Refused.error`를 읽는다.

### 받는 쪽

- `packages/memory-agent/src/memory/record.ts:64-118`: `isErrorResult`(`{ error }`, `{ approved: false }`,
  …)로 `Returned`·`Refused`의 성공을 가리고, `Failed`는 `message`를, `Refused`는 `result`의 JSON 글을 적는다.
- `packages/memory-agent/src/chat-state/snapshot.ts:68`: 저장된 tool 메시지의 `error`가 **있는지만** 본다.
  값은 읽지 않는다. 그래서 `error`의 값이 글에서 code로 바뀌어도 화면은 그대로다.
- `packages/memory-agent/src/code/worker.ts:219`의 `Failed`는 `CallReply`(다른 타입)다. 범위 밖이다.

### 테스트가 기대는 것

- `tests/loop/scheduler.test.ts:93-96`: `{ _tag: "Refused", result: { error: "response_incomplete" } }`.
- `tests/permission/auto-review.test.ts:105`: 답에 `'"approved":false'`가 든다. 거부를 모델이 읽는지 보는
  테스트다. 새 모양에서는 `"user_denied"`가 든다.
- `toContain`으로 글을 보는 테스트(`approval.test.ts:79`, `acp-bridge.test.ts:139`,
  `subagents.test.ts:266`, `auto-review.test.ts:71`, `repeat-guard.test.ts:32`, `run.test.ts:242`)는 글이
  `detail`이나 `code`에 그대로 남아서 통과해야 한다.
- golden: `tests/golden/__golden__/approval-declined.json`, `unknown-tool.json`,
  `tests/model/__golden__/requests/approval-declined-thread-session.json`,
  `unknown-tool-thread-session.json`.

### 지킬 규칙 (`AGENTS.md`, 사용자 메모)

- 고정된 찾기 표는 object literal로 둔다(Map이 아니다).
- `let`/`while`을 쓰지 않는다. lint 끄기 주석을 쓰지 않는다. `unknown` 대신 `JsonValue`를 쓴다.
- 코드 주석은 영어, 문서는 한국어다.

## Commands you will need

| 목적             | 명령                                                                                  | 기대        |
| ---------------- | ------------------------------------------------------------------------------------- | ----------- |
| 새 worktree 준비 | 루트에서 `vp install`, 이어서 `vp run turbovec#build`                                 | exit 0      |
| typecheck        | `vp run memory-agent#typecheck`, `vp run agent#typecheck`                             | exit 0      |
| lint             | 루트에서 `vp lint` (`agent#typecheck` 뒤에)                                           | exit 0      |
| 서버 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 <파일들>`                     | 모두 통과   |
| golden 고치기    | 같은 곳에서 `vp test run --maxWorkers=4 tests/golden tests/model/requests.test.ts -u` | Step 3 참고 |

전체 suite는 돌리지 않는다. 이 계획의 **고른 서버 테스트**는 아래다.

```
tests/loop tests/permission tests/agents tests/golden tests/model/requests.test.ts
tests/repeat-guard.test.ts tests/memory src/subagents tests/tools
```

`Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시 돌린다.

## Scope

**In scope**

- `packages/memory-agent/src/loop/scheduler.ts`, `run.ts`, `README.md`
- `packages/memory-agent/src/permissions/gate.ts`, `README.md`, 새 파일 `refusals.ts`
- `packages/memory-agent/src/subagents/subagents.ts`
- `packages/memory-agent/src/tools/repeat-guard.ts`
- `packages/memory-agent/src/memory/record.ts`
- 위에 적은 테스트와 golden 넷
- `docs/decisions.md` (끝에 항목 하나)

**Out of scope (건드리지 않는다)**

- `ToolFailed`, `failureResult`의 모양(`tools/failure.ts`). 쓰기만 한다.
- `code/`의 `CallReply`: 프로그램 안의 호출은 이 답을 거치지 않는다.
- `loop/resume.ts`의 거절(TanStack과 같은 code·글): 페이지와의 약속이라 따로 둔다.
- 이미 저장된 tool 메시지: 옛 모양 그대로 둔다. migration이 없다.
- `tools/discovery.ts`의 `ToolLookup` 글, `run-tool.ts`·`input-repair.ts`의 TanStack 주석: 이 경로의 거절과
  다른 곳이다.
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 둘이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고 Co-Authored-By 줄을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 고른 테스트가 통과해야 한다.

## Steps

### Step 1: 답이 `ToolFailed`를 싣는다

1. `scheduler.ts`:
   - `Failed`와 `Refused`를 `{ readonly failure: ToolFailed }`로 바꾼다. 주석은 "돌다 실패", "돌기 전에
     거절, `failure.refused`가 참"을 적는다.
   - `failedWith`는 `CallResult.Failed({ failure })`, `notStarted`는 `responseIncomplete`에
     `refused: true`를 더해 `CallResult.Refused({ failure: responseIncomplete })`.
   - 받는 쪽이 쓸 함수 하나를 내보낸다: `answerResult(answer: CallAnswer): JsonValue`. `Returned`는
     `result`, 나머지는 `failureResult(failure)`.
2. `run.ts`:
   - 거절의 code와 tag를 object literal 표 하나로 둔다.

     | code                     | tag                    | detail                                      |
     | ------------------------ | ---------------------- | ------------------------------------------- |
     | `unknown_tool`           | `UnknownTool`          | `Unknown tool: ${name}`                     |
     | `tool_not_discovered`    | `ToolNotDiscovered`    | `ToolLookup.Undiscovered`의 글              |
     | `tool_call_cancelled`    | `ToolCallCancelled`    | `Tool execution cancelled`                  |
     | `invalid_arguments_json` | `InvalidArgumentsJson` | `Failed to parse tool arguments as JSON: …` |
     | `user_declined`          | `UserDeclined`         | `User declined tool execution`              |
     | `invalid_input`          | `InvalidToolInput`     | `invalidInput`의 글                         |
     | `user_denied`            | `UserDenied`           | `User denied this action`                   |
     | `changed_since_asked`    | `ChangedSinceAsked`    | `changedSinceAsked`                         |

     detail은 지금의 글을 그대로 쓴다. 모델이 읽는 낱말은 바꾸지 않고 감싸는 모양만 바꾼다.
     `user_denied`의 글은 Step 2의 `permissions/refusals.ts`에서 가져온다.

   - `refused(code, detail)`가 `ToolFailed.make({ code, tag, detail, refused: true })`를 `Refused`로 싼다.
     주석에서 TanStack을 지운다.
   - `toolMessage`: `content`는 `answerResult`의 글, `error`는 `failure.code`.
3. `record.ts`: `Failed`·`Refused`는 `{ ok: false, text: failure.message, pictures: [] }`.
   `isErrorResult`에서 `{ approved: false }`를 지우고 주석을 고친다(거절은 이제 `Returned`로 오지 않는다).
   `113-118`의 `partialReason`은 `RunEnd`의 것이라 그대로 둔다.
4. `repeat-guard.ts`의 `outcomeOf`·`failureOf`: `Failed`·`Refused` 모두 `failure.message`.
5. `subagents.ts`의 `callSettled` 호출: `answerResult(answer)`를 넘긴다.
6. `tests/loop/scheduler.test.ts`의 기대를 `{ _tag: "Refused", failure: { code: "response_incomplete",
   refused: true } }`로.

**Verify**: 두 typecheck, 루트 `vp lint`, `tests/loop tests/repeat-guard.test.ts tests/memory src/subagents`.
golden은 아직 다르다(Step 3).

### Step 2: hook의 거절이 `Refused`가 된다

1. 새 파일 `packages/memory-agent/src/permissions/refusals.ts`: 권한의 거절 셋을 `ToolFailed`
   (`refused: true`)로 만든다.

   | 만드는 것               | code                           | tag                       | detail                                          |
   | ----------------------- | ------------------------------ | ------------------------- | ----------------------------------------------- |
   | `blockedByReview(이유)` | `blocked_by_permission_review` | `PermissionBlocked`       | 이유                                            |
   | `userDenied`            | `user_denied`                  | `UserDenied`              | `User denied this action`                       |
   | `reviewMissing`         | `permission_review_missing`    | `PermissionReviewMissing` | `The call was not reviewed, so it did not run.` |

2. `gate.ts`: `refusal(review)`가 `ToolFailed`를 돌려주고, `230`은 `CallResult.Refused({ failure })`.
3. `subagents.ts`: relay의 결정이 `Option<ToolFailed>`를 돌려주고(`userDenied`, `blockedByReview`),
   `705`는 `CallResult.Refused({ failure })`.
4. `repeat-guard.ts`: `refusal(detail)`이 `ToolFailed`(`refused: true`)를 만들고, `251`은
   `CallResult.Refused({ failure })`. `beforeCall`의 타입을 맞춘다.
5. `tests/permission/auto-review.test.ts:105`의 기대를 `"user_denied"`로. 거부를 모델이 읽는지 보는 뜻은
   그대로다.
6. README: `loop/README.md`(`CallResult` 줄에 `Failed`·`Refused`가 `ToolFailed`를 싣는다는 것),
   `permissions/README.md:32`(결과 대신 `ToolFailed` 거절).

**Verify**: 두 typecheck, 루트 `vp lint`, `tests/permission tests/agents tests/repeat-guard.test.ts
src/subagents`.

### Step 3: golden과 결정 문서, commit

1. golden을 다시 만든다(위 명령). 차이는 아래뿐이어야 한다.
   - tool 결과의 `content`와 `output`이 `{"error":"글"}`에서
     `{"error":"code","cause":"Tag","detail":"글"}`로.
   - 저장된 tool 메시지의 `"error"`가 글에서 code로.
   - memory 기록 `tool_result`의 `text`가 `{ "error": 글 }`에서 `"code: 글"`로.
     그 밖의 차이가 있으면 STOP.
2. `docs/decisions.md` 끝에 항목 "도구 호출의 실패와 거절은 ToolFailed 하나를 싣는다 (2026-11-28)"를 쓴다.
   계기, 결정, 달라지는 동작(모델이 읽는 모양, `error`가 code, hook의 거절이 실패로 기록됨), 그대로 둔 것
   (`resume.ts`, 저장된 행), 구현: 계획 043.
3. 고른 서버 테스트 전부를 돌린다.
4. commit 둘:
   - `refactor(loop): 도구 호출의 실패와 거절이 ToolFailed 하나를 싣는다` (코드, 테스트, golden)
   - `docs: 도구 호출의 실패와 거절이 ToolFailed를 싣는 것을 적는다` (README 둘, `docs/decisions.md`)

**Verify**: 아래 `rg`가 `run.ts`에서 아무것도 찍지 않는다.
`rg -n 'TanStack answered|result: \{ error: message \}' packages/memory-agent/src/loop/run.ts`

## Test plan

- 기존 테스트가 새 모양으로 같은 것을 확인한다: 응답이 끊긴 쓰기는 돌지 않는다(`scheduler.test.ts`),
  거부·막음을 모델이 읽는다(`auto-review.test.ts`), 거절한 승인(`approval.test.ts`, golden
  `approval-declined`), 모르는 도구(golden `unknown-tool`), 되풀이 막기(`repeat-guard.test.ts`).
- 새 테스트는 두지 않는다. 바뀌는 것이 모양뿐이고, golden이 모델에게 가는 요청 전체를 확인한다.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`가 exit 0이다.
- [ ] 고른 서버 테스트가 통과한다.
- [ ] `rg -n 'CallResult.Returned' packages/memory-agent/src`가 거절을 만드는 곳을 찍지 않는다
      (`gate.ts`, `subagents.ts`, `repeat-guard.ts`에 없다).
- [ ] golden의 차이가 Step 3에 적은 셋뿐이다.
- [ ] `git diff --stat bc8c5198..HEAD`의 파일이 모두 "In scope" 안이다.
- [ ] `docs/decisions.md`의 끝에 새 항목이 있다.

## STOP conditions

- Drift check에서 발췌와 실제 코드의 뜻이 다르다.
- `ToolMessage.error`의 값(글)을 읽어 동작을 가르는 코드가 `snapshot.ts` 밖에 있다.
- 저장된 tool 메시지의 `content`를 다시 읽어 `{ error }`·`{ approved: false }` 모양으로 가르는 코드가 있다
  (이 계획은 옛 행을 그대로 둔다).
- golden에 기대한 것 밖의 차이가 있다.
- 동작이나 사양을 정해야 하는 일이 나온다. 스스로 정하지 말고 `NEEDS-DECISION: <질문과 선택지>`로 보고한다.

## Maintenance notes

- 새 거절은 `run.ts`의 표나 `permissions/refusals.ts`에 code를 더한다. 글로만 된 `{ error }`를 다시 만들지
  않는다.
- `Returned`는 도구가 실제로 돌아 돌려준 값만 싣는다. hook이 답을 막으면 `Refused`다.
- 검토에서 볼 것: 모델이 읽는 detail의 낱말이 그대로인가. 거절이 `failure.refused`를 가졌는가.
  `record.ts`에서 거절이 `ok: false`로 적히는가.
