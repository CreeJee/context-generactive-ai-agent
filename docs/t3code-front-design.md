# t3code 포크를 기본 화면으로 쓰는 설계 (초안 2026-12-02)

상태: 초안. 코드 변경 전이다. 사용자 결정은 "결정" 절에, 아직 정하지 않은 것은 "정해야 할 것" 절에 둔다.

## 배경

- 범용 채팅 화면(composer, 모델 선택, 슬래시 명령, 대화 목록)을 전용 클라이언트 수준으로 따라가는 비용이 크다. 이 프로젝트만 가진 것은 기억(node·edge·provenance, 벡터 검색)과 Goal 오케스트레이션(project → Goal → card 우선순위 트리, 검증, 통합)이다.
- 그래서 채팅 화면은 t3code에 맡기고, 이 저장소는 엔진과 엔진 고유 화면(보드, 판단 요청, 기억 근거)만 갖는다.

## 결정 (사용자, 2026-12-02)

1. 기본 화면은 t3code 포크다. 포크 저장소는 `CreeJee/context-generactive-t3code`(원본 `pingdotgg/t3code`)이고, 이 저장소 안에 넣지 않는다.
2. ACP는 다른 클라이언트(Zed, 원본 t3code)에도 열어 둔다. 포크 전용 프로토콜을 만들지 않는다.
3. 겹치는 개념은 t3code 쪽이 더 나으면 t3code 것을 쓰고, 이 저장소의 것은 더 만들지 않는다.
4. card 실행은 지금처럼 엔진이 한다(이미 구현된 칸반 오케스트레이션). 외부 에이전트가 card를 실행하는 구조는 이 설계 범위가 아니다(decisions.md "Goal worker와 owner RPC를 없앤다").
5. 작업은 `feat/engine-mcp` 브랜치에서 하고, 다 될 때까지 main에 merge하지 않는다.

## 구조

```text
t3code 포크 (화면)                         이 저장소 (엔진)
┌───────────────────────────┐   ACP stdio   ┌──────────────────────────┐
│ thread ── ACP provider ───┼──────────────▶│ context-agent acp (브리지) │
│                           │               │        │ HTTP             │
│ 미리보기 창 ───────────────┼── HTTP ──────▶│ 앱 백엔드 (owner 프로세스)  │
│ t3-code MCP 서버 ◀─────────┼── MCP stdio ──│  모델 호출, 기억, 칸반      │
└───────────────────────────┘               └──────────────────────────┘
```

- 모델 호출은 엔진이 한다. 구독 provider(OAuth)와 OpenAI 호환 연결(로컬 LLM)은 엔진에 그대로 있다. t3code는 모델을 부르지 않으므로 t3code가 로컬 LLM을 지원하지 않는 것은 문제가 되지 않는다.
- t3code의 thread 하나가 이 앱의 세션 하나다. 브리지는 저장소를 갖지 않고 앱 HTTP API만 부른다(`src/acp/README.md`의 기존 규칙).
- Goal 화면은 이 앱의 웹 페이지를 t3code 미리보기 창에 띄운다. 포크 안에 보드 패널을 새로 만들지 않는다.

## 포크에 넣는 것

원본을 계속 따라가기 위해 원본 파일 수정을 최소로 한다.

### 연결 방식: 전용 패키지가 아니라 "Local ACP command" 인스턴스를 미리 넣는다

