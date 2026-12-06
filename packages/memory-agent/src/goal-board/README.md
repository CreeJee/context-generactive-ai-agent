# goal-board

## Overview

`packages/memory-agent/src/goal-board`는 앱 페이지 밖에서 대화의 Goal 보드를 읽고 고치는 한 벌의 구현입니다. ACP 브리지의 `/board` 명령(`acp/board-command.ts`)과 엔진의 MCP 창구가 이것을 같이 씁니다. 둘 다 앱의 HTTP API(`acp/app-api.ts`의 `AppApi`)로만 보드에 닿으므로, 카드의 열이 무엇을 허락하는지와 보드가 바뀌었다고 누구에게 알리는지는 앱의 핸들러 한 곳에 남습니다.

## Interface

- `goalBoard(api)` — `{ read(sessionId), change(sessionId, change) }`. `api`는 `GoalBoardApi`(`AppApi`의 `board`, `kanban`, `editBoard`, `boardIntent`)입니다.
  - `read`는 `GET /api/sessions/:id/board`와 `GET /api/sessions/:id/kanban`을 함께 읽어 `GoalBoard`를 돌려줍니다.
  - `change`는 바꾸기 전의 보드를 읽어 카드 이름을 풀고, 앱에 요청을 보낸 뒤, 보드를 다시 읽어 `BoardChanged`를 돌려줍니다.
- `GoalBoard` — `{ plan: { version, status, summary } | null, kanbanActive, cards: ShownCard[] }`.
- `ShownCard` — `{ number, id, title, description, status, dependsOn, held, awaitingApproval }`. `number`는 Plan 안의 자리(1부터)이고 보드 글과 명령이 카드를 가리키는 번호입니다.
- `BoardChange` — 바꿀 것 하나. 모델이 보내는 모양 그대로 `action` 키를 씁니다(`_tag`를 쓰지 않음).
  - `hold`, `release`, `requeue`, `approve`, `cancel`: `{ card }`
  - `move`: `{ card, to }`. `card`가 같은 열의 `to` 카드 자리로 갑니다
  - `add`: `{ title, description? }`. Plan 끝에 더합니다. 제목은 앞뒤 공백을 지우고 빈 제목은 받지 않습니다
- `BoardChanged` — `{ card, now, requested, board }`. `card`는 바꾸기 전의 그 카드(`add`는 없음), `now`는 바꾼 뒤의 그 카드(`add`는 새 카드, 보드를 떠났으면 없음), `requested`는 에이전트가 일하는 카드라 앱이 바로 바꾸지 않고 요청으로 남겼다는 뜻입니다(202 `Requested`).
- `BoardChangeRefused` — `{ reason, card? }`. 앱이 거절한 코드(`not_kanban`, `card_not_blocked`, `reorder_across_columns` 등), Plan이 없으면 `plan_missing`, 보드에 없는 카드 이름이면 `card_not_found`와 그 이름입니다.

## Invariants

- 카드 이름은 `#2`(두 번째 카드), 카드 id, 또는 숫자만 쓴 이름입니다. 숫자만 쓴 이름은 같은 id의 카드가 먼저이고, 없으면 그 자리의 카드입니다. `#`이 붙으면 늘 자리입니다.
- 번호는 읽은 순간의 Plan 순서입니다. 그사이 Plan이 바뀌면 다른 카드를 가리킬 수 있으므로, 보드 글은 카드 id를 함께 보입니다.
- 바꾸는 요청은 웹 보드와 같은 길로 갑니다. `add`는 `BoardEdit.AddCard`(`POST /api/sessions/:id/board`), 나머지는 `BoardIntent`(`POST /api/sessions/:id/kanban`: `Hold`, `Release`, `Requeue`, `Approve`, `Cancel`, `move`는 `Reorder`)입니다. 작성자는 앱이 사람(`User`)으로 적습니다.
- 앱이 거절한 요청(`RequestRejected`)만 `BoardChangeRefused`가 됩니다. 앱에 닿지 못했거나 답을 읽지 못한 것은 `AppRequestFailed`로 남습니다.
- 이 모듈은 저장소를 갖지 않고 앱의 규칙을 다시 구현하지 않습니다. 카드 열의 판단과 거절은 앱의 `KanbanBoardActions`와 `Workflows.editBoard`가 합니다.

## Side Effects

- 네트워크: `GoalBoardApi`를 거쳐 앱 API를 부릅니다. 읽기 둘, 바꾸기 하나, 바꾼 뒤 읽기 둘입니다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp test run tests/agents/acp-bridge.test.ts -t board` (`packages/memory-agent`에서)
