# Plan 041: 사용자의 대기 메시지가 전달 값 `MessageDelivery`를 쓴다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat b36471c4..HEAD -- packages/memory-agent/src/queue packages/memory-agent/src/sessions/message-delivery.ts apps/agent/app/entry/chat/queue-panel.tsx`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW (이름과 값의 표기를 바꾼다. 동작은 그대로다. DB 열 하나를 바꾸는 migration 단계가 하나 있다)
- **Depends on**: 없음 (계획 040까지 `main`에 있다)
- **Category**: tech-debt (같은 뜻을 두 표기로 적는다)
- **Planned at**: commit `b36471c4`, 2026-11-28

## Why this matters

대화에 들어오는 메시지는 "언제 전달하는가"를 가진다. 값은 셋이다: 도는 답을 끊고 바로(`interrupt`), 쉬는
대화를 깨워서(`wake`), 어차피 시작하는 다음 run에(`next_run`). 타입은 `MessageDelivery`
(`packages/memory-agent/src/sessions/message-delivery.ts`)이고, 앱이 모델에게 전할 알림
(`orchestrator_notifications.delivery`)이 이 값을 쓴다.

사용자가 답 도중에 보낸 메시지(`queued_messages`)는 같은 뜻을 다른 표기로 적는다.

| 곳                              | 지금                  | 뜻          |
| ------------------------------- | --------------------- | ----------- |
| 요청 `QueueRequest.mode`        | `"queue"` / `"steer"` | 깨워서/끊고 |
| 상태 `waiting.steered`          | `false` / `true`      | 깨워서/끊고 |
| DB 열 `queued_messages.steered` | `0` / `1`             | 깨워서/끊고 |

사용자가 2026-11-23에 정했다(`plans/consistency-rules.md` R8의 "2026-11-23에 사용자가 좁힌 것"):
**"언제 전달하는가"의 값은 둘이 같이 쓴다. 사용자 메시지의 `steer`는 "끊고 바로", `queue`는 "깨워서"와 같은
뜻이다. 타입 하나(`MessageDelivery`)로 둔다.** `docs/decisions.md` "앱이 모델에게 전할 알림은 orchestrator
notifications에 둔다"(`5797-5800`)도 사용자 메시지 큐가 이 타입을 쓰게 하는 것은 뒤의 일이라고 적었다. 이
계획이 그것이다.

덤으로 낡은 주석 셋을 고친다. 2026-11-02부터 기다리는 메시지는 종류와 상관없이 서버가 다음 턴으로 보낸다
(`NextDelivery.server`). 그런데 주석 셋은 아직 "`queue` 메시지는 페이지가 다음 턴으로 보낸다", "`steered`
메시지만 서버가 보낸다"고 적는다.

**동작은 하나도 바뀌지 않는다.** 화면의 문구도 그대로다.

## Current state

경로는 저장소 루트 기준이고 줄 번호는 `b36471c4`의 것이다.

### 타입 (`packages/memory-agent/src/sessions/message-delivery.ts`, 전체)

```ts
import { Schema } from "effect";

/**
 * When a message is handed to a conversation, whoever wrote it: `interrupt` cuts into the run in
 * progress, `wake` starts a run when the conversation is idle, `next_run` waits for a run that
 * starts anyway. The orchestrator's notifications carry one; the user's own waiting messages mean
 * the same by their mode (decisions.md "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다").
 */
export const MessageDelivery = Schema.Literals(["interrupt", "wake", "next_run"]);
export type MessageDelivery = typeof MessageDelivery.Type;
```

이 파일은 `effect`만 import한다. 브라우저에서도 읽을 수 있다.

### 큐의 모양 (`packages/memory-agent/src/queue/queue-state.ts`)

머리 주석이 "Browser-safe shapes"라고 적는다. 이 파일이 import하는 것도 브라우저에서 읽을 수 있어야 한다.

```ts
// 14-20
const ItemState = Schema.TaggedUnion({
  /**
   * Goes out at the next tool-call boundary, or as the next turn when the run completes. A
   * `steered` message's next turn is started by the server, so it reaches the model even with no
   * page open.
   */
  waiting: { steered: Schema.Boolean },
```

```ts
// 62-72
/** A message written while a run answers, as `/api/sessions/:session/queue` reads it. */
export const QueueRequest = Schema.Struct({
  text: Schema.String,
  attachmentIds: Schema.Array(Schema.String),
  /**
   * queue: the next tool-call boundary, or the next turn the page sends. steer: also cuts the
   * answer being written; the server sends it as the next turn, with no page needed.
   */
  mode: Schema.Literals(["queue", "steer"]),
});
export type QueueRequest = typeof QueueRequest.Type;
```

같은 파일 `46-51`의 `NextDelivery.server` 주석은 이미 맞다: "The head waits: the server sends it as the next
turn once nothing runs (2026-11-02)".

`queue-state.ts`의 것은 두 곳에서 다시 내보낸다: `packages/memory-agent/src/index.ts:460-466`,
`packages/memory-agent/src/tools/definitions.ts:56-64`(앱이 `memory-agent/definitions`로 읽는다.
`packages/memory-agent/package.json`의 `"./definitions": "./src/tools/definitions.ts"`).
`packages/memory-agent/src/api/app-api/sessions.ts:15-19`는 import만 한다.

