# t3code 포크를 기본 화면으로 쓰는 설계 (초안 2, 2026-12-02)

상태: 초안. 코드 변경 전이다. 초안 1(얇게 붙이기)을 사용자 기조에 맞춰 다시 썼다. 사실은 두 저장소를 읽어 확인한 것이고, 줄 번호까지 확인한 근거는 조사 보고에 있다. 직접 실행해 확인한 것은 없다.

- 엔진 저장소: 이 저장소. `E` = `packages/memory-agent/src`
- 포크 저장소: `~/etc/context-generactive-t3code` (`CreeJee/context-generactive-t3code`, 원본 `pingdotgg/t3code`). `T` = 그 저장소 루트

## 결정 (사용자, 2026-12-02)

1. 이 프로젝트의 강점은 기억과 Goal 오케스트레이션이다. 범용 채팅 화면은 더 만들지 않는다.
2. 기본 화면은 t3code 포크다. ACP는 다른 클라이언트(Zed, 원본 t3code)에도 열어 둔다.
3. **개념이 겹치면 t3code의 것을 기준으로 삼는다.** t3code 쪽이 더 잘 설계되어 있다고 보고, 필요한 것은 깊게 가져온다.
4. card 실행은 엔진이 한다(이미 구현된 칸반 오케스트레이션).
5. 엔진 쪽 작업은 main에서 브랜치를 따서 하고 끝나는 대로 main에 넣는다(2026-12-06에 바꿈. 처음에는 `feat/engine-mcp`에 모아 두고 다 될 때까지 merge하지 않기로 했으나, 1단계 변경이 기존 동작을 바꾸지 않고 main에 들어가 그대로 두기로 했다).

## 구조

```text
포크 (화면과 대화 기록)                            엔진 (이 저장소)
┌──────────────────────────────────┐              ┌───────────────────────────┐
│ thread ─ provider-context-agent ─┼─ ACP stdio ─▶│ context-agent acp (브리지)  │
│            │ (서버 쪽 driver)      │              │        │ HTTP              │
│            └─────────────────────┼─ HTTP ──────▶│ 앱 백엔드 (owner 프로세스)   │
│ 보드 패널 ◀─ 구독 RPC ─ driver     │              │  모델, 기억, 칸반, 승인      │
└──────────────────────────────────┘              └───────────────────────────┘
```

- 대화는 ACP로 오간다. 보드, 판단 요청, Goal 상태처럼 ACP에 없는 것은 포크의 driver가 엔진 HTTP API를 직접 불러 화면에 넘긴다. 그래서 ACP 부분은 명세대로 남고 다른 클라이언트도 대화는 그대로 쓴다.
- Goal 오케스트레이션은 브리지 프로세스가 아니라 앱 백엔드에서 돈다. t3code는 쉬는 세션의 에이전트 프로세스를 30분 뒤 끝내는데, 끝나는 것은 브리지뿐이라 Goal은 계속 돈다.
- 모델 호출은 엔진이 한다. 구독 provider와 OpenAI 호환 연결(로컬 LLM)은 엔진에 그대로 있다.

## 개념 대응

t3code 기준으로 맞춘다. "지금"은 엔진의 현재 동작이다.

| t3code                            | 엔진의 지금                                                                                              | 맞추는 방법                                                                                                                                                                                                         | 크기  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Project (폴더에 묶인 작업 공간)   | `projects` 표. 웹 페이지나 CLI로만 등록. 브리지는 등록된 root와 정확히 같은 폴더만 받는다                | t3code에서 프로젝트를 열면 등록된다. worktree 폴더는 새 프로젝트가 아니라 그 저장소의 프로젝트로 본다                                                                                                               | 중    |
| Thread (대화와 작업 기록)         | 세션. 제목은 항상 "ACP", 이름 바꾸기 없음, 지우면 기억까지 지움                                          | thread가 기준이다. 제목을 받는다. thread 삭제와 보관은 둘 다 엔진의 보관으로 받아 기억을 남긴다                                                                                                                     | 중    |
| Turn                              | run. 세션마다 하나만. 엔진이 스스로 시작한 run 중에 온 메시지는 실패한다                                 | 진행 중이면 대기열에 넣는다(웹은 이미 그렇게 한다)                                                                                                                                                                  | 소~중 |
| Runtime mode (thread별 권한 모드) | 프로젝트별 `ask`·`auto`·`full`. 실행 중인 보드의 card 승인과 Plan 승인도 이 값을 읽는다                  | 세션별 값으로 바꾼다. 읽는 곳 전부가 세션(카드는 Goal의 세션)에서 찾게 한다                                                                                                                                         | 대    |
| Worktree (thread의 별도 checkout) | Goal 브랜치는 프로젝트 root의 HEAD에서 시작하고 그 브랜치로 merge한다                                    | Goal이 thread의 폴더와 브랜치에서 시작하고 그 브랜치로 merge한다                                                                                                                                                    | 대    |
| Checkpoint (turn 뒤 저장 지점)    | 채팅 run이 작업 폴더를 바꾸기 직전에 숨은 git ref에 찍는다(`checkpoints/`, 2026-12-06). 되돌리기는 CLI뿐 | t3code 것을 쓴다. 엔진이 thread 브랜치에 올린 커밋이 "그 turn의 변경"으로 보인다. t3code의 지점은 context-agent의 turn에서도 찍힌다(확인함). 엔진의 지점은 끄지 않고 둘 다 찍는다(아래 "Checkpoint는 둘 다 찍는다") | 없음  |
| Subagent 표시                     | 자식 세션과 Work Trace. 브리지는 도구 호출 한 줄로만 보인다                                              | 일반 서브에이전트는 t3code의 subagent로 보낸다. card 에이전트는 그 목록과 같은 모양의 별도 메뉴 항목에 실행 중과 끝난 것을 나눠 보인다                                                                              | 중    |
| Provider instance, 로그인         | `/api/auth`, `/api/accounts`, 웹 설정 화면                                                               | driver의 상태 확인과 ACP 로그인 방법으로 t3code 설정 화면에 보인다                                                                                                                                                  | 중    |
| 모델 선택                         | 세션별 값이 있음. ACP로는 알리지 않음                                                                    | 세션 설정 옵션으로 목록을 알리고 전환을 받는다                                                                                                                                                                      | 소~중 |
| `/goal` (thread의 목표 표시)      | Goal. 웹 페이지의 Goal 전환으로만 시작된다. 브리지에는 방법이 없다                                       | t3code의 `/goal`이 엔진 Goal을 시작한다                                                                                                                                                                             | 중    |

t3code에 대응이 없어 엔진 것으로 남는 것: 기억, Goal과 card, 검증, card 통합, 판단 요청(`human_decision`).

### 권한 모드 대응

| t3code 모드       | 뜻                              | 엔진                                                                                      |
| ----------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| Supervised        | 명령과 파일 변경마다 묻는다     | **없다.** `ask`는 프로젝트 안 파일 수정을 묻지 않는다. 새로 만들어야 한다                 |
| Auto-accept edits | 파일 수정은 자동, 명령은 묻는다 | 지금의 `ask`와 같다                                                                       |
| Auto              | 자동 검토가 위험한 것만 묻는다  | `auto`                                                                                    |
| Full access       | 묻지 않는다                     | `full`. 자격 증명·`.git`·저장소 경로 보호는 그대로 둔다. OS 샌드박스는 걷어낸다(계획 070) |

- t3code는 모드를 ACP로 보내지 않는다. 에이전트의 승인 요청에 모드대로 대신 답할 뿐이다. 그래서 driver가 모드를 세션 설정으로 엔진에 전달해야 한다(Kiro·fx가 쓰는 방식).
- 사람이 없는 실행(card 에이전트, card 승인, Plan 승인)은 그 Goal을 시작한 thread의 모드를 따른다.
- t3code는 지원하지 않는 모드를 Supervised로 내린다. 그래서 Supervised는 빼놓을 수 없다.

### t3code가 사용자 글에 덧붙이는 것

t3code는 사용자 글과 같은 블록에 안내문을 감싸 보낸다(`<t3_code_instructions>…<user_request>…`). 엔진은 사용자 메시지를 기억의 사용자 발화로 저장하고, 사용자 발화만 기억을 고칠 권한과 권한 판단의 의도 근거를 갖는다. 그대로 두면 안내문이 그 권한을 갖는다. driver가 사용자 글을 따로 표시해 보내고, 브리지는 표시된 부분만 사용자 발화로 저장한다. 표시가 없는 클라이언트(Zed)는 지금처럼 전체를 사용자 글로 본다.

## 확인된 제약

포크 쪽:

- **turn이 없을 때 온 갱신은 화면에 나오지 않는다.** driver가 이어가기 요청(`continuationRequests`)을 연결해야 하고, 그러면 엔진이 깨운 실행마다 "Background activity updated"라는 실행이 thread에 생긴다. Kiro·fx는 연결하지 않았고 일반 ACP 경로는 연결했다.
- **승인과 질문은 열린 turn이 있어야 한다.** turn 밖의 승인 요청은 실패한다. card 에이전트의 승인과 판단 요청은 ACP가 아니라 보드 패널에서 받아야 한다.
- **provider 전용 상태를 화면에 보낼 일반 통로가 없다.** 보드는 새 구독 RPC가 필요하다(contracts, 서버 `ws.ts`, 권한, client-runtime). 본뜰 것은 prompt suggestion 구독과 `pull-requests` 오른쪽 패널이다.
- **계획 모드 화면은 원본에서 지워졌다**(2026-11-08). Goal의 Plan 승인을 t3code 계획 모드에 대응시킬 수 없다. Plan과 card 승인은 보드 패널에서 한다.
- **모드를 바꾸면 세션이 닫힌다.** driver가 세션 안에서 모드를 바꿀 수 있다고 알려야 Goal 도중 모드 변경이 대화를 끊지 않는다.
- **checkpoint는 thread 폴더를 통째로 찍는다.** card worktree는 지금처럼 thread 폴더 밖(`~/.context-generactive-agent-worktrees`)에 둔다.
- **배포하려면 이름·로고·아이콘을 모두 바꾸고 비공식임을 밝혀야 한다**(`T/TRADEMARK.md`). 원본은 새 provider PR을 받지 않는다.

엔진 쪽:

- **세션별 권한 모드는 DB 열이 필요하다.** 마이그레이션은 순번으로 관리되어 오래 가는 브랜치에서 더하면 main과 충돌한다. 작업을 main에서 따서 하므로(결정 5) 마이그레이션도 그 작업과 함께 main에 넣는다. 열을 더하기만 하는 변경이라 기존 동작은 바뀌지 않는다.
- **서버에 인증이 없다.** "등록은 웹 페이지만"은 브리지 안의 규칙이지 서버 경계가 아니다. 자동 등록을 열어도 지켜야 하는 검사: realpath·폴더·저장소 겹침 검사, `/`·홈·실행 파일 폴더 거절(지금은 CLI에만 있다), 자격 증명·`.git` 경로 보호, MCP 서버와 외부 에이전트의 신뢰 확인.
- **worktree에서 시작하면 잠금 키가 갈린다.** 저장소 판별이 worktree 폴더를 돌려줘서, 같은 저장소의 worktree끼리 merge 직렬화와 접근 금지 목록이 따로 논다. 저장소 공통 폴더(`git rev-parse --git-common-dir`) 기준으로 바꿔야 한다.
- **보관된 세션은 계획자가 깨어나지 않는다.** thread 보관이 실행 중인 보드를 멈추지는 않으므로, 보관할 때 Goal을 중지한다(아래 "정한 것" 2).

## 포크에 넣는 것

원본을 따라가기 위해 새 코드는 새 패키지와 새 폴더에 두고, 원본 파일은 등록 지점만 고친다.

- `packages/provider-context-agent`: `provider-fx`를 본뜬 전용 provider. 초안 1은 일반 ACP 경로를 권했지만, 모드 전달·보드·사용자 글 표시가 ACP 명세 밖이라 전용이 필요하다. 포크의 규칙도 그 저장소가 직접 책임지는 provider에는 전용 패키지를 허용한다.
  - 실행: `context-agent acp`. 상태 확인: 앱이 떠 있는지, 로그인됐는지, 모델 목록.
  - 모드 → 엔진 세션 설정. 세션 안 모드 변경 지원.
  - 이어가기 요청 연결(엔진이 깨운 실행 표시).
  - 엔진 HTTP API 클라이언트(보드, 판단 요청, Goal 시작).
