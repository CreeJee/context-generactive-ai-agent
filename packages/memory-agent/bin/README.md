# bin

저장소에서 바로 실행하는 CLI 진입점 두 개입니다. 실행 파일에서는 `context-agent acp`와 `context-agent memory`가 같은 일을 합니다.

- `context-agent-acp.ts` — 에디터용 ACP 에이전트. stdin/stdout으로 ACP를 주고받고, 일은 실행 중인 엔진의 HTTP API(`CONTEXT_AGENT_URL`, 없으면 `defaultEngineUrl`)에 넘깁니다. 엔진이 먼저 떠 있어야 합니다.
- `context-agent-cli.ts` — 엔진을 띄우지 않고 저장소의 메모리를 다루는 CLI. 명령은 `src/cli/commands.ts`가 정합니다.

stdout은 ACP 프로토콜 채널이거나 CLI의 JSON 결과입니다. 로그는 모두 stderr로 보냅니다.