- 포크에는 사용자가 직접 실행 파일을 지정하는 일반 ACP 경로가 있다(`packages/provider-acp-registry`, 설정 `source: "local"`, `commandPath`, `commandArgs`).
- 같은 방식으로 인스턴스를 서버 시작 때 넣는 선례가 있다: `apps/server/src/provider/ProviderInstanceRegistryHydration.ts`의 `seedDevReplayInstance`. 이 함수 옆에 `context-agent acp` 인스턴스를 넣는 함수 하나를 더한다.
- 전용 패키지(`packages/provider-kiro` 방식)는 쓰지 않는다. 이유:
  - 포크의 규칙(`docs/internals/03_providers.md`)이 일반 ACP 에이전트는 일반 경로를 쓰고, 전용 패키지는 ACP 명세 밖 동작이 필요한 경우로 한정한다.
  - 전용 패키지는 새 파일 약 10개와 원본 파일 7~12개 수정이 필요하고, 자주 바뀌는 `provider-acp`의 adapter 인터페이스를 따라가야 한다.
  - 일반 경로는 모델 목록, 슬래시 명령, 로그인 방법을 ACP로 물어서 채운다. 전용 패키지는 이를 직접 구현해야 한다.
- 일반 경로로 부족한 것이 확인되면(전용 아이콘, 명세 밖 동작) 그때 전용 패키지를 다시 검토한다.

### 기본값으로 만들기

새 thread가 이 에이전트를 고르게 하려면 다음을 바꾼다(원본 파일 수정).

- `ServerSettings.defaultModelSelection`을 이 인스턴스로 채운다(처음 한 번, 사용자가 바꾼 값은 유지).
- 정렬 순서에서 이 인스턴스가 먼저 오게 한다(`apps/server/src/provider/providerStatusCache.ts`).
- Codex로 고정된 곳을 확인한다: 처음 만드는 thread(`apps/server/src/serverRuntimeStartup.ts`), 첫 실행 안내(`apps/web/src/components/onboarding/WelcomePage.tsx`), 제목·커밋 메시지 생성 기본값(`packages/shared/src/serverSettings.ts`).
- 이 에이전트가 정상 상태가 아니면 t3code는 다른 정상 provider를 고른다. 그래서 "앱이 안 떠 있음", "로그인 안 됨"을 상태로 정확히 알려야 한다.

### 배포할 때 지킬 것

- 포크를 배포하려면 이름, 로고, 아이콘, `assets/`를 모두 바꾸고 비공식임을 밝혀야 한다(`TRADEMARK.md`). MIT는 코드에만 적용된다. 에이전트에게 보내는 "T3 Code에서 실행 중" 문구(`packages/provider-core/src/server/runtimeInstructions.ts`)도 대상이다.
- 원본은 새 provider PR을 받지 않는다(`CONTRIBUTING.md`). 이 변경은 포크에만 남는다.
- 실행 파일을 데스크톱 앱에 함께 싣는 것은 뒤 단계다. 그 전에는 PATH의 `context-agent`를 쓴다.

## 엔진에 넣는 것 (이 브랜치)

지금 브리지(`src/acp/agent-bridge.ts`)가 알리는 능력은 `loadSession`과 `embeddedContext`뿐이다. t3code가 쓰는 ACP 기능과 비교한 차이:

| 기능 | 지금 | 필요한 일 |
| --- | --- | --- |
| 앱이 안 떠 있을 때 | `unreachable`로 실패 | 브리지가 앱 백엔드를 띄우고 기다린다. Zed에서도 같게 동작한다 |
| 로그인·프로젝트 등록 안 됨 | 거절(`login_required`, `ProjectNotRegistered`) | 거절 메시지에 설정 페이지 주소를 넣는다. 등록은 계속 웹 페이지만 한다(보안 규칙 유지) |
| 모델 목록과 전환 | 없음 | 세션 설정 옵션(`category: "model"`)으로 모델 목록을 알리고 `session/set_config_option`을 받는다 |
| t3code 도구 받기 | `session/new`의 `mcpServers`를 쓰지 않음 | 받은 MCP 서버(stdio)를 그 세션의 도구로 붙인다. 이것으로 에이전트가 `preview_open`을 불러 Goal 화면을 연다 |
| Plan 표시 | 없음 | 보드의 card 상태를 ACP `plan` 갱신으로 보낸다. thread 안에 진행 상황이 보인다 |
| 슬래시 명령 | 없음 | `available_commands_update`로 알린다 |
| 이미지 입력 | `image: false` | 엔진이 이미지를 받으므로 켠다 |
| 탐색용 세션 | 해당 없음 | t3code는 상태를 확인할 때 `session/new`를 실제로 열고 지운다. `session/delete`를 받고, 탐색 세션이 대화 목록과 기억에 남지 않게 한다 |
| 도구 승인 | `request_permission`으로 전달(있음) | t3code의 권한 모드와 맞는지 확인한다 |