- 보드: 구독 RPC 하나와 오른쪽 패널 하나(web), 시트 하나(mobile). 엔진의 보드 화면(`apps/agent/app/entry/chat/board` 약 3.5천 줄, 보드·판단 관련 패널 약 2.6천 줄)을 t3code 화면 구성에 맞춰 다시 만든다.
- 기본값: 새 thread가 이 provider를 고르게 한다. Codex로 고정된 곳(처음 thread, 첫 실행 안내, 제목 생성 기본값)을 함께 고친다.
- 등록 지점(원본 파일 약 7~12개): driver 목록, client 목록, 정책, 기본 사용 목록, 정렬 순서, 번역.

## 엔진에 넣는 것

- 브리지(`E/acp`): 앱 자동 실행, 프로젝트 자동 등록과 worktree 대응, 세션 제목, 모델 목록과 전환, 모드 받기, 사용자 글 표시 읽기, 진행 중일 때 대기열, 받은 MCP 서버 붙이기, 이미지, Goal 시작, 탐색용 세션이 기억에 남지 않게 하기.
- 권한: 세션별 모드, Supervised 수준(프로젝트 안 파일 수정도 묻기).
- 칸반: Goal을 지정한 폴더와 브랜치에서 시작, 저장소 기준 잠금 키.
- API: 세션 이름 바꾸기, Goal 단위 보드 구독.

## 없어지는 것

`apps/agent/app/entry`(약 2만 5천 줄, 테스트 제외) 중:

- t3code가 대신한다: 채팅 약 5.5천 줄, 대화 목록, 앱 틀.
- 포크에 다시 만든다: 보드, Goal 표시줄, 판단 요청함, Work Trace, 대기 알림.
- t3code 설정 화면으로 옮긴다: 계정, 모델, 권한, MCP, 스킬, 칸반 설정.
- 그대로 둔다: `report`(이미 단독 경로).

마지막 단계에서 이 저장소의 웹 UI를 지운다. 그 전까지는 동결하고 설정과 보드에 계속 쓴다.

## 단계

각 단계는 실제 provider로 돌려 확인하고, 그 상태로 쓸 수 있게 끝낸다.

1. **대화.** 전용 provider, 앱 자동 실행, 프로젝트 자동 등록, 모델 목록, 사용자 글 표시. 보드는 기존 웹 페이지를 t3code 미리보기 창으로 본다.
2. **권한 모드.** 세션별 모드, Supervised, driver의 모드 전달. 엔진 쪽은 끝났다(`docs/decisions.md` "대화마다 권한 모드를 둔다", "파일 수정도 묻는 권한 모드 `supervised`를 더한다"). 모드는 ACP 표준 `session/set_mode`로 받는다. t3code의 공용 ACP 어댑터가 thread의 모드를 그 요청으로 보내는 통로(`sessionModeForPolicy`)를 이미 갖고 있어서, 다른 ACP 클라이언트도 같은 방법으로 모드를 바꾼다. Supervised에서도 읽기만 하는 명령은 묻지 않는다.
3. **Goal과 worktree.** `/goal`로 시작, thread의 폴더·브랜치에서 시작해 그 브랜치로 merge, 엔진이 깨운 실행 표시. worktree thread의 채팅 run은 사본에서 돌아도 카드가 아니다: 보드가 띄운 run에만 붙는 표시(`ToolFence.boardRun`)를 주지 않아야 그 폴더에서 commit할 수 있고 되돌리기 지점도 찍힌다.
4. **보드 패널.** 구독 RPC, 오른쪽 패널, 판단 요청과 card 승인. 4a 메뉴(읽기), 4b 에이전트 열기·글 보내기, 4c 보드 패널, 4d 판단·승인·알림, 4e 보관 전 알림, 4f 휴대폰, 4g 보드 편집(`/board`, 엔진 MCP 창구)을 했다. 실제 앱 화면으로 보는 확인이 남았다.
5. **설정 옮기기.** 로그인과 계정, 모델, 나머지 설정. 5a(계정과 모델, 에디터 로그인), 앱 설정(Settings의 context-agent 묶음 네 페이지), 프로젝트 부분(5b), 이미지 생성을 했다. 아래 "5단계: 설정 옮기기"를 본다.
6. **정리와 배포.** 이 저장소의 웹 UI 삭제, 포크 이름·아이콘 교체, 실행 파일 함께 싣기.

## 뒤집거나 고치는 기존 결정

진행하면 `docs/decisions.md`에 바뀐 이유와 함께 적는다. 주요한 것:

- 프로젝트 등록은 앱 화면에서만 한다 → 클라이언트에서 폴더를 열면 등록된다.
- 권한 모드는 프로젝트 단위다 → 대화 단위다. card 승인과 Plan 승인도 따라간다.
- 프로젝트 안 파일 수정은 묻지 않는다 → Supervised에서는 묻는다.
- 에디터가 준 MCP 서버는 쓰지 않는다 → 쓴다.
- Goal은 프로젝트 root의 현재 브랜치에서 시작한다 → 대화의 폴더와 브랜치에서 시작한다.
- 보드는 본문 영역의 화면이다, 판단 요청함 → 포크의 패널로 옮긴다.

## 정한 것 (사용자, 2026-12-02)

1. **thread 삭제는 엔진의 보관으로 받는다.** t3code도 정리한 thread를 보관으로 다룬다. 기억과 Goal 기록은 남는다. 기억까지 지우는 동작은 따로 둔다.
2. **thread를 보관하면 실행 중인 Goal을 중지한다.** 보관하기 전에 "Goal도 중지됩니다"라고 알린다. 일시정지로 하지 않는 까닭: 일시정지한 Goal은 열린 Goal로 남아 프로젝트의 Goal 순서에 계속 있고, 그 Goal의 merge를 기다리는 다른 Goal도 계속 기다린다(`kanban/scheduler.ts`의 `waitingOn`). 중지는 되돌릴 수 없다(`goal-transitions.ts`에서 중지된 Goal은 다시 시작을 거절한다). thread를 다시 꺼내도 Goal은 이어지지 않고 새 Goal로 시작한다.
3. **card 에이전트는 thread 안의 별도 메뉴 항목으로 보인다.** t3code에서 subagent를 여는 목록과 같은 모양의 메뉴 항목을 하나 더 둔다. 실행 중인 것과 끝난 것을 나눠 보인다. 하나를 열면 그 에이전트의 대화를 보고 글을 보낼 수 있다. t3code의 subagent 표시 자체에 card를 끼워 넣지는 않는다(부모의 worktree를 보여 주고 turn이 열려 있을 때만 생긴다).
4. **card의 진행은 thread에 쌓지 않는다.** 3의 메뉴와 보드 패널에서 본다. thread에는 계획자의 실행만 보인다.

3에서 확인할 것(기술): 실행 중인 card 에이전트에 사용자가 글을 보내는 통로가 엔진에 있는지. 지금 확인한 것은 판단 요청(human_decision)에 답하는 통로뿐이다. 2에서 확인할 것: Goal을 중지할 때 돌고 있던 card가 어떻게 끝나는지.

## 정해야 할 것 (사용자)

1. ~~배포할 포크의 이름~~ 정했다(2026-12-08). 앱 이름 "Context Agent", 식별자 `com.creejee.context-agent`, 데이터 폴더 `~/.context-agent-desktop`, 명령 `ca-desktop`이다. 설치, 업데이트, 버전 확인은 포크의 GitHub 릴리스에서 하고, README와 사용자 문서, triage는 포크 저장소를 가리킨다. 그 밖의 T3 이름(모바일 안내, `app.t3.codes` 링크, 에이전트 피드백 문구, GitHub 별 요청, 앱이 만드는 커밋의 작성자, Codex에 알리는 클라이언트 이름)은 원본대로 둔다. 사용자가 "에이전트를 보낼 수만 있으면 되고 전체를 포팅할 필요는 없다"고 했다. 포크의 릴리스 파이프라인(서명, 배포 작업)과 GitHub 저장소 설정(Issues, Discussions, 라벨)은 첫 배포 때 맞춘다.
2. context-agent 설치 버튼(아래 "설치와 첫 실행"). 6단계에서 실행 파일을 포크 앱에 함께 실으면 사용자는 포크 앱 하나만 설치하고, 설치 버튼은 업데이트와 다른 버전 시험에 쓰인다.

## 1단계 구동 확인 절차

1단계(대화)를 실제 provider로 확인하는 절차. GUI 구동 확인은 사용자 실행(샌드박스 소켓 바인딩 제한).

### ① 엔진 앱 실행

`~/etc/context-generactive-agent`에서 `pnpm dev` (UI 5173, 백엔드 5180, /api는 5173 프록시). 개발 체크아웃에서는 브리지의 앱 자동 실행이 동작하지 않는다(`app_start_failed`) — 개발용 래퍼를 쓴다.

### ② 개발용 context-agent 래퍼 (일회성)

```sh
mkdir -p ~/.local/bin && printf '#!/bin/sh\nexec node "$HOME/etc/context-generactive-agent/apps/agent/server/main.ts" "$@"\n' > ~/.local/bin/context-agent && chmod +x ~/.local/bin/context-agent
```

확인: `context-agent` 실행 시 사용법에 `context-agent acp [--port 5173]`이 보인다.

### ③ 포크 준비

`~/etc/context-generactive-t3code`에서 `pnpm install`(새 워크스페이스 패키지 링크) 후 `pnpm dev:desktop` (첫 실행은 Electron 런타임 다운로드로 오래 걸림). 데스크톱은 백엔드 내장이라 페어링 화면이 없다.

### ④ Settings → Providers에서 context-agent 활성화

App URL 기본 `http://127.0.0.1:5173`, Command는 `context-agent` 또는 래퍼 경로.

### ⑤ 새 스레드 → provider context-agent → 폴더 열기

포크가 `<Command> acp`를 그 폴더에서 스폰한다.

### 확인 포인트

- **(a) 상태 카드가 ready와 로그인 상태를 보이고 모델 목록이 앱 카탈로그로 채워진다.** 통과: 상태 카드에 ready/로그인 표시, 모델 목록이 비어 있지 않고 엔진 앱 카탈로그와 일치. 실패: 상태 카드가 ready가 아니거나 모델 목록이 비어 있거나 엔진과 불일치.
- **(b) 스레드 제목·모델 전환이 엔진 앱 대화에 반영된다** (`_meta["context-agent"]`, POST /api/sessions/:id/model). 통과: 스레드 제목 변경과 모델 전환이 엔진 앱 대화에 그대로 나타남. 실패: 전환/제목 변경이 엔진 앱에 반영되지 않거나 앱과 불일치.
- **(c) 폴더가 엔진 앱에 자동 등록된다.** 통과: 폴더를 열자마자 엔진 앱 프로젝트 목록에 그 폴더의 저장소가 등록됨. 실패: 자동 등록이 일어나지 않거나 잘못된 저장소가 등록됨.
- **(d) 사용자 글이 안내문 없이 사용자 발화로 저장된다** (엔진 앱에서 첫 메시지 확인). 통과: 첫 메시지가 엔진 앱에 안내문 없이 사용자 발화로 저장됨. 실패: `<t3_code_instructions>`/`<user_request>` 안내문이 저장되거나 안내문·사용자 글이 섞여 저장됨. (bridge-user-text 카드와 연동)

### 확인 결과 (2026-12-06)

포크의 context-agent provider로 thread를 열어 대화가 오갔다. (a)(c)(d)는 통과했다. (b)는 모델 적용만 확인했고, thread 제목을 바꿨을 때 엔진에 반영되는지는 보지 않았다.

확인하면서 포크에서 고친 것:

- 상태 확인이 `/api/models`를 provider 없이 부르고 `/api/auth`를 문자열 하나로 읽어, 떠 있는 앱을 "not reachable"로 보였다.
- 모델 선택에 effort와 호환 모델의 endpoint 계정이 빠져 세션을 열 때 400으로 거절됐다.

남은 빚:

- **세션을 여는 데 실패하면 빈 세션이 엔진에 남는다.** 브리지가 세션을 만든 뒤에 포크가 모델을 적용하고, 적용이 거절되면 t3code가 세션 열기를 다시 시도해 시도마다 세션이 하나씩 생긴다. 엔진의 세션 생성(`POST /api/sessions`)이 모델을 같이 받아 만들기 전에 검사해야 없어진다. 2단계의 세션별 권한 모드도 세션을 만들 때 같이 넘겨야 하므로, 그때 모델과 함께 넣는다.

## 2단계 확인 결과 (2026-12-06)

엔진 쪽은 main에 있다. 포크 쪽은 `provider-context-agent` 브랜치에 있다.

실제 브리지를 stdio로 띄워 t3code가 보내는 순서대로 요청을 보내 확인했다. 엔진은 저장 폴더와 포트를 따로 준 격리 인스턴스였고, 모델은 키 없이 쓰는 호환 endpoint의 실제 모델이었다.