### 큐의 저장 (`packages/memory-agent/src/queue/queue.ts`)

- `34`: `Row`의 `steered: Schema.Literals([0, 1])`.
- `40`: `Match.when("waiting", () => QueueItemState.waiting({ steered: row.steered === 1 }))`.
- `85`: `columns`의 `q.steered`.
- `118-132`: `setState`. 주석 "Every change of state, editing included, takes a message off the steered
  path."와 SQL의 `steered = 0`.
- `170-196`: `insert`. Request의 `steered: Schema.Literals([0, 1])`, SQL의 열 `steered`와 값 `${row.steered}`.
- `200-203`: 시작할 때 `UPDATE queued_messages SET state = 'held', steered = 0, ...`.
- `233-256`: `add`.

```ts
    /**
     * Adds a message at the end. A steered one takes the waiting messages before it along, since
     * it cannot reach the model ahead of them.
     */
    add: (sessionId: string, text: string, attachmentIds: readonly string[], steered: boolean) =>
      Effect.gen(function* () {
        const id = yield* crypto.uuidV4();
        const at = yield* now;
        yield* Effect.when(
          sql`
            UPDATE queued_messages SET steered = 1
            WHERE session_id = ${sessionId} AND state = 'waiting'`,
          Effect.succeed(steered),
        );
        const row = yield* insert({
          id,
          sessionId,
          text,
          attachmentIds,
          steered: steered ? 1 : 0,
          at,
        });
        return toMessage(row);
      }).pipe(sql.withTransaction),
```

- `382` 근처: `UPDATE queued_messages SET state = 'held', steered = 0, ...`.

전한 것으로 적는 SQL(`markDelivered`)은 `steered`를 건드리지 않는다. 전해진 행은 값을 그대로 가진다.

### 넣는 곳 (`packages/memory-agent/src/agent/chat.ts:2791-2819`)

```ts
    /**
     * A message written while a run answers. Both modes deliver it at the next tool-call boundary.
     * When the answer ends first, a `queue` message is sent as the next turn by the page holding
     * the session. `steer` also cuts the answer being written, and the server sends the message
     * as the next turn, so it reaches the model at once and with no page open. With no run
     * answering there is nothing to queue for: the page sends it as a normal turn.
     */
    enqueue: (sessionId: string, request: QueueRequest) =>
      Effect.gen(function* () {
        yield* sessions.get(sessionId);
        const { text, attachmentIds, mode } = request;
        ...
        const message = yield* queue.add(sessionId, text, attachmentIds, mode === "steer");
        // Steering stops the answer where it is, unless it has begun a tool call; the run then
        // completes and the server sends the message as the next turn.
        yield* Effect.when(
          Effect.flatMap(Ref.get(steerCuts), (cuts) =>
            Effect.transposeOption(Option.map(HashMap.get(cuts, sessionId), (steer) => steer.cut)),
          ),
          Effect.succeed(mode === "steer"),
        );
        return message;
      }).pipe(Effect.catchTag("SessionNotFound", unknownSession)),
```

`steerCuts`, `SteerCut`, `steerCuttableModel`(`agent/steer-cut.ts`)은 답을 끊는 장치의 이름이다. 전달 값의
표기가 아니므로 **건드리지 않는다.**

### API의 주석 (`packages/memory-agent/src/api/app-api/sessions.ts:446-450`)

```ts
/**
 * A message written while a run answers: `queue` goes at the next tool-call boundary, or as
 * the next turn the page sends; `steer` also cuts the answer being written and the server
 * sends it next. `not_running` means the page sends a normal turn instead.
 */
```

### DB (`packages/memory-agent/src/db/migrations.ts`)

- `2546`: `ALTER TABLE queued_messages ADD COLUMN steered INTEGER NOT NULL DEFAULT 0 CHECK (steered IN (0, 1));`
- `869-911` `queueSteerDeliveryMigration`이 표를 다시 만들었고, 지금 표의 정의는 그 안에 있다. `steered`의
  CHECK는 그 열 자신의 것이다(`steered INTEGER NOT NULL DEFAULT 0 CHECK (steered IN (0, 1))`). 표 전체의
  CHECK는 `(state = 'delivered') = (delivered_via IS NOT NULL)` 하나이고 `steered`를 말하지 않는다.
- 트리거 둘(`secret_sweep_queued_messages_insert`, `secret_sweep_queued_messages_update`)은 `text`, `draft`만
  본다. 색인 `queued_messages_session`은 `(session_id, seq)`다.
- `migrations` 배열의 끝(`3420`)은 `plannerSituationMigration`이다.

SQLite는 `ALTER TABLE ... DROP COLUMN`을, 그 열이 **다른** 열이나 표의 CHECK, 색인, 트리거, view에 쓰이지
않으면 받는다. 열 자신의 CHECK는 막지 않는다. 그래서 표를 다시 만들지 않아도 된다.

### 앱 (`apps/agent/app/entry`)

