# Context Generactive Agent (앱)

ChatGPT 계정으로 대화하고, 세션과 프로젝트를 넘어 기억하는 로컬 에이전트의 웹 앱입니다.
서버 로직은 [memory-agent](../../packages/memory-agent/README.md)가 담당하고, 이 앱은 API 라우트와 UI를 제공합니다.

## 실행

루트에서 의존성을 설치합니다.

```bash
vp install
```

개발 서버를 실행합니다:

```bash
vp run agent#dev
```

개발 모드에서는 에이전트 backend(`127.0.0.1:5180`)를 한 번 build한 뒤 HMR 없이 실행하고, UI(`localhost:5173`)만 React Router HMR로 실행합니다. `/api`는 UI 서버가 backend로 전달합니다.

기존 dev 서버가 같은 포트를 쓰고 있으면 포트 충돌을 알리고 종료 코드 1로 종료합니다. 기존 터미널에서 Ctrl+C로 종료한 뒤 다시 실행하거나, 아래 예시처럼 별도 포트와 storage를 지정하세요. `vp run`의 cache hit 안내는 실패 원인이 아니므로 앞선 오류와 종료 코드를 확인하세요.

`vp run agent#dev`와 `vp run agent#dev:agent`는 backend 빌드 전에 `memory-agent`의 native/worker 런타임과 `turbovec` 네이티브 애드온을 빌드하거나 캐시에서 복원합니다. 첫 빌드에는 Rust의 `cargo`가 PATH에 있어야 하며, Windows에서는 Visual Studio의 C++ 빌드 도구도 필요합니다. 준비물은 [빌드 가이드](../../docs/building.md)를 참고하세요.

- UI 코드 변경은 HMR로 바로 반영됩니다.
- `memory-agent`, API route, OAuth/provider 또는 server 코드가 바뀌면 새 mutation과 OAuth callback을 차단하고 화면 상단에 재시작 안내를 표시합니다. 실행 중 요청을 새 코드로 자동 재전송하지 않습니다. 터미널에서 `vp run agent#dev`를 다시 시작하세요.
- 두 터미널로 나누려면 먼저 `vp run agent#dev:agent`, 이어서 `vp run agent#dev:web`을 실행합니다.
- CLI의 `--backend-port`, `--web-port`, `--storage`, `--manifest`로 설정합니다. CLI가 `CONTEXT_AGENT_DEV_BACKEND_PORT`, `CONTEXT_AGENT_DEV_WEB_PORT`, `CONTEXT_AGENT_HOME`, `CONTEXT_AGENT_DEV_MANIFEST` 환경 변수보다 우선합니다. 포트는 1–65535 정수이며 통합 모드에서 서로 달라야 합니다.
- 기본 연결 manifest는 `build/dev-backend-<backend-port>.json`입니다. 두 터미널은 같은 backend 포트 또는 같은 `--manifest`를 사용해야 합니다. backend의 build ID와 `ready` 상태를 확인한 뒤 UI를 시작합니다.
- 같은 저장 위치를 사용하는 backend는 하나만 실행됩니다. 종료 시 신규 mutation을 막고 실행 중인 모델 요청과 명령을 정리합니다.
- ChatGPT 로그인과 모델 호출은 앱의 provider OAuth 연결을 사용합니다.

사용자 기억과 분리한 개발 환경의 예시입니다:

