# Context Generactive Agent

이전에 나눈 대화와 작업 내용을 기억하는 로컬 AI 에이전트입니다. 지난번에 어디까지 했는지 다시 설명하지 않아도, 필요한 기록을 찾아 작업을 이어갑니다.

ChatGPT 또는 Claude 계정을 연결해 사용할 수 있습니다. 앱과 기억은 내 컴퓨터에서 실행되고 저장됩니다.

## 📦 설치

macOS(Apple Silicon)와 Windows(x64)용 실행 파일을 GitHub Releases에서 내려받는 한 줄 설치 스크립트를 제공합니다:

```sh
curl -fsSL https://raw.githubusercontent.com/CreeJee/context-generactive-ai-agent/main/scripts/install.sh | sh
```

- 설치 위치는 `~/.local/bin/context-agent`(기본)입니다. 바꾸려면 `CONTEXT_AGENT_INSTALL_DIR=… sh install.sh` 또는 두 번째 인자로 디렉터리를 넘기세요.
- 특정 버전은 `CONTEXT_AGENT_VERSION=<태그>`로 고릅니다. 내려받은 실행 파일은 릴리스의 SHA-256 체크섬으로 검증합니다.
- 설치 뒤 `context-agent` 명령이 PATH에 잡히는지 확인하세요. PATH에 없으면 스크립트가 안내를 출력합니다.
- Windows는 Git Bash에서 같은 스크립트를 실행합니다(`context-agent.exe` 설치).
- 직접 빌드하거나 릴리스를 만드는 절차는 [docs/building.md](docs/building.md)를 참고하세요.

## 💡 이런 일을 할 수 있습니다

- **지난 작업 이어가기** — 며칠 뒤 새 대화를 시작해도 이전에 정한 방향, 시도한 방법, 남은 일을 찾아서 계속합니다.
- **여러 프로젝트를 함께 기억하기** — 프로젝트마다 대화와 작업 내용을 나누어 관리하고, 필요하면 다른 프로젝트에서 했던 비슷한 작업도 찾아봅니다.
- **코딩 작업 맡기기** — 파일을 읽고 수정하며, 테스트를 실행하고, 문제가 생기면 원인을 찾아 고칩니다.
- **여러 AI와 함께 일하기** — 큰 작업을 다른 AI에게 나누어 맡기고 진행 상황과 결과를 한곳에서 확인합니다.
- **기존 기록 가져오기** — Claude Code와 Codex CLI에서 진행하던 대화를 가져와 이곳에서 이어갈 수 있습니다.
- **내 컴퓨터에서 관리하기** — 대화와 기억을 외부 메모리 서비스가 아닌 내 컴퓨터에 보관합니다.

## ✨ 주요 기능

- **🧠 대화를 기억하는 AI** — 이전 대화에서 정한 내용과 작업 결과를 기억합니다. 새 대화를 시작하거나 앱을 다시 열어도 처음부터 설명할 필요가 없습니다.

- **🔎 근거까지 확인할 수 있는 기억** — AI가 과거 내용을 기억해 냈을 때, 실제로 누가 무슨 말을 했고 어떤 작업에서 나온 내용인지 원문까지 거슬러 확인할 수 있습니다.

- **🔄 바뀐 결정도 제대로 반영** — “아까 말한 방법 말고 다른 방법으로 하자”처럼 결정을 바꾸면 새 내용을 우선합니다. 예전 기록을 몰래 지우지 않아 무엇이 어떻게 바뀌었는지도 알 수 있습니다.

- **🗂️ 프로젝트를 넘나드는 도움** — 지금 작업과 관련된 경험이 다른 프로젝트에 있으면 함께 찾아봅니다. 섞이고 싶지 않은 프로젝트는 검색 대상에서 제외할 수 있습니다.

