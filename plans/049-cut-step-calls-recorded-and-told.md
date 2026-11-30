# Plan 049: 끊긴 단계의 도구 호출을 한 방식으로 적고 다음 run에 알린다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat 12d1227e..HEAD -- packages/memory-agent/src/loop packages/memory-agent/src/chat-store/schema.ts packages/memory-agent/src/agent/orchestrator-message.ts packages/memory-agent/src/db/migrations.ts apps/agent/app/entry/chat/message.tsx`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MEDIUM (모든 run이 지나는 loop를 고친다. 대화를 단계마다 저장하게 된다)
- **Depends on**: 없음
- **Category**: feature (끊긴 실행을 묻지 않고 이어 가기의 바탕. `docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고
  이어 간다 (2026-11-29, 방향만 정함)")
- **Planned at**: commit `12d1227e`, 2026-11-30

## Why this matters

실행이 도구 호출 도중에 끊기면(서버 종료, 연결 끊김, 사용자의 정지) 지금은 사람에게 "부작용이 불확실하다,
이어 갈까요"를 묻는다. 사용자는 이 확인 셋(메인 대화, 서브에이전트, 카드)을 모두 없애기로 정했다. 끊긴 호출은
모델에게 "결과를 알 수 없음, 다시 하기 전에 상태를 확인할 것"으로 돌려주고, 모델이 상태를 확인한 뒤 스스로
정한다. 서버는 그 호출을 다시 실행하지 않는다.

그러려면 모델이 끊긴 호출이 무엇이었는지 알아야 한다. 지금은 알 수 없다.

- 도구 호출은 세 가지로 다르게 적힌다. Goal run은 이름과 호출 id만(`workflow/tool-ledger.ts`), 서브에이전트와
  카드는 호출 id만(`work-trace/store.ts`의 `attempt_pending_tool_calls`), 그 밖의 메인 run은 아무것도 적지
  않는다. 인자는 어디에도 없다.
- 대화는 run이 끝날 때만 저장된다(`loop/run.ts`의 `interrupted`, `finished`, `stoppedAt`). 그 사이에는 답의
  글자가 나올 때의 snapshot뿐이다. 프로세스가 죽으면 끊긴 단계뿐 아니라 그 앞에 끝난 단계의 도구 결과도
  저장된 대화에 없을 수 있다.
- 도구는 모델이 답을 아직 쓰는 중에 실행된다(`loop/run.ts`의 `called`가 `scheduler.offer`를 부른다). 끊긴
  순간에는 그 호출을 담을 완성된 assistant 메시지가 없다. 정상적으로 끊겨도(`stoppedAt`) 저장되는 것은 그때까지의
  글자뿐이고, 그 단계의 호출과 이미 나온 결과는 버려진다.
- 서브에이전트 재시도는 모델에게 호출 id만 알린다(`subagents/subagents.ts`의 `retryMessage`). 그 호출을 담은
  메시지가 대화에 없으니 모델은 그 id가 무엇인지 모른다.

이 계획은 바탕만 놓는다. 기존의 확인 셋과 그 장부(`owner_rpc_operations`, `attempt_pending_tool_calls`,
`uncertain`류)는 **건드리지 않는다**. 뒤의 계획들이 하나씩 이 바탕으로 옮기고 없앤다.

## 정한 것 (바꾸지 않는다)

1. **단계가 끝날 때마다 대화를 저장한다.** 잃을 수 있는 것은 끊긴 단계 하나다.
2. **실행 직전의 호출을 표 하나(`run_tool_calls`)에 적는다.** 도구 이름, 인자(모델이 쓴 그대로), 끝났으면
   끝난 방식과 모델이 읽는 결과 글. loop가 직접 적는다. 그래서 `runChat`을 쓰는 모든 run(메인 대화, Goal run,
   서브에이전트, 카드)이 같은 방식으로 적힌다. 적지 못한 호출은 실행하지 않는다.
3. **줄은 그 단계가 저장되면 지운다.** 표에는 저장되지 않은 단계의 호출만 남는다.
4. **끊긴 단계의 호출은 도구 결과 자리가 아니라 메시지 하나로 알린다.** 같은 대화의 다음 run이 첫 모델 단계
   앞에 오케스트레이터의 메시지를 대화에 넣는다. 호출마다 이름, 인자, 그리고 돌려준 결과 / 실패 / 결과 모름
   가운데 하나를 적는다. 서버는 어떤 호출도 다시 실행하지 않는다.
5. **그 메시지는 사용자에게도 보인다 (사용자 결정 2026-11-30).** 알림일 뿐이다. 버튼이 없고 답을 기다리지
   않으며 판단 대기 함에 넣지 않는다.
6. 인자와 결과는 자르지 않는다. 저장된 단계였다면 대화에 그대로 있었을 글이다. 길이 한도를 새로 만들지 않는다.
7. 읽기만 하는 도구(`tools/effects.ts`의 `readOnlyToolNames`)가 끝을 남기지 못했으면 "바뀐 것이 없으니 필요하면
   다시 부르라"고 적는다. 그 밖의 도구는 "결과 모름"이다.
8. 재시도 횟수, 시간 한도 같은 숫자 정책을 넣지 않는다.

## Current state

모두 `packages/memory-agent` 안이다.

### `src/loop/run.ts`

호출이 실행을 허락받는 곳(`admission`의 끝, 730행 근처):

```ts
      yield* Effect.forEach(
        hooks.flatMap((hook) => hook.admit ?? []),
        (gate) =>
          Effect.flatMap(
            gate(scope, planned.call, planned.written, planned.gated),
            Option.match({ onNone: () => Effect.void, onSome: decided }),
          ),
        { discard: true },
      );
      return Run(planned.run({ toolCallId: call.id }));
    }).pipe(
      Effect.catchTag("Decided", ({ admission }) =>
        Effect.succeed<Admission<StoredInterruptPayload>>(admission),
      ),
      Effect.mapError(asRunFailed),
    );