Goal 화면:

- Goal 하나만 보이는 단독 페이지(예: `/goals/<id>`)를 만든다. 채팅과 사이드바 없이 보드, 판단 요청, 진행 상황을 보인다. `report` 경로가 같은 방식의 선례다.
- 에이전트는 Goal을 시작할 때 이 주소를 답변에 적고, t3code 도구가 있으면 미리보기 창을 연다.
- 주소는 `127.0.0.1`이다. t3code의 원격 환경에서는 열리지 않는다. 지금은 범위 밖이다.

MCP 서버(`src/mcp-server`)는 이 단계에서 만들지 않는다. 운전자는 t3code 앞의 사용자이고 보드 조작은 Goal 페이지에서 한다. 다른 에이전트가 Goal을 다뤄야 하는 필요가 확인되면 그때 만든다.

## 단계

1. **연결 확인(코드 없음).** 원본 t3code 설정에 `context-agent acp`를 Local ACP command로 넣고 Goal 하나를 끝까지 돌린다. 막히는 것을 위 표와 대조해 적는다.
2. **브리지 보강(엔진).** 앱 자동 실행, 거절 안내, 모델 목록, 탐색용 세션 처리. 여기까지 되면 t3code에서 일반 대화가 된다.
3. **Goal 화면(엔진).** 단독 페이지, `mcpServers` 받기, 미리보기 열기, Plan 갱신.
4. **포크 기본값(포크).** 인스턴스 미리 넣기, 기본 선택, Codex 고정 지점 정리.
5. **배포(포크).** 이름·아이콘 교체, 실행 파일 함께 싣기.

각 단계는 실제 provider로 Goal을 돌려 확인한다.

## 위험

- **원본 변경 속도.** t3code는 하루에도 여러 번 바뀐다. 포크 변경을 "함수 하나 추가 + 기본값 몇 곳"으로 묶어 두지 않으면 rebase 비용이 커진다.
- **thread마다 프로세스 하나.** t3code는 thread마다 에이전트 프로세스를 띄운다. 브리지는 가볍지만, 앱 자동 실행이 여러 브리지에서 동시에 일어나도 백엔드는 하나만 떠야 한다(저장소 root마다 백엔드 하나 규칙).
- **대화 단위 차이.** Goal 하나가 card 여러 개를 병렬로 돌리는 모습을 thread 하나에서 보여야 한다. Plan 갱신과 미리보기 창으로 충분한지는 1단계에서 확인한다.
- **이 브랜치의 수명.** main은 2주에 커밋 250개쯤 바뀌고 DB 마이그레이션은 순번으로 관리된다. 이 브랜치에는 마이그레이션을 넣지 않고, main 위로 자주 rebase한다.
- **기존 웹 UI.** 설정, 로그인, 프로젝트 등록, 보드는 계속 웹 페이지가 한다. 동결하는 것은 범용 채팅 부분뿐이다.

## 정해야 할 것 (사용자)

1. t3code에서 보낸 메시지를 기억에서 사용자 발화로 다뤄도 되는가. (t3code는 프롬프트 앞에 실행 환경 안내문을 덧붙인다. 이 안내문이 사용자 발화로 기억되지 않게 떼어 내야 한다.)
2. t3code의 권한 모드(Supervised, 자동 승인 등)와 이 앱의 프로젝트 권한 모드(`ask`, `auto`, `full`) 중 어느 쪽이 기준인가.
3. 배포할 포크의 이름.
4. 기존 웹 UI의 채팅 화면을 언제 없앨 것인가(동결만 할지, 포크가 기본이 된 뒤 지울지).