- 쓸 수 없는 모델로 `session/new`를 하면 거절되고 대화가 생기지 않는다.
- `session/new`가 모드 넷을 알리고, `_meta`로 준 모드로 시작한다.
- `ask`에서 프로젝트 안 파일 쓰기는 묻지 않고 실행된다.
- `session/set_mode`로 `supervised`로 바꾸면 같은 파일 쓰기에서 승인 요청이 온다. 승인하면 파일이 생기고, 거절하면 생기지 않는다.
- `session/load`가 바꾼 모드를 그대로 알린다. 모르는 모드는 거절한다.

확인하지 못한 것: t3code 화면에서 모드를 바꿨을 때 위 요청이 실제로 나가는지. 포크의 모드 대응 함수는 단위 테스트로, 공용 ACP 어댑터는 기존 테스트 170개로 확인했다.

1단계에서 남긴 빚(세션을 여는 데 실패하면 빈 세션이 남는다)은 여기서 없앴다.

## Checkpoint는 둘 다 찍는다 (2026-12-06)

사용자가 이 결정을 t3code 연동 쪽에 맡겼다(다른 thread의 에이전트가 전한 말이다. 사용자에게 직접 확인하지는 않았다).

**결정: 엔진의 되돌리기 지점을 그대로 둔다. t3code가 붙어 있어도 끄지 않고, t3code의 지점에 맞추지도 않는다. 엔진 쪽에서 바꿀 것은 없다.**

확인한 것:

- t3code는 context-agent provider의 turn에서도 지점을 찍는다. 1단계 구동 확인 때의 대화(엔진 세션이 02:57:06에 생김)에 맞춰 포크 저장소에 `refs/t3/orchestration-v2/checkpoints/.../ordinal/0`(02:57:04)과 `ordinal/1`(02:57:10)이 생겨 있다. turn 앞과 뒤다.
- 두 지점은 ref 이름이 달라 서로 건드리지 않는다. 둘 다 사용자의 index, HEAD, 브랜치를 건드리지 않는다.

그렇게 정한 까닭:

- **t3code의 지점은 turn이 열려 있을 때만 찍힌다.** 엔진이 스스로 깨운 실행(보드가 계획자를 부른 run, 알림이 깨운 run)은 turn 밖에서 돌므로 엔진의 지점만 남는다. 이 실행들이 사람이 보지 않는 동안 파일을 바꾸므로 지점이 가장 필요한 자리다.
- **끄려면 클라이언트가 "내가 찍는다"고 알리는 통로를 새로 만들어야 한다.** 그렇게 얻는 것은 run마다 0.2초쯤이고, 잃는 것은 위의 실행에서의 지점이다. turn 안의 run만 끄려면 엔진이 "지금 turn이 열려 있는가"를 알아야 하는데, 엔진은 그것을 모른다.
- **맞추면 t3code 안쪽 형식에 묶인다.** t3code의 ref는 thread 단위의 순번(`ordinal/<n>`)이고 그 순번을 t3code의 DB가 갖고 있다. 엔진이 같은 꼴로 찍으면 순번이 어긋나고, 원본이 형식을 바꿀 때마다 깨진다.
- **Zed 같은 다른 클라이언트에는 t3code의 지점이 없다.** 엔진의 지점이 유일한 것이다.

되돌리는 길은 둘로 남는다. turn의 변경은 t3code 화면에서, 엔진이 스스로 깨운 실행의 변경과 다른 클라이언트에서의 변경은 엔진 CLI(`context-agent memory checkpoints list|restore`)에서 되돌린다.

다시 볼 때: 3단계에서 엔진이 깨운 실행을 thread에 보이게 연결하면(`continuationRequests`) 그 실행도 t3code의 turn이 되어 t3code가 지점을 찍는다. 그때는 t3code로 쓰는 동안 엔진의 지점이 전부 중복이 되므로, 끌지를 그때 다시 본다.

사용자에게 물을 것: ACP만 쓰는 클라이언트의 사용자가 CLI 말고 대화 안에서 되돌릴 길이 필요한가. 방법은 브리지가 ACP의 명령 목록으로 되돌리기 명령을 알리는 것이다. 지금은 만들지 않는다.

### 화면에서 확인한 것 (2026-12-06)

엔진 개발 서버와 포크를 다시 띄운 뒤 사용자가 확인했다.

- 포크에서 Supervised로 연 thread가 엔진에 `supervised` 모드와 화면에서 고른 모델로 생긴다. 모드와 모델은 세션을 만들 때 같이 들어가서 `session/set_mode`는 따로 나가지 않았다.
- Supervised thread에서 파일을 쓰게 하면 t3code 화면에 승인 요청이 뜬다.

보지 않은 것: thread를 연 뒤 화면에서 모드를 바꿨을 때 `session/set_mode`가 나가는지(이 요청 자체는 브리지에 직접 보내 확인했다).

## 능력 호환 (2026-12-06에 범위에 넣음)

사용자 결정: t3code가 provider에게 기대하는 능력 가운데 엔진이 할 수 있는 것은 모두 호환되게 한다. 3단계와 같이 진행한다.

"브리지"는 엔진의 ACP 브리지, "포크"는 `provider-context-agent`, "원본 고침"은 t3code 공용 코드를 고쳐야 한다는 뜻이다. 상태는 이 표를 고쳐 가며 적는다.

| 능력                       | 지금                        | 필요한 것                                                                                                                                                                                                           | 상태                                                                    |
| -------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 생각(추론) 글 보이기       | 버린다                      | 브리지가 `agent_thought_chunk`로 보낸다                                                                                                                                                                             | 함 (모델로 확인 못 함)                                                  |
| 컨텍스트 사용량            | 버린다                      | 브리지가 `usage_update`로 보낸다                                                                                                                                                                                    | 함 (모델로 확인 못 함)                                                  |
| 실패한 도구 호출           | 완료로만 보인다             | 브리지가 `failed` 상태로 보낸다                                                                                                                                                                                     | 함                                                                      |
| 이미지 첨부                | 빈 글이 된다                | 브리지가 이미지를 앱에 올리고 `promptCapabilities.image`를 알린다                                                                                                                                                   | 함 (모델로 확인 못 함)                                                  |
| 슬래시 명령                | 글로 저장된다               | 브리지가 명령 목록을 알리고 `/goal`, `/execute`, `/compact` 등을 엔진 동작으로 옮긴다                                                                                                                               | 함                                                                      |
| 대화 제목                  | 처음에만 받는다             | 브리지가 `session_info_update`로 알린다. 앱에서 바꾼 이름은 앱의 변경 이벤트(프로젝트의 `sessions`)를 따라가 바뀔 때 알린다. t3code → 엔진 이름 바꾸기는 원본 고침                                                  | 함 (양쪽 방향, 화면 확인 전)                                            |
| 실행 중에 온 메시지        | 실패한다                    | 브리지가 엔진의 대기열에 넣는다                                                                                                                                                                                     | 함                                                                      |
| 멈춤                       | 확인 필요                   | 멈춘 `session/prompt`가 15초 안에 `cancelled`로 답해야 브리지가 죽지 않는다                                                                                                                                         | 확인함 (브리지 테스트: 멈추면 prompt가 cancelled로 돌아온다)            |
| 세션 안 모드 변경          | 모드를 바꾸면 세션이 닫힌다 | 포크가 세션 안에서 바꿀 수 있다고 알린다                                                                                                                                                                            | 함 (화면 확인 전)                                                       |
| 엔진이 스스로 시작한 실행  | 보이지 않는다               | 브리지가 그 실행을 따라 읽어 보내고, 포크가 이어가기 요청을 연결한다. 브리지가 그 실행의 시작과 끝을 `_context-agent/work`로 알리고, 포크가 끝 알림으로 이어가기 turn을 끝낸다                                      | 함: 따라 읽기, 끝 알림, 멈춘 승인은 그 turn에서 묻기 (4d). 화면 확인 전 |
| Goal (`/goal`)             | 없다                        | 브리지가 `/goal`을 Goal 전환과 첫 메시지로 옮기고 Goal의 상태를 알린다. 앱이나 보드가 바꾼 상태는 대화의 변경 이벤트(`run-state`)를 따라가 바뀔 때 알린다. 포크가 그 상태를 thread의 Goal 표시줄에 보인다           | 함 (화면 확인 전)                                                       |
| thread의 폴더와 브랜치     | 저장소의 주 폴더에서 돈다   | 세션이 worktree를 기억하고, 도구와 Goal이 거기서 돈다                                                                                                                                                               | 함 (화면 확인 전)                                                       |
| Plan 표시                  | 없다                        | 브리지가 엔진의 Plan과 card를 ACP `plan`으로 보낸다. Goal과 같이 앱의 변경 이벤트를 따라가 바뀔 때 보낸다                                                                                                           | 함: 계획 문서, 작업 목록, 승인 버튼 (화면 확인 전)                      |
| 서브에이전트 표시          | 도구 호출 한 줄             | 브리지가 자식 대화의 갱신을 보내고 포크가 읽는다                                                                                                                                                                    | 4단계로 (card 에이전트 메뉴와 같은 통로)                                |
| 압축 (`/compact`)          | 없다                        | 브리지가 엔진의 압축을 부른다. 포크가 명령 목록에 `compact`를 넣고 `compactViaAdvertisedCommand`를 켜서, t3code의 `/compact` 메뉴와 압축이 그 명령을 보낸다                                                         | 함 (포크는 `a6ae1c600b`, 화면 확인 전)                                  |
| thread 보관·삭제 알림      | 엔진이 모른다               | t3code가 세션을 닫는 까닭을 넘기지 않는다. 원본 고침                                                                                                                                                                | 함 (화면 확인 전)                                                       |
| 받은 MCP 서버(t3code 도구) | 버린다                      | 브리지가 열 때마다 앱에 넘기고, 엔진이 그 대화에만 붙인다(run, 서브에이전트, Goal의 card). 신뢰 확인 없음                                                                                                           | 함 (화면 확인 전)                                                       |
| 실행 중 조종(steer)        | turn이 끝날 때까지 기다린다 | 브리지가 진행 중인 prompt의 run에 새 prompt를 `interrupt`로 넣고 turn을 이어받는다. 그 run이 메시지를 읽기 전에 실패하거나 멈추면 메시지를 앱의 대기열에서 거둔다. 포크가 `steersWithPrompt`를 켠다                 | 함 (포크는 `195a322156`, 화면 확인 전)                                  |
| 모델 고르기(ACP option)    | 포크만 HTTP로 바꾼다        | 브리지가 모델과 추론 강도를 `configOptions`로 알리고 받는다(Zed 등). 포크는 쓰지 않는다                                                                                                                             | 함 (Zed 확인 전)                                                        |
| 도구 호출의 diff           | 결과 글 한 줄               | 브리지가 파일을 바꾸는 호출에 ACP `diff`(파일 전체의 전과 후, 절대 경로)를 싣는다. 읽은 파일로 증명될 때만 보낸다. 실패하거나 거부된 호출은 실패를 `rawOutput`으로도 실어 t3code가 실패 글을 patch로 읽지 않게 한다 | 함 (화면 확인 전)                                                       |
| 제목·커밋 글 생성          | 없다                        | 엔진이 `POST /api/generation`(도구·기억·대화 없이 모델 한 번, JSON Schema 모양의 답)을 열고, 포크가 t3code의 공용 runner로 부른다. 리뷰 가이드는 checkout을 읽어야 해서 빠진다                                      | 함 (모델로 확인 못 함)                                                  |
| 버전·사용량 한도 표시      | 없다                        | 엔진이 `GET /api/version`과 `GET /api/accounts/quota`로 알리고, 포크가 상태 확인 때 읽는다. 브리지도 ACP `agentInfo.version`에 릴리스를 넣는다                                                                      | 함 (화면 확인 전)                                                       |
| 보드 편집 (4g)             | 엔진 웹 페이지에서만        | 브리지의 `/board` 명령이 모델 없이 고친다. t3code의 다른 에이전트는 엔진 MCP 창구(`/mcp`)와 skill로 읽고 고친다. 둘은 같은 구현(`goal-board`)으로 웹 보드의 일을 모두 한다                                          | 함 (화면 확인 전, 창구는 포크가 자동 등록)                              |

### 능력 호환 첫 묶음의 확인 (2026-12-06)

