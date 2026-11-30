# Plan 048: Chat 모드인 대화의 Plan은 판단 대기 함에 보이지 않는다

> **Executor instructions**: 이 계획을 단계 순서대로 따른다. 단계마다 Verify 명령을 돌려 기대한 결과를
> 확인한 뒤 다음 단계로 간다. "STOP conditions"에 해당하면 멈추고 보고한다. 임의로 풀지 않는다.
> `plans/README.md`는 고치지 않는다(검토자가 표를 관리한다).
>
> **이 저장소에서 찾을 때는 언제나 `rg --hidden -g '!.git' -g '!node_modules' -g '!**/fixtures/**'`를 쓴다.**
>
> **Drift check (먼저 실행)**:
> `git diff --stat f68269e6..HEAD -- packages/memory-agent/src/agent/chat.ts packages/memory-agent/src/approvals packages/memory-agent/tests/workflow/execution.test.ts`
> 바뀐 파일이 있으면 "Current state"의 발췌와 실제 코드를 비교한다. 뜻이 다르면 STOP이다. 공백과 몇 줄의 번호
> 차이는 다른 것으로 보지 않는다.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW (읽기의 조건 하나를 더한다. 대화의 프롬프트, 저장된 대화, 도구 목록은 건드리지 않는다)
- **Depends on**: 047 (merge됨 `1a1ef58c`)
- **Category**: fix (047 검토에서 찾은 것)
- **Planned at**: commit `f68269e6`, 2026-11-30

## Why this matters

047로 판단 대기 함이 승인을 기다리는 Plan을 보인다. 줄은 "대화 열기"만 가진다. 사용자는 그 대화의 워크플로
막대에서 Plan을 읽고 "승인하고 실행"을 누른다.

Plan이 `ready`인 대화의 입력창 모드를 사용자가 Chat으로 바꾸면 이렇게 된다.

- 함에는 "Plan 승인" 줄이 그대로 보인다. 서버의 조건이 모드(`phase`)를 보지 않기 때문이다.
- "대화 열기"로 가면 Plan도 버튼도 없다. 워크플로 막대는 Chat 모드에서 그려지지 않는다
  (`apps/agent/app/entry/chat/workflow-panel.tsx`의 `if (state === null || state.phase === "chat") return null;`).

함은 "지금 답할 수 있는 것"을 보이는 자리다. 사용자가 정한 것(2026-11-30): Chat 모드인 대화의 Plan은 함에서
뺀다. 사용자가 스스로 Chat으로 돌린 것이므로 Plan을 미뤄 둔 것으로 본다.

잃는 것은 없다. 모드 전환은 저장된 상태의 `phase`만 바꾸고 Goal과 Plan은 그대로 둔다
(`packages/memory-agent/src/workflow/goal-transitions.ts`의 `Navigated`). 사용자가 Goal 모드로 돌아오면
`phase`가 `shaping`이 되고 같은 Plan이 함에 다시 나타난다. 모드 전환의 API 경로는 `run-state` 이벤트를
보내고(`apps/agent/app/.server/api/sessions.ts`), 화면은 `run-state`에 함의 승인 읽기를 다시 한다
(`apps/agent/app/entry/events/query-keys.ts`). 화면 쪽은 고칠 것이 없다.

## 정한 것 (바꾸지 않는다)

1. 조건은 서버의 읽기에만 더한다: 저장된 상태의 `phase`가 `"chat"`이면 그 대화의 Plan은 목록에 없다.
2. 화면, API 모양, `WaitingApproval` union, 이벤트는 바꾸지 않는다.
3. `workflowActions`와 `goal-transitions.ts`는 바꾸지 않는다. Chat 모드에서도 `run` 이동이 허락되는 규칙은
   그대로다. 이 계획은 함의 목록만 고친다.
4. 읽기는 상태를 고치지 않는다. `workflows.get`만 쓰고 `workflows.reconcile`은 부르지 않는다.

## Current state

`packages/memory-agent/src/agent/chat.ts`의 `waitingApprovals` 안(2744행 근처):

```ts
        // The same condition as the conversation's "approve and run" button: no run of its own,
        // and the run move would start the Plan. Only read: a list must not repair a state. Only
        // the conversations listed above, so every entry names its conversation the same way.
        const running = HashSet.fromIterable(yield* liveRuns.sessionIds);
        const readyBoards = (yield* boards.list(projectId)).filter(
          (board) =>
            board.plan.status === "ready" &&
            HashMap.has(titles, board.sessionId) &&
            !HashSet.has(running, board.sessionId),
        );
        // One conversation's unreadable state leaves that Plan out, not the whole list.
        const plans = (yield* Effect.forEach(readyBoards, (board) =>
          Effect.map(workflows.get(board.sessionId), (state): readonly WaitingApproval[] => {
            const run = workflowActions(state, { running: false }).moves.run;
            return run.allowed && run.intent === "start"
              ? [
                  WaitingApproval.cases.Plan.make({
```

`packages/memory-agent/tests/workflow/execution.test.ts`의 테스트
`"a Plan that waits for approval is among the project's waiting approvals"`(227행 근처):

```ts
const session = yield * planned([{ text: "The Plan is ready." }]);
yield * env.use(Effect.flatMap(Workflows, (workflows) => workflows.move(session.id, "goal")));
yield * runTurn(session.id, `${session.id}-turn`, "Yes, go on");
yield * afterFollowup;
expect(yield * waitingPlans(session.id)).toEqual([
  expect.objectContaining({ _tag: "Plan", summary: "Implement", cardCount: 1 }),
]);
// A conversation with a Goal and no Plan has nothing to approve.
const unplanned = yield * started([], { goal, plan: null });
expect(yield * waitingPlans(unplanned.id)).toEqual([]);
yield * env.use(Effect.flatMap(AgentChat, (chat) => chat.moveWorkflow(session.id, "run")));
```

