# goal-board

Goal 보드를 글로 보여 주고 고치는 한 벌의 구현이다. 에디터의 `/board` 명령([acp](../acp/README.md))과 다른 에이전트용 MCP 창구([engine-mcp](../engine-mcp/README.md))가 함께 쓴다.

- 보드에는 앱의 HTTP API로만 닿는다. 카드의 상태가 무엇을 허락하는지는 API의 핸들러가 정한다. 여기에서 다시 판단하지 않는다. 판단이 둘이면 화면과 도구가 서로 다르게 거절한다.
- 카드 번호(`#2`)는 보드를 읽은 순간의 순서다. 그 사이 Plan이 바뀌면 다른 카드를 가리킬 수 있어서, 보드의 글은 카드 id도 함께 보인다. `#` 없이 숫자만 쓰면 그 id를 가진 카드가 먼저다.
- 결정에 답할 때는 읽었던 사실의 번호(`factsSeq`)를 함께 보낸다. 그 사이 사실이 바뀌면 API가 거절한다. 옛 상황을 보고 고른 답을 새 상황에 쓰지 않으려는 것이다.
- `requeue`는 열린 결정이 있으면 그 결정에 답하는 것이 된다. `start`는 Plan이 준비 상태면 승인까지 한다.
- 실행 루프가 멈춘 보드에서 `requeue`나 `start`를 하면 루프도 다시 시작한다.
- API가 거절한 것(`BoardChangeRefused`)과 API에 닿지 못한 것(`AppRequestFailed`)을 구분한다. 닿지 못했을 때는 바뀌었는지 알 수 없다.
- 판정 없이 끝난 검증을 다시 하는 요청은 코드에서 `RerunUnjudgedVerifications`이고, 통신에서는 0.11.4의 이름 `RecheckOutcomes`로 오간다.