- 브리지 테스트 19개가 통과한다. 새로 본 것: 명령이 모델에 가지 않고 앱의 동작이 되는 것, 실패한 도구 호출이 `failed`로 가는 것, 다른 화면이 시작한 run이 prompt 없이 에디터에 닿는 것, 앱이 답하는 중에 온 prompt가 대기열에 들어가 그 메시지를 읽은 run이 끝날 때 돌아오는 것.
- 격리한 엔진에 실제 브리지를 붙여 본 것: 이미지 능력과 명령 목록이 알려지고, `/goal`이 Goal 모드로 바꾸고, `/chat`이 되돌리고, Plan이 없을 때의 `/execute`와 Goal이 없을 때의 `/goal pause`가 거절 사유를 말한다.
- 실제 모델로는 확인하지 못했다. 키 없이 쓰는 endpoint에 그 시각에 연결되지 않았다. 생각 글, 사용량, 이미지, `/compact`, `/goal <글>`로 Goal이 저장되는 것은 모델이 있어야 본다.
- 포크 쪽(이어가기 요청, 세션 안 모드 변경)은 타입 검사와 테스트만 통과했고 화면에서 보지 않았다.

정한 것(기술):

- `/goal`의 낱말은 t3code가 읽는 것과 같게 했다. `/goal`만 치면 Goal 모드로 바꾸기만 하고, `pause`, `resume`, `clear`는 Goal을 일시 중지, 재개, 중지하고, 그 밖의 글은 Goal 모드로 바꾼 뒤 사용자 메시지로 보낸다. 이미 Goal이 있는 대화에서는 모드를 건드리지 않고 글만 보낸다.
- prompt 밖에서 도는 run의 승인은 에디터에 묻지 않는다. 에디터는 승인 요청을 prompt 안에서만 받기 때문이다. 그 승인은 앱에 남고, 4단계의 보드 패널에서 받는다.
- 앱이 시작한 run을 찾는 방법은 1.5초마다 대화의 상태를 읽는 것이다. 두 번 사이에 끝난 run은 기록에서 읽어 보낸다.

### Goal 표시줄 (2026-12-06)

사용자 결정: 표시줄은 t3code 코드를 고쳐서 보이게 한다.

- 브리지는 Goal의 목표와 상태(active, paused, blocked, complete)를 `session_info_update`의 `_meta["context-agent"].goal`에 실어 보낸다. ACP에 Goal을 위한 갱신이 없어서다. 바뀌었을 때만 보낸다.
- 포크에서 고친 원본 코드는 두 곳이다.
  - `Orchestrator.ts`의 `goalDriverFor`: Goal을 직접 돌리는 provider 목록에 `contextAgent`를 넣었다.
  - 공용 ACP 어댑터: flavor가 에이전트의 갱신에서 Goal을 읽는 훅(`readGoal`)을 받는다. 이 훅이 있으면 Goal이 그것을 세운 prompt가 끝나도 지워지지 않고, 에이전트가 없다고 알릴 때까지 남는다. 훅이 없는 provider의 동작은 그대로다.
- 표시줄의 Clear는 `/goal clear`(Goal 중지), Resume은 `/goal resume`을 보낸다. 둘 다 브리지가 받는다.
- 확인: 브리지 테스트(Goal을 저장하면 active, `/goal pause` 뒤 paused, `/chat` 뒤 없음), 공용 어댑터 테스트(명령으로 세운 Goal이 prompt 뒤에도 남고, 차례 밖의 보고가 반영되고, 다음 차례가 지우지 않고, 없다는 보고에 지워진다), 기존 어댑터 테스트 170개. 화면에서는 아직 보지 않았다.

### thread의 폴더와 브랜치 (2026-12-06)

엔진 쪽은 끝났다(`docs/decisions.md` "대화가 저장소의 worktree에서 돈다"). 대화를 만들 때 `worktreePath`를 주면 그 대화의 run과 Goal이 그 폴더와 거기 checkout된 브랜치에서 돈다. 저장소 기준 잠금 키도 함께 넣었다.

남은 일은 브리지다. 브리지가 thread의 폴더를 받아 그 저장소의 프로젝트를 찾고, `POST /api/sessions`에 `worktreePath`로 넘긴다. 프로젝트 폴더 자신을 넘겨도 된다(엔진이 worktree 없음으로 적는다). 엔진이 422 `worktree_rejected`로 답하면 그 폴더는 프로젝트 저장소의 checkout이 아니다. 화면 확인은 브리지를 고친 뒤에 한다.

### 능력 호환 둘째 묶음 (2026-12-06)

- Plan: 브리지가 Plan의 card를 순서대로 ACP `plan` 갱신으로 보낸다. backlog와 ready는 pending, done은 completed, 그 밖은 in_progress다. Chat 모드로 돌아가면 빈 목록을 보내 지운다.
- 제목: 엔진 → 에디터는 `session_info_update`의 `title`로 보낸다. t3code → 엔진은 포크가 thread 이름이 바뀔 때 엔진의 이름 바꾸기 API를 부른다(공용 ACP 어댑터에 `applyThreadTitle` 훅을 더했다).
- 서브에이전트 표시는 4단계로 옮겼다. 엔진의 서브에이전트는 시작 영수증만 돌려주고 나중에 보고하므로, t3code에 보이려면 자식 대화의 글을 따로 보내야 한다. card 에이전트 메뉴가 같은 통로를 쓴다.
- thread 보관·삭제 알림은 아직 뒤에 있다. t3code는 세션을 뗄 때 까닭을 글("Thread archived.")로만 넘긴다. 글을 읽어 가르지 않으려면 원본의 effect 계약에 까닭을 값으로 더해야 한다.

### t3code의 Plan과 thread 보관·삭제 (2026-12-06)

사용자가 바란 것은 t3code의 Plan과 남은 ACP 능력을 마저 잇는 것이다.

t3code 원본은 Plan 모드 화면을 지웠다(`521ac7c218`): 입력창의 Plan 전환, `/plan`, Implement 버튼이 없고, 웹과 모바일의 모든 전송이 기본 모드로 고정된다. 남은 것은 계획 카드(복사, 내려받기, 저장)와 작업 목록이다. 그래서 t3code의 Plan 모드를 되살리지 않고, 엔진의 Goal 구체화 단계를 그 남은 화면에 잇는다.

- **계획 카드**: 브리지가 승인을 기다리는 Plan(draft, ready)을 markdown 문서로 보낸다(`plan_update`, markdown). 목표, 요약, card와 완료 기준, 위험, 정해야 할 것, 승인하는 방법이 들어간다. 보드가 시작하거나 Chat 모드로 돌아가면 거둔다(`plan_removed`).
- **작업 목록**: card를 대화에 묶인 목록으로 보낸다(`plan_update`, items). t3code는 타임라인의 "Tasks 완료/전체" 줄과 thread 상세의 작업 목록에 보인다.
- **승인 버튼**: 포크의 계획 카드에 "Approve and run"을 더했다. provider가 `/execute` 명령을 알릴 때만 보이고, 누르면 그 명령을 보낸다. 다른 provider의 카드는 그대로다.
- **Plan 모드로 들어가기**는 `/goal`이다. t3code의 Plan 전환은 되살리지 않았다.

thread 보관·삭제:

- 포크의 detach effect가 thread가 보관됐는지 지워졌는지를 값으로 싣고(`threadClosed`), 세션 runtime이 세션이 닫히기 전에 듣는다(`onThreadClosed`). 전에는 까닭이 "Thread archived." 같은 글뿐이었다.
- context-agent는 그때 엔진의 Goal을 중지하고 대화를 보관한다. 지운 thread도 엔진에서는 보관이다(엔진의 삭제는 기억을 지운다). 앞서 사용자가 정한 대로다.
- 보관한 thread를 다시 꺼내면 브리지가 `session/load`에서 엔진의 대화를 되살린다. 중지한 Goal은 이어지지 않는다.
- 하지 않은 것: 보관하기 전에 "Goal도 중지됩니다"라고 알리는 화면. t3code의 보관 확인 창을 고쳐야 한다.

확인: 브리지 테스트 22개(계획 문서와 작업 목록, 거두기, 보관된 대화 되살리기 포함), 포크의 세션 관리자·삭제·effect·ACP 어댑터 테스트. 화면에서는 보지 않았다.

### 제목·커밋 글 생성 (2026-12-06)

t3code는 thread 제목, 커밋 글, PR 제목과 본문, 브랜치 이름을 provider에게 따로 만들게 한다(`ProviderTextGeneration`). context-agent는 이것을 모두 거절했다.

- 엔진: `POST /api/generation`은 prompt와 답의 JSON Schema를 받아 모델에게 한 번 묻는다. 도구, 기억 recall, 대화 저장은 없다. 답을 JSON으로 읽고 tool 입력과 같은 검증기로 schema에 맞는지 본 뒤 그 JSON을 답한다. 맞지 않으면 422 `output_schema_mismatch`와 까닭 목록이다. 2분이 넘으면 504 `generation_timeout`이다.
- 모델: 요청이 준 선택(provider, model, effort, account)을 쓰고 provider가 그 모델을 나열하는지 먼저 본다. 선택이 없으면 앱이 고른 모델이다. 포크는 thread의 모델을 세션과 같은 표(`engineSelectionFor`)로 엔진 선택에 옮기고, 엔진이 나열하지 않는 slug는 선택 없이 보낸다.
- 이미지: base64로 최대 4장, 장당 5MiB까지 받는다. 이미지를 읽지 못하는 모델에는 빼고 보낸다. t3code의 prompt에 첨부 이름이 이미 들어 있다.
- 리뷰 가이드는 checkout을 읽어 가며 써야 한다. 엔진은 이 호출에서 도구를 쓰지 않으므로 포크가 다른 provider처럼 "읽을 수 없다"로 거절한다(`withoutInvestigation`).
- 사용량 장부에는 적지 않는다. 장부는 대화에 묶이는데 이 호출에는 대화가 없다.

확인: 엔진 서비스 테스트(답 읽기, schema 불일치, 모델 없음·로그인 안 됨·목록에 없는 모델의 거절, 이미지, 시간 초과)와 포크 테스트(가짜 앱으로 요청 모양, 모델 옮기기, 이미지, 거절 문구, 리뷰 가이드 거절). 실제 모델과 화면으로는 보지 않았다.

### card 에이전트 열기와 글 보내기 (4b, 2026-12-06)

사용자 결정은 `docs/decisions.md` "t3code 보드 패널(4단계)의 동작을 정한다"의 1이고, 엔진에서 한 방법은 "사람이 card 에이전트에게 글을 보낸다"에 있다.

엔진:

- `POST /api/sessions/:session/subagents/:subagent/messages { text }`. 실행 중인 에이전트는 다음 도구 호출이 돌아올 때 읽는다(201 `Queued`, 그 전에 끝나면 그 글은 `failed`). 끝난 card 실행 에이전트는 카드를 다시 열어 그 에이전트의 대화에서 글부터 이어 간다(202 `CardReopened`, 카드의 지금 상태). 카드가 done이거나 돌지 않는 보드면 글을 Goal 대화의 계획자에게 사용자 turn으로 넘긴다(202 `SentToPlanner`). 끝난 검증·병합 에이전트는 409 `agent_finished`다.
- 자식이 단계를 저장하면 1초에 한 번쯤 부모 세션에 새 주제 `subagent-progress`를 알린다. 목록은 바뀌지 않으므로 `subagents`를 쓰지 않았다.
- `GET …/subagents?brief=1`은 task와 answer의 앞 200자만 읽는다. 실제 대화에서 목록 전체는 약 860KB였다. 2026-12-07에 상태만 담는 `GET …/subagents/status`로 대신했고, 같은 날 `?brief=1`과 전체 목록을 지웠다(아래 "서브에이전트 상태 목록").

포크(서버):

- `contextAgent.subscribeCardAgent { threadId, subagentId, limit }`: 에이전트 하나의 최근 `limit`개 메시지(글과 부른 도구의 이름·상태, 인자와 결과는 뺀다. 한 메시지는 16,000자에서 자른다)와 `hasOlder`. 보드와 같은 대화의 이벤트 스트림 하나를 나눠 쓴다. 스트림이 이미 열린 뒤에 열린 화면은 `ready`를 기다리지 않고 바로 읽는다. 모르는 에이전트나 보드의 것이 아닌 에이전트는 null이다.
- `contextAgent.command { threadId, command }`: `command`는 태그 union이고 지금은 `SendCardAgentMessage { subagentId, text }` 하나다. 4d의 판단·승인·card 승인/취소도 이 RPC에 경우로 더한다. 답은 `CardAgentMessageSent { delivery: queued | card_reopened | sent_to_planner }`, 실패는 `ContextAgentCommandError`(unknown_thread, unreachable, agent_not_found, agent_finished, empty_message, refused). operate 권한이 있어야 한다(`clientRpcPermissions.ts`, 서버의 `RPC_REQUIRED_SCOPES`).
- 보드 피드의 목록 읽기는 `?brief=1`을 썼다. 2026-12-07에 `GET …/subagents/status`로 옮겼다(포크 커밋 `25ad4ab628`).