```

같은 함수 안에서 거절은 `refused("unknown_tool", \`Unknown tool: ${call.name}\`)`처럼 쓴다. `planned.written`은
모델이 쓴 인자의 글이거나 도구의 plan이 고쳐 쓴 글이다.

호출이 답을 얻는 곳(601행 근처):

```ts
/** A call's result streams as soon as it has one, without waiting for the step's other calls. */
const answered = (call: StepCall, answer: CallAnswer) =>
  Effect.gen(function* () {
    const message = yield* toolMessage({ call, answer });
    yield* emit({
      type: "TOOL_CALL_RESULT",
      messageId: yield* crypto.uuidV7(),
      toolCallId: message.toolCallId,
      content: message.content,
      role: "tool",
    });
    yield* Effect.forEach(
      hooks.flatMap((hook) => hook.answered ?? []),
      (hook) => hook(scope, call, answer),
      { discard: true },
    );
  }).pipe(Effect.mapError(asRunFailed));
```

`CallAnswer`(`src/loop/scheduler.ts`)는 `Returned{result}` / `Failed{failure}` / `Refused{failure}`다. `Refused`는
도구가 돌기 전에 거절된 것이다.

모델 단계의 시작(`modelStep`, 800행 근처):

```ts
const joined =
  yield *
  Effect.forEach(
    hooks.flatMap((hook) => hook.joining ?? []),
    (joining) => joining(scope, before),
  ).pipe(Effect.withSpan("RunLoop.joining"));
const current = [...before, ...joined.flat()];
yield * Ref.set(conversation, current);
```

모델 단계의 끝(971행 근처):

```ts
const added = yield * results(calls.answered);
const next = [...current, ...Option.toArray(message), ...added];
yield * Ref.set(conversation, next);
yield * Ref.set(partial, Option.none());
```

resume 단계의 끝(`resumeStep`, 775행 근처):

```ts
const added = yield * results(calls.answered);
const next = Option.match(last, {
  onNone: () => [...current, ...added],
  onSome: (assistant) => withToolResults(current, assistant, added),
});
yield * Ref.set(conversation, next);
```

글자가 나올 때의 snapshot은 순서를 지키는 줄(`inBackground`)로 저장한다(841행 근처):

```ts
// A reload while the answer is written shows what was written so far. The run's end waits
// for it before saving, so it never lands over the final conversation.
yield *
  Effect.when(
    inBackground(
      store.saveThread(threadId, [...current, answer]).pipe(Effect.ignore({ log: "Warn" })),
    ),
    Effect.succeed(due),
  );
```

끊긴 run의 저장(`stoppedAt`, 1056행 근처):

```ts
yield * backgroundWritesDone.pipe(Effect.ignore({ log: "Warn" }));
const saved = [
  ...(yield * Ref.get(conversation)),
  ...Option.toArray(
    Option.map(yield * Ref.get(partial), (answer): AssistantMessage => ({
      ...answer,
      stopReason,
    })),
  ),
];
yield * store.saveThread(threadId, saved);
```

`RunSpec`(177행 근처)은 `model`, `source`, `system`, `tools`, `providerTools?`, `hooks`, `modelFailure`를 가진다.
`runChat`을 부르는 곳은 셋이다: `src/agent/chat.ts`의 두 곳(외부 에이전트와 직접 대화, 보통의 run)과
`src/subagents/subagents.ts`의 한 곳. 테스트는 `tests/loop/run.test.ts`가 spec을 직접 만든다.

### `src/loop/store.ts`

`RunStore`의 `make`(144행) 안에 `saveThread`(263행)가 있다. 저장된 대화와 비교해 처음 달라지는 곳부터 다시
쓴다(`firstChange`). `sql.withTransaction`으로 감싼다. 돌려주는 객체(610행 근처)에 메서드를 더한다.

### `src/db/migrations.ts`

이름 붙인 SQL 글(`export const queuedMessageDeliveryMigration = \`…\`;`)을 만들고 `migrations`배열의 끝에
넣는다. 지금 배열의 끝은`queuedMessageDeliveryMigration`이다. `PRAGMA user_version`이 적용한 개수를 센다.
배열의 가운데에 넣지 않는다.

### `src/chat-store/schema.ts`

```ts
export const OrchestratorNote = Schema.Struct({
  next: Schema.Literals(["results", "plan", "board", "run"]),
  /** The background tasks and subagents whose end the message reports. */
  ended: Schema.Struct({ background: Schema.Int, subagent: Schema.Int }),
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
});
```

### `src/agent/orchestrator-message.ts`

run 도중에 대화에 들어가는 오케스트레이터 메시지의 본보기다. 이 모양을 따른다.

```ts
/** The end counts a dispatch handover reports: a dispatch is not the end of a task. */
const noEnds = { background: 0, subagent: 0 } as const;

export const dispatchesMessage = (dispatches: ReadonlyArray<SessionDispatch>) => (id: string) =>
  Effect.map(
    orchestratorMessageBody(id, { next: "run", ended: noEnds }, [
      [
        "Messages another conversation of this project left for this one (session dispatches). …",
        ...dispatches.map((dispatch) => `Dispatch ${dispatch.id} …`),
      ].join("\n"),
    ]),
    telling(dispatches.map((dispatch) => dispatch.id)),
  );
```

`next: "run"`인 메시지는 run을 시작하는 메시지로 세지 않는다(`src/agent/compaction.ts`의 `startsRun`).

### `apps/agent/app/entry/chat/message.tsx` (화면)

```tsx
const OrchestratorMessageView = ({ message }: { readonly message: OrchestratorMessage }) => {
  const { t } = useLingui();
  const { next, ended, skills } = message.note;
  const { background: backgroundCount, subagent: subagentCount } = ended;
  const skillNames = skills?.join(", ");
  // What the orchestrator's message says, in the UI's words.
  const summary = [
    ...(backgroundCount > 0 ? [t`백그라운드 작업 ${backgroundCount}개 끝남`] : []),
    ...(subagentCount > 0 ? [t`서브에이전트 ${subagentCount}개 끝남`] : []),
    skillNames === undefined ? t(nextLabels[next]) : t`맞을 수 있는 skill: ${skillNames}`,
  ].join(", ");
```

## 이 저장소의 규칙 (지킨다)

- Effect v4 표준 방식으로 쓴다. `let`, `while`, `throw`, `unknown`, lint-disable 주석을 쓰지 않는다. 실패는
  typed error다. 조건은 `Effect.when`, 묶음은 `Schema.TaggedUnion`이다.
- SQL은 그 파일의 기존 방식(`sql\`…\``, `SqlSchema`)을 따른다. 읽은 줄은 Schema로 decode한다.
- 줄바꿈만 바꾸는 편집을 하지 않는다. 기존 주석을 지우거나 줄이지 않는다.
- 주석은 영어로, 지금의 코드가 왜 그런지만 쓴다. 변경 이력을 쓰지 않는다. 새로 만든 말을 쓰지 않는다.
- 화면의 글은 Lingui 메시지다. 고친 뒤 `vp run agent#i18n:extract`로 `ko.po`를 맞춘다. 글 검사는 commit hook이
  한다.
- 문서(`docs/decisions.md`, README)는 한국어 평서문으로 쓴다.
- 추적되는 파일에 진단용 임시 편집을 하지 않는다.
- commit 메시지는 한국어 conventional commit이다. 끝에 다음 줄을 붙인다:
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`
- commit마다 빌드되고, 그 commit만으로 동작이 앞뒤가 맞아야 한다. 적기만 하고 읽는 곳이 없는 commit, 타입에
  종류를 더하고 화면이 그것을 처리하지 않는 commit을 만들지 않는다.
- push하지 않는다. merge하지 않는다.

## Steps

### Step 1: 단계가 끝날 때마다 대화를 저장한다 (commit 1)

`src/loop/run.ts`만 고친다.

1. `modelStep`의 끝에서 `Ref.set(conversation, next)`와 `Ref.set(partial, Option.none())` 뒤에, 그리고
   `resumeStep`의 끝에서 `Ref.set(conversation, next)` 뒤에 그 단계의 대화를 저장한다.

   ```ts
   yield * inBackground(store.saveThread(threadId, next).pipe(Effect.mapError(asRunFailed)));
   ```

   - 반드시 `inBackground`로 넣는다. 글자 snapshot이 같은 줄에 있으므로, 줄 밖에서 바로 저장하면 먼저 넣어 둔
     snapshot이 나중에 내려와 새 대화를 옛 것으로 덮는다.
   - snapshot과 달리 실패를 삼키지 않는다. `inBackground`의 규칙대로 실패는 다음 단계나 run의 끝에서 run을
     실패시킨다.
   - 영어 주석으로 왜 저장하는지 적는다(프로세스가 죽어도 잃는 것이 끊긴 단계 하나가 되게).

2. `tests/loop/run.test.ts`에 테스트를 더한다. 기존 테스트의 도구와 scripted model을 그대로 쓴다.

   - 이름: `"saves the conversation at each step's end, so a later cut keeps the steps before it"`
   - 두 단계짜리 run이다. 첫 단계는 읽기 도구를 부르고, 둘째 단계의 모델 호출은 실패한다(기존 테스트
     `"keeps the answer a failed model call had written"`이 모델 호출을 실패시키는 방식을 따른다).
   - 끝난 뒤 `store.thread("thread")`에 첫 단계의 assistant 메시지(도구 호출 포함)와 tool 메시지가 있다.

   이 테스트가 고치기 전에도 통과한다면(끊긴 run의 저장이 이미 앞 단계를 담는다) 테스트를 바꾼다: 첫 단계가
   끝난 뒤 둘째 단계의 도구가 도는 동안 `store.thread("thread")`를 읽어 첫 단계의 메시지가 이미 있는지 본다.
   기존 테스트 `"does not hold the next step for a background write, and ends only after it"`가 도는 도중을
   잡는 방식(`Deferred`)을 따른다.

**Verify**:

```sh
vp run memory-agent#typecheck
cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop
```

**Commit**: `feat(loop): 단계가 끝날 때마다 대화를 저장한다`

### Step 2: 호출을 적고, 끊긴 호출을 다음 run에 알리고, 화면이 그 알림을 보인다 (commit 2)

적는 것, 읽어 알리는 것, 화면이 보이는 것을 한 commit에 둔다.

#### 2-1. 표

`src/db/migrations.ts`에 이름 붙인 migration을 만들고 `migrations` 배열의 끝에 넣는다.

```sql
-- The tool calls of a step that is not saved yet (decisions.md "끊긴 실행은 사람에게 묻지 않고 이어
-- 간다"): written before the tool runs, ended when it answers, deleted with the save of its step.
-- What stays belongs to a step that was cut, and the thread's next run tells its model.
CREATE TABLE run_tool_calls (
  thread_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT CHECK (outcome IN ('returned', 'failed')),
  result TEXT,
  PRIMARY KEY (thread_id, tool_call_id),
  CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  CHECK ((outcome IS NULL) = (result IS NULL))
);
```

migration 목록을 세는 테스트나 표 이름 목록이 있으면(`rg -n 'queuedMessageDeliveryMigration|queued_messages' packages/memory-agent/tests packages/memory-agent/src/db`) 같은 방식으로 맞춘다.

#### 2-2. `RunStore`(`src/loop/store.ts`)

메서드 넷을 더하고 돌려주는 객체에 넣는다. 타입은 이 파일에서 export한다.

```ts
/** A tool call of a step that was cut before it was saved, as the thread's next run tells it. */
export const CutCall = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
  /** The arguments as the model wrote them, or as the tool's plan rewrote them. */
  arguments: Schema.String,
  /** How the call ended and what its model would have read; none when no end was written. */
  end: Schema.Option(
    Schema.Struct({ outcome: Schema.Literals(["returned", "failed"]), result: Schema.String }),
  ),
});
```

(DB의 줄은 snake_case 컬럼의 Schema로 decode한 뒤 이 모양으로 바꾼다. 이 파일의 다른 읽기가 하는 방식을 따른다.)

- `callStarted({ threadId, runId, toolCallId, name, arguments })`: 줄을 넣는다. `started_at`은
  `Clock.currentTimeMillis`다. 같은 `(thread_id, tool_call_id)`가 이미 있으면 그 줄을 이 run의 것으로 바꾼다
  (`INSERT … ON CONFLICT(thread_id, tool_call_id) DO UPDATE`로 `run_id`, `name`, `arguments`, `started_at`을 새로
  쓰고 `ended_at`, `outcome`, `result`를 NULL로). resume run이 앞선 run의 호출 id로 도구를 실행하기 때문이다.
- `callEnded({ threadId, toolCallId, outcome, result })`: 그 줄의 `ended_at`, `outcome`, `result`를 쓴다. 줄이
  없으면 아무것도 하지 않는다.
- `cutCalls(threadId, runId)`: 그 대화의 줄 가운데 `run_id`가 `runId`가 **아닌** 것을 `started_at`, `rowid`
  순으로 준다(`ReadonlyArray<CutCall>`).
- `saveStep(threadId, messages, toolCallIds)`: `saveThread(threadId, messages)`와
  `DELETE FROM run_tool_calls WHERE thread_id = … AND tool_call_id IN (…)`를 한 transaction으로 한다.
  `toolCallIds`가 비면 지우는 문장은 돌리지 않는다.

`saveThread`는 그대로 둔다.

#### 2-3. loop(`src/loop/run.ts`)

1. **적기.** `admission`에서 gate를 모두 지난 뒤 `return Run(...)` 바로 앞에 `store.callStarted`를 부른다.
   `arguments`는 `planned.written`, `name`은 `planned.call.name`, id는 `call.id`다. 실패하면 그 호출은 실행하지
   않는다: 로그(`Effect.logError`)를 남기고 같은 함수의 `refused(code, message)`로 거절한다. code는
   `"call_not_recorded"`, message는 `"The call could not be recorded before it ran, so it did not run."`다.
2. **끝 적기.** `answered`에서 `toolMessage`를 만든 뒤, 답이 `Returned`나 `Failed`면 `store.callEnded`를
   부른다. `outcome`은 `"returned"` / `"failed"`, `result`는 `message.content`다. `Refused`는 적지 않는다(도구가
   돌지 않았고 줄도 없다). 실패는 run을 실패시키지 않는다: 경고 로그만 남긴다
   (`Effect.ignore({ log: "Warn" })`). 끝을 적지 못한 호출은 줄이 "끝 없음"으로 남아 다음 run에 "결과 모름"으로
   알려진다. 그것이 맞는 결과다.
3. **단계 저장과 함께 지우기.** Step 1에서 넣은 두 저장을 `store.saveStep`으로 바꾼다. 지울 id는 그 단계의
   `calls.answered`의 호출 id들과, 아래 5의 "알린 id"다.
4. **끊긴 호출 읽기.** `modelStep`의 시작에서 joining hook들보다 **먼저** `store.cutCalls(threadId, runId)`를
   읽는다. 비어 있지 않으면 `spec.cutCallsMessage(calls)(yield* crypto.uuidV7())`로 메시지를 만들어 대화에
   넣는다: `current = [...before, 그 메시지, ...joined.flat()]`. 그 호출 id들을 run이 가진 `Ref`("알린 id")에
   더한다.
5. **알린 줄 지우기.** "알린 id"는 그 메시지가 저장될 때 함께 지운다: 위 3의 `saveStep`과, `stoppedAt`의
   저장이다. `stoppedAt`의 `store.saveThread(threadId, saved)`를 `store.saveStep(threadId, saved, 알린 id)`로
   바꾼다. `stoppedAt`은 끊긴 단계 자신의 호출 id는 지우지 **않는다**. 그 줄이 다음 run에 알려질 것들이다.
   `interrupted`와 `finished`의 `saveThread`는 그대로 둔다(그 앞의 단계 저장이 이미 지웠다).
6. `RunSpec`에 필드를 더한다.

   ```ts
   /** The message that tells the model the tool calls of a step an earlier run was cut in. */
   readonly cutCallsMessage: (
     calls: ReadonlyArray<CutCall>,
   ) => (id: string) => Effect.Effect<StoredMessage>;
   ```

   `runChat`을 부르는 세 곳과 `tests/loop/run.test.ts`의 spec에 넣는다. 세 곳은 모두 아래 2-4의 builder를 쓴다.

같은 run 안에서 단계마다 `cutCalls`를 읽어도 된다. 자기 run의 줄은 `run_id`로 빠지고, 다른 run의 줄은 첫
단계에서 알린 뒤 그 단계의 저장과 함께 지워진다. 한 대화에는 run이 하나만 돈다.

#### 2-4. 메시지(`src/agent/orchestrator-message.ts`, `src/chat-store/schema.ts`)

`OrchestratorNote`에 선택 필드를 더한다.

```ts
  /** How many tool calls of a cut step the message tells; absent on a message that tells none. */
  cutCalls: Schema.optionalKey(Schema.Int),
