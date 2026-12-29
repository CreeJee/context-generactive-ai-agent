# 다른 프로그램에서 쓰기

실행 중인 엔진에는 에디터가 ACP로, 다른 에이전트가 MCP로 붙는다. 터미널 명령 `context-agent memory`는 엔진 없이 저장 폴더를 직접 연다.

## 에디터 (ACP)

에디터가 `context-agent acp`를 ACP 에이전트로 띄우게 한다. 엔진이 꺼져 있으면 설치된 실행 파일은 엔진도 함께 켠다. Zed는 `settings.json`에 이렇게 적는다.

```json
{
  "agent_servers": {
    "Context Agent": {
      "command": "context-agent",
      "args": ["acp", "--port", "auto"]
    }
  }
}
```

- `--port auto`는 같은 저장 폴더에서 실행 중인 엔진의 포트를 찾는다. 저장 폴더가 기본값이 아니면 에디터의 환경 변수 `CONTEXT_AGENT_HOME`으로 알려 준다. `--storage <폴더>`는 켜져 있는 엔진을 찾는 데만 쓰이고, 엔진을 새로 켤 때는 전달되지 않는다.
- 저장소에서 개발할 때는 엔진을 먼저 켜고(`vp run dev`) `node <저장소>/packages/memory-agent/bin/context-agent-acp.ts`를 띄운다. 주소가 `http://127.0.0.1:5173`이 아니면 `CONTEXT_AGENT_URL`로 알려 준다.
- 에디터에서 연 폴더는 자동으로 프로젝트가 된다. 파일 시스템의 뿌리, 홈 폴더, 엔진의 저장 폴더는 거절한다.
- 입력창에 `/board`를 보내면 모델 없이 그 대화의 Goal 보드를 보고 고친다. `/board`만 보내면 쓰는 법이 나온다.

## 다른 에이전트 (MCP)

엔진은 Goal, 보드, 기억, 위키, 설정을 다루는 도구를 `http://127.0.0.1:<포트>/mcp`에서 streamable HTTP로 내놓는다. 토큰이 맞고 `Host`가 이 컴퓨터를 가리키는 요청에만 답한다. 엔진은 보통 이 컴퓨터에서만 접속할 수 있다. `--broadcast`로 켜면 다른 기기도 접속할 수 있고, 그때 막아 주는 것은 토큰이다.

Context Agent 앱의 대화에는 앱이 `context-agent`라는 이름으로 직접 붙이므로 할 일이 없다. 다른 MCP 클라이언트에는 저장 폴더의 `mcp-token`에 있는 토큰을 헤더로 넣는다. Claude Code는 이렇게 등록한다.

```bash
claude mcp add --transport http context-agent http://127.0.0.1:5173/mcp \
  --header "Authorization: Bearer $(cat ~/.context-generactive-agent/mcp-token)"
```

- 도구를 언제 쓰는지 알려 주는 skill이 `packages/memory-agent/src/engine-mcp/skills/context-agent-goals`에 있다. 그 에이전트의 skill 폴더(`~/.claude/skills`, `~/.codex/skills`)에 링크한다. `~/.agents/skills`에는 넣지 않는다. 엔진 자신의 대화가 읽는 폴더이고, 그 대화는 보드를 자기 도구로 다룬다.
- 토큰을 바꾸려면 `mcp-token` 파일을 지우고 엔진을 다시 켠 뒤, 등록한 곳의 값도 바꾼다.

## 터미널 (CLI)

```bash
context-agent memory find-memory "메모리 검색 결정" --limit 5
context-agent memory read-evidence <노드 id>
context-agent memory checkpoints list <대화 id>
context-agent memory --help
```

저장소에서 개발할 때는 `node packages/memory-agent/bin/context-agent-cli.ts <명령>`이 같은 일을 한다.

| 명령                                             | 하는 일                                               | 엔진이 켜져 있을 때 |
| ------------------------------------------------ | ----------------------------------------------------- | ------------------- |
| `find-memory`, `read-evidence`, `trace-evidence` | 기억을 찾고, 원문을 읽고, 근거를 거슬러 올라간다      | 된다                |
| `projects`                                       | 등록된 프로젝트의 id, 이름, 폴더를 보인다             | 된다                |
| `import-status`                                  | 가져온 대화와 남은 대화의 수를 보인다                 | 된다                |
| `checkpoints list`, `checkpoints restore`        | 대화가 바꾸기 전의 프로젝트 폴더를 보고 되돌린다      | 된다                |
| `import`                                         | Claude Code와 Codex의 대화를 기억으로 가져와 색인한다 | 거절한다            |
| `compact`                                        | DB 파일의 빈자리를 없애 다시 쓴다                     | 거절한다            |

- 저장 폴더는 `--storage`, `$CONTEXT_AGENT_HOME`, `~/.context-generactive-agent` 순서로 정한다.
- 기억을 읽는 명령의 프로젝트는 `--project-id`, `--project <폴더나 이름>`, 지금 폴더를 품는 가장 깊은 등록 폴더 순서로 정한다. 하나도 맞지 않으면 거절한다. 모르는 채로 모든 프로젝트를 뒤지면 엉뚱한 기억을 근거로 삼기 때문이다.
- 검색은 다른 프로젝트의 기억도 함께 찾는다. `--this-project-only`를 주면 그 프로젝트만 찾는다.
- 결과는 stdout에 JSON 한 줄로 나온다. 거절은 stderr에 `{"error":{"code":…,"detail":…}}` 한 줄과 종료 코드 2로 나온다.
- `import`와 `compact`는 저장 폴더에 쓰므로 엔진과 같은 잠금을 잡고, 엔진이 켜져 있으면 `storage_locked`로 거절한다. 켜져 있는 엔진은 설정에서 가져오기를 켜 두면 새 대화를 스스로 가져온다.
- `import`는 가져온 대화를 해석하지 않는다. 해석은 모델을 부르는 일이라, `--interpret`를 주면 해석할 일로 남겨 두고 엔진이 나중에 처리한다. 임베딩 모델을 받지 못하면 색인만 남기고 성공으로 끝나며, 남은 수는 `unindexed`에 나온다.
- `compact`는 끝날 때까지 파일 크기의 최대 두 배만큼 디스크 여유가 필요하다. 모자라면 파일을 그대로 두고 거절한다.
- `checkpoints restore`는 git이 무시하는 파일, HEAD, 브랜치, index를 건드리지 않는다. 되돌리기 전의 상태를 먼저 남기고 그 key를 `undoKey`로 돌려주므로, 그 key로 다시 되돌릴 수 있다.
- `context-agent`의 첫 인자는 열 폴더다. 이름이 `acp`나 `memory`인 폴더는 `./memory`처럼 적는다.
