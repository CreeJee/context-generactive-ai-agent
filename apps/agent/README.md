# apps/agent

context-agent 엔진의 서버입니다. HTTP API(`/api/*`), 다른 에이전트용 MCP 창구(`/mcp`), 문제 제보 페이지(`/report`)와 단일 실행 파일 패키징을 맡습니다.
서버 로직은 [memory-agent](../../packages/memory-agent/README.md)에 있습니다. 대화, Goal 보드, 설정 화면은 이 저장소에 없고 Context Agent 데스크톱·웹 클라이언트에 있습니다. 이 앱이 그리는 페이지는 엔진 상태(`/`)와 문제 제보뿐입니다.

## 실행

루트에서 의존성을 설치합니다.

```bash
vp install
```

개발 서버를 실행합니다:

```bash
vp run agent#dev
```

개발 모드에서는 에이전트 backend(`127.0.0.1:5180`)를 한 번 build한 뒤 HMR 없이 실행하고, 페이지(`localhost:5173`)만 React Router HMR로 실행합니다. `/api`와 `/mcp`는 페이지 서버가 backend로 전달합니다.

기존 dev 서버가 같은 포트를 쓰고 있으면 포트 충돌을 알리고 종료 코드 1로 종료합니다. 기존 터미널에서 Ctrl+C로 종료한 뒤 다시 실행하거나, 아래 예시처럼 별도 포트와 storage를 지정하세요. `vp run`의 cache hit 안내는 실패 원인이 아니므로 앞선 오류와 종료 코드를 확인하세요.

`vp run agent#dev`와 `vp run agent#dev:agent`는 backend 빌드 전에 `memory-agent`의 native/worker 런타임과 `turbovec` 네이티브 애드온을 빌드하거나 캐시에서 복원합니다. 첫 빌드에는 Rust의 `cargo`가 PATH에 있어야 하며, Windows에서는 Visual Studio의 C++ 빌드 도구도 필요합니다. 준비물은 [빌드 가이드](../../docs/building.md)를 참고하세요.

- `memory-agent`, API route, OAuth/provider 또는 server 코드가 바뀌면 새 mutation과 OAuth callback을 차단하고 페이지 상단에 재시작 안내를 표시합니다. 실행 중 요청을 새 코드로 자동 재전송하지 않습니다. 터미널에서 `vp run agent#dev`를 다시 시작하세요.
- 두 터미널로 나누려면 먼저 `vp run agent#dev:agent`, 이어서 `vp run agent#dev:web`을 실행합니다.
- CLI의 `--backend-port`, `--web-port`, `--storage`, `--manifest`로 설정합니다. CLI가 `CONTEXT_AGENT_DEV_BACKEND_PORT`, `CONTEXT_AGENT_DEV_WEB_PORT`, `CONTEXT_AGENT_HOME`, `CONTEXT_AGENT_DEV_MANIFEST` 환경 변수보다 우선합니다. 포트는 1–65535 정수이며 통합 모드에서 서로 달라야 합니다.
- 기본 연결 manifest는 `build/dev-backend-<backend-port>.json`입니다. 두 터미널은 같은 backend 포트 또는 같은 `--manifest`를 사용해야 합니다. backend의 build ID와 `ready` 상태를 확인한 뒤 페이지 서버를 시작합니다.
- 같은 저장 위치를 사용하는 backend는 하나만 실행됩니다. 종료 시 신규 mutation을 막고 실행 중인 모델 요청과 명령을 정리합니다.

사용자 기억과 분리한 개발 환경의 예시입니다:

```bash
vp run agent#dev --backend-port 15180 --web-port 15173 --storage /tmp/context-agent-dev
# 페이지: http://localhost:15173/ — API는 127.0.0.1:15180으로 프록시됩니다.
```

별도 터미널 구성은 다음과 같습니다:

```bash
vp run agent#dev:agent --backend-port 15180 --storage /tmp/context-agent-dev --manifest /tmp/context-agent-dev.json
vp run agent#dev:web --web-port 15173 --manifest /tmp/context-agent-dev.json
```

데이터는 `~/.context-generactive-agent`에 저장됩니다(SQLite, 벡터 인덱스, 글자·형태소 검색 색인, 임베딩 모델, 설정, 실행 파일이 푼 `runtime/`).

### 프로덕션 서버와 실행 파일

```bash
cd apps/agent
vp run bundle                         # 의존 패키지 build + react-router build + vp pack → dist/context-agent.mjs
vp run start --port 5175 --no-open    # 번들로 서버 실행(저장소의 네이티브 패키지 사용)
vp run package                        # 의존 패키지 build 뒤 이 기기용 실행 파일 → dist/context-agent-<플랫폼>-<아키텍처>/context-agent
vp run smoke-package                  # 실행 파일을 저장소 밖에서 띄워 패키지 동작 확인
```