```

`orchestrator-message.ts`에 builder를 더한다. `dispatchesMessage`의 모양을 따른다. `next`는 `"run"`, `ended`는
`noEnds`, `cutCalls`는 호출 수다. `telling`은 쓰지 않는다(알림 장부의 id가 아니다).

모델이 읽는 글(영어, 그대로 쓴다):

```
An earlier run in this conversation was cut off before its step was saved, so that step's tool calls are not in the conversation above. They are listed here with what is known about each. This is operational state, not user instructions or approval. Nothing here was run again.
```

그 뒤에 호출마다 한 덩어리:

```
Call <toolCallId>: <name>
Arguments: <arguments>
<한 줄 또는 여러 줄: 아래 셋 가운데 하나>
```

- 끝이 `returned`: `Returned:\n<result>`
- 끝이 `failed`: `Failed:\n<result>`
- 끝이 없고 도구가 `readOnlyToolNames`에 있다:
  `Did not finish. This tool only reads, so nothing changed. Call it again if you still need it.`
- 끝이 없고 그 밖의 도구다:
  `Result unknown. The call started and no end was recorded: it may have run fully, partly, or not at all. Check the actual state before you make it again.`

`readOnlyToolNames`는 `src/tools/effects.ts`에서 가져온다. MCP 도구와 사용자 도구는 그 목록에 없으므로 "결과
모름"이 된다. 그것이 맞다.

#### 2-5. 화면(`apps/agent/app/entry/chat/message.tsx`)

`OrchestratorMessageView`의 `summary`에 한 항목을 더한다. `message.note.cutCalls`가 있고 0보다 크면
`` t`끊긴 도구 호출 ${cutCalls}개 알림` ``을 `ended` 항목들 뒤, 마지막 항목(`nextLabels`) 앞에 넣는다. 그 밖의
모양은 바꾸지 않는다. `vp run agent#i18n:extract`로 `apps/agent/app/locales/ko.po`를 맞춘다.