## 이 저장소의 규칙 (지킨다)

- `let`, `while`, `throw`, `unknown`, lint-disable 주석을 쓰지 않는다. 줄바꿈만 바꾸는 편집을 하지 않는다.
- 주석은 영어로, 지금의 코드가 왜 그런지만 쓴다. 변경 이력을 주석에 쓰지 않는다.
- 문서(`docs/decisions.md`, README)는 한국어 평서문으로 쓴다. 새로 만든 말을 쓰지 않는다.
- commit 메시지는 한국어 conventional commit이다. 끝에 다음 줄을 붙인다:
  `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`
- push하지 않는다. merge하지 않는다.

## Steps

### Step 1: 서버 조건, 테스트, 문서를 한 commit으로

1. `chat.ts`의 `plans`를 만드는 곳에서 조건에 `state.phase !== "chat"`을 더한다.

   ```ts
   return state.phase !== "chat" && run.allowed && run.intent === "start";
   ```

   위의 영어 주석("The same condition as the conversation's "approve and run" button …")에 Chat 모드인 대화는
   그 버튼을 보이지 않는다는 뜻을 한 문장으로 더한다. 기존 문장은 지우지 않는다.

2. 위 테스트에 왕복을 더한다. `unplanned` 확인 뒤, `moveWorkflow(session.id, "run")` 앞에 넣는다.

   - `chat.moveWorkflow(session.id, "chat")` 뒤에 `waitingPlans(session.id)`가 `[]`다.
   - `chat.moveWorkflow(session.id, "goal")` 뒤에 `waitingPlans(session.id)`가 다시 같은 Plan 하나다
     (`summary: "Implement"`, `cardCount: 1`).

   `moveWorkflow`는 그 테스트의 마지막 줄이 쓰는 방식 그대로 부른다(`env.use(Effect.flatMap(AgentChat, …))`).
   영어 주석 한 줄로 뜻을 적는다(Chat 모드로 돌린 대화는 승인 버튼을 보이지 않고, 돌아오면 같은 Plan이
   기다린다).

3. `docs/decisions.md`의 "판단 대기 함이 승인을 기다리는 Plan을 보인다 (2026-11-29)" 항목에서
   "- 보관한 대화의 것은 보이지 않는다." 줄 바로 뒤에 한 항목을 더한다.

   ```md
   - Chat 모드로 돌린 대화의 것은 보이지 않는다 (2026-11-30). 그 대화의 워크플로 막대가 Chat 모드에서는
     보이지 않아 "대화 열기"로 가도 승인할 수 없기 때문이다. 모드 전환은 Goal과 Plan을 그대로 두므로 Goal
     모드로 돌아오면 같은 Plan이 다시 보인다.
   ```

4. `packages/memory-agent/src/agent/README.md`의 `AgentChat.waitingApprovals(projectId)` 줄이 Plan의 기준을
   적고 있으면 "Chat 모드인 대화의 Plan은 빠진다"를 그 줄에 더한다. 기준을 적지 않으면 그대로 둔다.

**Verify**:

```sh
vp run memory-agent#typecheck
vp lint          # 저장소 루트에서
cd packages/memory-agent && vp test run --maxWorkers=4 tests/workflow/execution.test.ts
```

새 worktree에서는 서버 테스트 전에 `vp run turbovec#build`가 필요하다. typecheck와 lint는 exit 0, 테스트는 모두
통과한다. `tests/workflow/provider-retry.test.ts`는 이 계획과 관계없이 부하에서 흔들리는 것으로 알려져 있다.
이 계획에서는 돌리지 않는다.

**Commit**: `fix(inbox): Chat 모드인 대화의 Plan은 판단 대기 함에 보이지 않는다`

## Scope

- **In**: `packages/memory-agent/src/agent/chat.ts`(위 한 곳), `packages/memory-agent/tests/workflow/execution.test.ts`(위 테스트), `docs/decisions.md`(위 항목), `packages/memory-agent/src/agent/README.md`(해당할 때).
- **Out**: `apps/agent/**`, `packages/memory-agent/src/workflow/**`, `packages/memory-agent/src/approvals/**`, `plans/**`.
  실행 중인 Goal을 Chat으로 갔다가 돌아오면 `phase`가 `shaping`이 되는 것은 이 계획에서 다루지 않는다.

## Done criteria

- `rg -n 'state.phase !== "chat"' packages/memory-agent/src/agent/chat.ts`가 `waitingApprovals` 안의 한 줄을 낸다.
- 위 Verify 명령이 모두 통과한다.
- `git diff --stat f68269e6..HEAD`가 Scope의 In에 있는 파일만 보인다.
- commit은 하나다.

## STOP conditions

- 테스트에서 `moveWorkflow(session.id, "chat")`이 거절된다(예: `run_in_progress`). 기다림을 임의로 늘리지 말고
  보고한다.
- Goal 모드로 돌아온 뒤 Plan이 다시 나타나지 않는다. 이 계획의 전제(왕복은 Plan을 그대로 둔다)가 틀린 것이므로
  고치지 말고 보고한다.
- Scope 밖의 파일을 고쳐야만 통과한다.

## Report back

commit hash, Verify 명령의 결과(통과한 테스트 수), 계획과 달리 한 것, 확인하지 못한 것.