- **💬 오래 이어지는 대화** — 대화가 길어져도 중요한 흐름을 유지하고, 연결이 잠시 끊겨도 진행 중인 답변을 다시 이어 받습니다. AI가 답하는 동안 다음 요청을 미리 적어 둘 수도 있습니다. 완료된 큰 도구 결과는 원문 위치를 가리키는 짧은 포인터로 바꾸고, 오래된 대화는 작은 불변 요약 블록으로 보냅니다. 필요한 과거 내용은 로컬 기억에서 다시 찾아 원문과 정정 이력을 확인합니다.

- **🛠️ 말로 요청하는 실제 작업** — “이 오류를 고쳐줘”, “테스트를 돌려줘”, “이 기능을 추가해줘”라고 요청하면 프로젝트를 살펴보고 파일 수정과 검증까지 진행합니다.

- **✅ 실행 전 확인과 권한 설정** — 중요한 작업은 실행 전에 내용을 보여주고 허락을 받습니다. 프로젝트마다 항상 확인할지, 안전한 작업은 자동으로 허용할지 선택할 수 있습니다.

- **🤝 여러 AI에게 작업 나누기** — 조사, 구현, 검토처럼 나누기 좋은 일을 별도의 AI에게 동시에 맡길 수 있습니다. 외부 코딩 에이전트도 연결해 같은 화면에서 대화하고 승인할 수 있습니다.

- **🌐 필요한 정보 찾아보기** — 웹 검색을 연결하면 최신 문서나 자료를 찾아 작업에 활용합니다.

- **🧩 원하는 기능 연결하기** — MCP 서버와 skill을 추가해 캘린더, 문서, 사내 도구처럼 필요한 기능과 작업 방식을 연결할 수 있습니다.

- **📥 기존 AI 작업 그대로 가져오기** — Claude Code와 Codex CLI의 과거 대화를 불러옵니다. 대화뿐 아니라 당시 실행했던 작업과 결과도 함께 보존합니다.

- **🔐 로컬 중심의 데이터 관리** — 대화, 프로젝트 설정, 기억을 내 컴퓨터에 저장합니다. 가져온 기록에서 비밀번호나 API 키로 보이는 내용은 저장 전에 가립니다.

- **🖼️ 이미지와 함께 대화하기** — 사용하는 AI 모델이 이미지를 지원하면 스크린샷이나 참고 이미지를 첨부해 질문할 수 있습니다. 사용 환경이 지원하는 경우 이미지 생성도 사용할 수 있습니다.

- **🖥️ 앱과 에디터에서 같은 작업 이어가기** — Context Agent 앱에서 사용하다가 지원되는 코드 에디터로 옮겨도 같은 프로젝트, 대화, 기억을 그대로 사용합니다.