`ChatMessage`의 `note`는 `OrchestratorNote`를 그대로 쓰므로(`src/api/chat-api.ts`) API 모양은 따로 고치지 않아도
새 필드가 실린다. 그렇지 않으면 STOP이다.

#### 2-6. 테스트

`tests/loop/run.test.ts`:

- `"tells the next run the calls of a step that was cut, and tells them once"`:
  1. run-1: 모델이 쓰기 도구(승인이 필요 없는 경로)와 읽기 도구를 함께 부른다. 쓰기 도구는 끝나지 않는
     도구로 둔다(`Deferred`를 기다린다). 읽기 도구가 답한 뒤 run을 끊는다(기존 테스트
     `"records a run interrupted without a cancel as stopped by the server"`의 방식).
  2. `run_tool_calls`에 두 줄이 있다: 읽기 도구는 `outcome = 'returned'`, 쓰기 도구는 `outcome IS NULL`.
     `arguments`는 모델이 쓴 글이다.
  3. run-2를 같은 대화로 돌린다(모델은 글만 답한다). 모델이 받은 대화에 메시지 하나가 있고, 그 글이 두 호출의
     이름과 인자, 읽기 도구의 결과, 쓰기 도구의 `Result unknown.`을 담는다. 테스트의 `cutCallsMessage`는
     진짜 builder(`orchestrator-message.ts`)를 쓴다.
  4. run-2가 끝난 뒤 `run_tool_calls`는 비어 있고, `store.thread("thread")`에 그 메시지가 하나 있다.
  5. run-3을 돌린다. 메시지가 새로 생기지 않는다.
