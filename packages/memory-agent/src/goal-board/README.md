# goal-board

## Overview

`packages/memory-agent/src/goal-board`는 앱 페이지 밖에서 대화의 Goal 보드를 읽고 고치는 한 벌의 구현입니다. ACP 브리지의 `/board` 명령(`acp/board-command.ts`)과 엔진의 MCP 창구가 이것을 같이 씁니다. 둘 다 앱의 HTTP API(`acp/app-api.ts`의 `AppApi`)로만 보드에 닿으므로, 카드의 열이 무엇을 허락하는지와 보드가 바뀌었다고 누구에게 알리는지는 앱의 핸들러 한 곳에 남습니다. 엔진 웹 보드가 하는 일은 모두 여기에 있습니다(`docs/decisions.md` "보드 편집 도구가 웹 보드의 일을 모두 한다").

## Interface

- `goalBoard(api)` — `{ read(sessionId), goals(sessionId), change(sessionId, change), answer(sessionId, reply) }`. `api`는 `GoalBoardApi`(`AppApi`의 `projects`, `projectBoards`, `board`, `kanban`, `decisions`, `editBoard`, `boardIntent`, `answerDecision`, `changeWorkflow`, `startKanban`, `restartKanbanLoop`, `rerunUnjudgedChecks`, `setGoalDependencies`, `retargetKanban`, `moveGoal`)입니다.
  - `read`는 `GET /api/sessions/:id/board`, `GET /api/sessions/:id/kanban`, `GET /api/sessions/:id/decisions`를 함께 읽어 `GoalBoard`를 돌려줍니다.
  - `goals`는 프로젝트마다 `GET /api/projects/:id/boards`를 읽어 이 대화의 열린 Plan이 있는 프로젝트를 찾고, 그 프로젝트의 열린 Plan을 Goal 순서로 `ProjectGoals`(`{ projectId, goals: ProjectGoal[] }`)에 담습니다. 어느 목록에도 없으면(끝났거나 닫힌 Plan, 보관한 대화) `plan_not_listed`입니다.
  - `change`는 바꾸기 전의 보드를 읽어 카드와 다른 Goal의 이름을 풀고, 앱에 요청을 보낸 뒤, 보드를 다시 읽어 `BoardChanged`를 돌려줍니다.
  - `answer`는 열린 판단 하나에 답합니다. 보드를 읽어 판단과 답을 확인하고, 앱에 답을 보낸 뒤, 다시 읽어 `DecisionAnswered`를 돌려줍니다.
- `GoalBoard` — `{ plan, kanbanActive, running, cards, decisions }`.
  - `running`은 칸반으로 돌 때만 있습니다(`RunningBoard`): `loopStopped`(멈춘 루프, `restart`가 다시 돌림), `paused`, `unjudgedCards`(판정 없이 끝난 카드 검증, `recheck`가 다시 검증), `unjudgedOutcomes`(판정 없이 끝난 결과, `recheck`가 다시 검증), `targetBranch`, `otherGoals`(프로젝트의 다른 칸반 Goal과 이 Goal이 기다리는지 `waitedFor`), `dependsOn`(기다리는 Goal instance).
  - `decisions`는 사람을 기다리는 판단(`ShownDecision`)입니다: `request`(요청 id), `card`(카드 id, Goal 전체의 판단이면 null), `kind`(`DecisionKind`, 오케스트레이터가 본 사실 포함), `factsChanged`, `choices`(고를 수 있는 답. 보호 브랜치 merge의 `create_pr`는 gh가 있을 때만), 그리고 답할 때 쓰는 `goalInstanceId`, `factsSeq`.