- `api.ts:713-722`: `enqueue`의 payload 타입 `{ text; attachmentIds; mode: "queue" | "steer" }`.
- `queries/mutations/session.ts:178-186`: `mode: "queue" | "steer"`를 받아 `api.enqueue`에 넘긴다.
- `session/message-queue.ts:63-69`: `add(text, attachmentIds, mode: "queue" | "steer")`.
- `chat/chat-composer.tsx:103`: `onSubmit: (mode: "queue" | "steer") => void;`. `175`, `256`이
  `onSubmit("queue")`, `253`이 `onSubmit("steer")`.
- `chat/chat-panel.tsx:255`, `850`: `(mode: "queue" | "steer", ...)`. `414`: `queue.add(..., "queue")`. `854`:
  `if (mode === "steer") setNotice(...)`. `970`: `queue.add(text, attachmentIds, mode)`. `280`, `1159`가 넘긴다.
- `chat/queue-panel.tsx:33-45`:

```tsx
    waiting: ({ steered }) => ({
      icon: Clock3Icon,
      tone: "text-muted-foreground",
      why: null,
      detail: null,
      label: steered
        ? msg({
            message: "끼어들기",
            comment: "Queue row state: the message interrupts the answer",
          })
        : null,
    }),
```

- 테스트의 값: `session/message-queue.test.tsx:30`의 `QueueItemState.waiting({ steered: false })`,
  `chat/chat-panel.browser.tsx:51`의 `state: { _tag: "waiting", steered: false }`.

`chat-panel.tsx`와 `chat-composer.tsx`에는 뜻이 다른 `mode`도 있다(권한 모드, workflow 모드, `1171`의
`move: mode`). **전달 값을 나르는 것만 바꾼다.** 위에 적은 줄이 전부다.

### 테스트 (`packages/memory-agent/tests`)

- `chat/run-and-queue.test.ts:36-37`: helper `enqueue(sessionId, text, mode: "queue" | "steer")`. 부르는 곳
  `307`, `346`, `347`, `370`, `383`, `384`, `429`, `460`. `266`, `308`, `468`이
  `QueueItemState.waiting({ steered: false })`를 기대한다.
- 같은 파일이 `MessageQueue.add`를 바로 부른다. 넷째 인자가 `false`다: `172`, `173`, `204`, `206`, `209`,
  `210`, `230`, `231`, `233`, `235`, `236`, `237`, `262`, `489`(14곳).
- `chat/attachments.test.ts:426`: `(yield* MessageQueue).add(sessionId, "look", [saved.id], false)`.
- `steered` 열 없이 `queued_messages`에 INSERT하는 테스트(`tests/integrations/secrets.test.ts:190`,
  `tests/work-trace-lifecycle.test.ts:473`)는 새 열의 DEFAULT `'wake'`로 그대로 통과한다. 고치지 않는다.
- `golden/driver.ts:107-108`: `WHERE session_id = ? AND state = 'waiting' AND steered = 1`. `137-139`, `247`,
  `253`: `mode: "queue" | "steer"`.
- `golden/scenarios.ts`: 큐에 넣는 쌍은 셋이다. `106`의 `["and the second line", "queue"]`, `112`의
  `["and the notes", "queue"]`, `113`의 `["shorter please", "steer"]`. `105`의 둘째 인자 `"queue"`와 `108`의
  둘째 인자 `"steer"`는 golden 파일의 이름이다. **바꾸지 않는다.** `golden/responder.ts:195-196`의
  `"queue"`, `"steer"`도 시나리오의 이름이다. 바꾸지 않는다.
- `golden/rows.ts:266`: `SELECT text, state, delivered_via, run_id, steered, failure, ...`.
- `golden/__golden__/steer.json:61, 70`, `queue.json:83`: 큐 행에 `"steered": 1` / `"steered": 0`이 있다.
  golden은 파일 snapshot이고(`driver.ts:306`), `tests/golden` 필터는 `tests/model/__golden__`을 건드리지
  않는다.
- `queue-steer-delivery-migration.test.ts`: migration 테스트의 본보기다(아래 "테스트의 본보기").

### 테스트의 본보기 (`packages/memory-agent/tests/queue-steer-delivery-migration.test.ts:14-40`)

```ts
describe("the queue's steer delivery", () => {
  it.effect("its step makes codex's steered deliveries tool-boundary ones and keeps the rows", () =>
    Effect.gen(function* () {
      const db = yield* database;
      // An app from before the step applied every step before it.
      const index = migrations.indexOf(queueSteerDeliveryMigration);
      migrations.slice(0, index).forEach((step) => db.exec(step));
      db.exec(`
        INSERT INTO projects (id, root, name, created_at) VALUES ('p', '/tmp/p', 'p', '2026-01-01');
        INSERT INTO sessions (id, project_id, created_at) VALUES ('s', 'p', '2026-01-01');
        ...
      `);
      // Startup runs every step with foreign keys off (migrateDatabase).
      db.exec("PRAGMA foreign_keys = OFF");
      db.exec(queueSteerDeliveryMigration);
      db.exec("PRAGMA foreign_keys = ON");
```

파일의 머리(import, `database`)도 그 파일에서 그대로 가져온다.