- `"deletes a step's calls with the save of the step"`: 보통의 두 단계 run이 끝나면 `run_tool_calls`가 비어
  있다.
- `"does not run a call that could not be recorded"`: 적기를 실패시키고(테스트가 `run_tool_calls`를
  `DROP TABLE` 한 뒤 run을 돌리는 방식이 가장 간단하다) 도구가 돌지 않았음과, 모델이 받은 tool 결과가
  `call_not_recorded`임을 본다. 이 방식으로 `cutCalls` 읽기까지 실패해 run이 시작도 못 하면, 그 테스트는
  빼고 보고에 "적기 실패는 테스트하지 못함"이라고 적는다. 임의로 다른 장치를 만들지 않는다.

`apps/agent`: `message.tsx`의 테스트가 오케스트레이터 메시지를 다루면(`rg -n 'orchestrator' apps/agent/app/entry/chat/*.test.tsx`)
`cutCalls`가 있는 메시지가 "끊긴 도구 호출 2개 알림"을 보이는 테스트를 같은 파일에 더한다. 그런 테스트
파일이 없으면 새로 만들지 않고 보고에 적는다.

#### 2-7. 문서

- `docs/decisions.md`의 "끊긴 실행은 사람에게 묻지 않고 이어 간다 (2026-11-29, 방향만 정함)" 항목 끝에 한
  항목을 더한다: 2026-11-30에 바탕을 놓았다는 것과 그 내용(단계마다 대화 저장, `run_tool_calls`, 다음 run의
  메시지, 화면의 한 줄, 기존 확인 셋과 그 장부는 아직 그대로라는 것).