- `ShownCard` — `{ number, id, title, description, status, dependsOn, acceptanceCriteria, boundaries?, risk?, requiredEvidence?, developerDecision?, held, awaitingApproval }`. `number`는 Plan 안의 자리(1부터)이고 보드 글과 명령이 카드를 가리키는 번호입니다. `cardNamed(board, name)`은 이름이 가리키는 카드입니다(dual).
- `BoardChange` — 바꿀 것 하나. 모델이 보내는 모양 그대로 `action` 키를 씁니다(`_tag`를 쓰지 않음).
  - 카드: `hold`, `release`, `requeue`, `approve`, `cancel`(`{ card }`), `move`(`{ card, to }`, `card`가 같은 열의 `to` 카드 자리로), `add`(`{ title, description?, acceptanceCriteria?, dependsOn?, boundaries?, risk?, requiredEvidence?, developerDecision? }`, Plan 끝에), `edit`(`{ card, ...add의 필드 }`, 준 필드만 바꾸고 `boundaries`·`risk`·`requiredEvidence`·`developerDecision`은 null이면 지움), `transfer`(`{ card, to }`, 같은 프로젝트의 다른 대화 Plan 끝으로).
  - Plan과 보드: `close`, `start`, `restart`, `recheck`, `retarget`, `pause`·`resume`(Goal 일시 중지·재개, `Control`), `wait`·`unwait`(`{ goal }`, 다른 대화의 Goal이 먼저 merge되기를 기다리거나 그만 기다림), `order`(`{ before }`, 프로젝트의 Goal 순서에서 그 대화의 Goal 앞으로, null이면 맨 뒤로).
  - 제목은 앞뒤 공백을 지우고 빈 제목은 받지 않습니다.
- `DecisionReply` — `{ decision, choice }`. `decision`은 요청 id, 카드 이름, 또는 Goal 전체의 판단이면 `goal`입니다.
- `BoardChanged` — `{ card, now, requested, other, board }`. `card`는 바꾸기 전의 그 카드(카드를 가리키지 않는 변경은 없음), `now`는 바꾼 뒤의 그 카드(`add`는 새 카드, 보드를 떠났으면 없음), `requested`는 에이전트가 일하는 카드라 앱이 바로 바꾸지 않고 요청으로 남겼다는 뜻(202 `Requested`), `other`는 변경이 가리킨 다른 대화의 Goal(`transfer`, `wait`, `unwait`, `order`)입니다.
- `DecisionAnswered` — `{ decision, card, now, board }`. 답한 판단, 그 카드의 답하기 전과 뒤(Goal 전체의 판단이면 없음), 보드입니다.
- `BoardChangeRefused` — `{ reason, card?, conversation?, decision?, choices? }`. 앱이 거절한 코드(`not_kanban`, `card_not_blocked`, `reorder_across_columns`, `plan_not_executing`, `facts_changed` 등) 또는 이 모듈의 거절입니다: Plan이 없으면 `plan_missing`, 보드에 없는 카드 이름이면 `card_not_found`와 `card`, 가리킬 다른 Goal이 없으면 `conversation_not_found`와 `conversation`, requeue할 카드에 RetryExhausted가 아닌 판단이 열려 있으면 `decision_pending`, 열린 판단이 없으면 `decision_not_found`와 `decision`, 그 판단이 받지 않는 답이면 `choice_invalid`와 `choices`, 필드 없는 `edit`이면 `nothing_to_change`, 프로젝트의 열린 Plan에 없으면 `plan_not_listed`입니다.

- Goal 7 필드: 카드는 `loopFacts`로 `failures`, `notBefore`, `stop`, `commitSha`(통합 커밋, 통합 전 null)를 더 담고, `RunningBoard`는 `goalInstanceId`, `mode`, `plannerStalled`, `waitingOn`, `allHeld`, `merge`, `goalCheck`, `dependsOn`을 담습니다. 엔진 MCP는 이 `GoalBoard`로 `read_goal_board`(`view: "summary"` 요약 뷰), `wait_goal_board`(깨움 사유), `start_goal`(`stageOnly`), 하나의 `change_goal_board`(통합 `requeue`, Plan 전 `hold`·`release`, ready Plan을 승인하는 `start`, `pause`·`resume`)를 만듭니다(`../engine-mcp/README.md`).

## Invariants

