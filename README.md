# Context Generactive Agent

이전에 나눈 대화와 작업 내용을 기억하는 로컬 AI 에이전트입니다. 지난번에 어디까지 했는지 다시 설명하지 않아도, 필요한 기록을 찾아 작업을 이어갑니다.

ChatGPT나 Claude 계정, 또는 OpenAI 호환 서버를 연결해 씁니다. 엔진은 내 컴퓨터에서 돌고, 대화와 메모리도 내 컴퓨터에 저장합니다.

이 저장소는 엔진(`context-agent`)입니다. 엔진에는 상태 페이지와 문제 제보 페이지만 있고, 대화, 보드, 설정 화면은 [Context Agent 앱](https://github.com/CreeJee/context-generactive-t3code)에 있습니다. 앱을 설치하면 엔진도 함께 준비되므로, 엔진만 따로 쓸 때 아래처럼 설치합니다.

## 설치

macOS(Apple Silicon)와 Windows(x64)용 실행 파일을 설치하는 스크립트입니다. Windows에서는 Git Bash로 실행합니다.

```sh
curl -fsSL https://raw.githubusercontent.com/CreeJee/context-generactive-ai-agent/main/scripts/install.sh | sh
```

- `~/.local/bin`에 설치합니다. 다른 폴더에 넣으려면 `CONTEXT_AGENT_INSTALL_DIR`로 알려 줍니다.
- 특정 버전은 `CONTEXT_AGENT_VERSION=<태그>`로 고릅니다.
- 내려받은 파일은 릴리스의 SHA-256 체크섬과 맞는지 확인합니다.

설치한 뒤 프로젝트 폴더에서 `context-agent`를 실행합니다. 에디터, 다른 에이전트, 터미널에서 쓰는 방법은 [다른 프로그램에서 쓰기](docs/integrations.md)에, 직접 빌드하는 방법은 [빌드 가이드](docs/building.md)에 있습니다.

## 할 수 있는 일

- **메모리** — 이전 대화에서 정한 것과 작업 결과를 찾아 이어갑니다. 누가 언제 한 말인지 원문까지 거슬러 확인할 수 있고, 나중에 바뀐 결정이 있으면 함께 보여 줍니다. 다른 프로젝트의 비슷한 작업도 찾으며, 섞고 싶지 않은 프로젝트는 뺄 수 있습니다.
- **코딩** — 파일을 읽고 고치고, 명령과 테스트를 실행합니다. 명령을 매번 확인할지, 확실한 것은 자동으로 허용할지는 프로젝트나 대화마다 정합니다.
- **Goal** — 큰 작업을 Goal 태스크로 나누고, Goal 태스크마다 별도의 작업 폴더에서 에이전트가 일합니다. 검증을 통과한 결과만 합칩니다. Git 저장소가 아니거나 첫 커밋이 없으면 프로젝트 폴더에서 Goal 태스크를 하나씩 실행합니다.
- **위키** — 프로젝트의 규칙과 결정, 낱말의 뜻을 모아 모든 에이전트가 같은 뜻으로 읽게 합니다.
- **가져오기** — Claude Code와 Codex CLI의 대화를 작업 내용까지 가져와 이어갑니다.
- **연결** — MCP 서버, skill, 웹 검색을 더할 수 있습니다. 이미지를 읽는 모델에는 이미지를 첨부할 수 있습니다. 이미지를 만들려면 OpenAI API 키를 따로 넣고 설정에서 켜야 합니다.

기록에서 비밀번호나 API 키로 보이는 내용은 저장하기 전에 가립니다. 데이터는 `~/.context-generactive-agent`에, 로그인 정보는 운영체제의 키체인에 둡니다.

## 구조

엔진은 프로세스 하나입니다. 임베딩과 검색처럼 오래 걸리는 일과 모델이 쓴 코드의 실행은 worker thread로 나눕니다.

```mermaid
flowchart LR
  App["Context Agent 앱"] -->|HTTP| Engine
  Editor["에디터"] -->|ACP| Engine
  Agents["다른 에이전트"] -->|MCP| Engine

  subgraph Engine["context-agent"]
    Chat["대화와 도구 실행"]
    Board["Goal 보드"]
    Memory["메모리와 위키"]
    Board --> Chat
    Chat <--> Memory
  end

  Chat <--> Models["모델 제공자"]
  Chat --> Tools["MCP 서버 · 웹 검색"]
  Memory --> Storage[("SQLite · 검색 색인")]
```

| 폴더                                                     | 하는 일                                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| [apps/agent](apps/agent/README.md)                       | 엔진 서버와 실행 파일                                                 |
| [packages/memory-agent](packages/memory-agent/README.md) | 엔진의 로직                                                           |
| [packages/turbovec](packages/turbovec/README.md)         | 벡터와 글자 검색 색인(Rust)                                           |
| [packages/native-io](packages/native-io/README.md)       | 디스크 블록을 나눠 쓰는 파일 복사(Rust)                               |
| [lint](lint/README.md)                                   | 이 저장소의 lint 규칙과 한국어 문구 검사                              |
| `tools`                                                  | 개발 도구([프로파일 요약](tools/profile/README.md), 미사용 코드 검사) |
| `patches`                                                | pnpm으로 고쳐 쓰는 의존성                                             |

## 개발

[Vite+](https://viteplus.dev)와 Rust가 필요합니다. 자세한 준비물은 [빌드 가이드](docs/building.md#준비물)에 있습니다.

```bash
vp install
vp run dev      # 개발 서버
vp run ready    # 커밋 전에 돌리는 전체 검사
vp run package  # 이 컴퓨터용 실행 파일
```

개발 서버는 설치한 엔진과 같은 저장 폴더를 씁니다. 실제 메모리를 건드리지 않으려면 [저장 폴더를 따로 줍니다](apps/agent/README.md#개발-서버).

## 문서

- [결정 기록](docs/decisions.md): 여러 모듈이 함께 지키는 결정과 이유
- [어휘](docs/vocabulary.md): 화면, 코드, 문서에서 쓰는 말의 뜻
- [다른 프로그램에서 쓰기](docs/integrations.md): 에디터, 다른 에이전트, 터미널
- [빌드 가이드](docs/building.md): 플랫폼별 빌드, 서명, 릴리스
- [문제 제보](docs/problem-reports.md): 제보에 담기는 것과 받는 곳
- [Goal 상태 표](docs/goal-transitions.md): 테스트가 만드는 표

폴더마다의 규칙은 그 폴더의 README에 있고, 코드를 고칠 때의 지침은 [AGENTS.md](AGENTS.md)에 있습니다.
