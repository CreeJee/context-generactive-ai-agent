# Plan 047: 판단 대기 함이 승인을 기다리는 Plan을 보인다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
> `apps/agent/app/.server`는 점으로 시작하는 폴더다.
>
> **Drift check (먼저 실행)**:
> `git diff --stat eda0f00d..HEAD -- packages/memory-agent/src/approvals packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/workflow/actions.ts packages/memory-agent/src/workflow/board.ts apps/agent/app/entry/navigation apps/agent/app/entry/api.ts`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW (읽기와 화면의 줄 하나를 더한다. Plan을 승인하는 길은 바꾸지 않는다)
- **Depends on**: 046 (merge됨 `6d8c16bd`)
- **Category**: feature (R2: 실행이 멈춰서 사람을 기다리는 것은 모두 판단 대기 함에 보인다)
- **Planned at**: commit `eda0f00d`, 2026-11-29

## Why this matters

사이드바의 판단 대기 함은 모든 프로젝트에서 사람을 기다리는 것을 모아 보이는 자리다. 지금은 카드 판단, 새 카드
승인, 도구 승인을 보인다.

`ask` 프로젝트에서 Goal을 주면 모델이 Plan을 만들고 멈춘다. 사용자가 그 대화의 "승인하고 실행"을 눌러야
보드가 시작한다(`docs/decisions.md` "처음 Plan의 승인자는 프로젝트 권한 모드가 정한다 (2026-11-22)"). 이
기다림은 그 대화를 열어야만 보인다. 다른 대화나 다른 프로젝트를 보고 있으면 Plan이 기다리는 줄 모른다.

규칙 R2(`plans/consistency-rules.md`)는 실행이 멈춰서 사람을 기다리는 것은 종류와 관계없이 함에 보인다고
정했다. 046이 도구 승인을 넣었고, 이 계획이 승인을 기다리는 Plan을 넣는다. 부작용 불확실 확인은 2026-11-29
결정으로 대상에서 빠졌다. 이 계획에서 다루지 않는다.

## 정한 것 (바꾸지 않는다)

1. "Plan이 승인을 기다린다"의 기준은 그 대화의 "승인하고 실행" 버튼이 눌리는 조건과 같다: 그 대화에 도는
   run이 없고, `workflowActions(state, { running: false }).moves.run`이 `{ allowed: true, intent: "start" }`다.
   프로젝트 권한 모드는 따로 보지 않는다. `auto`·`full`에서는 run이 끝날 때 서버가 Plan을 시작하므로 보통
   남지 않는다. 서버가 다시 떠서 시작하지 못한 Plan은 실제로 사용자를 기다리므로 보이는 것이 맞다.
2. 돌고 있는 보드에서 고친 Plan이 승인을 기다리는 경우도 같은 기준으로 보인다(`intent`가 `"start"`다).
3. `intent`가 `"continue"`인 것("보드에서 이어서 실행")은 넣지 않는다.
4. 함에서는 Plan을 승인하지 않는다. 줄은 "대화 열기"만 가진다. Plan은 읽고 승인하는 것이고, 대화의 워크플로
   막대가 Plan을 펼쳐 보인다. 046이 메인 대화의 도구 승인에 쓴 방식과 같다.
5. 읽는 길은 046의 `GET /api/projects/:project/approvals`를 그대로 쓴다. 응답의 tagged union에 `Plan` case를
   더한다. 새 endpoint, 새 query key, 새 SSE topic을 만들지 않는다. Plan 승인(`moveWorkflow`의 handler)과 run의
   끝은 이미 `run-state`를 보내고, `run-state`는 `project.approvals`를 다시 읽게 한다.
6. union의 이름 `WaitingToolApproval`을 `WaitingApproval`로 바꾼다. Plan은 도구 승인이 아니다. 파일 이름
   `waiting-approvals.ts`, 메서드 이름 `waitingApprovals`, endpoint 경로는 그대로 둔다.
7. 보관한 대화의 것은 보이지 않는다(046과 같다. `sessions.list`가 이미 거른다).

## Current state

### 서버

`packages/memory-agent/src/approvals/waiting-approvals.ts` 전체:

```ts
/** The tool approvals of a project that wait for the user, as the page sees them. Safe to import in the browser. */
import { Schema } from "effect";
import { RelayedApprovalView } from "./relayed-state.ts";

export const WaitingToolApproval = Schema.TaggedUnion({
  /** A conversation's own run stopped on approvals: one entry per run, whatever it asks. */
  Conversation: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    runId: Schema.String,
    /** When the run's earliest waiting request was asked, in milliseconds. */
    requestedAt: Schema.Finite,
    /** The tools the run's waiting requests would call, in the order they were asked. */
    toolNames: Schema.Array(Schema.String),
  },
  /** Delegated work relayed one request to the conversation that started it. */
  Relayed: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    approval: RelayedApprovalView,
  },
});
export type WaitingToolApproval = typeof WaitingToolApproval.Type;
```

`WaitingToolApproval`을 쓰는 파일(2026-11-29 기준 11개): `packages/memory-agent/src/approvals/README.md`,
`src/approvals/waiting-approvals.ts`, `src/index.ts`, `src/api/README.md`, `src/api/app-api/projects.ts`,
`src/tools/definitions.ts`, `src/agent/README.md`, `src/agent/chat.ts`, `apps/agent/app/entry/api.ts`,
`apps/agent/app/entry/navigation/decision-inbox.tsx`, `apps/agent/app/entry/navigation/decision-inbox.test.tsx`.

`packages/memory-agent/src/agent/chat.ts`의 `waitingApprovals` (약 2709줄):

```ts
    waitingApprovals: (projectId: string) =>
      Effect.gen(function* () {
        const listed = yield* sessions.list(projectId);
        const titles = HashMap.fromIterable(
          Iterable.map(listed, (session) => [session.id, session.title] as const),
        );
        const titleOf = (sessionId: string) => Option.getOrNull(HashMap.get(titles, sessionId));
        const ids = listed.map((session) => session.id);
        const asked = yield* runStore.pendingInterruptsOf(ids);
        const conversations = /* ... Conversation case, run 하나가 한 건 ... */;
        const relayedRequests = /* ... Relayed case ... */;
        const askedAt = WaitingToolApproval.match({
          Conversation: ({ requestedAt }) => requestedAt,
          Relayed: ({ approval }) => approval.createdAt,
        });
        return [...conversations, ...relayedRequests].toSorted(
          (left, right) => askedAt(left) - askedAt(right),
        );
      }),
```

같은 파일의 `status`가 대화 하나의 버튼 조건을 만든다(약 2753줄). 이 계획의 기준은 이 식과 같다:

```ts
        const live = yield* liveRuns.get(sessionId);
        // ...
        const workflow = isTruthy(live)
          ? yield* workflows.get(sessionId)
          : yield* workflows.reconcile(sessionId);
        // ...
          actions: workflowActions(workflow, { running: Boolean(live) }),
```

`workflows.get(sessionId)`는 저장된 상태를 읽기만 한다. `workflows.reconcile`은 상태를 고칠 수 있다.
`liveRuns.sessionIds`는 지금 답을 만들고 있는 모든 대화의 id다(`runningSessions: liveRuns.sessionIds`).

`packages/memory-agent/src/workflow/actions.ts`의 `run` 판정:

```ts
const approved = decided(
  goalTransitions.ExecutionApproved(goalState, GoalEvent.ExecutionApproved()),
);
return approved.allowed
  ? { allowed: true, intent: state.plan?.status === "executing" ? "continue" : "start" }
  : approved;
```

`packages/memory-agent/src/workflow/board.ts`의 `Boards.list(projectId)`는 프로젝트의 보관하지 않은 대화 중
끝나지 않은 Plan을 가진 것을 SQL 한 번으로 읽는다. 결과 `ProjectBoard`
(`packages/memory-agent/src/workflow/contracts.ts`)는 `sessionId`, `sessionTitle`,
`plan: { version, status, summary }`, `counts`(열마다 카드 수), `updatedAt`(Plan이 마지막으로 저장된 때, 문자열)을
가진다. `Boards`는 `AgentChat`에 의존하지 않는다(`GoalOrder`, `OutcomeLedger`, `SqlClient`만 쓴다).

### 화면

`apps/agent/app/entry/navigation/decision-inbox.tsx`:

- 함의 수: 프로젝트마다 `decisions.length + Σ boards[].awaitingApproval.length + approvals.length`.
- `ProjectWaitingList`가 `waiting.approvals`를 `Match.valueTags({ Relayed: ..., Conversation: ... })`로 그린다.
- `ConversationApprovalRow`가 이 계획의 새 줄이 따를 본이다:

```tsx
function ConversationApprovalRow({
  waiting,
  onOpenSession,
}: {
  readonly waiting: Extract<WaitingToolApproval, { readonly _tag: "Conversation" }>;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useLingui();
  const sessionTitle = waiting.sessionTitle ?? t`제목 없는 대화`;
  const count = waiting.toolNames.length;
  return (
    <section
      aria-label={t({
        message: `${ph({ sessionTitle })} 도구 승인`,
        comment:
          "Label of a conversation whose run waits for tool approvals; sessionTitle is its title",
      })}
      className="space-y-1.5 rounded-md border p-2"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-foreground">
            <Trans comment="How many tool calls of one conversation wait for approval">
              도구 승인 {count}개
            </Trans>
          </p>
          <p className="truncate">
            {sessionTitle} · {koreanLocalTime(waiting.requestedAt)} · {waiting.toolNames.join(", ")}
          </p>
        </div>
        <OpenSessionButton onOpen={() => onOpenSession(waiting.sessionId)} />
      </div>
    </section>
  );
}
```

### 테스트의 본

- 서버: `packages/memory-agent/tests/workflow/execution.test.ts`. `planned(turns)`가 Goal과 `ready` Plan을
  저장한 대화를 만든다. `"in ask a ready Plan waits for the user's approval"`(약 210줄)이 `ask`에서 Plan이
  기다리는 상태를 만드는 순서다:

```ts
const session = yield * planned([{ text: "The Plan is ready." }]);
yield * env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
yield * runTurn(session.id, `${session.id}-turn`, "Yes, go on");
yield * afterFollowup;
// state.phase === "shaping", state.plan.status === "ready", 보드 없음
yield * env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
yield * waitForBoard(session.board);
```

- 화면: `apps/agent/app/entry/navigation/decision-inbox.test.tsx`. `mountInbox(client, onOpenSession)`,
  `buttonNamed`, `client.setQueryData(projectQueries.approvals(id).queryKey, [...])`. 둘째 테스트(도구 승인을
  세고 보이는 것)가 본이다.

## 저장소의 규칙 (어기면 commit hook이나 검토에서 걸린다)

- `let`, `while`을 쓰지 않는다. Effect v4 표준 방식으로 쓴다. `throw` 대신 typed error.
- tagged union은 `Schema.TaggedUnion`으로 쓴다. `unknown` 타입, lint를 끄는 주석을 쓰지 않는다.
- 줄바꿈만 바꾸는 편집을 하지 않는다. 손대지 않는 코드의 주석을 지우거나 줄이지 않는다.
- 화면의 글은 Lingui 메시지다. 서술문은 합니다체, 질문은 해요체. commit hook이 문구를 검사한다. 검사가 문구를
  거절하면 뜻을 지키며 고치고 보고에 적는다(046에서는 "건"이 거절되어 "개"로 썼다).
- commit은 단계마다, 한국어 conventional commit 메시지로. commit마다 build가 되어야 한다.
  메시지 끝에 `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
- 새 worktree에서는 `vp run agent#typecheck`를 `vp lint`보다 먼저 돌린다.
- 테스트는 손댄 파일만 `--maxWorkers=4`로 돌린다. 전체 suite를 돌리지 않는다.
- push하지 않는다. `main`에 merge하지 않는다.

## Steps

### Step 1 — 이름을 `WaitingApproval`로 바꾼다

위에 적은 11개 파일에서 `WaitingToolApproval`을 `WaitingApproval`로 바꾼다. 다른 것은 바꾸지 않는다.
`waiting-approvals.ts`의 첫 줄 주석과 README의 설명 중 "tool approvals"로만 말한 곳은 Step 2에서 고친다.

**Verify**:

- `rg --hidden -g '!.git' -g '!node_modules' -g '!plans/**' -g '!docs/**' WaitingToolApproval` → 결과 없음.
- `vp run memory-agent#typecheck` → 오류 없음. `vp run agent#typecheck` → 오류 없음.

commit: `refactor(approvals): 기다리는 승인의 타입 이름에서 도구를 뺀다`

### Step 2 — 서버가 승인을 기다리는 Plan을 읽는다

1. `waiting-approvals.ts`의 union에 case를 더한다:

```ts
  /** A conversation's Plan waits for the user to approve it before its board runs it. */
  Plan: {
    sessionId: Schema.String,
    sessionTitle: Schema.NullOr(Schema.String),
    /** When the Plan was last saved, in milliseconds. */
    requestedAt: Schema.Finite,
    planVersion: Schema.Int,
    summary: Schema.String,
    /** How many cards the Plan has. */
    cardCount: Schema.Finite,
  },
```