- 카드 이름은 `#2`(두 번째 카드), 카드 id, 또는 숫자만 쓴 이름입니다. 숫자만 쓴 이름은 같은 id의 카드가 먼저이고, 없으면 그 자리의 카드입니다. `#`이 붙으면 늘 자리입니다.
- 다른 대화의 Goal은 대화 id나, 그 id로 시작하는 네 글자 이상의 글로 가리킵니다. 시작하는 글은 맞는 대화가 하나일 때만 씁니다. 이 대화 자신은 가리킬 수 없습니다. `transfer`와 `order`는 프로젝트의 열린 Plan(`goals`) 가운데서, `wait`과 `unwait`은 칸반 보드의 `running.otherGoals` 가운데서 찾습니다. 보드가 칸반으로 돌지 않으면 `wait`과 `unwait`은 앱에 묻지 않고 `not_kanban`입니다.
- 번호는 읽은 순간의 Plan 순서입니다. 그사이 Plan이 바뀌면 다른 카드를 가리킬 수 있으므로, 보드 글은 카드 id를 함께 보입니다.
- 바꾸는 요청은 웹 보드와 같은 길로 갑니다. `add`, `edit`, `close`는 `BoardEdit`(`POST /api/sessions/:id/board`의 `AddCard`, `EditCard`, `ClosePlan`), 카드의 나머지는 `BoardIntent`(`POST /api/sessions/:id/kanban`의 `Hold`, `Release`, `Requeue`, `Approve`, `Cancel`, `move`는 `Reorder`, `transfer`는 `Transfer`), 보드 명령은 같은 경로의 `KanbanCommand`(`Start`, `RestartLoop`, `RecheckChecks`, `Retarget`, `wait`·`unwait`은 바뀐 목록 전체의 `SetDependencies`; `0.11.4` 호환용 `RecheckOutcomes` 별칭도 서버가 수락), `order`는 `POST /api/projects/:id/kanban`의 `MoveGoal`, 답은 `POST /api/sessions/:id/decisions/:requestId`입니다. 작성자는 앱이 사람(`User`)으로 적습니다.
- `edit`은 늘 `EditCard`로 보냅니다. 에이전트가 일하는 카드(in_progress)의 변경은 앱이 요청으로 남깁니다(웹 보드의 변경 요청 `ChangeRequest`와 같은 결과). 카드 상태를 여기서 다시 판단하지 않습니다.
- `requeue`: 카드에 열린 판단이 RetryExhausted면 그 판단에 `requeue`로 답하고, 다른 종류의 열린 판단이 있으면 `decision_pending`(`card`, `decision`)으로 거절하며, 없으면 `BoardIntent.Requeue`를 보냅니다. `start`: Plan이 ready면 `Move run`(Plan 승인, 칸반 시작, stageOnly 해제), 아니면 `KanbanCommand.Start`. `requeue`나 `start` 전에 읽은 보드의 `running.loopStopped`가 true였으면 뒤에 `RestartLoop`을 보냅니다. `pause`·`resume`은 `/api/sessions/:id`의 `SessionChange.Control`입니다.
- `hold`·`release`는 칸반 보드가 없어도 draft나 ready Plan의 backlog/ready 카드에 됩니다(앱의 `KanbanBoardActions`가 `Workflows.holdCard`로). executing Plan은 칸반 보드가 있어야 합니다.
- 답은 고르기 전에 확인합니다. 판단이 받는 답(`choices`)이 아니면 앱에 보내지 않고 `choice_invalid`입니다. 보낼 때는 방금 읽은 사실(`factsSeq`)에 답하므로, 그사이 사실이 바뀌면 앱이 `facts_changed`로 거절합니다.
- 앱이 거절한 요청(`RequestRejected`)만 `BoardChangeRefused`가 됩니다. 앱에 닿지 못했거나 답을 읽지 못한 것은 `AppRequestFailed`로 남습니다.
- 이 모듈은 저장소를 갖지 않고 앱의 규칙을 다시 구현하지 않습니다. 카드 열의 판단과 거절은 앱의 `KanbanBoardActions`, `Workflows.editBoard`, `DeveloperDecisions`, `KanbanOrchestrator`, `ProjectScheduler`가 합니다.

## Side Effects

- 네트워크: `GoalBoardApi`를 거쳐 앱 API를 부릅니다. 읽기는 셋, 바꾸기와 답하기는 읽기 셋, 요청 하나, 다시 읽기 셋입니다. `transfer`, `order`, `goals`는 프로젝트 목록과 프로젝트마다 보드 목록을 더 읽습니다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp test run tests/agents/acp-bridge.test.ts -t board` (`packages/memory-agent`에서)
- Run: `vp test run tests/agents/engine-mcp.test.ts` (`packages/memory-agent`에서)