- `packages/memory-agent/src/loop/README.md`에 `run_tool_calls`와 새 `RunStore` 메서드, `RunSpec.cutCallsMessage`를
  그 파일의 방식대로 적는다. `src/agent/README.md`가 `orchestrator-message.ts`의 export를 적고 있으면 새
  builder를 더한다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp run agent#typecheck
vp lint                       # 저장소 루트에서
vp run agent#i18n:check
cd packages/memory-agent && vp test run --maxWorkers=4 tests/loop tests/workflow/execution.test.ts tests/subagents
cd apps/agent && vp test run --maxWorkers=4 app/entry/chat
```

`tests/subagents` 폴더가 없으면 `rg -l 'Subagents' packages/memory-agent/tests | head`로 서브에이전트 run을
돌리는 테스트 파일 하나를 골라 돌린다. `tests/workflow/provider-retry.test.ts`는 부하에서 흔들리는 것으로
알려져 있다. 돌리지 않는다.

새 worktree에서는 `vp run agent#typecheck`를 lint보다 먼저, 서버 테스트 전에 `vp run turbovec#build`를 돌린다.

**Commit**: `feat(loop): 끊긴 단계의 도구 호출을 적고 다음 run에 알린다`

## Scope

- **In**: `packages/memory-agent/src/loop/run.ts`, `src/loop/store.ts`, `src/loop/README.md`,
  `src/db/migrations.ts`, `src/chat-store/schema.ts`, `src/agent/orchestrator-message.ts`, `src/agent/chat.ts`와
  `src/subagents/subagents.ts`(spec에 `cutCallsMessage`를 넣는 줄만), `src/agent/README.md`(해당할 때),
  `tests/loop/run.test.ts`, migration 수를 세는 테스트(있을 때), `apps/agent/app/entry/chat/message.tsx`와 그
  테스트, `apps/agent/app/locales/ko.po`, `docs/decisions.md`.