```bash
vp run agent#dev --backend-port 15180 --web-port 15173 --storage /tmp/context-agent-dev
# UI: http://localhost:15173/ — API는 127.0.0.1:15180으로 프록시됩니다.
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

- 실행 파일: `context-agent [폴더] [--port 5173|auto] [--no-open] [--storage <폴더>]`. 폴더(없으면 실행한 위치)를 프로젝트로 추가하고 선택해 브라우저를 엽니다. 홈 폴더나 `/`(Finder 더블클릭)에서 실행하면 프로젝트 없이 엽니다. 앱이 이미 떠 있으면 새로 띄우지 않고 그 앱에서 폴더를 엽니다. `127.0.0.1`에만 열고, 루프백이 아닌 Host는 거부합니다. 에디터용 ACP는 `context-agent acp [--port 5173|auto]`입니다.
- `--port auto`: 같은 저장 폴더에서 앱이 실행 중이면 그 앱의 포트를 쓰고(잠금 파일 `<저장 폴더>/backend.lock`), 없으면 앱은 빈 포트를 골라 열고 `acp`는 5173에 붙습니다. 저장 폴더는 `--storage`, 없으면 `CONTEXT_AGENT_HOME`, 없으면 `~/.context-generactive-agent`입니다.
- 첫 실행에서 네이티브 패키지와 worker 자원을 `~/.context-generactive-agent/runtime/<해시>`에 풉니다.
- 빌드는 대상 플랫폼의 기기에서 합니다. Node 26.12.1과 turbovec 빌드용 Rust가 필요하며, 윈도우에서는 MSVC 빌드 도구도 필요합니다. 서명은 ad-hoc만 합니다. 준비물, 릴리스, Linux는 [빌드 가이드](../../docs/building.md)를 봅니다.

## 화면

- 설정(사이드바 위 톱니바퀴): 왼쪽 메뉴는 일반 / 도구 / 기억 / 프로젝트 / 실행으로 묶입니다. 프로젝트를 고르는 줄은 프로젝트 묶음(권한, MCP, 에이전트, Skills)과 칸반 실행 쪽에서만 보입니다.
  - 일반: 화면 테마(시스템·라이트·다크, 이 브라우저에 저장)와 문제 제보 화면으로 가는 링크. 긴 대화를 요약으로 보내기 시작하는 시점도 여기서 정합니다.
  - 웹 검색: Kagi 키 등록, 켜기/끄기, 키 삭제. 키는 OS 키체인에만 저장되고 다시 보여주지 않습니다. 켜면 모델이 필요할 때 검색과 페이지 읽기를 하고 호출마다 Kagi에 과금됩니다.
  - MCP: `~/.context-generactive-agent/mcp.json`(공통)과 `<프로젝트>/.mcp.json`에 적힌 서버 목록. "신뢰하고 시작"을 눌러야 시작하고, 설정이 바뀌면 다시 신뢰해야 합니다. MCP 도구 호출은 매번 승인 카드(또는 auto 모드 판정)를 거칩니다.
  - 에이전트: `agents.json`에 적힌 외부 ACP 에이전트(Codex 등). 대화 목록의 "새 대화" 옆 화살표로 그 에이전트와 직접 대화를 시작할 수도 있습니다(대화에 에이전트 이름 배지, 관련 기억을 찾아 함께 보냄). 신뢰하면 모델이 작업을 맡길 수 있고, 맡길 때마다 승인하며 에이전트의 권한 요청도 카드로 묻습니다. 연결이 연속 두 번 실패하면 멈추고 "다시 연결"로 재시도합니다.
  - Skills: 앱 기본 skill, `~/.agents/skills`(공통), `<프로젝트>/.agents/skills`의 skill 목록. 모델이 작업에 맞는 skill을 읽어 따르지만, skill 문구는 승인을 대신하지 않습니다. 기본 skill `draw`는 다이어그램, 차트, 와이어프레임, 아이콘을 SVG 파일로 그립니다(사진, 일러스트는 못 그림). 같은 이름의 skill을 공통이나 프로젝트에 두면 기본 skill 대신 쓰입니다.
  - 가져오기: Claude Code와 Codex CLI가 이 컴퓨터에 남긴 대화를 기억으로 옮깁니다. 발언뿐 아니라 도구 호출과 결과까지 옮겨서 옛 대화도 근거를 따라갈 수 있고, 시각은 그때 보낸 날짜 그대로입니다. "계속 가져오기"를 켜면 5분마다 새로 쌓인 대화를 이어서 읽습니다. 대화가 있던 폴더는 프로젝트로 자동 등록되고(그 폴더의 파일을 에이전트가 읽고 고칠 수 있게 됩니다), 없어진 폴더처럼 등록할 수 없는 것은 이유와 함께 보여줍니다.
- 사이드바: 프로젝트 추가(버튼 → 폴더 대화상자), 프로젝트별 대화 목록. 프로젝트 이름 옆 `+`로 그 프로젝트에 새 대화를 만들고, `…`에서 프로젝트 설정, 칸반 보드, 프로젝트 개선(사용 기록에서 반복된 정정을 찾아 개선 문서로 남김), 다른 프로젝트에서 이 기억 찾기, 목록에서 빼기(보관)를 합니다. 보관한 프로젝트는 목록 아래 "보관된 프로젝트"에서 되돌립니다. 외부 에이전트와 직접 하는 대화는 열린 대화에서 `/agent` 명령으로 시작합니다.
- 프로젝트 목록에서 빼기: 사이드바에서만 사라지고 대화, 기억, 검색은 그대로 남습니다. 같은 폴더를 다시 추가하면 돌아옵니다. 가져오기가 폴더를 자동 등록하므로, 필요 없는 프로젝트는 목록에서 빼면 됩니다.
- 대화 보관: 대화 행에 마우스를 올려 보관 버튼을 누르면 목록에서 빠지고, 목록 아래 "보관함"에서 복원합니다. 보관해도 기억 검색에는 계속 나옵니다. 답변 중이거나 다른 탭이 쓰는 대화는 보관되지 않습니다.
- 기억: 답변이 끝나면 뒤에서 발언의 주제와 정정 또는 취소 관계를 정리합니다(선택한 모델을 가장 낮은 추론 강도로 사용). 나중에 "무엇으로 하기로 했지?"를 물으면 바뀐 결정과 이전 결정을 함께 답하고, 무엇을 정정한 것인지 불분명하면 되묻습니다.
- 대화 헤더와 입력창 아래줄: 대화 위에 제목, 프로젝트 이름, Work Trace 버튼이 있는 헤더가 있습니다. 입력창 아래줄의 모델 단추에서 이 대화의 모델과 추론 강도를 고르고(그 대화에만 저장되고 다른 대화는 바뀌지 않습니다), 같은 줄에서 프로젝트의 권한 모드를 고릅니다(전체 권한은 확인 창을 거칩니다). 새 대화가 처음 쓸 기본 모델은 사이드바 아래 계정 전환의 "계정 관리" 창에서 고릅니다.
- 대화: 답변 스트리밍 마크다운([streamdown](https://streamdown.ai), 코드 하이라이트와 한글 강조), 도구 호출 카드(인자, 결과, 상태 배지).
- 이미지 첨부: 붙여넣기, 끌어놓기, 첨부 버튼. 입력창 위 카드의 `#N`을 누르면 본문에 참조가 들어가고, 보낸 메시지에서는 `#N` 칩에 마우스를 올려 미리보거나 눌러서 크게 봅니다. 이미지를 못 읽는 모델을 고르면 첨부가 막힙니다.
- 이미지 생성: 입력창의 이미지 버튼을 켜고 보내면 승인 창을 거쳐 이미지를 만들고, 그림이 대화의 `이미지 생성` 도구 카드 아래에 남습니다. 새로고침해도 보입니다. 만드는 동안에는 메시지를 보낼 수 없습니다.
- Slash 명령: 입력창에 `/`를 치면 `/new`, `/agent`, `/skill`, `/recall`, `/mode`, `/model`, `/effort`(이 대화 모델의 추론 강도; `/model`과 `/effort`는 이 대화의 모델만 바꿉니다), `/settings`, `/cancel`, `/compact`와 이 프로젝트에서 쓸 수 있는 skill 목록이 나옵니다. skill은 `/<이름> 요청`으로 바로 실행하고, 앱 명령과 이름이 같은 skill은 `/skill <이름>`으로 씁니다. ↑/↓로 고르고, Tab으로 채우고, Enter로 실행합니다.
- 컨텍스트: 입력창 아래 상태줄에 마지막 요청이 모델 컨텍스트를 얼마나 썼는지 보입니다. 대화가 컨텍스트의 25%를 넘으면 이미 답한 도구 출력을 비우고 앞 대화를 요약으로 보내며(요약은 답변이 끝난 뒤 미리 만들어 둠), 55%를 넘으면 오래된 메시지를 뺍니다. `/compact`는 기준과 상관없이 바로 줄입니다. 저장된 대화와 기억은 그대로입니다.
- Esc: 입력 중인 글과 이미지를 비우고, 비어 있으면 실행 중인 답변을 멈춥니다. 중지는 서버에 취소를 요청하고, 실제로 멈췄는지 확인해 알려줍니다.
- 답변 중 새로고침이나 탭 닫기는 답변을 멈추지 않습니다. 다시 열면 진행 중인 답변에 이어 붙습니다. 서버가 답변 중에 다시 시작되면 그 답변은 자동으로 다시 실행하지 않고, 끝나지 않았다고 알립니다.
- 비밀 가리기: 도구 결과에 찍힌 API 키, 토큰, 비밀번호는 모델과 화면에 `[redacted:종류]`로 보이고 기억에도 그렇게 남습니다. 직접 붙여 넣은 키는 그 턴의 모델에는 그대로 가지만 기억에는 남지 않습니다. 예전에 저장된 대화도 앱을 시작할 때 뒤에서 한 번씩 정리합니다. 파일에서 키가 가려진 줄은 에이전트가 원문을 볼 수 없어 고칠 수 없습니다.
- 모델이 그린 그림: 기본 skill `draw`로 SVG를 쓰면 도구 카드 아래에 그 순간의 그림이 보이고, 누르면 크게 봅니다.
- 승인 카드: 코드 스킬 저장과 프로젝트 밖 쓰기·삭제를 승인/거부합니다. 자동 판단 모드에서는 분류 모델이 확인을 요청한 경우에만 뜨고, 그 이유를 함께 보여줍니다. 대기 중에 새로고침해도 서버에 저장된 승인 요청으로 카드가 다시 뜹니다.
- 답변 중 메시지: Enter는 대기열에 넣어 다음 도구 호출 때 전달하고, 도구 호출 없이 답변이 끝나면 다음 턴으로 보냅니다. Ctrl(⌘)+Shift+Enter는 답변 중인 턴에 바로 전달(스티어링)합니다. 입력창 위 목록에서 대기 중, 편집 중, 확인 필요, 전달 실패를 구분합니다. 전달된 메시지는 목록에서 빠지고, 저장된 대화에서 놓일 자리에 바로 보입니다.
- 대기 메시지 편집: Alt(⌥)+↑/↓ 또는 연필 버튼으로 골라 같은 입력창에서 고칩니다. Enter 저장, Esc는 그 메시지 제거. 편집 중인 메시지와 그 뒤 메시지는 전달되지 않습니다. 중지, 실패, 서버 재시작, 탭 닫기 뒤 남은 메시지는 "확인 필요"가 되고, "보내기"를 눌러야 보냅니다.
- 서브에이전트: 모델이 작업을 서브에이전트에 맡기면 입력창 위에 "작업 중"으로 보이고, 서브에이전트의 코드 스킬 저장, 밖 쓰기, MCP 호출은 "일회 서브에이전트: …" 승인 카드로 따로 묻습니다. 대화를 멈추면 서브에이전트도 멈춥니다.
- 여러 탭: 한 대화를 여러 탭에서 함께 쓸 수 있습니다. 어느 탭에서든 메시지를 보내고 승인에 답하며, 모든 탭이 진행 상황을 따라 보여줍니다. 답변 중에 보낸 메시지는 대기열로 가고, 한 탭이 답한 승인은 다른 탭에서도 닫힙니다.