### 지킬 규칙 (`AGENTS.md`, `CLAUDE.md`에서)

- `let`, `while`을 쓰지 않는다. `unknown` 타입, lint를 끄는 주석을 쓰지 않는다.
- 모양만 바꾸는 편집(줄바꿈 다시 하기)을 하지 않는다. formatter가 한다.
- 진단하려고 추적되는 파일을 임시로 고치지 않는다.
- 이름·주석·문서에 지어낸 말을 쓰지 않는다. 코드의 주석은 영어, 문서와 commit 메시지는 한국어다.
- 고정된 값의 목록은 `Schema.Literals`로 둔다.

## Commands you will need

| 목적             | 명령                                                                     | 기대        |
| ---------------- | ------------------------------------------------------------------------ | ----------- |
| 새 worktree 준비 | 루트에서 `vp install`, 이어서 `vp run turbovec#build`                    | exit 0      |
| typecheck        | `vp run memory-agent#typecheck`, `vp run agent#typecheck`                | exit 0      |
| lint             | 루트에서 `vp lint` (`agent#typecheck` 뒤에)                              | exit 0      |
| 서버 테스트      | `cd packages/memory-agent && vp test run --maxWorkers=4 <파일들>`        | 모두 통과   |
| golden 고치기    | `cd packages/memory-agent && vp test run --maxWorkers=4 tests/golden -u` | Step 3 참고 |
| 앱 unit 테스트   | `cd apps/agent && vp test run app/entry/session/message-queue.test.tsx`  | 통과        |

전체 suite는 돌리지 않는다. 이 계획의 **고른 서버 테스트**는 아래다.

```
tests/chat tests/golden migration
tests/db-migrator-metadata.test.ts tests/database.test.ts tests/upgrade-0.0.17.test.ts
```

`migration`은 경로에 그 글자가 든 테스트 파일 전부다(`tests/engine/concurrent-migration.test.ts`도 걸린다.
돌아도 된다). `Hook timed out in 10000ms`나 `Test timed out in 5000ms`가 부하 때문에 나면 그 파일만 다시
돌린다.

브라우저 테스트(`*.browser.tsx`)는 돌리지 않아도 된다. typecheck가 그 파일의 값을 본다.

## Scope

**In scope**

- `packages/memory-agent/src/sessions/message-delivery.ts`
- `packages/memory-agent/src/queue/queue-state.ts`, `queue.ts`, `README.md`
- `packages/memory-agent/src/agent/chat.ts` (`enqueue`와 그 주석만)
- `packages/memory-agent/src/api/app-api/sessions.ts` (주석만)
- `packages/memory-agent/src/index.ts`, `src/tools/definitions.ts` (새 타입을 내보내는 줄)
- `packages/memory-agent/src/db/migrations.ts` (새 단계 하나)
- `packages/memory-agent/tests/chat/run-and-queue.test.ts`, `tests/chat/attachments.test.ts`,
  `tests/golden/driver.ts`, `scenarios.ts`, `rows.ts`, `tests/golden/__golden__/queue.json`과
  `steer.json`(다시 만든 것), 새 파일 `tests/queued-message-delivery-migration.test.ts`
- `apps/agent/app/entry/api.ts`, `queries/mutations/session.ts`, `session/message-queue.ts`,
  `session/message-queue.test.tsx`, `chat/chat-composer.tsx`, `chat/chat-panel.tsx`,
  `chat/chat-panel.browser.tsx`, `chat/queue-panel.tsx`
- `docs/decisions.md` (끝에 항목 하나), `packages/memory-agent/src/sessions/README.md`(`MessageDelivery` 줄),
  `apps/agent/app/entry/queries/mutations/README.md`(`30`), `apps/agent/README.md`(`119`)

**Out of scope (건드리지 않는다)**

- `packages/memory-agent/src/agent/steer-cut.ts`와 `chat.ts`의 `steerCuts`: 답을 끊는 장치의 이름이다.
- `work-trace`의 `steer`/`steered`(`InvocationKind`, 이벤트 종류): 하위 agent에게 말을 거는 다른 기능이다.
- `subagents.ts:269`의 `delivery?: "steered"`.
- 이미 있는 migration 단계의 글자(`2546`, `queueSteerDeliveryMigration`). 단계는 더하기만 한다.
- `DeliveryVia`(`tool_boundary`/`next_turn`): 어떻게 전해졌는가를 적는 다른 값이다.
- 화면의 문구(Lingui 메시지)와 `.po` 파일. 문구는 그대로다.
- `packages/memory-agent/README.md:131`의 steering 설명: 이미 낡은 다른 글이다.
- `apps/agent/app/entry/chat/message.tsx:753`의 주석 "(steered, or at a tool call)": 전해진 방식을 말하는
  글이다.
- `packages/turbovec/**`, `packages/memory-agent/src/memory/native-search/**`: 다른 작업자의 것이다.

## Git workflow