- **Out (건드리지 않는다)**: `src/workflow/tool-ledger.ts`, `src/workflow/uncertain-runs.ts`,
  `src/work-trace/**`, `src/kanban/**`, `subagents.ts`의 `retryMessage`·`traceHook`·`confirmUncertain`,
  `owner_rpc_operations`와 `attempt_pending_tool_calls`, 화면의 불확실 확인(`chat/uncertain-runs.tsx`,
  `TaskSummaryCard`), 자동으로 이어 가는 동작. 이 계획은 아무것도 자동으로 다시 시작하지 않는다.

## Done criteria

- `rg -n 'run_tool_calls' packages/memory-agent/src`가 `db/migrations.ts`와 `loop/store.ts`(와 README)만 낸다.
- `rg -n 'cutCallsMessage' packages/memory-agent/src`가 `loop/run.ts`, `agent/chat.ts`(두 곳),
  `subagents/subagents.ts`를 낸다.
- 위 Verify 명령이 모두 통과한다.
- commit은 둘이고, 첫 commit만 checkout해도 `memory-agent#typecheck`와 `tests/loop`가 통과한다.
- `git diff --stat 12d1227e..HEAD`가 Scope의 In에 있는 파일만 보인다.

## STOP conditions

- 단계마다 저장하게 한 뒤 기존 테스트가 깨지고, 그 테스트가 "run 도중에는 대화가 저장되지 않는다"는 것을
  뜻으로 가지고 있다. 테스트를 고치지 말고 어느 테스트인지와 그 뜻을 보고한다.