파일 첫 줄 주석을 "The approvals of a project that wait for the user ..."처럼 도구 승인만 말하지 않게 고친다.

2. `chat.ts`의 `waitingApprovals`에 Plan을 더한다.
   - 후보를 `Boards.list(projectId)`로 좁힌다: `plan.status === "ready"`인 것만. `AgentChat`이 `Boards`를 아직
     쓰지 않으면 다른 서비스처럼 `const boards = yield* Boards;`로 얻고, layer(`src/layers.ts`)에 이미 `Boards`가
     `AgentChat`보다 먼저 제공되는지 확인한다. 순환이 생기거나 layer를 크게 바꿔야 하면 `Boards`를 쓰지 않고
     `listed`의 대화마다 `workflows.get`을 읽는 것으로 대신하고 보고에 적는다. 그때 `requestedAt`·`cardCount`는
     읽은 상태에서 얻는다.
   - 후보마다: 그 대화가 `liveRuns.sessionIds`에 있으면 뺀다. 아니면 `workflows.get(sessionId)`로 상태를 읽고
     `workflowActions(state, { running: false }).moves.run`이 `allowed === true`이고 `intent === "start"`일 때만
     `WaitingApproval.cases.Plan.make({...})`를 만든다. `workflows.reconcile`은 부르지 않는다(읽기가 상태를
     고치면 안 된다).
   - `requestedAt`은 board의 `updatedAt`을 밀리초로 바꾼 값, `cardCount`는 `counts`의 합, `summary`와
     `planVersion`은 board의 `plan`에서 얻는다.
   - `askedAt`의 `match`에 `Plan: ({ requestedAt }) => requestedAt`을 더하고 정렬에 넣는다.
   - 메서드의 주석을 고친다: 도구 승인과 승인을 기다리는 Plan을 함께 돌려준다.
   - 읽기 실패의 처리는 기존 방식(handler의 `Effect.orDie`)을 따른다. 새 오류 타입을 만들지 않는다.

3. `src/api/app-api/projects.ts`의 endpoint 설명 주석, `src/approvals/README.md`, `src/agent/README.md`,
   `src/api/README.md`에서 이 읽기를 "도구 승인"으로만 말한 문장을 고친다.

4. 테스트를 `packages/memory-agent/tests/workflow/execution.test.ts`에 더한다(`planned`를 쓴다):
   - `ask`에서 Plan이 기다리면 `chat.waitingApprovals(env.project.id)`에 그 대화의
     `{ _tag: "Plan", sessionId, summary: "Implement", cardCount: 1 }`가 있다. `chat.moveWorkflow(id, "run")`
     뒤에는 그 대화의 `Plan` 항목이 없다.
   - Goal만 저장하고 Plan이 없는 대화(`started(turns, { goal, plan: null })`)는 `Plan` 항목이 없다.
   - 이 파일의 다른 테스트가 같은 프로젝트를 쓰므로, 결과를 `sessionId`로 걸러서 본다.

**Verify**:

- `vp run memory-agent#typecheck` → 오류 없음.
- `cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts tests/agent/waiting-approvals.test.ts`
  → 모두 통과.

commit: `feat(approvals): 승인을 기다리는 Plan을 프로젝트의 기다리는 승인으로 읽는다`

### Step 3 — 함이 그 Plan을 보인다

`apps/agent/app/entry/navigation/decision-inbox.tsx`:

1. `PlanApprovalRow`를 `ConversationApprovalRow` 옆에 같은 모양으로 더한다.
   - 첫 줄: "Plan 승인" (굵게).
   - 둘째 줄: `{sessionTitle} · {koreanLocalTime(waiting.requestedAt)} · {summary}` 뒤에 카드 수. 카드 수의
     문구는 Lingui `Trans`로 쓰고 문구 검사를 통과하는 말을 고른다(예: "카드 {count}개").
   - `aria-label`: `${sessionTitle} Plan 승인`.
   - 버튼은 `OpenSessionButton` 하나. 승인 버튼은 두지 않는다.
   - 컴포넌트 위 주석에 까닭을 적는다: Plan은 대화에서 읽고 승인하므로 줄은 그 대화로 가게만 한다.
2. `ProjectWaitingList`의 `Match.valueTags`에 `Plan`을 더한다. 순서는 서버가 정한 순서(오래된 순) 그대로다.
3. 함의 수는 `approvals.length`가 이미 세므로 바꾸지 않는다.
4. 함의 설명 글(sheet의 안내 문구)이 기다리는 것의 종류를 늘어놓고 있으면 Plan 승인을 더한다.
5. `vp run agent#i18n:extract`를 돌려 catalog를 맞춘다.