이 저장소는 화면이 없는 엔진(`context-agent`)입니다. 대화, 보드, 설정 화면은 [Context Agent 앱](https://github.com/CreeJee/context-generactive-t3code)에 있습니다.

설정 파일 위치: `~/.context-generactive-agent`

- [apps/agent](apps/agent/README.md): 엔진 서버(HTTP API, MCP 창구, 문제 제보 페이지), 실행 방법
- [packages/memory-agent](packages/memory-agent/README.md): 기억, 도구, 권한, 모델 공급자 연결
- [docs/decisions.md](docs/decisions.md): 확정한 제품과 설계 결정
- [docs/building.md](docs/building.md): 플랫폼별 빌드와 릴리스 가이드 (macOS와 Windows 릴리스, Linux 로컬 빌드)

## 아키텍처

웹 서버와 에이전트는 한 프로세스(`context-agent`)에서 실행됩니다. Effect `Layer`로 서비스를 조립하고 `ManagedRuntime` 하나로 관리합니다. 임베딩, 검색 색인(벡터·글자·형태소), 다른 에이전트의 기록 가져오기는 worker thread에서 처리합니다.

```mermaid
flowchart TB
  Web["Context Agent 앱<br/>대화 · 보드 · 설정"] --> Routes
  Editor["에디터<br/>context-agent acp"] --> Routes

  subgraph App["context-agent 프로세스"]
    Routes["API 라우트 /api/*"] --> Chat

    subgraph Run["대화 실행"]
      Chat["AgentChat<br/>Effect AI run loop"]
      MW["middleware<br/>ChatState · 대기열 · 권한 게이트<br/>서브에이전트 · Recorder"]
      Tools["도구<br/>기억 · 파일 · 셸 · 웹 검색 · MCP · skill"]
      Chat --- MW
      Chat --- Tools
    end

    subgraph Memory["기억 서비스"]
      Search["MemorySearch<br/>벡터 · 글자 · 형태소 → RRF → 그래프"]
      Indexer["Indexer"]
      Interp["Interpreter<br/>주제 · 정정 · 취소"]
      Importer["Importer"]
      Sweep["SecretSweep"]
    end

    subgraph Workers["worker threads"]
      Embed["embed-worker<br/>ONNX · CPU 또는 WebGPU"]
      Native["native-search-worker<br/>turbovec 벡터 · Tantivy 글자·형태소"]
      ImportW["import-worker<br/>기록 읽기 · 비밀 가리기 · 대량 쓰기"]
    end

    Tools --> Search
    Search --> Native
    Indexer --> Embed
    Indexer --> Native
    Importer --> ImportW
  end

  Providers["모델 공급자 API<br/>ChatGPT · Claude 구독 · OpenAI 호환"]
  External["MCP 서버 · 외부 ACP 에이전트 · Kagi"]
  Transcripts["~/.claude · ~/.codex 기록"]

  subgraph Storage["~/.context-generactive-agent"]
    DB[("agent.db (SQLite)<br/>nodes · edges · chat state")]
    Vec[("turbovec 벡터 인덱스<br/>Tantivy 글자·형태소 색인")]
    Models[("임베딩 모델")]
  end

  Chat <--> Providers
  Interp <--> Providers
  Tools --> External
  ImportW --> Transcripts
  MW --> DB
  Memory --> DB
  Native --> Vec
  ImportW --> DB
  Embed --> Models
```

### 대화 루프

사용자 발언과 모델 답변, 도구 호출과 결과를 원문 그대로 노드에 저장합니다. 노드는 구조 edge(`next`, `reply`, `calls`, `returns`, `touches`)로 연결됩니다. 벡터 색인에는 발언만 넣고, 도구 노드는 글자 검색과 연결된 edge로 찾습니다.

```mermaid
sequenceDiagram
  autonumber
  actor User as 사용자
  participant UI as Context Agent 앱
  participant Chat as AgentChat
  participant Model as 모델 공급자 API
  participant Tools as 도구
  participant Mem as 기억(SQLite + turbovec)
  participant BG as 뒤에서 도는 일

  User->>UI: 질문
  UI->>Chat: POST /api/sessions/:session/runs
  Chat->>Mem: 사용자 노드 저장
  Chat->>Model: 요청(대화 · 도구 정의 · 지침)
  Model-->>Chat: 도구 호출 find_memory
  Chat->>Tools: 권한 확인 뒤 실행
  Tools->>Mem: 벡터 / 글자 / 형태소 순위 → RRF → 그래프 확장
  Mem-->>Tools: 근거 노드 / 정정한 발언
  Tools-->>Chat: 결과(비밀 가림)
  Chat->>Mem: 도구 호출 / 결과 노드 저장
  Chat->>Model: 결과를 붙여 다시 요청
  Model-->>Chat: 답변 스트림
  Chat-->>UI: SSE(끊겨도 이어 받기)
  Chat->>Mem: 답변 노드 저장
  Chat-)BG: 인덱싱(embed-worker / native-search-worker)
  Chat-)BG: 해석(주제 / 정정 / 취소 edge)
```

### 기억이 쌓이는 길

```mermaid
flowchart LR
  Live["대화 · 도구 결과"] -->|비밀 가리기| Nodes
  Other["Claude Code · Codex CLI 기록"] -->|import-worker<br/>비밀 가리기 · 200개씩 쓰기| Nodes
  Old["예전에 저장된 텍스트"] -->|SecretSweep| Nodes
  Nodes[("nodes · edges")] -->|트리거| Journal[("lexical_changes")]
  Journal -->|Indexer| Lexical[("Tantivy<br/>글자 3-gram · 형태소 BM25")]
  Nodes -->|Indexer · 발언만, 최근 대화부터| Embed["embed-worker"] --> Vec[("turbovec")]
  Nodes -->|Interpreter| Topics["topic 노드<br/>corrects · retracts · related"]
```

## 동작 예시

데모용 프로젝트(`shop-api`)와 Claude Code 대화 두 개로 녹화했습니다.

Context Agent 앱 설정에서 "가져오기"를 켜면 Claude Code 기록을 읽어 노드로 옮기고, 대화가 있던 폴더를 프로젝트로 등록합니다. 가져온 발언은 백그라운드에서 임베딩합니다. 실행 방식은 "기억" 탭에서 확인할 수 있으며, 자동이면 GPU(WebGPU)에서 처리하고 WebGPU를 쓸 수 없으면 CPU에서 처리합니다. 도구 호출과 결과는 임베딩하지 않고 글자 검색과 형태소 검색과 발언에서 이어진 edge로 찾습니다. 가져온 대화는 도구 호출과 결과까지 그대로 열립니다.

![가져오기 데모](docs/media/demo-import.gif)

새 대화에서 예전 결정을 물으면 모델이 `find_memory`로 가져온 대화를 찾고, `read_evidence`, `trace_evidence`로 원문과 근거를 따라가 답합니다. 배포 일정은 나중에 바뀐 결정(화요일 → 목요일)으로 답합니다.

![기억 데모](docs/media/demo-recall.gif)

## Development

개발 준비 상태를 확인합니다:

```bash
vp run ready
```

테스트를 실행합니다:

```bash
vp run -r test
```

turbovec 네이티브 애드온을 포함해 모노레포를 의존성 순서로 빌드합니다. Rust가 필요하며, 빌드 결과는 Vite Task가 캐시합니다:

```bash
pnpm build   # or: vp run build
```

개발 서버를 실행합니다. 호스트와 포트 옵션은 [apps/agent](apps/agent/README.md)를 참고하세요:

```bash
vp run dev
```

현재 기기용 실행 파일을 빌드하고 확인합니다. Node 버전은 `.node-version`에 지정된 26.12.1입니다:

```bash
cd apps/agent
vp run package
vp run smoke-package
```

## System Overview

pnpm 워크스페이스 모노레포이고, Vite+(`vp`)로 설치·검사·테스트·빌드를 실행합니다. 실행 파일은 `apps/agent` 하나입니다. 이 앱은 API 라우트, MCP 창구, 문제 제보 페이지를 제공하고, 대화 실행·기억·도구·권한 같은 서버 로직은 `packages/memory-agent`에서 가져옵니다. `packages/turbovec`은 벡터 인덱스와 lexical 색인용 로컬 N-API 애드온이고, `tools`에는 개발 도구가, `lint`에는 저장소 전용 lint 플러그인이 있습니다. 제품 소개와 런타임 구조는 위 `아키텍처` 절을 참고하세요.

## Local Interface & Invariants

- `vite.config.ts` — 저장소 전체 Vite+ 설정입니다. `lint`는 oxlint JS 플러그인 `vite-plus`, `anti-slop`(`lint/anti-slop/index.ts`), `anti-slop-effect`(`lint/anti-slop/effect/index.ts`), `@shadcn/lint`를 불러오고 `typeAware`·`typeCheck`로 실행합니다. `fmt`는 golden 파일(`**/__golden__/**`)을 포맷하지 않고, `staged`는 커밋 전에 `vp check --fix`를 실행하며, `run.cache`는 Vite Task 캐시를 켭니다.
- `package.json` scripts — `build`(`agent#package`), `typecheck`(워크스페이스와 도구 tsconfig 전체), `ready`, `dev`, `test:browser`, `build:docker`, `start`.
- anti-slop 규칙과 shadcn 규칙은 모두 `error`입니다. `apps/agent/app/components/ui/**`만 `shadcn/no-restyle`, `shadcn/no-arbitrary-values`, `shadcn/require-static-classes`를 끕니다.
- 에이전트 작업 폴더(`.claude/**`, `.codex/**`, `.agents/**` 등)와 `lint/anti-slop/**`은 lint와 fmt 대상에서 뺍니다.

## Subdirectories & System Boundaries

- [`apps/agent`](./apps/agent/README.md) - 엔진 서버(API 라우트, MCP 창구, 문제 제보 페이지, 단일 실행 파일 패키징)입니다.
- [`packages/memory-agent`](./packages/memory-agent/README.md) - 에이전트 서버 로직입니다.
- [`packages/turbovec`](./packages/turbovec/README.md) - 벡터 인덱스와 lexical 색인용 네이티브 애드온입니다.
- [`packages/native-io`](./packages/native-io/README.md) - 파일 읽기용 네이티브 애드온입니다.
- `tools/` - 개발 도구. 타입 검사 실행 스크립트(`typecheck.ts`), 프로파일 요약 CLI([`profile`](./tools/profile/README.md)), 저장소 전용 knip 설정을 둡니다.
- lint: [`./lint/README.md`](./lint/README.md) - 저장소 전용 lint 규칙. oxlint JS 플러그인 `anti-slop`과 하위 플러그인 `anti-slop-effect`를 둡니다. 가져온 코드라 lint·fmt 대상에서 빠집니다.
- `docs/` - 현재 동작을 설명하는 문서와 확정 결정(`docs/decisions.md`)만 둡니다. 일회성 계획서, 조사 보고서, 측정 원자료는 커밋하지 않고, 결론은 `docs/decisions.md`에 옮깁니다.
- `patches/` - pnpm patch(`effect`, `@effect/platform-node`, `@effect/platform-node-shared`, `react-simplikit`). 코드가 없어 계약 문서를 두지 않습니다.

## Global Invariants

- 저장소 코드는 TypeScript로 작성합니다. 예외는 네이티브 애드온(`packages/turbovec`의 Rust, `packages/native-io`)입니다.
- 서버 로직은 `packages/memory-agent`에 둡니다. `apps/agent`는 라우트와 문제 제보 페이지만 맡습니다. `memory-agent` 루트 export는 Node 전용이고, 브라우저 코드는 `memory-agent/definitions`만 가져옵니다.
- 확정한 제품·설계 결정은 날짜와 함께 `docs/decisions.md`에 남깁니다. 하위호환성은 GitHub 릴리스를 기준으로 판단합니다.
- 툴체인은 `vp`로 실행합니다. Node는 `>=26.12.1`(`.node-version`)이고 패키지 매니저는 pnpm `12.13.0`입니다.
- `memory-agent`의 `build`·`test` task는 `dependsOn`으로 의존 패키지의 `build`를 먼저 실행합니다. 벡터 인덱스와 테스트가 `turbovec` 애드온을 불러오기 때문입니다.

## Global Side Effects

- 데이터 루트 `~/.context-generactive-agent`: SQLite `agent.db`(nodes, edges, 채팅 상태), turbovec 벡터 인덱스, Tantivy 글자·형태소 색인, 임베딩 모델, `config.json`, `agents.json`.
- OS 키체인: OAuth 토큰과 API 키 같은 비밀값을 저장합니다.
- 네트워크: 모델 공급자 API(OpenAI·Anthropic 구독 OAuth, OpenAI 호환 엔드포인트), MCP 서버, 외부 ACP 에이전트 프로세스, Kagi Search를 사용합니다.
- 로컬 기록 읽기: Claude Code(`~/.claude/projects`)와 Codex CLI(`~/.codex/sessions`) transcript를 가져옵니다.
- worker thread: 임베딩, 가져오기, 비밀 가리기, 네이티브 검색(벡터·글자·형태소 색인), 코드 실행.
- 빌드 산출물: `packages/turbovec/memory-turbovec.node`(cargo), `apps/agent/dist` 번들과 실행 파일.

## System Verification

- Run: `vp run ready`
- Run: `vp run test:browser`
