# apps/agent

context-agent 엔진의 서버다. HTTP API(`/api/*`), 다른 에이전트가 쓰는 MCP 창구(`/mcp`), 엔진 상태 페이지(`/`), 문제 제보 페이지(`/report`)와 실행 파일 패키징을 맡는다. 엔진의 로직은 [memory-agent](../../packages/memory-agent/README.md)에 있고, 대화와 Goal 보드와 설정 화면은 Context Agent 앱에 있다.

## 개발 서버

```bash
vp install
vp run agent#dev
```

backend(`127.0.0.1:5180`)는 한 번 빌드해서 HMR 없이 띄우고, 페이지(`localhost:5173`)만 HMR로 띄운다. 페이지 서버가 `/api`와 `/mcp`를 backend로 넘긴다. 첫 빌드에는 Rust와 C++ 빌드 도구가 필요하다([빌드 가이드](../../docs/building.md)).

- backend 코드를 고치면 페이지가 재시작을 안내하고, 상태를 바꾸는 요청을 막는다. `vp run agent#dev`를 다시 실행한다.
- 기본 저장 폴더는 설치된 엔진과 같은 `~/.context-generactive-agent`다. 실제 기억을 건드리지 않으려면 저장 폴더와 포트를 따로 준다. 저장 폴더 하나에는 backend 하나만 뜬다.

  ```bash
  vp run agent#dev --backend-port 15180 --web-port 15173 --storage /tmp/context-agent-dev
  ```

- 터미널을 둘로 나누려면 `vp run agent#dev:agent`를 먼저, `vp run agent#dev:web`을 나중에 띄운다. 둘에 같은 `--backend-port`나 같은 `--manifest`를 준다.

## 실행 파일

```bash
cd apps/agent
vp run bundle                         # dist/context-agent.mjs
vp run start --port 5175 --no-open    # 번들로 서버 실행
vp run package                        # 이 기기용 실행 파일
vp run smoke-package                  # 실행 파일을 저장소 밖에서 띄워 확인
```

`context-agent [폴더] [--port 5173|auto] [--no-open] [--storage <폴더>]`는 폴더(없으면 실행한 위치)를 프로젝트로 추가하고 브라우저를 연다. 이미 실행 중이면 새로 띄우지 않고 실행 중인 엔진에 폴더를 넘긴다.

- `--port auto`는 같은 저장 폴더의 엔진이 실행 중이면 그 포트를 쓰고, 없으면 빈 포트를 고른다.
- `context-agent acp`는 에디터가 띄우는 ACP 에이전트다([설정 예시](../../docs/integrations.md#에디터-acp)).
- 기본은 `127.0.0.1`에서만 듣는다. `--broadcast`는 모든 인터페이스에서 듣고 인증이 없으므로, 포트에 닿는 사람은 누구나 쓸 수 있다.

## 확인

```bash
vp run agent#typecheck     # 저장소 루트
vp test                    # apps/agent
vp run test:browser        # 저장소 루트, 브라우저 테스트
```