`decision-inbox.test.tsx`에 테스트 하나를 더한다: `projectQueries.approvals("alpha")`에 `Plan` 항목 하나를 넣으면
함의 수가 1 늘고, "Plan 승인" 줄이 보이고, 그 줄의 "대화 열기"가 `onOpenSession("alpha", sessionId)`를 부른다.
그 줄에 승인 버튼이 없음도 확인한다.

**Verify**:

- `vp run agent#typecheck` → 오류 없음.
- `vp run agent#i18n:check` → exit 0.
- `cd apps/agent && vp test run --maxWorkers=4 app/entry/navigation/decision-inbox.test.tsx` → 모두 통과.
- 저장소 루트에서 `vp lint` → 오류 없음.

commit: `feat(inbox): 판단 대기 함이 승인을 기다리는 Plan을 보인다`

### Step 4 — 문서

- `docs/decisions.md` 끝에 항목을 더한다. 제목 "판단 대기 함이 승인을 기다리는 Plan을 보인다 (2026-11-29)".
  "정한 것" 1~7을 줄여 적는다. 남은 것: 메인 대화의 도구 승인과 Plan 승인을 함에서 답하기.
- `apps/agent/app/entry/navigation/README.md`에 함이 보이는 종류로 Plan 승인을 더한다.

commit: `docs: 판단 대기 함의 Plan 승인을 적는다`

## Out of scope (건드리지 않는다)

- Plan을 승인하는 길: `moveWorkflow`, `workflows.move`, `goal-transitions.ts`, `actions.ts`의 판정.
- 대화의 워크플로 막대(`workflow-panel.tsx`)와 "승인하고 실행" 버튼.
- 부작용 불확실 확인(`uncertain-runs.ts`, `uncertain-runs.tsx`, `confirmUncertain`,
  `HumanDecision.UncertainSideEffect`). 따로 없애기로 정했다.
- `GET /api/projects/:project/boards`와 `ProjectBoard`의 모양.
- SSE topic과 `events/query-keys.ts`.
- DB migration. 이 계획은 테이블을 바꾸지 않는다.

## STOP conditions

- `workflowActions`의 `run` 판정이 "Current state"의 발췌와 뜻이 다르다.
- Plan 승인이나 run의 끝이 `run-state`를 보내지 않아서, 함이 승인 뒤에도 그 Plan을 계속 보인다(서버 테스트는
  통과해도 화면이 낡는 경우). 찾으면 고치지 말고 보고한다.
- 이름 바꾸기가 11개 파일 밖으로 번진다(생성된 파일 제외).
- 범위 밖 파일을 고쳐야만 통과한다. 테스트 도우미나 README 한두 개는 고치고 보고에 적는다.
- 사용자의 결정이 필요한 것이 나온다. 스스로 정하지 말고 `NEEDS-DECISION`으로 보고한다. 바깥에 아무것도 보내지
  않는다.

## Done criteria

- [ ] `rg WaitingToolApproval`(plans, docs 제외) 결과 없음.
- [ ] `vp run memory-agent#typecheck`, `vp run agent#typecheck`, 루트 `vp lint`, `vp run agent#i18n:check` 통과.
- [ ] `tests/workflow/execution.test.ts`, `tests/agent/waiting-approvals.test.ts`,
      `app/entry/navigation/decision-inbox.test.tsx` 통과.
- [ ] `git diff --stat main..HEAD`에 범위 밖 source 파일이 없다.
- [ ] commit 넷, 각각 build된다.

## 보고에 적을 것

- 단계마다 돌린 명령과 결과.
- 계획과 다르게 한 것과 까닭(문구, `Boards`를 쓰지 못한 경우 포함).
- 찾았지만 고치지 않은 것.
- 확인하지 못한 것(실제 브라우저의 모양 등).

## Maintenance note

- 뒤의 계획이 메인 대화의 도구 승인과 Plan 승인을 함에서 답하게 한다. 그때 `Plan` case에 Plan의 카드 목록이
  더해질 수 있다.
- R3의 "묻는 경로를 계약 하나로 합치기"가 이 union을 "기다리는 것"의 계약으로 넓힌다. case를 더할 때 `_tag`가
  종류, `sessionId`가 누가 물었는지를 나타내는 모양을 지킨다.