에디터(Zed 등)에서 같은 대화를 쓰려면 앱을 켠 채 ACP 에이전트 `packages/memory-agent/bin/context-agent-acp.ts`를 등록합니다([설정 예시](../../packages/memory-agent/README.md#에디터에서-쓰기-acp)).

UI 컴포넌트는 shadcn으로 추가합니다(`AGENT.md`).

## API 라우트

`app/routes/api/*`는 React Router flat routes이며 `/api` 접두사로 마운트됩니다. 상태를 바꾸는 요청은 교차 사이트 요청을 거부합니다.

| 라우트                                        | 동작                                                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /api/auth`                          | 로그인 상태 조회, `login`, `cancel`, `logout`                                                                        |
| `GET /api/models`                             | 계정에서 쓸 수 있는 모델 목록과 현재 선택                                                                            |
| `GET /api/models/selection`                   | 현재 선택한 모델만(모델 목록은 읽지 않음)                                                                            |
| `POST /api/models/:model`                     | 모델과 추론 강도 선택(없는 모델은 자동 대체 없이 오류)                                                               |
| `GET/POST /api/projects`                      | 프로젝트 목록(`hidden=1`이면 보관한 프로젝트), 경로로 추가                                                           |
| `POST /api/projects/pick`                     | 앱이 도는 컴퓨터의 폴더 선택 창을 열고 고른 경로를 돌려줌(등록은 하지 않음)                                          |
| `GET/POST /api/projects/:project/agents`      | 외부 ACP 에이전트 목록과 연결 상태, `trust`, `reconnect`                                                             |
| `GET /api/projects/:project/skills`           | 이 프로젝트에서 쓸 수 있는 skill과 읽지 못한 폴더                                                                    |
| `POST /api/projects/:project/glossary`        | 단어사전의 낱말을 더하고 고치고 뺌                                                                                   |
| `GET /api/projects/glossary?folder=`          | 그 폴더 프로젝트의 단어사전 프롬프트. 외부 에이전트용이며 프로젝트가 없으면 빈 글                                    |
| `GET/POST /api/projects/:project/mcp`         | MCP 서버 목록과 상태, `{scope, name, trusted}`로 신뢰/중지                                                           |
| `POST /api/projects/:project`                 | `crossRecallExcluded`, `permissionMode`(`ask`/`auto`), `hidden`(보관과 해제) 변경                                    |
| `GET/POST /api/sessions`                      | 프로젝트별 대화 목록(`archived=1`이면 보관함), 새 대화(`agent`로 외부 에이전트 직접, 아니면 그때 선택된 모델로 시작) |
| `GET /api/sessions/:session`                  | 진행 중인 run, 마지막 run의 끝난 방식, 컨텍스트 사용량                                                               |
| `POST /api/sessions/:session`                 | 보관·복원, 삭제, workflow 단계·동작(답변 중 409)                                                                     |
| `POST /api/sessions/:session/cancel`          | 진행 중인 run 취소, 실제로 멈췄는지 응답                                                                             |
| `POST /api/sessions/:session/model`           | 대화의 모델 바꾸기(`model: null`이면 앱의 선택된 모델을 다시 따름)                                                   |
| `POST /api/sessions/:session/mcp-servers`     | 에디터가 그 대화에 붙인 MCP 서버 목록 바꾸기(메모리에만 둠, 이름과 전송 방식만 응답)                                 |
| `POST /api/sessions/:session/images`          | 이미지 생성(유료, 승인 필요). 그림을 사용자 프롬프트, `generate_image` 호출, 결과로 대화에 적는다(답변 중 409)       |
| `POST /api/sessions/:session/compact`         | `/compact`: 앞 대화 요약, 이미 답한 도구 출력 비우기(답변 중 409)                                                    |
| `GET/POST /api/sessions/:session/queue`       | 대기열 목록, 답변 중 메시지 넣기(`wake`/`interrupt`)                                                                 |
| `POST /api/sessions/:session/queue/:message`  | 대기 메시지 편집 내용 저장, 저장, 제거, 확인 후 보내기                                                               |
| `GET /api/sessions/:session/subagents/status` | 서브에이전트의 상태만(task와 답 없음, 보드 에이전트는 카드 제목), `?id=`로 일부만                                    |
| `GET /api/sessions/:session/approvals`        | run을 멈추지 못하는 승인 대기(서브에이전트, 외부 에이전트)                                                           |
| `GET /api/sessions/:session/subagents/:id`    | 서브에이전트 대화 기록                                                                                               |
| `POST .../approvals/:approval`                | 그 호출 승인/거부 `{approved}`                                                                                       |
| `GET /api/sessions/:session/messages?limit=`  | 최근 메시지 한 쪽(`before`로 이전 쪽), 진행 중인 run, 대기 중인 승인                                                 |
| `POST /api/sessions/:session/runs`            | 채팅 실행(SSE), 승인 재개 포함                                                                                       |
| `GET .../runs/:run/events?after=`             | 진행 중이거나 끝난 run의 답변을 로그에서 `after` 다음부터 다시 읽기                                                  |
| `GET/POST /api/settings/kagi`                 | Kagi 상태, `register`, `enable`, `disable`, `remove`                                                                 |
| `POST /api/attachments`                       | 이미지 원본 바이트 업로드(png/jpeg/gif/webp, 20 MiB 이하)                                                            |
| `GET /api/attachments/:attachment`            | 저장된 이미지(다른 사이트 삽입 차단)                                                                                 |

## 구조

```
app/
  .server/     ManagedRuntime(agent.ts), HTTP 헬퍼, 폴더 선택 창(folder-picker.ts)
  entry/       화면: 사이드바, 대화, 메시지, 마크다운, 승인 카드, API 클라이언트
  components/  shadcn UI
  routes/      _index.tsx, api/*
server/        프로덕션 진입점: entry.ts(앱 또는 모델 프로세스), main.ts(CLI/acp),
               serve.ts(node:http + React Router, Host 검사, 정적 파일),
               runtime-assets.ts(실행 파일 자원 풀기), launch-project.ts(실행 폴더를 프로젝트로 열기)
scripts/       package.ts(실행 파일 만들기), smoke-package.ts(배포물 확인)
```

## Interface

실행 명령은 위 `실행` 절, API 라우트는 위 `API 라우트` 절, 디렉터리 구조는 위 `구조` 절을 참고한다.

- `developmentApiProxy` (`vite.config.ts`) — `EffectFunction.dual(2, ...)`로 `(target, backendBuildId)` 형태와 `(backendBuildId)(target)` 형태를 모두 받는다. Vite `ProxyOptions`를 돌려주고, 요청에 `x-context-agent-build-id` 헤더가 없을 때만 backendBuildId를 넣는다
- `default` (`vite.config.ts`) — `defineConfig(({ command }) => ...)` Vite+ 설정. `ManagedRuntime.make(NodeFileSystem.layer)`로 Effect를 실행해 env를 읽고 define, test, server.proxy, lint, plugins(lingui `macroTransform`, tailwindcss, reactRouter), resolve, optimizeDeps, ssr, pack, run.tasks를 만든다
- `import.meta.env.VITE_CONTEXT_AGENT_BUILD_ID` — `CONTEXT_AGENT_BUILD_ID`(없으면 `""`)를 JSON 문자열로 인코딩해 클라이언트 코드에 주입하는 define 상수
- `lingui.config.ts` — 앱(`app/`)의 Lingui 설정. 원문·유일 로케일 `ko`, 카탈로그 `app/locales/{locale}`, 추출기는 `@lingui/native-tools`의 `createSwcExtractor()`, 출처는 줄 번호 없이 적는다. Vite 플러그인도 이 설정으로 매크로를 바꾼다
- `server/lingui.config.ts` — `vp pack`으로 묶는 `server/`의 Lingui 설정. 런타임 매크로(`experimental.runtimeMacro`)를 켜고 카탈로그는 `server/locales/{locale}`이다. 앱 설정에서 켜면 Vite 플러그인이 memory-agent의 런타임 메시지를 ID만 남기게 바꾸므로 따로 둔다
- `run.tasks` (`vite.config.ts`) — `build`(`react-router build`, 의존 워크스페이스 build 먼저), `i18n:extract`(두 설정으로 `lingui extract --clean`), `i18n:check`(두 설정으로 `lingui check sync --clean`, 커밋 hook이 돌린다), `bundle`(`vp pack`, build 의존), `typecheck`(`react-router typegen && tsc && tsc -p server/tests/tsconfig.json`), `package`(`node scripts/package.ts`, build 의존), `smoke-package`, `notarize`(`node scripts/notarize-macos.ts`) Vite Task 작업
- `pack` (`vite.config.ts`) — entry `{ "context-agent": "server/entry.ts" }`, esm/node, outDir `dist`. 모든 의존성을 번들하고 `codeSplitting: false`로 단일 파일을 만든다. `CONTEXT_AGENT_EXE_ASSETS`가 있으면 `exe`(fileName `context-agent`, `seaConfig.execArgvExtension: "none"`, assets)를 켠다
- `default` (`react-router.config.ts`) — React Router `Config`: `ssr: true`, `future.unstable_enableNodeReadableStream: true`
- `default` (`vite.browser.config.ts`) — 브라우저 테스트용 Vite+ 설정. Playwright chromium headless, `app/**/*.browser.tsx` 포함
- `package.json` `imports["#server-build"]` — `./build/server/index.js`(React Router 서버 빌드) 별칭
- `package.json` scripts — `dev`/`dev:agent`(`vp run memory-agent#build` 후 `node --experimental-strip-types scripts/dev.ts [agent]`), `dev:web`(`scripts/dev.ts web`), `start`(`node dist/context-agent.mjs`)
- `tsconfig.json` — 앱 타입체크 설정. `~/*` → `./app/*` 경로 별칭, `.react-router/types` rootDirs, `server/tests`·`build`·`dist` 제외. `@effect/language-service`는 편집기 기능만 켜고 진단은 끈다(Effect 규칙은 루트 `vite.config.ts`의 Oxlint 설정)
- `components.json` — shadcn 설정(style `base-mira`, css `app/app.css`, baseColor zinc, lucide, 별칭 `~/components`, `~/components/ui`, `~/lib/utils`, `~/lib`, `~/hooks`)
- `entitlements.plist` — macOS hardened runtime 권한 `allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`
- [AGENTS.md](./AGENTS.md) — 앱 작업 지침
- [app](./app/README.md) — React Router v7 앱 루트(`root.tsx`, `entry.server.tsx`, `routes.ts`, `app.css`)
- [scripts](./scripts/README.md) — 개발(`dev.ts`)과 SEA 실행 파일 패키징·공증·스모크 점검 스크립트
- [server](./server/README.md) — `context-agent` 실행 파일의 프로덕션 진입점(`entry.ts`, `main.ts`, `serve`, 저장소 lock, 개발 백엔드 경계)

## Invariants

- dev `/api` 프록시는 이미 `x-context-agent-build-id` 헤더가 있는 요청의 헤더를 덮어쓰지 않는다. 헤더 없는 레거시 요청에만 startup build id(`CONTEXT_AGENT_BUILD_ID`, 없으면 `"missing"`)를 넣는다
- `/api` 프록시는 `CONTEXT_AGENT_DEV_BACKEND`가 truthy(`isTruthy`)일 때만 켜진다
- SSR `noExternal`은 `command === "build"`일 때 `true`(모든 JS 의존성 번들)이고, dev에서는 `["memory-agent"]`만이다. memory-agent는 TypeScript 소스로 배포되기 때문이다. 프로덕션 서버와 실행 파일은 node_modules 없이 동작해야 한다
- 네이티브·임베딩 패키지는 정적으로 import하지 않는다. memory-agent가 runtime 폴더에서 `require`한다
- Node SEA는 스크립트 하나만 담으므로 `pack.outputOptions.codeSplitting: false`로 동적 import도 인라인해야 한다. 인라인한 동적 import는 그 줄에 닿을 때 평가되므로, 모델 프로세스로 뜬 실행 파일은 `server/entry.ts`에서 앱을 읽지 않는다
- SEA `execArgvExtension: "none"` — 배포 앱은 `NODE_OPTIONS`를 무시해야 한다. 개발자·도구의 Node 플래그가 앱을 바꾸거나 깨뜨리면 안 된다
- `typecheck`·`package`·`smoke-package`·`notarize` 작업은 캐시하지 않는다(`cache: false`). Vite Task가 TypeScript 7 native tsc가 읽는 파일을 추적하지 못하고, 실행 파일 기동이 파일 추적과 충돌하기 때문이다
- `build` 작업은 워크스페이스 의존성 build(turbovec 네이티브 애드온까지)가 먼저 끝나야 한다. `bundle`과 `package`는 `build`에 의존한다
- `optimizeDeps.entries`는 `app/**/*.tsx`(테스트 제외) 전체를 크롤링해야 한다. 라우트만 스캔하면 다이얼로그·설정 페이지 의존성을 첫 사용 때 발견해 페이지가 리로드되고 클릭이 사라진다
- `CONTEXT_AGENT_EXE_ASSETS` 파일은 `Record<string, string>` JSON이어야 한다. Schema 디코딩 실패 시 설정 로드가 실패한다
- `entitlements.plist`의 세 권한은 각각 없으면 실행 파일이 시작되지 않는다. turbovec·onnxruntime·sharp·keyring·oxc-parser 네이티브 애드온은 `<storage>/runtime`에 풀려 타 서명자 서명으로 로드되므로 library validation을 끈다
- lint는 `react/rules-of-hooks`, `react/only-export-components`(allowConstantExport), `vite-plus/prefer-vite-plus-imports`를 error로 강제하고 typeAware·typeCheck를 켠다
- 서버 측 코드(API route loader/action, 서버 런타임 연결, 개발·패키징 scripts)는 Effect 기반으로 작성한다. Promise/콜백 인터페이스는 경계에서만 변환한다. React UI에는 적용하지 않는다(`AGENTS.md`)
- UI는 shadcn으로만 구현한다(`AGENTS.md`)
- 상태를 바꾸는 API 요청은 교차 사이트 요청을 거부한다(위 `API 라우트` 절)
- 같은 저장 위치를 사용하는 backend는 하나만 실행된다(위 `실행` 절)
- 실행 파일 서버는 `127.0.0.1`에만 열고 루프백이 아닌 Host는 거부한다(위 `프로덕션 서버와 실행 파일` 절)

## Side Effects

- `vite.config.ts`가 환경 변수 `CONTEXT_AGENT_DEV_BACKEND`, `CONTEXT_AGENT_BUILD_ID`, `CONTEXT_AGENT_EXE_ASSETS`, `CONTEXT_AGENT_EXE_DIR`를 Effect `Config`로 읽는다
- `CONTEXT_AGENT_EXE_ASSETS`가 비어 있지 않으면 그 경로의 JSON 파일을 `FileSystem.readFileString`으로 읽는다
- 모듈 로드 시 설정 평가용 `ManagedRuntime.make(NodeFileSystem.layer)` 런타임을 만든다
- dev 서버 프록시가 `/api` 요청을 `CONTEXT_AGENT_DEV_BACKEND` 대상 백엔드로 전달하고 `x-context-agent-build-id` 요청 헤더를 설정한다
- `vp pack`이 `dist/context-agent.mjs`를 쓰고, exe 설정이 켜지면 `CONTEXT_AGENT_EXE_DIR`에 `context-agent` 실행 파일을 만든다
- Vite Task 작업이 `react-router build`, `vp pack`, `tsc`, `node scripts/package.ts`, `node scripts/smoke-package.ts`, `node scripts/notarize-macos.ts` 자식 프로세스를 실행한다
- `vite.browser.config.ts`가 Playwright로 headless chromium 브라우저를 띄워 테스트한다
- 앱 데이터는 `~/.context-generactive-agent`에 저장되고, 실행 파일은 첫 실행에서 네이티브 패키지와 worker 자원을 `~/.context-generactive-agent/runtime/<해시>`에 푼다(위 `실행` 절)

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