- 실행 파일: `context-agent [폴더] [--port 5173|auto] [--no-open] [--storage <폴더>]`. 폴더(없으면 실행한 위치)를 프로젝트로 추가하고 브라우저를 엽니다. 홈 폴더나 `/`(Finder 더블클릭)에서 실행하면 프로젝트 없이 엽니다. 이미 떠 있으면 새로 띄우지 않고 떠 있는 엔진에 폴더를 추가합니다. `127.0.0.1`에만 열고, 루프백이 아닌 Host는 거부합니다. 에디터용 ACP는 `context-agent acp [--port 5173|auto]`입니다([설정 예시](../../packages/memory-agent/README.md#에디터에서-쓰기-acp)).
- `--port auto`: 같은 저장 폴더에서 엔진이 실행 중이면 그 포트를 쓰고(잠금 파일 `<저장 폴더>/backend.lock`), 없으면 빈 포트를 골라 열고 `acp`는 5173에 붙습니다. 저장 폴더는 `--storage`, 없으면 `CONTEXT_AGENT_HOME`, 없으면 `~/.context-generactive-agent`입니다.
- 첫 실행에서 네이티브 패키지와 worker 자원을 `~/.context-generactive-agent/runtime/<해시>`에 풉니다.
- 빌드는 대상 플랫폼의 기기에서 합니다. 준비물, 서명, 릴리스, Linux는 [빌드 가이드](../../docs/building.md)를 봅니다.

## API

경로, 입력, 거절 code는 `memory-agent`의 계약(`ChatApi`, `AppApi`)이 정하고 [api README](../../packages/memory-agent/src/api/README.md)가 설명합니다. 이 앱은 그 핸들러를 `/api`에 붙입니다([routes/api](./app/routes/api/README.md)). 상태를 바꾸는 요청은 교차 사이트 요청을 거부합니다.

## 구조

```
app/
  .server/     ManagedRuntime(agent.ts), 앱 API 핸들러(api/), MCP 창구(mcp.ts)
  entry/       report/(문제 제보 페이지의 모듈), shared/(페이지 공용 모듈)
  components/  제보 페이지가 쓰는 배지와 접이식 패널(ui/)
  routes/      _index.tsx(엔진 상태), report.tsx, mcp.tsx, api/*
server/        프로덕션 진입점: main.ts(CLI/acp), serve.ts(node:http + React Router, Host 검사, 정적 파일),
               runtime-assets.ts(실행 파일 자원 풀기), launch-project.ts(실행 폴더를 프로젝트로 열기)
scripts/       개발 서버(dev.ts), 실행 파일 만들기(package.ts)와 확인(smoke-package.ts)
```

- [AGENTS.md](./AGENTS.md) — 앱 작업 지침
- [app](./app/README.md), [scripts](./scripts/README.md), [server](./server/README.md)

## Invariants

- dev `/api` 프록시는 이미 `x-context-agent-build-id` 헤더가 있는 요청의 헤더를 덮어쓰지 않는다. 헤더 없는 요청에만 startup build id(`CONTEXT_AGENT_BUILD_ID`, 없으면 `"missing"`)를 넣는다
- dev 프록시는 `CONTEXT_AGENT_DEV_BACKEND`가 truthy(`isTruthy`)일 때만 켜진다
- SSR `noExternal`은 `command === "build"`일 때 `true`(모든 JS 의존성 번들)이고, dev에서는 `["memory-agent"]`만이다. memory-agent는 TypeScript 소스로 배포되기 때문이다. 프로덕션 서버와 실행 파일은 node_modules 없이 동작해야 한다
- 네이티브·임베딩 패키지는 정적으로 import하지 않는다. memory-agent가 runtime 폴더에서 `require`한다
- Node SEA는 스크립트 하나만 담으므로 `pack.outputOptions.codeSplitting: false`로 동적 import도 인라인해야 한다
- SEA `execArgvExtension: "none"` — 배포 앱은 `NODE_OPTIONS`를 무시해야 한다. 개발자·도구의 Node 플래그가 앱을 바꾸거나 깨뜨리면 안 된다
- `typecheck`·`package`·`smoke-package`·`notarize` 작업은 캐시하지 않는다(`cache: false`). Vite Task가 TypeScript 7 native tsc가 읽는 파일을 추적하지 못하고, 실행 파일 기동이 파일 추적과 충돌하기 때문이다
- `build` 작업은 워크스페이스 의존성 build(turbovec 네이티브 애드온까지)가 먼저 끝나야 한다. `bundle`과 `package`는 `build`에 의존한다
- Lingui 설정은 둘이다. `lingui.config.ts`는 `app/`, `server/lingui.config.ts`는 `vp pack`으로 묶는 `server/`의 것이다. 런타임 매크로(`experimental.runtimeMacro`)를 앱 설정에서 켜면 Vite 플러그인이 memory-agent의 런타임 메시지를 ID만 남기게 바꾸므로 따로 둔다
- `CONTEXT_AGENT_EXE_ASSETS` 파일은 `Record<string, string>` JSON이어야 한다. Schema 디코딩 실패 시 설정 로드가 실패한다
- `entitlements.plist`의 세 권한은 각각 없으면 실행 파일이 시작되지 않는다. turbovec·onnxruntime·sharp·keyring·oxc-parser 네이티브 애드온은 `<storage>/runtime`에 풀려 타 서명자 서명으로 로드되므로 library validation을 끈다

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
- Run: `vp run test:browser` (저장소 루트, 브라우저 테스트)
