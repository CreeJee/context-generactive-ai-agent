# goal-board-client

[Goal 보드](../goal-board/README.md)를 글로 보여 주고 고치는 한 벌의 구현이다. 에디터의 `/board` 명령([acp](../acp/README.md))과 다른 에이전트용 MCP 창구([engine-mcp](../engine-mcp/README.md))가 함께 쓴다.

- 보드에는 앱의 HTTP API로만 닿는다. Goal 태스크의 상태가 무엇을 허락하는지는 API의 핸들러가 정한다. 여기에서 다시 판단하지 않는다. 판단이 둘이면 화면과 도구가 서로 다르게 거절한다.
- Goal 태스크 번호(`#2`)는 보드를 읽은 순간의 순서다. 그 사이 Plan이 바뀌면 다른 Goal 태스크를 가리킬 수 있어서, 보드의 글은 Goal 태스크 id도 함께 보인다. `#` 없이 숫자만 쓰면 그 id를 가진 Goal 태스크가 먼저다.
- 결정에 답할 때는 읽었던 사실의 번호(`factsSeq`)를 함께 보낸다. 그 사이 사실이 바뀌면 API가 거절한다. 옛 상황을 보고 고른 답을 새 상황에 쓰지 않으려는 것이다.
- `requeue`는 열린 결정이 있으면 그 결정에 답하는 것이 된다. `start`는 Plan이 준비 상태면 승인까지 한다.
- Goal 오케스트레이션이 멈췄을 때 `requeue`나 `start`를 하면 Goal 오케스트레이션을 다시 시작한다.
- API가 거절한 것(`BoardChangeRefused`)과 API에 닿지 못한 것(`AppRequestFailed`)을 구분한다. 닿지 못했을 때는 바뀌었는지 알 수 없다.