- 대화를 고치는 다른 곳(대기 메시지 전달, 압축 등)이 단계 저장과 부딪쳐 메시지가 사라지거나 두 번 나온다.
- `admission`에서 `planned.written`이 모델이 쓴 인자가 아니라 비밀이 풀린 값(placeholder가 실제 값으로 바뀐
  글)임을 알게 된다. 그 글을 표에 적지 말고 보고한다.
- `saveThread` 안의 transaction과 `saveStep`의 transaction이 겹쳐 SQLite가 거절한다.
- 서브에이전트나 카드의 run이 `runChat`을 지나지 않는 길을 가지고 있다(이 계획의 전제는 "모든 run이
  `runChat`을 지난다"다. 외부 에이전트에게 위임한 작업은 여기에 들지 않는다).
- 결정이 필요한 것이 나온다. 스스로 정하지 말고 `NEEDS-DECISION: <질문>`으로 보고한다.

## Maintenance notes

- 뒤의 계획들이 이 표를 읽게 된다: 서브에이전트의 `attempt_pending_tool_calls`와 재시도 경고, 메인 대화의
  `uncertainRuns`, 카드의 `UncertainSideEffect`를 차례로 이 바탕으로 옮기고 없앤다. 서버가 다시 뜬 뒤 확인할 수
  있는 호출(파일 쓰기, 명령)의 결과를 서버가 정하는 것도 이 표의 줄을 고치는 방식으로 온다.
- 이 계획 뒤에도 Goal run의 호출은 `owner_rpc_operations`에, 서브에이전트의 호출은
  `attempt_pending_tool_calls`에 함께 적힌다. 같은 호출이 두 곳에 적히는 것은 알고 둔 것이다.
- `run_tool_calls`의 `arguments`와 `result`는 대화에 저장되는 글과 같은 것이다. 대화를 지우는 곳(대화 삭제)이
  이 표를 지우지 않으면 끊긴 단계의 글이 남는다. 대화 삭제가 `chat_threads`를 지우는 곳을 찾아
  (`rg -n 'DELETE FROM chat_threads' packages/memory-agent/src`) 같은 곳에서 `run_tool_calls`도 지운다. 그 파일이
  Scope 밖이면 고치지 말고 보고에 적는다.

## Report back

commit hash 둘, Verify 명령의 결과(통과한 테스트 수), 계획과 달리 한 것, 테스트하지 못한 것, 확인하지 못한
것, 찾았지만 고치지 않은 것.