포크(화면):

- 오른쪽 패널에 새 표면 종류 `context-agent`(id `context-agent:agent:<subagentId>`)를 더했다. Card agents 블록의 줄을 누르면 그 에이전트가 탭으로 열린다. 다른 탭처럼 닫고 다시 열 수 있고, 저장된 탭의 값이 맞지 않으면 버린다.
- 탭은 역할, 카드, 상태와 대화(글은 markdown, 부른 도구는 이름과 상태)를 보인다. 최신 글이 아래에 있고, 맨 아래를 보고 있으면 새 글을 따라간다. 앞 글은 50개씩, 많아야 500개까지 더 읽는다.
- 글 상자와 보내기 버튼(t3code의 입력창은 thread에 묶여 있어 쓰지 않았다). 보낸 뒤 한 줄로 결과를 알린다: 대기열에 들어감, 카드를 다시 엶, 계획자에게 넘김, 또는 거절 까닭. 끝난 검증·병합 에이전트는 상자를 막고 까닭을 보인다. operate 권한이 없는 클라이언트에는 상자와 버튼이 없다.

확인: 엔진 테스트(실행 중인 에이전트가 다음 도구 경계에서 글을 읽음, 읽기 전에 끝나면 `failed`, 끝난 검증자·채팅 에이전트 거절, 보드 위 카드의 에이전트가 끝나면 카드를 다시 열고 그 세대·메모로 다음 시도, 다시 열 수 없으면 계획자가 사용자 turn으로 받음, 단계 알림이 1초에 묶임, 대화 삭제가 자식의 대기열 글도 지움, 칸반 소유자에서 반려 뒤 새 세대가 돌던 카드를 사람의 글로 앞 세대에 되돌림). 포크 테스트(가짜 앱으로 대화 피드와 공유 스트림, 모르는 에이전트 null, 명령이 보내는 정확한 요청과 답·거절 해석, 권한 범위, 패널 저장소의 새 탭 열기·닫기·복원, 블록에서 에이전트를 열어 글을 보내는 브라우저 테스트와 읽기 전용 클라이언트에 상자가 없는 것). 실제 모델과 화면으로는 보지 않았다.

### 서브에이전트 상태 목록 (2026-12-07)

사용자 결정은 `docs/decisions.md` "서브에이전트의 상태를 본문 없이 따로 읽는다"에 있다. 4b의 `?brief=1`을 대신한다.

엔진:

- `GET /api/sessions/:session/subagents/status`는 서브에이전트마다 id, name, status, error, createdAt, updatedAt, board만 오래된 것부터 담는다. task와 answer는 없다. `?id=`를 되풀이하면 그 에이전트만 담는다. 보드 에이전트의 `board`는 goalInstanceId, cardId, role에 서버가 Plan에서 찾은 `cardTitle`을 더한다(카드가 대화의 지금 Goal의 것이고 Plan에 있을 때만, 아니면 null).
- 엔진 앱의 "작업 중" 항목은 task 대신 역할과 카드 제목(보드 에이전트) 또는 "서브에이전트 <이름>"(그 밖)을 보인다.
- 전체 목록 `GET …/subagents`와 `?brief=1`은 포크가 옮긴 뒤 지웠다(아래).

포크가 옮긴 것(2026-12-07, 포크 커밋 `25ad4ab628`):

- `engineBoard.ts`의 `readBoardAgents`가 `subagents?brief=1` 대신 `subagents/status`를 읽는다. `EngineSubagent`가 읽는 id, name, status, createdAt, updatedAt, board는 상태 목록에 모두 있어 decode는 그대로 된다. `board.cardTitle`도 읽어 `boardFeed.ts`의 `toBoardAgent`가 그 제목을 먼저 쓰고, 답에 제목이 없을 때만 `run-state`의 카드 표(`titles`)로 맞춘다. 앞선 Goal의 같은 id 카드에 지금 카드의 제목이 붙는 일도 없어졌다.
- 상태 endpoint가 없는 옛 엔진은 이 경로를 대화 기록 경로(`subagents/:subagent`)로 받아 `limit`이 없다고 400으로 답한다(2026-12-07 main의 엔진에서 확인). `readSession`은 이것을 `unread`로 읽는다. 포크는 `subagents?brief=1`로 다시 읽지 않으므로, 옛 엔진에서는 보드 에이전트 목록이 읽히지 않는다.
- `readAgentTranscript`(`subagents/:subagent`)는 그대로다.

엔진에서 지운 것(2026-12-07, 포크가 옮긴 뒤): `?brief=1`(`app-api/sessions.ts`의 query, `Subagents.list`의 `brief`와 `briefBySession`, `briefTextLength`, `AgentChat.subagents`의 `brief` 인자), 그리고 다른 사용처가 없던 전체 목록 endpoint `subagents`(`app-api/sessions.ts`, `.server/api/sessions.ts`의 핸들러, `AgentChat.subagents`). 테스트만 쓰던 `Subagents.list`도 지웠다. 테스트와 `eval/live-delegation.ts`는 `statuses`로 자식을 찾고, task나 answer를 보는 테스트는 그 자식을 `find`로 읽는다. `find`와 `transcript`의 `SubagentView`는 남는다.

### 에이전트 패널이 실행 중인 run을 따라 읽는다 (2026-12-09)

카드 에이전트의 도구 호출이 채팅보다 느려 보였다. 실행이 아니라 패널이 늦었다. 패널은 단계가 저장되고 `subagent-progress`(1초 묶음)가 온 뒤에야 대화 기록을 다시 읽었다. 결정과 측정은 `docs/decisions.md`의 "보드 에이전트 패널은 자식 run을 따라 읽는다"에 있다.

엔진(더하기만 함):

- `GET …/subagents/:subagent`가 `activeRun`(`{ runId } | null`)을 함께 준다. 자식 run이 시작되면 `subagent-progress`를 바로 한 번 보내서, 패널은 첫 단계가 저장되기 전에 그 run을 안다.
- `GET …/subagents/:subagent/runs/:run/events?after=`가 그 run의 AG-UI 이벤트를 채팅의 `join`과 같은 SSE로 준다. 로그는 엔진 프로세스의 메모리에만 있다.

포크(`packages/provider-context-agent`, 커밋 `3b822d5e07`):

- `board/agentRun.ts`의 `followAgentRun`이 그 SSE를 처음부터 읽는다. 단계마다 그 단계의 messageId로 메시지를 만들고(저장된 메시지와 같은 id), 글을 이어 붙이고, 도구를 실행 중 → 완료/실패로 바꾼다. 실패는 결과가 `{ "error": … }` JSON인지로 본다(ACP 브리지와 같다). 이벤트는 100ms씩 모아 보낸다.
- 연결이 끊기면 마지막으로 읽은 이벤트 뒤부터 다시 연다(최대 5번). 엔진이 거절하거나 로그를 잃었다고 하면(`effect/http-api/stream/failure` 이벤트) 그만 읽는다.
- `boardFeed.ts`의 에이전트 보기는 누군가 그 에이전트를 보는 동안 대화 기록이 말하는 `activeRun`을 따라 읽는다. 저장된 메시지 뒤에 아직 저장되지 않은 단계를 붙이고, 같은 id의 저장본이 오면 저장본을 쓴다. 대화 기록이 그 run을 더 말하지 않으면(끝남, 다른 run) 따라 읽기를 멈추고 버린다. 글도 도구도 없는 단계는 보이지 않는다.
- `activeRun`이 없는 옛 엔진에서는 전처럼 단계마다 다시 읽는다.
- 확인: 포크 테스트(따라 읽기의 단계·도구 상태·끊긴 연결의 이어 읽기·거절, 보드 피드에서 저장 전 단계가 보이고 저장본으로 바뀜)와 엔진 테스트(붙잡아 둔 자식 run을 따라 읽고 저장본의 id가 같음, 남의 run과 잘못된 offset 거절). 실제 앱 화면으로는 아직 보지 않았다.

### 보드 패널 (4c, 2026-12-07)

t3code 포크의 context-agent thread는 오른쪽 패널의 `context-agent:board` 탭에서 Goal 보드를 읽기 전용으로 본다. Goal 줄의 "Board"와 Card agents 블록 머리의 "Board"로 연다.

- 포크 서버는 board 구독 snapshot에 `board` 부분을 더한다: Goal 문장과 상태, 진행·일시 중지·루프 상태·오케스트레이터 멈춤, 병합 상태와 PR 링크, 결과, Plan 순서의 카드와 `#n`(`/board` 명령과 같은 번호), 보류, 승인과 검토자 사유, 실패 횟수, 멈춘 이유. `GET …/board`, `…/kanban`, `GET /api/sessions/:session`(Goal 부분만)에서 읽고 `run-state`마다 다시 읽는다.
- 카드는 판단 필요, 승인 대기, 막힘, 진행 중, 검증, 준비, 백로그, 완료 순서로 묶는다. 카드를 열면 작업, 완료 조건, 폴더를 `contextAgent.readCard`로 읽고, 일하는 에이전트의 탭으로 가는 링크를 보인다.
- 엔진 API는 바꾸지 않았다.
- 확인: 포크 테스트(실제 엔진에서 기록한 JSON으로 만든 snapshot, 묶음, 두 입구에서 열기, 다른 provider에는 안 보임). 실제 앱 화면으로는 아직 보지 않았다.

### 판단과 승인 (4d, 2026-12-07)

- 보드 구독 snapshot에 `decisions`(열린 판단 요청과 사실, 고를 답, `factsSeq`; `run-state`마다 읽음)와 `approvals`(Goal 에이전트의 도구 호출 승인; `relayed-approvals`마다 읽음)를 더했다. 채팅 helper와 외부 에이전트의 승인은 프롬프트가 묻는다.
- `contextAgent.command`에 `AnswerDecision`, `ApproveCard`, `CancelCard`, `AnswerApproval`, `RestartLoop`을 더했다(operate 권한). 거절 이유에 `facts_changed`, `answer_conflict`, `not_waiting`을 더했다. `facts_changed`면 서버가 판단 요청을 다시 읽어 화면이 새 사실로 다시 묻는다.
- 패널: 카드 줄 아래 판단 질문과 답 버튼, 승인 대기 카드의 Approve·Cancel과 검토 사유, "Waiting for you"의 도구 승인(Allow·Deny)과 카드 줄이 없는 판단, 멈춘 루프의 Restart. Card agents 블록과 Goal 줄에 대기 수를 보인다.
- 결정 3·4의 구현: 포크 서버의 `ContextAgentGoalWatch`가 Goal 있는 context-agent thread의 보드를 따라간다. 새 판단, 승인, Goal 완료나 실패가 보이면 정리된 thread에 `thread.unsettle`을 보내고 `contextAgent.subscribeAttention`으로 알린다. 웹은 thread 알림과 같은 방식(소리, 앱 안 알림, 데스크톱 알림)으로 보이고 누르면 보드를 연다. 같은 대기는 한 번만 알리고, 처음 읽은 보드는 기준으로만 삼는다. 사용자가 직접 정리한 thread는 Goal이 함께 멈추므로 따라가지 않는다.
- 엔진이 스스로 시작한 오케스트레이터 실행의 승인(2026-12-07): 브리지가 prompt 밖에서 따라 읽던 실행이 승인을 기다리며 멈추면, 그 실행을 보이는 이어가기 turn에서 바로 묻고 답으로 실행을 이어 간다. 포크(`97f9cd4a52`)는 initialize에서 `clientCapabilities._meta["context-agent"].answersPermissionOutsidePrompt: true`를 알리고(브리지는 이를 알린 클라이언트에만 prompt 밖에서 묻는다. Zed는 prompt 안에서만 받는다), flavor의 `wakeOnDetachedRequest`로 이어가기 turn이 시작되기 전에 온 물음도 그 turn이 시작될 때까지 붙잡는다. 브리지의 `idle`은 답으로 다시 시작한 실행이 끝난 뒤에 와서 turn을 끝낸다.
- 승인이 남은 채로 메시지를 보내면(앱이 `approval_pending`으로 거절하면) 브리지가 그 prompt 안에서 기다리는 승인을 먼저 묻고, 이어진 실행이 끝난 뒤 메시지를 보낸다. Zed처럼 prompt 밖에서 묻지 못하는 클라이언트도 이 길로 승인에 닿는다.
- t3code는 승인이 보이는 동안 보낸 메시지를 "그 승인을 거절하고 방향을 바꾼다"로 다룬다(거절을 먼저 보내고 메시지를 보낸다). 그래서 브리지는 중계가 묻는 중에 온 prompt에 자리를 바로 넘기지 않고, 답과 실행의 다시 시작이 끝난 뒤에 넘긴다. 같은 승인을 두 번 묻지 않고, 거절이 실행에 닿는다. 묻는 동안 turn을 멈추면(Stop) 실행은 다시 시작하지 않고 승인을 기다리는 채로 남으며, 다음 메시지가 다시 묻는다.
- 넘겨받는 사이에 끝난 실행(2026-12-07): 메시지가 중계에게서 자리를 넘겨받은 직후 앱의 실행이 끝나면, 예전에는 그 실행의 나머지가 엔진에만 남고 t3code에는 오지 않았다. 이제 브리지는 실행을 어디까지 보냈는지(마지막 이벤트와 끝까지 읽었는지) 적어 두고, 넘겨받은 쪽이 다음 실행을 보내기 전에 나머지를 엔진의 로그에서 이어 읽어 보낸다. 빠지거나 두 번 오는 것은 없다(브리지 테스트: 끝나기 전에 넘겨받은 실행의 도구 결과와 답이 메시지의 답보다 먼저 한 번 온다). 포크는 바꾸지 않았다.
- 확인: 포크 테스트(명령 요청, 다시 읽기, 권한, 알림 중복, 다시 꺼내기, 브라우저 테스트). 실제 앱 화면으로는 아직 보지 않았다.
- 승인 확인: 브리지 테스트(prompt 밖에서 답한다고 알린 에디터에 앱이 시작한 실행의 승인을 묻고 허용하면 실행이 이어짐, 거절하면 깨끗이 끝나고 다음 prompt가 돎, 알리지 않은 에디터에는 묻지 않고 다음 prompt가 먼저 묻고 메시지를 보냄, 묻는 중에 온 prompt는 답을 기다리고 같은 승인을 다시 묻지 않음). 포크 어댑터 테스트(initialize에 능력이 실림, 이어가기 turn이 시작되기 전에 온 물음이 그 turn에서 보이고 답한 뒤 `idle`이 turn을 완료로 끝냄; `wakeOnDetachedRequest` 없이는 물음이 사라짐). 실제 앱 화면으로는 아직 보지 않았다.