- 이 worktree의 branch에만 commit한다. push, merge, PR 만들기, `main` 건드리기를 하지 않는다.
- commit은 둘이다. 메시지는 아래 Step에 적은 그대로 쓰고, 끝에 빈 줄을 두고
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`을 넣는다.
- commit마다 두 typecheck, 루트 `vp lint`, 고른 테스트가 통과해야 한다.

## Steps

### Step 1: 타입을 정한다

`packages/memory-agent/src/sessions/message-delivery.ts`의 주석 끝 문장을 바꾸고 타입 하나를 더한다.

```ts
/**
 * When a message is handed to a conversation, whoever wrote it: `interrupt` cuts into the run in
 * progress, `wake` starts a run when the conversation is idle, `next_run` waits for a run that
 * starts anyway. The orchestrator's notifications carry one, and so do the user's own waiting
 * messages (decisions.md "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다").
 */
export const MessageDelivery = Schema.Literals(["interrupt", "wake", "next_run"]);
export type MessageDelivery = typeof MessageDelivery.Type;

/**
 * The deliveries a user's waiting message may ask for. The user is waiting for an answer, so it
 * never waits for a run that starts anyway.
 */
export const UserMessageDelivery = MessageDelivery.pick(["interrupt", "wake"]);
export type UserMessageDelivery = typeof UserMessageDelivery.Type;
```

`Schema.Literals`의 `pick`은 이 저장소의 effect 4.1.5에 있다(`Schema.d.ts`의
`pick<const L2 extends ReadonlyArray<L[number]>>(literals: L2): Literals<L2>`). `MessageDelivery`에 없는 값을
넣으면 compile 오류가 난다. 저장소에 `.pick([`을 쓴 선례는 없다. typecheck가 실패하면
`Schema.Literals(["interrupt", "wake"])`로 쓰고 보고에 오류 글자와 함께 적는다.

`UserMessageDelivery`를 `queue-state.ts`가 다시 내보내게 한다(아래 Step 2). 그리고 `queue-state.ts`의 것을
내보내는 두 곳 `index.ts:460-466`과 `tools/definitions.ts:56-64`의 목록에 `UserMessageDelivery`를 더한다.
앱은 `memory-agent/definitions`에서 읽는다.

### Step 2: 큐가 그 타입을 쓴다 (서버)

**2-1. `queue-state.ts`**

```ts
import { UserMessageDelivery } from "../sessions/message-delivery.ts";
export { UserMessageDelivery };
```

`waiting`:

```ts
  /**
   * Goes out at the next tool-call boundary, or as the next turn the server starts when the run
   * completes. `delivery` says whether the message also cut the answer being written
   * (`interrupt`) or waited for it (`wake`).
   */
  waiting: { delivery: UserMessageDelivery },
```

`QueueRequest`:

```ts
  /**
   * wake: the next tool-call boundary, or the next turn once the run completes. interrupt: also
   * cuts the answer being written. The server sends the next turn either way, with no page needed.
   */
  delivery: UserMessageDelivery,
```

**2-2. `queue.ts`**

- `Row`: `steered: Schema.Literals([0, 1])` → `delivery: UserMessageDelivery`.
- `toMessage`: `QueueItemState.waiting({ delivery: row.delivery })`.
- `columns`: `q.steered` → `q.delivery`.
- `setState`: 주석을 "Every change of state, editing included, makes a message one that waits for the
  answer."로, SQL의 `steered = 0`을 `delivery = 'wake'`로.
- `insert`: Request의 `steered` → `delivery: UserMessageDelivery`, SQL의 열 `steered` → `delivery`, 값
  `${row.steered}` → `${row.delivery}`.
- 시작할 때의 UPDATE와 `382` 근처의 UPDATE: `steered = 0` → `delivery = 'wake'`.
- `add`: 넷째 인자를 `delivery: UserMessageDelivery`로 바꾼다.

```ts
    /**
     * Adds a message at the end. One that interrupts takes the waiting messages before it along,
     * since it cannot reach the model ahead of them.
     */
    add: (
      sessionId: string,
      text: string,
      attachmentIds: readonly string[],
      delivery: UserMessageDelivery,
    ) =>
      Effect.gen(function* () {
        const id = yield* crypto.uuidV4();
        const at = yield* now;
        yield* Effect.when(
          sql`
            UPDATE queued_messages SET delivery = 'interrupt'
            WHERE session_id = ${sessionId} AND state = 'waiting'`,
          Effect.succeed(delivery === "interrupt"),
        );
        const row = yield* insert({ id, sessionId, text, attachmentIds, delivery, at });
        return toMessage(row);
      }).pipe(sql.withTransaction),
```

**2-3. `chat.ts`의 `enqueue`**

주석을 바꾼다.

```ts
/**
 * A message written while a run answers. It is delivered at the next tool-call boundary, or,
 * when the answer ends first, as the next turn the server starts, with no page needed.
 * `interrupt` also cuts the answer being written, so it reaches the model at once. With no run
 * answering there is nothing to wait for: the page sends it as a normal turn.
 */
```

본문: `const { text, attachmentIds, delivery } = request;`, `queue.add(sessionId, text, attachmentIds,
delivery)`, `Effect.succeed(delivery === "interrupt")`. 그 위의 주석 "Steering stops the answer where it
is..."의 첫 낱말을 "Interrupting stops the answer where it is, ..."로 바꾼다. `steerCuts`와 `steer.cut`은
그대로 둔다.

**2-4. `api/app-api/sessions.ts:446-450`의 주석**

```ts
/**
 * A message written while a run answers: it goes at the next tool-call boundary, or as the
 * next turn the server starts; `interrupt` also cuts the answer being written. `not_running`
 * means the page sends a normal turn instead.
 */
```

**2-5. migration 단계**

`migrations.ts`에서 `plannerSituationMigration` 정의 뒤에 더한다.

```ts
/**
 * The queue's `steered` flag becomes the delivery every message to a conversation carries
 * (decisions.md "사용자의 대기 메시지가 전달 값 MessageDelivery를 쓴다"): 1 is `interrupt`, 0 is `wake`.
 */
export const queuedMessageDeliveryMigration = `
  ALTER TABLE queued_messages
    ADD COLUMN delivery TEXT NOT NULL DEFAULT 'wake' CHECK (delivery IN ('interrupt', 'wake'));
  UPDATE queued_messages SET delivery = 'interrupt' WHERE steered = 1;
  ALTER TABLE queued_messages DROP COLUMN steered;
`;
```

`migrations` 배열의 끝, `plannerSituationMigration,` 뒤에 `queuedMessageDeliveryMigration,`을 더한다.

같은 표에서 열을 지운 선례가 있다(`migrations.ts:578`, `580`의 `ALTER TABLE queued_messages DROP COLUMN`).
세 문장은 같은 표·색인·트리거를 만든 SQLite 3.54.0에서 통과하는 것을 확인했다. 단계는 `sqlite.exec(step)`으로
한 번에 돈다(`src/db/database.ts:159`).

**2-6. 서버 테스트**

- `tests/chat/run-and-queue.test.ts`: helper의 셋째 인자를 `delivery: UserMessageDelivery`로, 넘기는 객체를
  `{ text, attachmentIds: [], delivery }`로. 부르는 곳의 `"queue"` → `"wake"`, `"steer"` → `"interrupt"`.
  `QueueItemState.waiting({ steered: false })` → `QueueItemState.waiting({ delivery: "wake" })`. 테스트의
  제목과 설명 글("steering cuts the answer…")은 그대로 둔다. `MessageQueue.add`를 바로 부르는 14곳의 넷째
  인자 `false` → `"wake"`. `UserMessageDelivery` 타입은 `../../src/queue/queue-state.ts`에서 import한다(그
  파일이 이미 쓰는 상대 경로의 방식이다).
- `tests/chat/attachments.test.ts:426`: 넷째 인자 `false` → `"wake"`.
- `tests/golden/driver.ts`: SQL의 `steered = 1` → `delivery = 'interrupt'`. `mode: "queue" | "steer"` 세 곳을
  `delivery: UserMessageDelivery`로, 넘기는 객체의 키를 `delivery`로. 타입은
  `../../src/queue/queue-state.ts`에서 import한다.
- `tests/golden/scenarios.ts`: 큐에 넣는 쌍 셋(`106`, `112`, `113`)의 둘째 값 `"queue"` → `"wake"`,
  `"steer"` → `"interrupt"`. `105`와 `108`의 golden 이름은 그대로 둔다.
- `tests/golden/rows.ts:266`: `steered` → `delivery`.
- 새 파일 `tests/queued-message-delivery-migration.test.ts`: 본보기의 머리를 그대로 쓰고, 테스트 하나를 쓴다.
  이름은 `"its step turns the steered flag into the delivery and keeps the rows"`.
  1. `migrations.indexOf(queuedMessageDeliveryMigration)` 앞의 단계를 모두 돌린다.
  2. 프로젝트와 대화를 넣고 `queued_messages`에 행 셋을 넣는다: `('a', 's', 1, 'one', 'waiting', NULL, NULL,
     1, 1, 1)`(steered 1), `('b', ..., 'waiting', ..., 0)`(steered 0), `('c', ..., 'delivered',
     'next_turn', 'run-1', ..., 1)`. 열의 순서는 `INSERT INTO queued_messages (id, session_id, seq, text,
     state, delivered_via, run_id, created_at, updated_at, steered)`로 적는다.
  3. 본보기처럼 foreign keys를 끄고 단계를 돌리고 다시 켠다.
  4. `SELECT id, delivery FROM queued_messages ORDER BY seq`가 `[{ id: "a", delivery: "interrupt" }, { id:
     "b", delivery: "wake" }, { id: "c", delivery: "interrupt" }]`이다.
  5. `SELECT name FROM pragma_table_info('queued_messages')`에 `steered`가 없고 `delivery`가 있다.
  6. `INSERT ... delivery = 'next_run'`인 행을 넣으면 실패한다(CHECK). `expect(() => db.exec(...)).toThrow()`.

**Verify (서버만)**:

```
vp run memory-agent#typecheck        # exit 0
cd packages/memory-agent && vp test run --maxWorkers=4 tests/chat/run-and-queue.test.ts tests/queued-message-delivery-migration.test.ts
```

`agent#typecheck`는 아직 실패한다(앱이 옛 이름을 쓴다). Step 3을 마친 뒤에 commit한다.

### Step 3: 앱이 그 타입을 쓰고, golden을 다시 만든다

- `api.ts`: `memory-agent/definitions`에서 `type UserMessageDelivery`를 import하고(이미 있는 import 목록에
  더한다), `enqueue`의 payload 타입을 `{ text: string; attachmentIds: readonly string[]; delivery:
  UserMessageDelivery }`로.
- `queries/mutations/session.ts`: `mode` → `delivery`(인자, 타입, `api.enqueue`에 넘기는 객체). 타입은
  `UserMessageDelivery`(`../../api`가 내보내지 않으면 `memory-agent/definitions`에서 import한다. 같은 폴더의
  다른 파일이 `memory-agent/definitions`의 타입을 어디서 읽는지 보고 따른다).
- `session/message-queue.ts`: `add`의 셋째 인자 `delivery: UserMessageDelivery`, `enqueue.mutateAsync({ text,
  attachmentIds, delivery })`.
- `chat/chat-composer.tsx`: `onSubmit: (delivery: UserMessageDelivery) => void;`, `onSubmit("queue")` 두 곳 →
  `onSubmit("wake")`, `onSubmit("steer")` → `onSubmit("interrupt")`. 지역 이름 `steerKeys`는 그대로 둔다.
- `chat/chat-panel.tsx`: `255`, `850`의 `mode: "queue" | "steer"` → `delivery: UserMessageDelivery`. `280`,
  `1159`의 넘기는 이름, `414`의 `"queue"` → `"wake"`, `854`의 `mode === "steer"` → `delivery === "interrupt"`,
  `970`의 `mode` → `delivery`. **`1171`의 `move: mode`와 권한·workflow의 `mode`는 다른 것이다. 건드리지
  않는다.** `submit` 안에서 `mode`라는 이름이 전달 값만 가리키는지 그 함수를 끝까지 읽고 바꾼다.
- `chat/queue-panel.tsx`: `waiting: ({ delivery }) => ({ ..., label: delivery === "interrupt" ? msg({...}) :
  null })`. `msg`의 `message`와 `comment`는 글자 하나도 바꾸지 않는다(바꾸면 `.po`가 달라진다).
- `session/message-queue.test.tsx:30`, `chat/chat-panel.browser.tsx:51`: `steered: false` → `delivery: "wake"`.

golden을 다시 만든다.

```
cd packages/memory-agent && vp test run --maxWorkers=4 tests/golden -u
git diff --stat -- packages/memory-agent/tests
```

**기대하는 golden 차이는 하나뿐이다**: 큐 행의 `"steered": 1` → `"delivery": "interrupt"`, `"steered": 0` →
`"delivery": "wake"`(키의 자리는 알파벳 순서라 옮겨진다). 그 밖의 차이(다른 표의 행, 메시지 글, 요청
golden `tests/model/__golden__/**`)가 있으면 STOP이다. `<id-N>` 번호만 밀린 것은 차이로 보지 않는다.

**Verify**:

```
vp run memory-agent#typecheck        # exit 0
vp run agent#typecheck               # exit 0
vp lint                              # exit 0
cd packages/memory-agent && vp test run --maxWorkers=4 <고른 서버 테스트>
cd apps/agent && vp test run app/entry/session/message-queue.test.tsx
rg -n --hidden -g '!.git' -g '!node_modules' '"queue" \| "steer"|steered: (true|false)|\bsteered = [01]' packages/memory-agent/src packages/memory-agent/tests apps/agent/app -g '!*.md' -g '!migrations.ts' -g '!*-migration.test.ts' -g '!work-trace*'
```

마지막 `rg`는 아무것도 찍지 않아야 한다. 이어서 낱말 `steered`가 남은 곳을 본다.

```
rg -nw steered packages/memory-agent/src packages/memory-agent/tests apps/agent/app -g '!*.md' -g '!migrations.ts' -g '!*-migration*.test.ts' -g '!work-trace*' -g '!**/work-trace/**' -g '!**/fixtures/**'
```

찍히는 것이 `agent/steer-cut.ts`(`61-62`의 주석), `agent/chat.ts`(`steerCuts`의 주석 한 줄),
`subagents/subagents.ts`(`delivery?: "steered"`), `apps/agent/app/entry/chat/message.tsx`(주석 한 줄)뿐이어야
한다. 그 밖의 줄이 있으면 고친다.

commit 1: `refactor(queue): 사용자의 대기 메시지가 전달 값 MessageDelivery를 쓴다`

### Step 4: 문서

**4-1. `docs/decisions.md`의 끝에 항목을 더한다.**

```md
## 사용자의 대기 메시지가 전달 값 MessageDelivery를 쓴다 (2026-11-28)

- 계기: 사용자가 "언제 전달하는가"의 값은 앱의 알림과 사용자 메시지가 같이 쓴다고 정했다(2026-11-23,
  "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다"). 사용자 메시지는 같은 뜻을 요청의
  `mode`(`queue`/`steer`), 상태의 `steered`(참/거짓), 열 `queued_messages.steered`(1/0)로 적고 있었다.
- 결정: 셋 모두 `delivery`로 적고 값은 `interrupt`(끊고 바로)와 `wake`(답이 끝나기를 기다렸다가)다. 타입은
  `UserMessageDelivery`이고 `MessageDelivery`의 두 값이다. `next_run`은 없다. 사용자는 답을 기다리고 있어서
  어차피 시작할 run을 기다리게 두지 않는다.
- 코드: 열 `steered`를 `delivery`로 바꿨다(`queuedMessageDeliveryMigration`. 1은 `interrupt`, 0은 `wake`).
- 달라진 동작: 없다. 화면의 문구도 그대로다.
- 그대로 둔 이름: 답을 끊는 장치(`steerCuts`, `SteerCut`), 하위 agent에게 말을 거는 `steer`(Work Trace),
  어떻게 전해졌는가를 적는 `DeliveryVia`.
- 함께 고친 것: 기다리는 메시지는 2026-11-02부터 종류와 상관없이 서버가 다음 턴으로 보낸다. 주석 셋이
  아직 "`queue` 메시지는 페이지가 보낸다"고 적고 있어서 고쳤다.
- 구현: 계획 041.
```

**4-2. `packages/memory-agent/src/queue/README.md`**: `11-12`, `24`, `29`, `36-37`, `43`, `58`의 `steered`와
`mode` 설명을 새 이름과 값으로 고친다(`add(sessionId, text, attachmentIds, delivery)`, `waiting: { delivery }`,
`QueueRequest`의 `delivery: "interrupt" | "wake"`, "`interrupt` 메시지를 `add`하면 … 기존 waiting 행을
`interrupt`로", "`setState`는 … `delivery = 'wake'`로 되돌린다", `43`의 "`steered = 0`으로" → "`delivery =
'wake'`로"). `11`의 "steered 여부와 상관없이"는 "전달 값과 상관없이"로 쓴다. 문장의 나머지는 그대로 둔다.

**4-2b. 앱의 문서 둘**: `apps/agent/app/entry/queries/mutations/README.md:30`의 `mode: "queue" | "steer"` →
`delivery: "interrupt" | "wake"`. `apps/agent/README.md:119`의 "(`queue`/`steer`)" → "(`wake`/`interrupt`)".

**4-3. `packages/memory-agent/src/sessions/README.md`**: `MessageDelivery` 줄에 `UserMessageDelivery`를 한
문장으로 더한다("사용자의 대기 메시지는 이 가운데 interrupt와 wake만 쓴다(`UserMessageDelivery`)"). 그 줄에
"사용자 메시지는 mode로 같은 뜻을 적는다"는 식의 문장이 있으면 지금 사실로 고친다.

**Verify**: 루트에서 `vp lint` exit 0.

commit 2: `docs: 사용자의 대기 메시지가 MessageDelivery를 쓰는 것을 적는다`

## Test plan

- 새 테스트 하나: migration 단계가 `steered`를 `delivery`로 옮기고, 행을 지키고, 다른 값을 거절한다.
- 기존 테스트가 새 이름으로 같은 것을 확인한다: `run-and-queue.test.ts`(끊기, 순서, 서버가 다음 턴을
  보내기), golden `steer`·`queue`.
- 앱: `message-queue.test.tsx`가 새 모양의 상태로 통과한다.

## Done criteria

- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`가 exit 0이다.
- [ ] 고른 서버 테스트와 `apps/agent`의 `message-queue.test.tsx`가 통과한다.
- [ ] Step 3의 마지막 `rg`가 아무것도 찍지 않는다.
- [ ] `rg -n 'queuedMessageDeliveryMigration' packages/memory-agent/src/db/migrations.ts`가 두 줄을 찍는다
      (정의와 배열).
- [ ] golden의 차이가 큐 행의 `steered` → `delivery`뿐이다.
- [ ] `git diff --stat b36471c4..HEAD`의 파일이 모두 "In scope" 안이다. `.po` 파일이 바뀌지 않았다.
- [ ] `docs/decisions.md`의 끝에 새 항목이 있다.

## STOP conditions

- Drift check에서 발췌와 실제 코드의 뜻이 다르다.
- `steered`를 읽어 동작을 가르는 코드가 "Current state"에 적은 곳 밖에 있다(이 계획은 그 값이 화면의
  꼬리표와 golden의 기다림 확인에만 쓰인다고 본다).
- golden에 기대한 것 밖의 차이가 있다.
- `.po` 파일이나 Lingui 메시지가 바뀐다.
- 동작이나 사양을 정해야 하는 일이 나온다. 스스로 정하지 말고 `NEEDS-DECISION: <질문과 선택지>`로 보고한다.

## Maintenance notes

- 사용자 메시지에 "다음 run에"(`next_run`)를 주고 싶어지면 `UserMessageDelivery`에 값을 더하고 열의 CHECK를
  고치는 단계를 더한다. 그때는 `NextDelivery.server`(서버가 곧 보낸다)의 뜻도 같이 봐야 한다.
- `queued_messages`와 `orchestrator_notifications`는 한 표로 합치지 않는다(2026-11-23, 사용자). 이 계획은
  값의 표기만 맞춘다.
- 검토에서 볼 것: `chat-panel.tsx`에서 다른 뜻의 `mode`를 건드리지 않았는가. 화면의 문구가 그대로인가.