### 보관 전 알림 (4e, 2026-12-07)

- 사람이 보관·정리·삭제하면 포크 서버의 `ThreadClosedReactor`가 Goal을 멈추고 엔진 대화를 보관한다. 열린 세션이 없어도 된다.
- 자동 정리는 정리 명령의 receipt(`thread.auto-settle`)로 가려 건너뛴다. 정리 사건 자체에는 자동 여부가 없다. orchestrator도 자동 정리의 세션 detach에 `threadClosed`를 싣지 않는다.
- 화면은 끝나지 않은 Goal이 있는 context-agent thread에만 "Goal도 중지됩니다"를 묻고, 보관 해제나 정리 취소로 Goal은 돌아오지 않는다고 함께 말한다. 삭제 확인에는 한 줄을 더한다.
- 앱이 꺼져 있을 때 다시 시도하기(2026-12-07, 포크 커밋 `901da42c14`): 멈춤 요청이 앱에 닿지 못하면 `ThreadClosedReactor`가 1초에서 두 배씩, 최대 30초 간격으로 다시 보낸다. 앱이 받거나, thread가 그 방식으로 더는 치워져 있지 않으면(보관 해제, 정리 취소) 그친다. thread와 치운 방식마다 시도는 하나라서 같은 닫힘을 다시 보아도 멈춤은 한 번 간다. 엔진의 닫힘 요청은 되풀이해도 괜찮다. 엔진 API는 바꾸지 않았다. 앱이 Goal 멈춤을 거절해도 다시 보낸다(포크 커밋 `90928c279c`). 다만 `goal_missing`(Goal 없음), `goal_terminal`(이미 멈췄거나 끝남), `session_not_found`는 멈춘 것으로 친다. 멈춤이 된 뒤에만 보관을 보내고, 보관의 거절은 다시 보내지 않는다.
- 서버를 다시 시작해도 이어 가기(2026-12-07, 포크 커밋 `d36c30ac51`): 사람이 thread를 치우면 멈춤 요청(thread, 치운 방식, 앱 주소, 엔진 대화 id)을 첫 시도 전에 포크 서버의 상태 폴더에 있는 `context-agent-goal-stops.json`에 적는다. 앱이 받거나 thread가 돌아오면 지운다. 서버가 시작하면 이 파일에 남은 것만 다시 시도한다. 그래서 정리하거나 삭제한 thread도 이어지고(삭제된 thread는 대화 id를 이 파일에서 읽는다), 멈춤이 이미 닿은 Goal은 엔진 앱에서 되살려도 다시 멈추지 않는다. 앞서 쓰던 방식(시작할 때 보관된 thread 가운데 마지막으로 본 Goal이 끝나지 않은 것을 골라 엔진에 묻기)은 없앴다. 포크 서버 DB에 표를 더하지 않은 것은, 포크의 migration 번호가 upstream의 다음 번호와 부딪치기 때문이다. 파일을 읽지 못하면 경고만 남기고 빈 목록으로 시작하고, 쓰지 못하면 그 서버가 도는 동안의 다시 시도는 그대로 한다.
- 남은 것: 멈춤이 앱에 닿은 뒤 그 기록을 지우기 전에 서버가 꺼지면, 다음 시작 때 멈춤을 한 번 더 보낸다. 엔진의 닫힘 요청은 되풀이해도 괜찮아서 그대로 둔다. 휴대폰의 물음은 4f에서 했다.

### 휴대폰 (4f, 2026-12-07)

- context-agent thread에 Goal 보드 시트를 더했다. Goal 줄의 "Board"(기다리는 것이 있으면 "Board · N waiting")와 입력창 위 "Card agents" 줄로 연다. Goal 줄이 없을 때는 뒤의 것이 입구다.
- 시트는 4a~4d를 모두 담는다: Goal 문장과 상태, 멈춘 루프의 Restart, "Waiting for you"의 도구 승인과 카드 줄이 없는 판단, Card agents(누르면 대화와 글 상자가 있는 두 번째 시트), 결과, 상태별 카드와 판단 답·Approve·Cancel, 카드 세부.
- 웹과 휴대폰이 같이 쓰는 해석(묶음, 문구, 판단 글, 결과 한 줄, Goal 중지 물음, 알림 중복 거르기)을 `packages/client-runtime`(`@t3tools/client-runtime/context-agent-board-presentation`)으로 옮겼다. 화면은 React Native로 따로 만들었다.
- 보관·정리는 휴대폰에서도 "Goal도 중지됩니다"를 먼저 묻고, 삭제 확인에 한 줄을 더한다.
- 알림: 앱이 떠 있는 동안 `subscribeAttention`을 듣고 로컬 알림을 띄운다. 앱이 꺼져 있으면 오지 않는다(서버가 push를 보내지 않는다). 누르면 thread가 열린다(보드는 아니다).
- 확인: 휴대폰 테스트(시트의 답하기, 병합 판단 위치, 읽기 전용, Goal 중지 물음), 휴대폰 전체 테스트, 번역 검사. 시뮬레이터나 기기로는 보지 않았다.

### 보드 편집: `/board` 명령과 엔진 MCP 창구 (4g, 2026-12-06)

사용자 결정(`docs/decisions.md` "t3code 보드 패널(4단계)의 동작을 정한다"의 6): 보드 편집은 화면 대신 도구로 내고, 먼저 ACP 슬래시 명령, 이어서 엔진 MCP 창구와 skill을 둔다. 둘은 같은 구현을 쓴다(`E/goal-board`). 그 구현은 앱 HTTP API로만 보드에 닿으므로, 카드의 열이 무엇을 허락하는지와 변경 알림(`run-state`)은 앱의 핸들러 한 곳에 남는다.

`/board` 명령(브리지):

- `show [카드]`는 Plan의 상태와 카드를 번호(`#1`…), 열, 보류·승인 대기 표시, 카드 id와 함께 글로 보인다. 판단을 기다리는 것과 고를 답, 칸반 보드면 멈춘 루프, 판정 없이 끝난 결과, 대상 브랜치, 기다리는 Goal도 보인다. 카드를 적으면 그 카드의 설명, 완료 조건, 기다리는 카드, 계약, 판단이다. `goals`는 프로젝트의 열린 Plan을 Goal 순서로 대화 id 앞 여덟 글자와 함께 보인다. 낱말 없이 `/board`만 보내면 묶음별 쓰는 법이다.
- 카드: `add <제목>`(다음 줄부터 설명), `edit <카드> [새 제목]`(다음 줄이 있으면 설명도), `criteria <카드>`(다음 줄부터 완료 조건 하나씩), `depends <카드> [카드…]`, `move <카드> <자리 카드>`, `hold`, `release`, `requeue`, `approve`, `cancel`, `transfer <카드> <대화>`.
- 판단: `answer <카드|goal> <답>`. Plan과 보드: `close`, `start`, `restart`, `recheck`, `retarget`, `wait <대화>`, `unwait <대화>`, `order <대화|last>`.
- 모두 웹 보드와 같은 요청이다(`BoardEdit`, `BoardIntent`, `KanbanCommand`, 판단 답, 프로젝트의 `MoveGoal`). 카드는 `#번호`나 카드 id로, 대화는 대화 id나 그 앞 네 글자 이상으로 가리킨다.
- 결과와 거절은 짧은 한국어 글이다. 앱의 거절 코드는 쉬운 말로 옮긴다(예: `not_kanban` → "보드가 칸반으로 실행 중일 때만 할 수 있습니다").

엔진 MCP 창구:

- 앱 서버의 `/mcp`(streamable HTTP, 2026-07-28 판과 2025년 판 모두). 개발 HMR frontend는 `/api`처럼 dev backend로 넘긴다.
- 도구 다섯: `list_goals({ folder? })`, `read_goal_board({ conversation })`, `change_goal_board({ conversation, change })`, `answer_goal_decision({ conversation, decision, choice })`, `find_memory({ query, folder, limit? })`. 바꾸기는 `/board`와 같은 열일곱 가지(`add`, `edit`, `move`, `hold`, `release`, `requeue`, `approve`, `cancel`, `transfer`, `close`, `start`, `restart`, `recheck`, `retarget`, `wait`, `unwait`, `order`)이고, `edit`과 `add`는 카드 계약 전부(경계, 위험, 필요한 근거, 사람 판단)도 받는다. 판단은 묻는 것과 사실, 고를 답이 따로 있어 도구를 나눴다. 기억 검색은 그 프로젝트만 읽는다.
- 요청은 MCP가 읽기 전에 Host(loopback 이름만), Origin(브라우저가 보냈으면 loopback만), `Authorization: Bearer <토큰>`을 본다. 앱을 `--broadcast`로 열어도 이 창구는 loopback Host에만 답한다.
- 토큰은 앱이 시작할 때 저장소 폴더의 `mcp-token`(0600)에 한 번 만든다. 로그와 답에 싣지 않는다. 클라이언트는 그 파일을 읽는다. 바꾸려면 파일을 지우고 앱을 다시 켠다.
- skill: `E/engine-mcp/skills/context-agent-goals/SKILL.md`(영어). 도구를 언제 어떻게 쓰는지와 거절 코드를 설명하고, 로직은 없다. 창구도 같은 요지를 MCP `instructions`로 보낸다.

t3code의 다른 에이전트가 창구를 받는 법:

- t3code의 환경 단위 MCP 서버 설정(`ServerSettings.mcpServers`)은 HTTP 서버와 헤더를 받는다(`packages/contracts/src/agentTools.ts`). 민감한 값으로 표시한 헤더는 t3code의 비밀 저장소로 간다. Claude와 Codex thread는 이 항목을 받는다(`ClaudeAdapterV2`의 `claudeHttpMcpServer`, `CodexAdapterV2`의 `codexUserMcpServers`).
- 포크가 자동으로 등록한다. context-agent provider가 켜져 있으면 driver가 환경 MCP 서버 `context-agent`(HTTP, `<appUrl>/mcp`, `Authorization: Bearer <토큰>`, 민감한 값)를 둔다. 토큰은 `CONTEXT_AGENT_HOME`(provider 환경 변수 또는 t3code 서버 환경), 없으면 `~/.context-generactive-agent`의 `mcp-token`에서 읽는다. 서버가 준비되면 한 번, 그리고 앱 이벤트 스트림이 열릴 때마다(앱이 다시 시작해 토큰을 새로 만들었을 수 있다) 맞춘다. 앱을 `--storage`로 띄웠으면 `CONTEXT_AGENT_HOME`을 같게 둬야 한다.
- 쓰는 곳은 포크의 `ProviderHost.mcpServer`(`apps/server/src/provider/ProviderMcpServers.ts`)다. 자기가 마지막에 쓴 항목의 지문을 t3code 비밀 저장소에 두고, 사용자가 고치거나 지운 항목은 건드리지 않는다. `enabled: false`는 그대로 두고 토큰만 바꾼다. 지운 항목은 provider를 껐다 켜면 돌아온다. provider를 끄거나 App URL이 이 컴퓨터가 아니면 자기 항목을 지운다. 토큰 파일이 없으면 그대로 둔다.
- 손으로 등록했던 항목이 자동 항목과 다르면(예: `${CONTEXT_AGENT_MCP_TOKEN}`) 사용자의 것으로 남는다. 한 번 지우면 provider가 맡는다.
- 이 포크에는 MCP 서버 설정 화면이 없다. 항목은 settings.json의 `mcpServers`에서, 또는 에이전트의 `t3_mcp_servers_read`로 본다.
- context-agent thread에는 붙지 않는다. 브리지가 `mcpCapabilities.http: true`를 알려 에디터의 HTTP MCP 서버를 받되, T3의 context-agent 런타임이 자신의 `context-agent` 엔트리만 제외한다. 그 대화는 보드를 자기 도구로 다룬다.
- skill은 각 provider의 폴더에 링크한다. t3code는 skill을 provider마다 찾는다: Claude는 `~/.claude/skills`와 `<cwd>/.claude/skills`, Codex는 Codex app-server가 답하는 목록이다.

웹 보드의 나머지 동작(2026-12-07, `docs/decisions.md` "보드 편집 도구가 웹 보드의 일을 모두 한다"):

- 처음의 일곱 가지 뒤에 웹 보드에만 있던 것을 모두 더했다: 카드 편집(제목, 설명, 완료 조건, 기다리는 카드, 계약)과 실행 중인 카드의 변경 요청, 다른 대화로 옮기기, Plan 닫기, 판단 답, 칸반으로 전환, 루프 다시 돌리기, 결과 다시 검증, 대상 브랜치 바꾸기, Goal 사이의 기다림, 프로젝트의 Goal 순서.
- 도구 길이 없는 웹 보드의 편집 동작은 없다. `/board`는 카드 계약의 나머지(경계, 위험, 필요한 근거, 사람 판단)를 고치지 않는다. 입력창에서 쓰기에는 낱말이 너무 늘어 MCP의 `edit`에만 두었다. 카드 패널이 보이는 작업 폴더와 브랜치는 편집이 아니라서 넣지 않았다.
- 엔진 API는 바꾸지 않았다. 브리지의 앱 API 클라이언트가 이미 있던 endpoint(판단 목록과 답, `KanbanCommand`, 프로젝트의 `MoveGoal`)를 더 부르고, 칸반 보기에서 루프·결과·일정을 더 읽는다.

확인:

- 브리지 테스트: `/board`의 도움말, 보드 글, 더하기, 옮기기, 취소, 칸반이 아닐 때의 보류 거절, 없는 카드, 모르는 낱말, 모델에 아무것도 가지 않음. 고치기(제목과 설명, 완료 조건, 기다리는 카드), 카드 글, 실행 중인 카드의 수정 요청, `goals`, 다른 대화로 옮기기와 그 거절(기다리는 카드가 있음, 없는 대화), Goal 순서 앞과 맨 뒤, Plan 닫기와 닫은 뒤의 거절. 판단 글과 답(고를 수 없는 답, 열린 판단이 없음, 답한 뒤 카드가 준비 열로), 칸반이 아닐 때의 `restart`·`retarget`·`wait` 거절과 `start`의 `plan_not_executing`, `recheck`, 앱에 보낸 요청의 모양(답의 `factsSeq`와 `DecisionAnswer`, 명령마다 `KanbanCommand` 태그). 루프를 돌리지 않는 칸반 보드에서 보류, 다른 Goal 기다리기와 그만 기다리기, 차례 실행 보드의 `retarget` 거절(`not_worktree`).
- 창구 테스트(`tests/agents/engine-mcp.test.ts`): 토큰 파일이 0600이고 같은 값으로 남음, 토큰 없음·틀린 토큰·`Bearer` 없는 값은 401, 다른 Host와 다른 사이트의 Origin은 403, SDK MCP 클라이언트로 도구 목록과 다섯 도구(프로젝트 안 폴더로 찾기, 없는 폴더, 보드 읽기, 더하기, 옮기기, 거절 코드, 취소, 기억 검색). 고치기(준 필드만, 카드 이름을 id로, null로 위험 지우기, 빈 고치기와 없는 카드의 거절), 다른 대화로 옮기기(id 앞 여섯 글자), `list_goals`의 `order`로 본 Goal 순서, 보드 명령의 거절과 `recheck`, Plan 닫기. 판단이 `_tag` 없는 JSON으로 읽힘, 답의 거절(`choice_invalid`와 고를 답, `decision_not_found`)과 요청 id로 답한 뒤 카드가 준비 열로, 루프를 돌리지 않는 칸반 보드에서 보류, 기다리기와 그만 기다리기(`running.otherGoals`의 `waitedFor`), 자기 자신은 기다릴 수 없음, `retarget`의 `not_worktree`.
- 격리한 엔진(임시 저장소, `vp run dev all --backend-port 5190 --web-port 5183`)에 curl로: 앱이 시작할 때 `mcp-token`(0600)이 생기고, HMR frontend(5183)와 backend(5190) 모두 토큰 없으면 401, 다른 Origin은 403, 다른 Host는 403, 토큰이 있으면 `initialize`, `tools/list`, `tools/call`이 답한다.
- 포크 테스트: `ProviderMcpServers.test.ts`(추가, 토큰 갱신, 사용자 수정·삭제 존중, 해제), `engineMcpServer.test.ts`(토큰 파일 위치, 민감한 헤더, 로그에 토큰 없음). t3code 앱의 Claude·Codex thread에서 도구를 부르는 것은 아직 보지 않았다.

## 5단계: 설정 옮기기 (2026-12-07)

엔진이 모든 설정의 주인으로 남는다. fork 서버가 앱의 HTTP API를 RPC로 옮기고(4단계의 보드와 같은 방식), 화면은 브라우저에서 앱에 바로 닿지 않는다. t3code에 새로 저장하는 값은 없다.

### 정한 것 (사용자, 2026-12-07)

1. **자리.** 계정은 Settings → Providers의 context-agent 항목에 둔다. 나머지는 Settings의 Agents 묶음에 새로 두는 "context-agent" 항목에 두고, provider 항목에서 "엔진 설정 열기"로 간다.
2. **계정.** provider 하나가 앱의 계정을 모두 담는다. 계정마다 provider를 따로 두지 않는다.
3. **프로젝트 MCP.** 앱의 `.mcp.json` 신뢰를 그대로 두고 context-agent 항목에서 보인다. t3code의 `mcpServers`로 합치지 않는다. (5b에서 바뀌었다. 아래 "프로젝트 부분"을 본다.)
4. **외부 ACP 에이전트.** 없앤다. t3code의 provider와 `delegate_task`가 맡는다.
5. **앱의 기본 모델과 프로젝트 권한 모드.** 보이는 칸으로 둔다. Zed, CLI, 역할 모델이 기댄다.
6. **가져오기, 개선, 보고.** 가져오기는 Memory 묶음 아래에 둔다. 개선은 "개선" 묶음에서 버튼으로 찾게 하고, 결과 문서는 그 화면을 열 때만 읽는다. 문제 보고 페이지 `/report`는 엔진에 남기고 t3code는 링크한다.
7. **휴대폰.** 로그인만 한다. 엔진 설정 화면은 두지 않는다.
8. **키.** 쓰기만 한다. t3code는 받은 키를 앱의 OS 키체인으로 넘기고 상태, 로그, 설정 파일에 남기지 않는다.
9. **에디터 로그인(E2).** 브리지가 ACP 로그인을 받는다(`docs/decisions.md` "에디터의 로그인을 ACP 브리지가 받는다").

로그인은 시작한 뒤 2분이 지나면 끝나는 그대로 둔다.

### 5a 계정과 모델 (끝남)

- Providers의 context-agent 항목에서 ChatGPT와 Claude에 로그인한다. provider의 `auth`가 앱에 계정을 더하는 로그인을 시작하고, 로그인 페이지를 연다. 다른 기기의 브라우저는 끝난 주소를 붙여 넣어 끝낸다(E1, `docs/decisions.md` "다른 기기에서 한 구독 로그인을 붙여 넣은 주소로 끝낸다").
- 같은 항목의 계정 부분: 구독 계정의 목록, 쓰기, 이름 바꾸기, 지우기. OpenAI 호환 endpoint의 연결(키 바꾸기와 지우기), 모델 찾기와 등록, 모델 시험. 앱의 기본 모델과 그 추론 수준.
- 키가 실린 명령은 App URL이 이 컴퓨터일 때만 보낸다. 앱의 HTTP API에는 인증이 없기 때문이다.
- 에디터 로그인(E2): 브리지가 구독 둘을 ACP 로그인 방식으로 알리고, `authenticate`로 이 컴퓨터의 브라우저에서 계정을 더한다. fork의 context-agent 런타임은 auth-required를 받아도 스스로 로그인하지 않는다(`authenticateOnAuthRequired: false`). 대화 시작이 브라우저 로그인을 기다리며 멈추지 않고, 브리지의 안내가 곧바로 보인다.
- 확인: fork의 로그인 흐름과 계정 서버 테스트, 계정 부분의 브라우저 테스트, 가짜 브리지로 자동 로그인을 하지 않는 런타임 테스트. 엔진의 `complete` 거절과 브리지 로그인 테스트. 실제 앱 화면에서 로그인 부분을 보는 확인이 남았다.

### 앱 설정 (끝남, 2026-12-07)

- 자리를 바꿨다. 위 1의 "Agents 묶음 아래 한 항목" 대신, Settings 왼쪽 목록에 앱의 묶음을 따로 두고 이름을 앱 이름 "context-agent"로 한다. 사용자가 "별도 분류된 페이지"로 나누고 이름은 "context-agent로 맞추자"고 했다.
- 묶음의 네 페이지:
  - Goal(`/settings/context-agent/goals`): 칸반 동시 실행 수, 프로젝트 순서, 역할 모델.
  - 기억(`…/memory`): 대화 요약 시작, 다른 프로젝트 회상, embedding과 WebGPU, 가져오기와 감시와 해석. embedding 방식을 바꾸면 앱을 다시 켠 뒤에 적용된다고 알린다.
  - 도구(`…/tools`): skill 고르는 모델, Kagi 웹 검색의 키와 스위치, 이미지 생성(아래 "이미지 생성").
  - 개선(`…/improvements`): 개선 모델, 개선 찾기, 결과 문서.
- 묶음은 어떤 환경에 context-agent provider가 있을 때만 보인다. 고른 provider instance는 페이지를 옮겨도 유지된다(layout route가 고르기를 쥔다).
- `/settings/context-agent`만 연 주소와 예전 검색 주소(`#context-agent-kagi` 등)는 해당 페이지로 옮겨 간다. provider 항목의 "Open app settings"는 같은 instance로 Goal 페이지를 연다.
- 계정은 provider 항목에 남는다. 계정 묶음(구독 둘, OpenAI 호환 endpoint)마다 더하기와 지우기를 둔다(fork `2f85591c75`).
- fork 커밋: 페이지마다 `03c512a0ff`(Goal), `93bc253440`(기억), `3b7122dc45`(Kagi), `83885a2d86`(개선), 묶음과 이름 `96398c7f64`, `ae25eca4e3`.
- 확인: 페이지마다 브라우저 테스트, 설정 검색과 옛 주소 옮기기 테스트, 11개 언어 번역. 실제 앱에서 네 페이지와 묶음 이름을 봤다. "Open app settings"를 눌러 Goal 페이지로 가는 것은 아직 보지 않았다.

### 프로젝트 부분 (5b, 끝남, 2026-12-07)

앱의 프로젝트 설정은 MCP 신뢰와 로그인, 도구 힌트, skill과 읽지 못한 폴더, 보호 브랜치, Goal 순서, 다른 프로젝트 회상에서 빼기, 프로젝트 권한 모드다. 사용자는 t3code에 같은 기능이나 정책이 있으면 그것을 쓰고, 없는 것만 앱의 설정으로 잇기로 했다. 보호 브랜치 같은 보호 정책은 필요할 때만 넣는다(2026-12-07). 항목마다 이렇게 했다.

- **권한 모드.** t3code의 runtime mode가 맡는다. thread마다 고른 모드가 `session/set_mode`와 세션 `_meta`로 엔진에 가고(2단계), 새 thread의 모드는 t3code의 기본값을 따른다. 앱의 프로젝트 권한 모드는 t3code thread에 쓰이지 않으므로 옮기지 않았다. Zed와 CLI는 계속 앱의 값을 쓴다.
- **MCP 서버와 로그인.** t3code의 MCP 설정이 맡는다. 에디터가 넘긴 서버를 브리지가 대화에 붙인다(능력 호환 둘째 묶음). 위 결정 3("`.mcp.json` 신뢰를 context-agent 항목에서 보인다")은 이 규칙으로 바뀌었다. 앱의 `.mcp.json` 신뢰와 OAuth 로그인 화면은 옮기지 않았다.
- **도구 힌트.** 앱의 `.mcp.json` 서버 도구에 사용자가 덧붙이는 읽기 전용·파괴 표시다. 그 서버를 옮기지 않으므로 함께 두지 않았다.
- **skill.** provider의 `snapshotForCwd`가 앱의 skill 목록(`GET /api/projects/skills?folder=`)을 t3code의 `$` 고르기와 도구 설정에 낸다. t3code에서 끈 skill은 세션 `_meta`의 `disabledSkills`로 엔진에 가고, 엔진은 그 대화의 run에서 그 skill을 뺀다. 메시지의 `$이름`은 브리지가 그 skill을 읽으라는 지시로 바꾼다. 결정은 `docs/decisions.md` "t3code의 skill 목록과 끄기를 엔진 skill에 잇는다"에 있다(엔진 `1bcbf31d`, fork `3763afd5b6`). 읽지 못한 skill 폴더는 t3code에 보일 자리가 없어 옮기지 않았다.
- **보호 브랜치.** 넣지 않았다. 사용자가 보호 정책은 필요할 때만 넣기로 했다. 앱에 이미 설정된 값은 그대로 적용된다.
- **다른 프로젝트 회상에서 빼기.** t3code에 같은 것이 없어 Memory 설정 페이지에 프로젝트 목록과 스위치로 이었다. 스위치를 끄면 그 프로젝트의 대화가 다른 프로젝트의 기억 검색에 나오지 않는다. 앱이 이 값을 바꾸면 보내는 `projects` 알림에 화면이 다시 읽는다(fork `98100cbfaf`).
- **Goal 순서.** 패널에 버튼을 두지 않았다. t3code에는 프로젝트마다 thread 순서를 정하는 개념이 없고, 사이드바의 실행 중 thread 순서는 보이는 순서일 뿐이라 실행 순서로 쓰면 뜻이 바뀐다. 패널에서 순서를 보이려면 대화의 프로젝트를 알아야 하는데, 앱의 대화 응답에는 그것이 없어 읽을 때마다 프로젝트를 모두 훑어야 한다. t3code에서는 `/board order <대화|last>`와 MCP 도구 `change_goal_board`의 `order`로 바꾼다. 다른 Goal 기다리기(`wait`, `unwait`)도 같다.

### 이미지 생성 (끝남, 2026-12-07)

전에는 앱 웹 화면의 작성창에서 생성 모드를 고른 메시지만 이미지를 만들었다. 브리지는 이미지 요청이라는 표시를 넘기지 않아서, 설정만 옮기면 t3code에서는 효과가 없고 6단계에서 웹 화면을 걷어 내면 닿을 길이 없어진다. 사용자는 t3code에서 쓸 수 있게 만들고 흐름을 t3code에 맞추기로 했다(2026-12-07). 결정과 버린 안은 `docs/decisions.md` "t3code에서 `/image`로 이미지를 만든다"에 있다.

- **명령.** 브리지가 `/image <설명>`을 받아 앱의 이미지 경로(`POST /api/sessions/:session/images`)로 만든다. 포크 작성창의 명령 목록에 `/image`와 함께, 빠져 있던 `/board`도 더했다.
- **확인.** 유료 실행 전에 t3code의 승인 카드로 묻는다("만들기", "취소"). Claude 대화라서 프롬프트가 OpenAI로 가야 하면 한 번 더 묻는다("이번만 허용", "항상 허용", "취소"). "항상 허용"은 앱의 "Claude에서 이미지 생성"을 "항상 허용"으로 바꾼다.
- **승인 카드의 단추.** 포크의 context-agent flavor가 브리지가 보낸 선택지 이름으로 단추를 쓴다(`approvalOptions`). t3code 기본값의 "Always allow this session"은 엔진이 세션마다 기억하지 않는 허락이라 빼고, 브리지가 `allow_always`를 보낼 때만 "항상" 단추를 둔다. 도구 승인 카드도 브리지의 이름("이번 한 번 허용", "거부")으로 보인다.
- **보이기.** 만든 이미지는 앱이 저장한 파일 경로로 답에 넣는다. t3code는 답에 든 이 컴퓨터의 이미지 경로를 Codex가 만든 이미지와 같은 길로 보인다(코드로 확인했다). 작업 줄에는 "이미지 생성" 도구 호출이 남는다.
- **설정.** 도구 페이지에 "이미지 생성" 묶음을 두었다: "이미지 생성 사용" 스위치와 "Claude에서 이미지 생성"(사용 안 함, 매번 확인, 항상 허용). 이미지 생성이 꺼져 있으면 둘째는 고를 수 없다. 앱이 이 설정의 변경을 알리지 않아서, 승인 카드에서 고른 "항상 허용"은 페이지를 다시 열 때 보인다.
- 엔진 `2f223a7f`, fork `bdc27ece7e`(승인 카드와 명령 목록), `abdcff98c8`(설정).
- 확인: 엔진의 `/image` 흐름 테스트(허락, 거절, 다른 공급자 허락과 항상 허용, 앱의 거절, 멈춤)와 브리지 테스트, fork의 선택지 테스트, 설정 읽기와 명령 테스트, 도구 페이지 브라우저 테스트, 11개 언어 번역. 실제 화면에서 승인 카드와 답의 이미지를 보는 확인은 아직 하지 않았다. 실제로 만들면 비용이 든다.

### 남은 것

- 큰 개선 보고는 구독으로 보내지 않는다: 되어 있다. 개선 결과는 설정 구독에 싣지 않고, 개선 페이지를 열 때와 찾기가 도는 동안 2초마다 읽는다(fork `83885a2d86`).

### 앞서 물어 둔 것의 결정 (사용자, 2026-12-07)

엔진 MCP 창구와 card의 도구를 이을 때 물어 둔 세 가지(급하지 않다고 했던 것)는 "t3code의 설정과 일관되면 된다"로 정했다. t3code에 이미 있는 규칙과 설정을 따르고, 맞지 않는 것만 고친다.

1. card가 다른 thread에 메시지를 보내는 것. t3code 원본은 실행 중인 thread만 쓰기 도구를 쓰게 한다.
2. Goal이 도는 동안 t3code 세션을 붙잡아 두는 것. t3code는 쉬는 세션의 에이전트 프로세스를 30분 뒤 끝낸다(위 "확인된 제약").
3. full이 아닌 권한 모드에서 읽기 도구도 묻는 것.

결과:

1. 그대로 둔다. card는 다른 thread를 읽기만 하고 메시지를 보내지 않는다. t3code의 규칙과 같다.
2. 엔진이 일하는 에이전트(Goal, card, 하위 에이전트)의 목록을 `_context-agent/agents` 알림으로 에디터에 보낸다. 포크는 그 목록을 t3code의 백그라운드 작업(`pendingBackgroundTasks`, OpenCode v2가 하위 에이전트에 쓰는 것과 같다)으로 보인다. 목록이 비지 않은 동안 t3code는 세션을 끝내지 않는다. t3code의 Stop은 `session/cancel`을 보내고, 엔진은 prompt 밖에서 받은 멈춤을 앱의 멈춤으로 보내 그 에이전트들을 멈춘다(엔진 `4970db83`, 포크 `4ca72e94ce`).
   - t3code는 provider에서 소식이 올 때마다 4시간을 다시 센다(`DEFAULT_MAX_IDLE_PIN_MS`). 목록이 4시간 동안 바뀌지 않으면 t3code가 세션을 놓고, 그 뒤에는 t3code의 Stop으로 엔진의 에이전트를 멈출 수 없다. 에이전트는 앱에서 계속 돈다.
   - 받아들인 부작용: 에이전트가 일하는 동안 provider 바꾸기, 새 문맥, worktree 바꾸기를 t3code가 거절한다. Stop을 누르면 엔진이 빈 목록을 보내기 전에 t3code가 화면의 목록을 먼저 지운다. 둘 다 t3code의 기존 정책이다.
3. t3code는 자기 MCP 서버의 도구를 스스로 허가한다. Claude와 Antigravity는 Auto와 Auto-accept edits에서 그 도구를 묻지 않고, Approval required에서만 묻는다. 포크는 initialize 때 `ownMcpServers: ["t3-code"]`를 알리고, 엔진은 그 서버의 도구를 `ask`와 `auto`에서 묻지 않으며 `supervised`에서는 묻는다. 대화, 하위 에이전트, card가 모두 이 규칙을 쓴다. 사용자가 넣은 서버와 에디터의 다른 서버는 그대로 묻는다(엔진 `26e32a2f`, 포크 `c179c74294`).

## 설치와 첫 실행 (2026-12-07)

사용자가 릴리스 빌드로 시험한 적이 없으니, 포크에서 context-agent를 설치해 시험하고 안정되면 엔진 릴리스를 내자고 했다. 실제 사용자는 개발 서버로 돌리지 않으므로 처음 설치하는 사용자의 흐름으로 시험한다.

- 포크의 ACP Registry 검색은 공식 레지스트리(`cdn.agentclientprotocol.com`)를 읽고 바이너리(`.tar.gz`·`.zip`과 sha256), npx, uvx를 설치한다. 우리 릴리스 파일과 형식이 맞지만, 거기서 설치하면 일반 ACP provider가 되어 포크 전용 통합(계정, 앱 설정, 보드 패널)이 붙지 않는다. 그래서 t3code는 전용 provider가 있는 에이전트를 검색에서 숨긴다(`acpRegistryAgentIds`). 공식 레지스트리에 올리는 일은 Zed와 원본 t3code 사용자를 위한 것이고 릴리스가 안정된 뒤에 한다.
- 안: context-agent provider에 설치 버튼을 둔다. t3code의 provider 설치 기능(`providerInstallStart` 등, Antigravity와 관리형 Codex가 쓴다)으로 GitHub 릴리스에서 이 기기의 파일을 받아 `.sha256`으로 확인하고 Command를 그 경로로 바꾼다. pre-release도 고를 수 있게 해서 `0.2.0-rc.N`으로 시험한다. 0.1.6은 t3code 작업 전 빌드라 시험에 쓰지 않는다. 진행 여부는 사용자가 아직 정하지 않았다(위 "정해야 할 것" 2).
- 첫 실행 시험은 사용자 데이터와 떨어져서 한다. 포크는 빈 프로필(`--home-dir`)로, provider instance의 환경 변수에 `CONTEXT_AGENT_HOME=<빈 폴더>`, App URL은 다른 포트로 둔다. 브리지가 자기 환경을 앱에 넘기므로(`appEnvironment`) 앱도 빈 저장 폴더로 뜬다. 기본값 그대로의 시험은 정식 릴리스 전에 새 macOS 사용자 계정에서 한 번 한다.
- 시나리오: provider 추가와 설치, 빈 저장 폴더에서 로그인, 첫 thread에서 브리지가 앱을 띄우고 프로젝트를 등록, 대화와 첫 기억 검색과 Goal, t3code를 껐다 켜서 다시 붙기, rc 사이의 업데이트, 5173에 다른 서버가 있을 때, 설치본 지우기.

### 이 검토에서 찾은 문제 (고친다)

- 브리지가 띄운 앱은 분리된 프로세스라 t3code보다 오래 산다(`app-launch.ts`의 `spawnApp`). 새 버전을 설치해도 떠 있는 옛 앱이 계속 응답하고 새 브리지도 그 앱에 붙는다. 6단계에서 웹 화면을 걷어 내면 사용자가 앱을 끌 곳도 없다. 설치와 업데이트가 떠 있는 앱을 멈추고 다시 띄워야 한다.
- 앱의 기본 포트 5173은 Vite의 기본 포트와 같고, 브리지는 그 주소에서 무엇이든 HTTP로 답하면 앱으로 본다(`appStarted`). 사용자가 Vite 프로젝트를 띄워 두면 브리지가 앱을 띄우지 않고 그 서버에 요청한다.
