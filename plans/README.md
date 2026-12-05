# Implementation Plans

improve skill이 세 번에 걸쳐 만들었다. 실행하는 쪽은 계획을 끝까지 읽고 시작하고, STOP
conditions를 지키고, 끝나면 자기 행을 고친다.

- 2026-11-13, 범위는 성능: 001–003. 아래 "성능 감사" 절.
- 2026-11-14, 범위는 화면 사용성: 004–011. 아래 "화면 사용성 감사" 절.
- 2026-11-15, 범위는 칸반 보드 안쪽: 012–017. 아래 "칸반 보드 안쪽" 절.
- 2026-11-21, 범위는 기능 중복·겹침 정리: 024–027. 아래 "기능 중복 정리" 절.
- 2026-11-22, 범위는 기능 일관성 규칙(R1–R16) 구현: 028–. 아래 "일관성 규칙 구현" 절.

## 성능 감사 (2026-11-13)

측정 근거: 2026-11-13의 dev span 약 2.5시간치(span 539,047개). 그 백엔드는 commit `8451b4a1`
이전의 빌드다. 코드는 `f659bd09`–`4a803b10`에서 직접 읽었다. 003의 숫자는 같은 날 20:24(KST)에
다시 시작한 dev의 span에서 왔다.

카드 run 시간의 95.8%는 모델 호출이다. 아래 항목은 처리량이 아니라 반응성(첫 요청까지의 시간,
로드 직후의 요청 수, 유휴 부하)을 줄인다.

## Execution order & status

| Plan | Title                                                                                                                                                                                                                                                                                          | Priority | Effort | Depends on                                                   | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 001  | 첫 `ready`는 loader가 읽은 뒤로 바뀐 것이 없으면 다시 읽지 않는다                                                                                                                                                                                                                              | P2       | M      | —                                                            | DONE (검토 통과, 문서 1회 수정 뒤. merge 대기: 브랜치 `t3/first-ready-skip-refetch`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 002  | 변경을 알리는 MCP 서버의 도구 목록은 연결에 두고 다시 묻지 않는다                                                                                                                                                                                                                              | P2       | M      | —                                                            | DONE (검토 통과, 테스트 1회 수정 뒤. merge 대기: 브랜치 `t3/mcp-tool-list-kept-1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 003  | 백엔드는 listen을 시작하자마자 agent runtime을 만들기 시작한다                                                                                                                                                                                                                                 | P1       | S      | —                                                            | DONE (검토 통과, merge 대기: 브랜치 `t3/backend-builds-runtime-at-start-1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 004  | 설정 창이 프로젝트를 스스로 고르고, 바뀐 값을 바로 보인다                                                                                                                                                                                                                                      | P1       | S–M    | 018                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/settings-dialog-picks-project`, HEAD `73c70bf5`, 018 위에 commit 5개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, 새 jsdom 테스트 1개를 3번 돌려 모두 통과. 첫 실행이 멈춘 worktree가 남아 있다: 브랜치 `t3/settings-dialog-project-pick`, commit 없음, 고치다 만 변경 있음. 지워도 된다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 005  | 사이드바에서 프로젝트 고르기를 없애고, 프로젝트 헤더에 동작을 둔다                                                                                                                                                                                                                             | P1       | L      | 004                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/sidebar-project-header-actions`, HEAD `fd5f269c`, 004 위에 commit 3개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, jsdom 테스트 7개 통과. `sidebar.browser.tsx`는 13개 중 10개 통과. 남은 3개는 이 계획 전부터 실패하던 낡은 조회이고 006에서 고친다. 계획과 다른 곳: Step 2–6을 commit 하나로 냈다(중간 단계가 typecheck를 못 지남). `ProjectSection`을 쓰던 브라우저 테스트를 둘 지웠다. 보관 해제는 복원만 하고 그 프로젝트로 옮기지 않는다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 006  | 프로젝트 그룹 안을 한 목록으로 펴고, 최근 대화만 먼저 보인다                                                                                                                                                                                                                                   | P1       | M      | 005                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/sidebar-flat-conversation-list`, HEAD `7ff1ef4b`, 005 위에 commit 3개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, jsdom 테스트 9개 통과, `sidebar.browser.tsx` 13개 모두 통과(낡은 조회 3개를 고쳤고 018의 `storedFolds` 단언도 처음으로 실행돼 통과했다). Step 1·2는 commit 하나다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 007  | 판단 대기는 모든 프로젝트의 것을 모아 보인다                                                                                                                                                                                                                                                   | P2       | M      | 005                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/decision-inbox-across-projects`, HEAD `4c9841e7`, 006 위에 commit 4개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, navigation·settings jsdom 테스트 23개를 2번 돌려 모두 통과, 사이드바 브라우저 테스트 13개 통과(실행 에이전트 보고))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 008  | 대화가 자기 모델을 가진다 (저장, 실행, API)                                                                                                                                                                                                                                                    | P1       | L      | —                                                            | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/conversation-keeps-model`, HEAD `4d17f9bc`, 007 위에 commit 6개. 두 typecheck에 오류·경고 없음, `vp check`·`memory-agent#i18n:check` 통과, 서버 테스트 22개와 jsdom 테스트 24개 통과. 검토에서 찾은 것 하나: 새 대화를 만들 때 `Effect.orDie(active.selected)`라서, 설정된 공급자가 등록에 없으면(`ProviderUnavailable`) 대화 만들기가 500으로 죽는다. 전에는 대화는 만들어지고 run에서 거절 문구가 나왔다. 내 계획이 그렇게 적었다. 009의 실행 지시 첫 단계로 고친다. 실제 run이 대화의 모델을 쓰는지는 테스트가 없다. 개발 서버를 다시 시작하면 migration이 `sessions.model_selection` 열을 더한다)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 009  | 채팅에 헤더를 두고, 입력창 아래줄에서 모델·추론·권한을 고른다                                                                                                                                                                                                                                  | P1       | L      | 008, 005                                                     | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/chat-header-composer-pickers`, HEAD `50499485`, 008 위에 commit 9개(첫 commit `350a115f`가 008의 검토 지적을 고친다). 두 typecheck에 오류·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, jsdom 테스트 39개와 chat·navigation 브라우저 테스트 27개 통과. 새 선택기와 헤더를 누르는 자동 테스트는 없다(계획대로). 운영자가 화면에서 볼 것 6가지는 계획의 Done criteria에 있다. 남긴 것: `navigation/sidebar-disclosure-trigger.tsx`가 쓰는 곳 없는 파일이 됐다(아래 미계획 목록 7번). 다른 탭이 쥔 대화에서도 선택기가 눌리고 저장은 거절된다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 010  | 설정 메뉴를 다시 묶고, 테마·제보·프로젝트 개선의 자리를 옮긴다                                                                                                                                                                                                                                 | P2       | M      | 004, 005                                                     | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/settings-menu-regroup`, HEAD `5c807728`, 009 위에 commit 6개. 이 브랜치가 화면 사용성 줄의 끝이다(018·004–010을 담는다). typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, jsdom 테스트 46개와 chat·navigation 브라우저 테스트 27개 통과. 쓰는 곳 없던 `sidebar-disclosure-trigger.tsx`를 지웠다. 설정 창의 쪽 전환(`Tabs`를 값으로 제어)은 자동 테스트가 없어 운영자가 봐야 한다. 낡은 README 문장 넷이 남았다(`shared/README.md`의 `ThemeSelect`, `report/README.md`의 `ReportLink`, `entry/README.md`의 설정 쪽 목록, `navigation/README.md`의 `ProjectMenu` 줄). 016의 문서 단계에서 고친다)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 011  | 생성한 이미지를 대화에 남기는 설계를 정한다 (조사와 설계 문서)                                                                                                                                                                                                                                 | P3       | M      | —                                                            | DONE (사용자가 2026-11-16에 방법 A를 골랐고 계획 022·023이 구현했다. 문서는 `main`에 있다. 2026-11-15 검토 통과. 브랜치 `t3/image-generation-conversation-design`, HEAD `07b90daa`, 파일 하나 `docs/designs/image-generation-in-conversation.md`. 핵심 근거 줄을 직접 대조했다. 문서 6절의 질문 5개에 사용자가 답하면 구현 계획을 쓴다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 012  | 프로젝트 보드가 멈춘 상태와 Goal 판단을 접지 않고 보인다                                                                                                                                                                                                                                       | P1       | M      | —                                                            | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/project-board-stuck-states`, HEAD `de3aae30`, commit 6개. 브라우저 테스트 2개 통과, `vp check`·`i18n:check` 통과. `agent#typecheck`는 기준 commit의 오류 12개만 남고 새 오류는 없다. 018이 밑에 들어가면 통과한다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 013  | 카드 패널에서 바로 거절하고, 의존 카드를 골라 넣고, 드문 항목을 접는다                                                                                                                                                                                                                         | P2       | M      | —                                                            | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/card-panel-reject-editor`, HEAD `c2aff7c7`, 012 위에 commit 6개. 보드 브라우저 테스트 4개 통과, `vp check`·`i18n:check`·문구 검사 통과, typecheck는 기준 오류 12개만 남음. diff 전체 읽음)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 014  | Goal의 merge 결과를 보드 머리줄에 보이고 PR 주소를 링크로 둔다                                                                                                                                                                                                                                 | P2       | S–M    | 012                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/goal-merge-result-on-board`, HEAD `37904184`. 012·013·018을 담고 그 위에 commit 4개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, 새 테스트 3개와 보드 브라우저 테스트 4개 통과. 계획과 다른 곳 하나: `t(mergeStateLabel(null))`이 lint 규칙을 죽여서 `schedule.merge`를 넘기게 썼다. 동작은 같다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 015  | 카드 패널을 보드를 덮는 Sheet가 아니라 보드 옆 칸으로 둔다                                                                                                                                                                                                                                     | P1       | M      | 013                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/card-panel-beside-board`, HEAD `baa4aec5`, 014 위에 commit 1개. typecheck에 `error TS`·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, 보드 브라우저 테스트 4개 통과. 계획과 다른 곳 둘: 단계마다가 아니라 commit 하나로 냈다. 보드의 카드를 누르면 열려 있던 새 카드 폼도 닫는다(쓰던 내용은 사라진다). 운영자가 화면에서 볼 것: 열 높이 스크롤, 가로 스크롤, 패널 안 스크롤, 끌 때 카드 모양, Esc)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 016  | 칸반 보드를 화면을 덮는 Sheet가 아니라 본문 영역에 둔다                                                                                                                                                                                                                                        | P2       | L      | 015, 010                                                     | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/boards-in-main-area`, HEAD `510b0aed`. 이 브랜치 하나가 004–019를 모두 담는다(기준 commit 위에 commit 73개). 합칠 때 충돌은 `docs/decisions.md`뿐이었고 양쪽 항목 13개가 모두 남았다. 두 typecheck에 오류·경고 없음, `vp check`·두 `i18n:check`·문구 검사 통과, jsdom 테스트 106개, 브라우저 테스트 40개, 서버 테스트 59개 통과. `App`의 조립과 키보드로 카드 옮기기는 자동 테스트가 없다. 운영자가 화면에서 볼 것은 아래 "실행 결과")                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 017  | 카드 패널이 카드 작업 폴더와 브랜치를 보인다 (서버 읽기 하나 포함)                                                                                                                                                                                                                             | P2       | M      | 015                                                          | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/card-panel-work-folder`, HEAD `0f571601`, 015 위에 commit 7개. 두 typecheck에 오류·경고 없음, `vp check`·`i18n:check`·문구 검사 통과, 서버 테스트 29개와 보드 브라우저 테스트 4개 통과. 이 브랜치가 보드 쪽 줄의 끝이다(012·013·014·015·017·018을 담는다). 서버가 바뀌어 개발 서버를 다시 시작해야 적용된다. 계획과 다른 곳: `cardBranchName`과 `useCardFolderQuery`를 `dual`로 썼다(Effect 진단 경고 때문))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 018  | `agent#typecheck`가 다시 통과하게 한다 (사이드바 테스트 두 파일). 004–017보다 먼저                                                                                                                                                                                                             | P0       | S      | —                                                            | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/agent-typecheck-baseline`, HEAD `63f48a8c`, commit 1개. `agent#typecheck`에 `error TS` 줄 없음, jsdom 테스트 4개 통과, `vp check` 통과, 단언 17개 그대로. `sidebar.browser.tsx`의 `storedFolds` 단언은 그 테스트가 더 앞에서 실패해 실행되지 않았다. 아래 "찾았고 아직 계획으로 만들지 않은 것" 8번)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 019  | 모델이 그린 SVG 그림이 첨부 정리에서 지워지지 않게 한다 (011의 조사가 찾은 버그. 서버만)                                                                                                                                                                                                       | P1       | S–M    | —                                                            | DONE (2026-11-15 검토 통과, `main`에 있다(2026-11-22 확인: 같은 제목의 commit이 rebase되어 들어갔다). 브랜치 `t3/drawing-pictures-survive-cleanup`, HEAD `d5c82e2c`, 기준 commit 위에 commit 4개. `memory-agent#typecheck`에 오류·경고 없음, `vp check` 통과, 기록 테스트 9개 통과(새 테스트 2개 포함). diff 전체 읽음. 016이 합칠 때 함께 merge한다. 개발 서버를 다시 시작해야 적용된다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 020  | BTW 곁질문 기능을 없앤다 (화면, API 경로, 서버 서비스, 그 테스트. DB 표는 남긴다)                                                                                                                                                                                                              | P2       | M      | 004–019                                                      | DONE (2026-11-16 검토 통과. 브랜치 `t3/remove-btw`, 끝 `30e40ffd`, commit 3개. 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, `vp check`, 두 `i18n:check`, 문구 검사, 서버 테스트 57개, jsdom 116개, 브라우저 16개. 계획과 다른 점: `app-fetch`를 쓰는 테스트를 계획의 grep이 못 찾아 실행자가 `acp-bridge`와 `agent-chat-owner-process-recovery` 테스트를 골라 돌렸다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 021  | BTW의 DB 표를 지운다 (migration step 하나, 첨부 정리 조건, 테스트. 되돌릴 수 없는 삭제이고 사용자가 2026-11-16에 정했다)                                                                                                                                                                       | P2       | S      | 020                                                          | DONE (2026-11-16 검토 통과. 브랜치 `t3/drop-btw-tables`, 끝 `d2023c2e`, commit 2개. 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, `vp check`, 서버 테스트 63개(migration 테스트 전부 포함). 로컬 DB를 읽기 전용으로 보아 BTW 표를 가리키는 다른 표·trigger·view가 없음을 확인했다. 020과 함께 원격 `CreeJee/remove-btw`로 올리고 PR #45를 열었다(base는 #44의 브랜치))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 022  | 생성한 이미지를 대화에 적는다, 서버 (사용자가 2026-11-16에 방법 A를 골랐다. 새 경로 `POST /api/sessions/:session/images`, 점유 장부의 "쓰는 중" 표시, node와 메시지 셋)                                                                                                                        | P1       | M–L    | 019, 008, 021 뒤에 실행                                      | DONE (2026-11-16 검토 통과. 브랜치 `t3/image-generation-recorded-server`, 끝 `9c84a663`, commit 4개. 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, `vp check`, 두 `i18n:check`, 서버 테스트 61개, jsdom 116개. 계획과 다른 점: 경로의 거절 목록에 `SelectedProviderUnavailable`을 더했다(옳다). 작은 지적 둘은 023의 Step 0으로 넘겼다: 기록을 한 transaction으로 묶기, `write`가 메시지 id를 돌려주게 하기. 자동 테스트가 없는 곳: run이 끝나기를 기다렸다가 적는 길, 저장 실패의 거절, 새 HTTP 경로)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 023  | 생성한 이미지를 대화에 적는다, 화면 (새 경로 쓰기, 응답 뒤 다시 읽기, 입력창 위 그림 없애기, 도구 카드의 그림, 옛 경로 지우기)                                                                                                                                                                 | P1       | M      | 022                                                          | DONE (2026-11-16 검토 통과. 브랜치 `t3/image-generation-recorded-page`, 끝 `78ad4f66`, commit 5개. 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, `vp check`, 두 `i18n:check`, 문구 검사, 서버 테스트 61개, jsdom 116개, 브라우저 40개. 새 경로는 `SessionsGroup`의 `SameSite`가 지킨다. 계획과 다른 점: `useImageGeneration`이 객체 하나를 받는다(Effect 진단 `TS377101` 때문), `apps/agent/README.md`에 줄 둘을 더했다. 022와 함께 원격 `CreeJee/image-generation-in-conversation`으로 올리고 PR #46을 열었다(base는 #45의 브랜치))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 024  | 대화의 세션 요약도 그 대화가 쓰는 모델로 만든다                                                                                                                                                                                                                                                | P1       | S      | —                                                            | DONE (2026-11-21 검토 통과, 2026-11-22 사용자 요청으로 merge(`27e06a42`), `main`도 같은 지점. 브랜치 `t3/summaries-use-conversation-model`, 끝 `5dc706cc`, commit 1개. 내가 다시 돌린 것: `memory-agent#typecheck` 오류·경고 없음, 서버 테스트 56개 통과(새 테스트 1개). diff 전체 읽음, 범위 안. 전역 선택이 없을 때의 단언은 지원 코드가 없어 만들지 않았다(계획대로))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 025  | 순위 병합(RRF)과 기억 단서 만들기를 한 곳에 둔다                                                                                                                                                                                                                                               | P2       | S      | — (024와 같은 `chat.ts`, 다른 함수)                          | DONE (2026-11-21 검토 통과, 2026-11-22 사용자 요청으로 merge(`aef6355d`), `main`도 같은 지점. 브랜치 `t3/cf217538`, 끝 `cdf0e2be`, commit 3개. 내가 다시 돌린 것: `memory-agent#typecheck` 오류·경고 없음, 서버 테스트 45개 통과, `fusionK`는 `memory/rank-fusion.ts` 한 곳. diff 전체 읽음, 범위 안 9개 파일. 단서 문자열은 전과 같다. 024와 `chat.ts`를 함께 고치지만 다른 줄이다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 026  | 컨텍스트 표시가 실제로 줄이기 시작하는 지점을 기준으로 경고한다                                                                                                                                                                                                                                | P2       | S–M    | —                                                            | DONE (2026-11-21 검토 통과, 2026-11-22 사용자 요청으로 merge(`03c635a0`), `main`도 같은 지점. 브랜치 `t3/187174f3`, 끝 `8fe02da0`, commit 4개. 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, 서버 테스트 54개, jsdom 34개, 브라우저 18개 통과, `compactAt` 남은 곳 없음(.ts·.tsx). diff 읽음. 달라진 동작 하나: 사용량이 모델 창보다 큰 옛 요청도 이제 경고 색이다. 화면과 서버 스키마가 함께 바뀌므로 개발 서버를 다시 시작해야 한다. 024와 `docs/decisions.md` 끝·`agent-chat.test.ts`에서 merge 충돌이 날 수 있다(양쪽 다 남긴다))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 027  | 칸반 검증자가 카드 에이전트와 같은 도구를 받고, 검사는 프로젝트 명령으로 돌린다 (사용자 결정 2026-11-21)                                                                                                                                                                                       | P1       | M      | —                                                            | DONE (2026-11-21 검토 통과, 2026-11-22 사용자 요청으로 merge(`92e33b52`), `main`도 같은 지점. 브랜치 `t3/08acbd2a`, commit 6개(실행자 5 + 검토자 1). 내가 다시 돌린 것: 두 typecheck 오류·경고 없음, 서버 테스트 116개 통과. 검토에서 채운 것: `ChangedWork`를 `failureNote`에 넣어 카드의 다음 시도가 검증자가 고친 파일을 안다. 계획과 다른 점: `kanban-flow` 테스트 대신 `tests/kanban-skills.test.ts`에서 실제 `CardVerifier`로 시험했다(테스트 지원 코드가 `CardVerifier`를 통째로 바꾸기 때문). `save_code_skill`은 lazy 도구라 도구 목록 단언에서 뺐다. `git-worktrees.test.ts`의 5초 타임아웃은 병렬 부하에서 변경 전 코드에도 난다(024 worktree에서 3번 중 1번). 서버가 바뀌어 개발 서버를 다시 시작해야 적용된다)                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 028  | 대화를 어느 탭에서든 조작한다 (서버는 다른 탭의 조작을 거절하지 않고, 화면은 읽기 전용이 되지 않는다)                                                                                                                                                                                          | P1       | M      | —                                                            | DONE (2026-11-22 검토 통과, 사용자 요청으로 merge(`72f599a8`), `main`도 같은 줄에 있다. 브랜치 `t3/plan-028-any-tab-session`, 끝 `e1504eed`, commit 4개(`c57605f8`, `ff215010`, `6f06ac43`, `e1504eed`), `5a4f3b96` 위. Step 1에서 한 번 멈췄다(같은 승인의 두 번째 답이 `no_user_turn`으로 거절되지 않았다). 사용자 결정: 이미 답한 승인은 다른 탭에서도 닫히고 늦은 답은 run 없이 버린다. 서버는 기다리지 않는 승인에 온 답을 `approval_not_pending`(409)으로 거절하고, 화면의 `answer`는 그 거절과 `run_in_progress`를 안내 없이 버리고 대화를 다시 읽는다. 내가 다시 돌린 것: 두 typecheck exit 0, 루트 `vp lint` exit 0, 서버 테스트 35파일 271개, 화면 jsdom·경계 테스트 8파일 44개, 브라우저 2파일 11개 통과. 계획과 다른 곳(받아들임): `Effect.map(Option.some)` 대신 `Effect.asSome`(lint 규칙), 계획에 없던 주석 둘(`newHolder`, `Send.holder`)을 고침, `apps/agent/README.md` 표는 포맷터가 폭을 다시 맞춰 64줄이 바뀜. 029로 넘긴 것: 화면에 남은 `session_in_use` 문구(`api.ts`, `message-queue.ts`, `use-image-generation.ts`))                                                                                                                                |
| 029  | 세션 lease와 `holder`를 코드에서 걷어낸다                                                                                                                                                                                                                                                      | P2       | M      | 028                                                          | DONE (2026-11-23 `main`에 merge됨: `38671997`. merge한 tree에서 두 typecheck exit 0, 루트 `vp lint` exit 0, `tests/chat tests/golden tests/sessions tests/workflow` 24파일 216개 통과, 경계 테스트 3개 통과. 2026-11-22 검토 통과. 브랜치 `t3/remove-session-lease-holder`, 끝 `2989306f`, commit 5개(`babfd567`, `8d0bb0ed`, `916a1544`, `97edc1bc`, 내 검토 수정 `2989306f`), `1258c1c8` 위. 102파일, 410줄 더하고 1204줄 지움. 내가 다시 돌린 것: 두 typecheck exit 0, 루트 `vp lint` exit 0, 서버 테스트 42파일 중 41파일 통과(329개 중 328개), 화면 jsdom·경계 테스트 8파일 44개, 브라우저 2파일 11개 통과. 실패한 하나는 029가 건드리지 않은 `tests/workflow/provider-retry.test.ts`의 "restores a pending wait after the layer is rebuilt without recomputing it"다. 혼자 세 번, `tests/workflow` 폴더로 한 번 돌리면 통과한다. 여러 파일과 함께 돌 때 가끔 실패하는 테스트로 보이고, 원인은 아직 보지 않았다(남은 일). 계획과 다른 곳(받아들임): `events/context.ts`의 `"session_lease"` literal 삭제, `eval/*.ts` 네 파일의 `holder` 인자 삭제, 하나만 남은 `error` 배열을 벗김, `docs/httpapi-migration.md`와 `docs/app-state-streams.md`의 지난 기록은 그대로 둠) |
| 030  | 세션 inbox 표를 만들고, 다른 대화가 남긴 메시지를 거기에 둔다                                                                                                                                                                                                                                  | P1       | M      | —                                                            | DONE (2026-11-22 검토 통과, 사용자 요청으로 merge(`7ad69744`), `main`도 같은 줄에 있다. 브랜치 `t3/session-inbox-table-blocked`, 끝 `3c2db3ce`, commit 4개. 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, 서버 테스트 58개 통과(새 `inbox.test.ts` 7개, migration 테스트 3개 포함). diff 전체 읽음. 옛 표의 CHECK 둘이 새 표와 같아 옛 행은 그대로 옮겨진다. `main`과 미리 병합해 보니 충돌 없음. 계획과 다른 점: `InboxEntry`는 Schema가 아니라 `inboxPayloads`에서 만든 타입이다. delivered로 바꿀 때 claim 열도 비운다. 뒤 계획이 볼 것: `SessionDispatches.consume`이 `inbox.claim`을 그대로 불러, 보낸 쪽이 둘이 되면 다른 보낸 쪽의 행까지 잡는다. 그때 `claim`에 보낸 쪽 조건을 넣는다)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 031  | 처음 Plan의 승인자를 프로젝트 권한 모드가 정한다 (정렬 질문은 언제나 먼저 하고, 입력창의 Plan 모드를 없앤다)                                                                                                                                                                                   | P1       | M      | —                                                            | DONE. 병합 `2a444e18` (브랜치 `t3/first-plan-approver-permission-mode`, `370ead14`). 실제 모델로 정렬 질문과 승인 버튼을 보는 확인은 아직 하지 않았다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 032  | 저장된 Goal/Plan 모드 값을 지운다 (`WorkflowMode`, move `"plan"`, `WorkflowState.mode`, DB 열 `mode`)                                                                                                                                                                                          | P2       | M      | 031                                                          | DONE (2026-11-22 검토 통과, 사용자 요청으로 merge(`a2de0f4e`), `main`도 같은 줄에 있다. 브랜치 `t3/remove-stored-workflow-mode`, 끝 `879299c1`, commit 4개(실행자 3 + 검토자 1: 낡은 테스트 이름 하나). 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, 서버 테스트 전체 257파일 1367개 통과(`--maxWorkers=4`), 화면 테스트 43개, 브라우저 테스트 6개 통과. diff 전체 읽음. golden 3개는 한 줄씩 삭제, `docs/goal-transitions.md`는 상태 수 9줄만 절반이 됨. ledger 글자(`shaping -> running`)를 해석하는 코드는 없다. 계획의 완료 기준 `rg`는 `placeText`에 `\b`가 없어 상관없는 `replaceTextFileEffect`에 걸렸다. `\bplaceText\b`로는 출력이 없다. `main`과 미리 병합하면 충돌 없음. 030과는 `migrations.ts` 끝과 `docs/decisions.md` 끝에서 충돌하고 둘 다 남긴다). 동작은 바뀌지 않는다. DB 열을 지우는 migration이 하나 있어 029·030과 `migrations` 배열 끝에서 충돌할 수 있다(먼저 병합된 것을 앞에 둔다)                                                                                                                                                                                                                                              |
| 033  | 끝난 백그라운드 작업의 알림을 orchestrator notifications에 둔다 (`background_tasks.delivered_*` 열을 지우고 알림 표가 보낸 쪽을 가려 잡는다)                                                                                                                                                   | P1       | M      | 030, 035                                                     | DONE (2026-11-24 검토 통과, 사용자 요청으로 merge(`62753289`). 브랜치 `t3/background-orchestrator-notifications`, 끝 `f060e715`, commit 4개. 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, 계획의 테스트 40파일 260개 통과, golden 변경 없음. merge 뒤 `main`에서도 같은 40파일 260개 통과. 계획과 달리 한 것: `dispatches.ts`의 `notify`가 돌려주는 값을 좁혀 적음, `claim`의 좁히기를 `Arr.filterMap`으로 씀. 계획은 2026-11-23 `23bfc703`에서 다시 찍음: 035의 새 이름으로 고치고, 사용자가 정한 알림 규칙 하나를 넣었다. 파일 이름도 `033-background-ends-in-orchestrator-notifications.md`로 바꿨다. 처음 쓴 것은 `3547b7e6`, 독립 검토 한 번 거쳐 고침. 다시 찍은 뒤의 독립 검토는 하지 않았다)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 034  | 도구 승인의 답은 승인과 거절 둘이다 (`editedArgs`를 서버에서 지운다)                                                                                                                                                                                                                           | P2       | S      | —                                                            | DONE (2026-11-23 검토 통과, 사용자 요청으로 merge(`3a0841d5`). 브랜치 `t3/approvals-approve-or-decline`, 끝 `d366582e`, commit 2개. 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, `tests/loop tests/golden tests/chat tests/permission src/loop` 16파일 118개 통과. golden 다섯 파일은 삭제만 534줄이다. 독립 검토 없이 실행했다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 035  | 세션 inbox의 이름을 orchestrator notifications로 바꾼다 (표·서비스·타입. 보낸 쪽에서 `user`를 빼고, 전달 값의 타입 `MessageDelivery`를 따로 둔다)                                                                                                                                              | P1       | S      | 030                                                          | DONE (2026-11-23 검토 통과, 사용자 요청으로 merge(`21354a53`). 브랜치 `t3/orchestrator-notifications-rename`, 끝 `7af04c9b`, commit 4개(실행자 3 + 검토자 1: 테스트의 run id에서 옛 낱말을 뺌). 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, 계획의 테스트 23파일 136개 통과. merge 뒤 `main`에서 034와 합쳐 37파일 231개 통과. 독립 검토 없이 실행했다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 036  | 시작하지 못한 자동 run은 잡은 알림을 돌려준다 (`AgentChat.start`가 일찍 끝나면 그 run id로 잡은 끝난 하위 작업·백그라운드 작업의 알림을 돌려준다)                                                                                                                                              | P1       | S      | 033                                                          | DONE (2026-11-24 검토 통과, 사용자 요청으로 merge(`d8ec24f8`). merge 뒤 `main`에서도 두 typecheck 오류 없음, 루트 `vp lint` 통과, 같은 18파일 144개 통과. merge할 때 `docs/decisions.md`가 다른 세션의 `d65ea40b`와 충돌해 모든 항목을 남겼다. 브랜치 `t3/plan-036-unstarted-run-notifications`, 끝 `873fced1`, commit 2개. 내가 다시 돌린 것: 두 typecheck 오류 없음, 루트 `vp lint` 통과, `tests/agents tests/chat tests/sessions` 18파일 144개 통과. 새 테스트는 고치기 전에 "the end to be given back"에서 실패했다. 계획과 달리 한 것: 테스트에 timeout 15초를 줌(기본 5초가 기다림 6초보다 짧다). `a1af0fb8`에서 씀. 독립 검토는 하지 않았다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 037  | 알림은 대화에 한 번 넣고, 모델이 답하면 전한 것으로 적는다 (알림 메시지가 자기가 전하는 알림의 id를 갖는다. 알림 표의 claim 열과 `claim`·`release`·`deliverClaimed`·재시작 정리를 없애고 `untold`·`heard`를 둔다)                                                                              | P1       | L      | 033, 036, **038 먼저**                                       | DONE (2026-11-26 `main`에 merge, merge commit `ccbfdade`. branch `t3/notifications-told-by-conversation`, commit `70652dcb`·`f47d4aff`·`5c504462`. merge한 뒤 `main`에서 두 typecheck 오류 없음, 루트 `vp lint` 통과, 고른 테스트에 `compaction.test.ts`와 `upgrade-0.0.17.test.ts`를 더한 35파일 243개 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 038  | 답을 못 받은 orchestrator 메시지는 요청을 줄일 때도 빼지 않는다 (`compaction.ts`의 `alwaysSent`에 모델의 마지막 답 뒤에 있는 orchestrator 메시지를 더한다)                                                                                                                                     | P1       | S      | 없음 (037보다 먼저 한다)                                     | DONE (2026-11-25 `main`에 merge, merge commit `64357f5c`. branch `t3/unanswered-orchestrator-messages-always-sent`, commit `12b8dcdc`·`eb4dca3f`·`63fe13dc`. merge한 뒤 `main`에서 두 typecheck 오류 없음, 루트 `vp lint` 통과, 11파일 117개 통과. 새 테스트는 고치기 전에 기대한 단언에서 실패했다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 039  | 하위 작업의 상태 알림을 orchestrator notifications에 둔다 (`parent_notifications` 표와 읽으며 적기·되돌리기·재시작 정리를 없애고, 알림을 `orchestrator_notifications`의 `task` 보낸 쪽에 `TaskStatus`로 둔다)                                                                                  | P1       | L      | 037                                                          | DONE (2026-11-27 merge `21153713`. main의 hash가 2026-11-27의 rebase로 바뀌어(tree는 같다) branch의 commit 셋을 새 main 위로 옮겨 `9cdcffc0`·`f4b1b6dc`·`c97de2f7`로 merge했다. `docs/decisions.md`는 끝에서 겹쳐 두 항목을 모두 남겼다. merge한 tree에서 두 typecheck·루트 `vp lint` 오류 없음, 고른 테스트 62 files / 273 tests 통과. 아래는 옮기기 전의 검토 기록이다. 2026-11-26 검토 통과. branch `t3/task-status-orchestrator-notifications`, commit `3d72a1e8`·`2d34abb7`·`f24b691e`, `dee087bc`에서 시작. 두 typecheck 오류 없음, 루트 `vp lint` 통과, 고른 테스트 62파일 273개 통과. golden은 `named-subagent.json` 하나만 바뀌었고 차이는 허락한 종류뿐이다. merge는 사용자의 말을 기다린다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 040  | 보드의 호출을 orchestrator notifications에 둔다 (메모리 상태 `announced`·`kanbanAttention`을 없애고, 호출을 `board` 보낸 쪽의 행으로, 루프가 본 상황을 `kanban_goals.planner_situation`에 둔다. 사용자가 말하면 멈춘 보드의 planner를 다시 부르는 것도 고친다)                                 | P1       | M      | 039                                                          | DONE (2026-11-28 merge `7950f5ec`. `docs/decisions.md`는 끝에서 겹쳐 두 항목을 모두 남겼다. merge한 tree에서 두 typecheck·루트 `vp lint` 오류 없음, 고른 테스트 70 files 가운데 `src/kanban/git-worktrees.test.ts`의 한 테스트가 부하로 `Test timed out in 5000ms`였고 그 파일만 다시 돌려 9 tests 통과, 나머지 69 files 통과. 2026-11-27 검토 통과. branch `t3/board-calls-orchestrator-notifications`, commit `5eb8120c`·`7bdb5804`·`bd831282`·`9c4ac79a`와 검토자의 문서 고침 `a22a6672`·`aa556af4`, `effc2ee7`에서 시작. 두 typecheck 오류 없음, 루트 `vp lint` 오류 없음, 고른 테스트 70 files / 348 tests 통과. 16 파일 모두 범위 안. merge는 사용자의 말을 기다린다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 041  | 사용자의 대기 메시지가 전달 값 `MessageDelivery`를 쓴다 (요청의 `mode`, 상태의 `steered`, 열 `queued_messages.steered`를 `delivery`의 `interrupt`·`wake`로. 동작과 화면 문구는 그대로. 낡은 주석 셋을 고친다)                                                                                  | P2       | S      | 없음                                                         | DONE (2026-11-28 merge `d1e08d2b`. 겹침 없이 들어갔다. merge한 tree는 검토한 branch와 `plans/README.md` 하나만 다르다(코드와 테스트는 같다). 2026-11-28 검토 통과. branch `t3/user-queue-message-delivery`, commit `785d9749`·`19f5ce4a`, `68c12fd6`에서 시작. 두 typecheck·루트 `vp lint` 오류 없음, 고른 서버 테스트 43 files / 146 tests 통과, 앱의 `message-queue.test.tsx` 통과. 29 파일 모두 범위 안, `.po` 변화 없음. golden은 큐 행의 `steered` → `delivery` 세 곳뿐)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 042  | `notify_session`이 상대 대화를 깨울 수 있고, 서로 깨우는 고리는 막는다 (입력에 `delivery`. `wake`는 권한 모드의 승인을 거친다. 메시지마다 지나온 대화의 목록을 싣고, 사슬에 있는 대화를 깨우려 하면 `next_run`으로 낮춘다. 사용자의 턴이 사슬을 끊는다)                                        | P1       | M      | 없음                                                         | DONE (2026-11-28 merge `59c339cb`. merge 뒤 main checkout에서는 검사를 돌리지 않았다(`vp install` 필요). branch `t3/notify-session-wake-cycle-check`, commit `e3ef7a52`·`d5362da0`·`20278954`, `1b9eac13`에서 시작. 두 typecheck·루트 `vp lint` 오류 없음, 고른 서버 테스트 25 files / 162 tests 통과. 23 파일 모두 범위 안. golden은 자동 run 안내의 한 문장(`named-subagent` 둘)과 `tool-schema.json`의 `delivery`뿐, `.po` 두 문장)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 043  | 도구 호출의 실패와 거절이 `ToolFailed` 하나를 싣는다 (`CallResult`의 `Failed`·`Refused`가 `failure`를 싣고, loop·권한 리뷰·하위 작업 relay·되풀이 막기의 거절이 모두 `Refused`. 모델은 `{error, cause, detail}`을 읽고 `ToolMessage.error`는 code. TanStack의 `{ error: 글 }` 모양을 걷어낸다) | P2       | M      | 없음                                                         | DONE (2026-11-28 merge `a6c0529f`. branch `t3/call-failures-tool-failed`, commit `58cab398`·`02d4e6e3`, `e610c33f`에서 시작. 계획보다 넓혀 권한 리뷰·하위 작업 relay·되풀이 막기의 거절도 `Refused`로 바꿨다(새 파일 `permissions/refusals.ts`). 이 셋이 막은 호출은 이제 화면에서도 실패로 보인다. golden은 `approval-declined`·`unknown-tool`과 그 요청 golden만 바뀌었다. 먼저 `0044fadf`로 main에 있던 `requests.test.ts`의 두 실패를 고쳤다(`toldNotifications`가 prompt에서 빠짐, 낡은 `named-subagent` 요청 golden). merge한 tree에서 두 typecheck·루트 `vp lint` 오류 없음, 고른 테스트 49 files / 313 tests 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 044  | 프로그램(`run_code`)이 검토 대상 도구를 부르고, 그 코드를 돌기 전에 검토한다 (검토 대상 도구의 이름을 적은 프로그램만 그 도구를 받고 돌기 전에 승인·검토를 거친다. 도는 중의 호출은 인자의 모든 문자열이 코드에 literal로 적혀 있을 때만 돈다. ts 스킬과 `save_code_skill`은 그대로)           | P1       | M      | 없음 (043이 merge된 뒤 `c792d2de`에서 줄 번호를 다시 맞췄다) | DONE (2026-11-28 merge `9323b380`. 겹침 없이 들어갔다. merge한 tree는 검토한 branch와 `plans/README.md` 하나만 다르다. main checkout에는 `oxc-parser`가 아직 설치되지 않아 merge 뒤의 검사는 돌리지 않았다(사용자가 `vp install`을 돌려야 한다). 2026-11-28 두 번째 검토 통과: 사용자가 파서를 `oxc-parser`로 바꾸기로 해 `c1c82ee4`를 더했다. 두 typecheck·루트 `vp lint` 오류 없음, 고른 서버 테스트 11 files / 81 tests와 요청 golden 통과, `acorn`은 남지 않았다. 확인하지 못한 것: 묶인 실행 파일에서 `oxc-parser`를 부르는 것, 파서를 불러오지 못하는 길(`code_reader_unavailable`). 그 앞까지: branch `t3/reviewed-tools-in-programs`, commit `e2253de6`·`705be181`·`05bd7cdb`·`33ae0c8b`와 내가 더한 `d59c64d7`(모델이 읽는 두 글에 key의 규칙), `b3d67a11`에서 시작. 두 typecheck·루트 `vp lint` 오류 없음, 고른 서버 테스트 11 files / 81 tests와 요청 golden 통과. 20 파일 모두 범위 안, golden 변화 없음, `.po` 두 문장. 실행 중에 계획을 한 번 고쳤다(key를 구문 tree에서 읽는다))                                                                                                                                                                              |
| 045  | 기다리는 알림을 대화의 입력창 위에 읽기 전용으로 보인다 (대화가 아직 말하지 않은 기다리는 알림을 읽는 경로와 event topic `notifications`, 입력창 위의 접힌 줄. run이 답을 쓰는 동안에는 숨긴다)                                                                                                | P2       | M      | 042                                                          | DONE (2026-11-29 merge `cc8c4953`. merge 뒤 main checkout에서는 검사를 돌리지 않았다(`vp install` 필요). branch `t3/plan-045-waiting-notifications-conversation`, commit `0b4b2cc1`·`f40d79d0`·`bea579e7`. 두 typecheck·루트 `vp lint`·`i18n:check` 오류 없음, 서버 10 files / 63 tests, 화면 5 files / 13 tests 통과. 테스트 없는 것: `TaskStatus`·`BoardCall`의 서버 변환, `fromTitle`이 `null`인 경우. 실제 브라우저에서는 보지 않았다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 046  | 판단 대기 함이 도구 승인을 보인다 (메인 대화의 승인은 보이고 그 대화로 가게, 중계된 승인은 함에서 승인·거절. `GET /api/projects/:project/approvals`)                                                                                                                                           | P1       | M      | 없음                                                         | DONE (2026-11-29 `main`에 merge `6d8c16bd`. branch `t3/tool-approvals-in-decision-inbox`, commit `8899b73e`·`38235114`·`b77801f5`. 두 typecheck·루트 `vp lint`·`i18n:check` 오류 없음, 서버 7 files / 46 tests, 화면 8 files / 31 tests 통과. 문구는 "도구 승인 N개"(문구 검사가 "건"을 거절). 실제 브라우저에서는 보지 않았다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 047  | 판단 대기 함이 승인을 기다리는 Plan을 보인다 (`approvals` 읽기에 `Plan` case, 함의 줄은 "대화 열기"만. 타입 이름을 `WaitingApproval`로)                                                                                                                                                        | P1       | S      | 046                                                          | DONE (2026-11-30 `main`에 merge `1a1ef58c`. branch `t3/plan-approval-in-decision-inbox`, commit `808d71b8`·`75c2212d`·`9ed98fec`·`0ff5914d`. 두 typecheck·루트 lint·i18n check 통과, 서버 15·화면 3 테스트 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 048  | Chat 모드인 대화의 Plan은 판단 대기 함에 보이지 않는다 (서버의 읽기 조건에 `state.phase !== "chat"`. Goal 모드로 돌아오면 다시 보인다)                                                                                                                                                         | P2       | S      | 047                                                          | DONE (2026-11-30 `main`에 merge `295f216e`, commit `76cd5e9e`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 049  | 끊긴 단계의 도구 호출을 한 방식으로 적고 다음 run에 알린다 (단계마다 대화 저장, `run_tool_calls`, 다음 run 첫머리의 오케스트레이터 메시지, 화면의 한 줄. 기존 확인 셋은 그대로)                                                                                                                | P1       | M      | —                                                            | DONE (2026-11-30 `main`에 merge `a22194e3`. 실행 `d3ebaf6a`, `b9437109`, 검토 수정 `c5b8199d`, `ccc518d2`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 050  | 서버가 다시 뜨면 끊긴 서브에이전트가 혼자 이어 간다 (부모 run의 도구 구성을 함수로 꺼내 재시작 길도 쓴다, 정상 종료를 끊김으로 남김, 이번 시작에서 끊긴 것만)                                                                                                                                  | P1       | L      | 049                                                          | DONE (2026-12-02 `main`에 merge `043a0a59`. 실행 `f6912e59`, `983f0096`, 검토 수정 `509bfa6d`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 051  | 서브에이전트의 다시 시도 버튼과 "끝났는지 모르는 도구 실행" 확인을 없앤다 (`confirmUncertain`, 화면에서 다시 시도하는 길 전체, `retryMessage`의 id 목록)                                                                                                                                       | P1       | M      | 050                                                          | DONE — merge `40fb3af4`. 실행자가 쓰는 곳이 없어진 `pendingToolsOf`와 화면 글 몇 개를 더 지웠다. 확인 안 함: 실제 화면과 모델. `docs/httpapi-migration.md`의 옛 다시 시도 기록은 이력이라 두었다                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 052  | 코드 규칙을 ratchet rule 블록으로 `AGENTS.md`에 두고 커밋할 때 검사한다 (`let`·`while`·`throw`·`switch`·`"key" in`·lint 끄기·nanoid, `unknown`은 경고. `.vite-hooks/pre-commit`의 `ratchet check --staged`)                                                                                    | P1       | S      | —                                                            | DONE (2026-12-05 merge `3c07d928`. branch `t3/ratchet-code-rules-at-commit`, commit `aab94bdc`·`593c0d4d`·`42d757a2`. worktree에 hook이 처음엔 없어 첫 커밋은 hook 없이 만들어졌고 실행자가 `vp config`로 설치했다. 시험 커밋은 `no-switch`로 거절됨, `ratchet check --base 005f1d0c` 0건)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 053  | 재시작에 끊긴 일반 대화를 서버가 이어 가고, 서브에이전트가 끝나면 부모 대화가 깨어난다 (이번 시작에서 끊긴 run만, `InternalFollowup.restarted`)                                                                                                                                                | P1       | M      | 052                                                          | DONE (2026-12-05 merge `7ea7dc2b`. branch `t3/restarted-chat-parent-wake`, commit `68d966af`·`453f097e`, 검토 수정 `fc420ea0`(이어 가기를 알림 run보다 먼저 고름, execution이 `idle`일 때만 끊긴 대화를 깨움). 실행자가 `start` gate에도 같은 예외를 두었고, 메시지 종류 `restarted`를 더했다. 정상 종료로 끊긴 run은 이어 가지 못해 060으로 남김. 고른 테스트 35 files / 296 통과, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 054  | Goal run의 "확인했으니 이어서 진행"과 결과 모르는 run의 거절을 없앤다 (`uncertainRuns`, `run_outcome_uncertain`, `owner_effect_uncertain`, `afterRestart`의 `blocked`)                                                                                                                         | P1       | M–L    | 053                                                          | DONE (2026-12-05 merge `646cc98f`. Step 1 `9f3b6b8b`, Step 2 `2f219802`(첫 실행자가 승인 대기 거절 때문에 STOP → 검토자 보충으로 `approval_pending`·`run_id_conflict`), 검토 수정 `3456c031`·`c1d58fb8`·`fce8a6de`·`af7ea710`(같은 대화의 동시 Goal 시작을 `run_in_progress`로 거절: 다른 binding이 `running`이거나 이 프로세스가 만든 run 행 없는 binding, 옛 `owner_effect_uncertain` 저장값 읽기). 실행자가 `checkNewGoal`에 `run_active`를 더했다. `run_outcome_uncertain`은 새 Goal 요청 run 자신이 끝나지 않은 경우에만 남음. 빚: admission 뒤 run 행 전에 실패한 시작의 binding이 같은 프로세스 안에서는 그 대화를 재시작까지 `run_in_progress`로 막는다 → 메모리의 '시작 중' 집합으로 바꿀 것. memory-agent 전체 272 files 통과(Step 2), 수정 뒤 고른 43 files/317, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                             |
| 055  | 카드의 `UncertainSideEffect` 판단을 없애고, 카드의 새 thread(새 세대·검증·merge)가 앞 thread의 끊긴 호출을 넘겨받는다                                                                                                                                                                          | P1       | M–L    | 054                                                          | DONE (2026-12-05 merge `03699097`. Step 1 `9a1652e5`(첫 실행자, 주간 한도로 멈춤), Step 2 `e114d1ef`(두 번째 실행자가 WIP를 이어받음), 검토 수정 `1c0ccdb5`(답했지만 적용 전인 판단의 카드를 답대로 옮김, 다른 판단이 답만 받은 카드는 그대로)·`9462ed42`(`KanbanCardAttempt` 실행 결과와 queue deferred의 `Fenced`도 바꿈). 범위 밖으로 `endedWithKnownEffectsSql`·`toolOperationSql`도 지움. 남긴 것: 카드 새 thread의 끊긴 호출 넘겨받기가 같은 session의 다른 Goal까지 넘어갈 수 있음(카드 id가 Goal을 넘어 다시 쓰일 때, 알림이 하나 더 감). 고른 테스트 53 files/381, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 056  | 결과 모르는 호출의 옛 장부를 없앤다 (`owner_rpc_operations`, `attempt_pending_tool_calls`, 확인·복구 표, 쓰지 않는 열)                                                                                                                                                                         | P2       | M      | 054, 055                                                     | DONE (2026-12-05 merge `a3746a4e`. commit `eaad6cac`·`9d945b67`. 표 5개와 열 3개를 지움(`uncertainLedgersDropMigration`). 범위 밖으로 `goal_ledger_unavailable` 거절과 `assertDatabaseSchema`의 `owner_read_recoveries` 검사도 지움. 알려진 차이: 두 호출이 함께 돌다 하나가 먼저 끝나면 `stageOf`가 `tool` 대신 `model`이 된다(heartbeat 기준). memory-agent·apps/agent 전체 통과(flaky 하나 `native-vector-recovery`), 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 057  | 끊긴 호출 가운데 서버가 확인할 수 있는 것(명령 실행, 파일 쓰기·지우기)을 서버가 확인해 알린다 (DB 변경 없음, 다시 실행 없음)                                                                                                                                                                   | P2       | M      | 049                                                          | DONE (2026-12-05 merge `685fd69a`. commit `8e9b6dfe`·`b6f7a54f`·`f9c57f81`. `CutCall`에 `runId`를 더하고 `CutCallChecks` 서비스로 둠. 명령 확인은 채팅 run에서만(서브에이전트·카드는 inline이라 `NotChecked`), `run_skill`은 행이 없으면 `NotChecked`. 확인 못 한 것: 카드가 다시 시도하며 worktree가 바뀌면 파일 확인이 새 worktree를 읽음, `background_tasks`가 `running`인 경우의 테스트 없음. 고른 테스트 50 files/381, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 058  | 바깥 원인으로 끊긴 대화 run을 진행(저장된 단계 수)이 있는 동안 다시 돌린다 (메인 대화·Goal, Goal의 24시간 한도 제거)                                                                                                                                                                           | P1       | L      | 053, 054                                                     | DONE (2026-12-05 merge `9697d35c`. commit `57d7a631`·`78b71bf1`, 검토 수정 `bb711dfe`(구독 로그인 실패는 `provider_auth_failed`로 멈춤)·`2ff082e8`(재시도를 보드 호출보다 먼저)·`710e540e`(앞 시작이 둔 `retrying`이 남은 Goal은 다음 시작에서 `stopped`)·`d1226b1c`(대기는 재시도 run이 끝날 때까지 durable, 잠시 거절이면 새 대기)·`89ee8243`(보관·취소가 재시도를 막음). Retry-After는 쓰지 않음. 남은 것: Goal이 두 번째 재시작에서 멈출 때 board의 카드 진척은 보지 않는다(059에서 카드 진척과 함께 볼 것), `retrying` 동안 planner run이 시작되지 않는다(054부터), 잠시 거절 뒤 새 대기 길의 에이전트 테스트 없음. 고른 테스트 489 통과·1 부하 timeout(따로 돌리면 통과), main에서 tests/agents 74 통과, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 059  | 서브에이전트와 카드도 바깥 원인 끊김을 진행이 있는 동안 다시 돌린다 (카드 사다리에 세지 않음, 큐 배달 한도 제거)                                                                                                                                                                               | P1       | M–L    | 058, 055                                                     | DONE (2026-12-05 merge `ae20bcdf`. commit `776e2771`·`528ad78a`·`46d3a8f1`, 검토 수정 `57f0c209`(실패를 적는 사이 멈춘 작업은 다시 돌리지 않음). 서브에이전트 재시도는 `queued` attempt 행으로(`ProviderRetries` 아님), 표시는 `continues_cut`, 판단 함수는 `loop/store.ts`로 모음. 카드 재배달에 `previousRun`, 배달마다 새 호출 id(원래 있던 버그). 빚: (1) 카드 agent가 run을 등록하기 전에 프로세스가 죽는 일이 되풀이되면 같은 항목이 끝없이 다시 배달된다(3번 한도가 막던 길, 큐의 `attempts`로 막을 수 있음), (2) 끊긴 카드의 reassign·새 generation 첫 run에도 `continuesCut`이 붙어 진행 없이 끊기면 곧바로 사다리, (3) 실패 기록과 다음 attempt 사이의 강제 종료는 task를 조용히 멈춤, (4) 카드 검증자·결과 검증자·충돌 해결자의 바깥 원인 끊김은 여전히 사다리를 씀, (5) 058의 두 번째 재시작 Goal 멈춤은 카드 진척을 보지 않음. main에서 고른 48 files/385 통과, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                            |
| 060  | 서버를 정상 종료해도 돌던 run을 끊긴 채로 남겨, 다음 시작이 이어 가게 한다 (`loop/run.ts`의 `stopped`가 서비스 종료면 대화만 저장하고 run을 끝내지 않는다. 053의 빈 곳)                                                                                                                        | P1       | S–M    | 053                                                          | DONE (2026-12-05 merge `0ed0ab4f`. commit `088c9850`·`970f4616`·`5a133149`·`41bc7511`. 실행자가 Step 3 앞에서 STOP: 정상 종료에서는 서비스가 run의 이벤트 읽기를 먼저 interrupt해 signal이 abort되지 않았다. 검토자가 `run-cancellation.ts`의 `publish`가 읽기가 interrupt되면 owner 이유로 먼저 abort하게 고쳤다(`5a133149`). 고른 테스트 34+22 files 통과, 두 typecheck·lint 0)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 061  | 다시 배달된 카드가 run을 남기지 못하고 또 끊기면 다시 배달하지 않고 사다리로 보낸다 (`kanban_card_attempts.delivery`·`delivery_run_id`, 059 빚 1)                                                                                                                                              | P1       | M      | 059                                                          | DONE (2026-12-05 merge `5479d929`. commit `54d24a9f`·`abf82228`·`74a61d03`. `CardDelivery` First/Again/Stalled, `startDelivery`는 attempt와 `chat_runs`를 한 transaction에서 읽고 적음, `registerRun`은 transaction으로 `delivery_run_id`를 함께 적음, `reopen`은 두 열을 NULL로. 실행자가 `docs/kanban-orchestration.md` 77행도 맞춤. 남은 것: 첫 배달이 run을 등록하지 못하고 끊기면 다음 배달에서 `continuesCut`이 한 번 빠짐, 실제 card agent와 `Stalled`는 가짜 agent 테스트로만 봄. main에서 두 typecheck·lint 0, src/kanban과 카드 끊김 테스트 12 files/88 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 062  | Goal의 재시작 멈춤이 planner와 카드 agent run의 진척을 센다, `retrying` 동안 planner 후속 run을 막지 않는다 (058·059 빚)                                                                                                                                                                       | P1       | M      | 058, 059                                                     | DONE (2026-12-05 merge `15ee533e`. commit `c89a56a3`·`9120b590`·`54a984a1`. `WorkflowExecution.restartedAgain`: `retryAt` 뒤 시작한 대화 run이나 지금 Goal instance의 카드 run이 단계를 저장했으면 `retrying`을 두고 `retryAt`을 옮김, 아니면 `stopped(run_failed)`. `if (restarted && retrying) return`을 지워 retrying 동안 planner를 부름. DB 변경 없음. (f) fixture는 새 board의 첫 situation과 user node, 카드 run 행을 넣음. 남은 것: 검증자·해결자·서브에이전트 run은 진척에 세지 않음, 같은 run id로 이어 간 run은 옛 `started_at`이라 세지 않음(멈추는 쪽), 실제 두 번 재시작 사이의 카드 실행은 확인 못 함. main에서 두 typecheck·lint 0, 고른 5 files/48 통과(load 52), 실행자 쪽 전체 묶음은 부하 timeout 7개를 파일별로 다시 돌려 통과)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 063  | 카드 검증자·Goal 검증자·결과 검증자·충돌 해결자도 바깥 원인 끊김을 진행이 있는 동안 다시 돌린다 (059 빚 4)                                                                                                                                                                                     | P1       | M–L    | 059                                                          | DONE (2026-12-05 merge `53fc43bc`. commit `9804b8fb`(Step 1·2)·`61399f8f`·`2962d06f`. `whileCutOff`가 try마다 새 run·agent로, 기다린 뒤 `stillWanted`(같은 Goal instance이고 Work Trace task가 아직 `failed`)일 때만 다시 돔. 읽기 실패면 다시 돌지 않음. `make`가 `WorkTraceStore`를 받음. 확인 못 한 것: Goal·결과 검증자 따로의 테스트, merge-queue 대기 중 동작, 대기 중 archive와 run 중 멈춤의 테스트. main에서 두 typecheck·lint 0, 16 files 110 중 2개(`git-worktrees`, 065의 `subagent-cut-retry` 재시작 테스트)가 load 29에서 실패, 둘만 다시 돌리면 18/18 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 064  | Goal 시작 중 판정을 프로세스 시작 시각 대신 메모리의 '시작 중' 집합으로 한다 (054 빚)                                                                                                                                                                                                          | P2       | S–M    | 054                                                          | DONE (2026-12-05 merge `cc545230`. commit `9b4f4ca8`·`f45673ae`·`55466b2d`. `StartingRuns`에 `has`를 더함. 같은 run id로 다시 온 요청은 admission 전에 `automatic_goal_admission_unavailable`로 거절돼 회귀 테스트가 그 코드로 단언함. admission 뒤 실제 실패 길 테스트는 결정적 수단이 없어 쓰지 않음. 남은 것: 성공 길에서 출력 스트림이 한 번도 돌지 않으면 항목이 남는다(`claim.release`와 같은 성질, 전부터 있음). main에서 두 typecheck·lint 0, 고른 5 files/43 통과(첫 실행에서 한 파일 6개 실패, 다시 세 번 모두 통과))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 065  | 서브에이전트의 실패 기록과 다음 attempt를 한 transaction으로 묶고, 카드 reassign·새 generation 첫 run에는 `continuesCut`을 붙이지 않는다 (059 빚 2·3)                                                                                                                                          | P2       | M      | 059, 061                                                     | DONE (2026-12-05 merge `7006ad81`. commit `655f65b1`·`c450d305`. `runChild` 끝을 Match로 나눔: 종료 신호면 적지 않음, 사람 멈춤이면 부모에게 알리고 finish, 그 밖에는 실패 기록·claim·`resume_blocked` 알림을 한 transaction으로. `continueCut`은 `started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | ended`. `kanban_card_runs.generation`(`cardRunGenerationMigration`, 061 뒤 맨 끝), `sameGeneration`이 `continuesCut`과 진행 없는 재배달 검사에 붙음. 범위 밖으로 `uncertain-ledgers-drop-migration`테스트 기대값에`generation: null`. Step 2 새 테스트는 고치기 전 코드에서 돌려 보지 않음. 빚: `stopTask`는 같은 taskId의 가장 오래된 항목만 멈춤. main에서 두 typecheck·lint 0, 46 files/168 통과)                   |
| 066  | Work Trace가 아이 대화(채팅 모양, 페이지)와 멈추거나 끝난 작업, 시도마다 대기·걸린 시간을 보이고 단계 문구를 한국어로 바꾼다                                                                                                                                                                   | P2       | M      | 없음                                                         | DONE (2026-12-05 merge `008affed`. commit `c643655c`·`5a5b11ed`·`79f9af87`, 내 수정 `5f006a6d`(표에 없던 단계 문구 셋). `subagentTranscript`가 `chatState.prepare`+`chatSnapshot`으로 `{subagent, messages, older}`를 페이지(20)로 줌, 화면은 `useInfiniteQuery`. 단계 문구 표는 정확한 문구 15개와 접두 5개. 남은 것: `cutContinuation`의 `blocked` 문구는 단계인지 확인 안 함, 실제 앱에서 카드 작업의 대화 칸은 보지 않음(정적 렌더 테스트만), `subagents.transcript`가 있는지 확인하려 thread 전체를 읽음. main에서 두 typecheck·lint·i18n:check 0, 화면 2 files/9·서버 3 files/28 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 067  | 직전 run이 실패해도(재시작 끊김·재시도 대기 제외) 그 run이 끝난 뒤에 온 wake 알림과 보드 호출은 대화를 깨운다                                                                                                                                                                                  | P2       | M      | 없음                                                         | DONE (e7f8dfb2) — 빚: 실패 전부터 있던 알림은 다음 사용자 턴이나 새 알림까지 기다림, 같은 밀리초 알림은 깨우지 않음, 그 틈에 아직 붙잡히지 않은 사용자 메시지가 갈 수 있는 옛 경합                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 068  | 채팅의 멈춤이 그 대화의 Goal·보드도 일시 중지하고, 돌던 카드는 실패 없이 ready로 돌아가며, Goal 재개가 hold를 풀고 대화를 깨운다(멈춘 run 뒤에도)                                                                                                                                              | P2       | M      | 067                                                          | DONE (aa907d54) — 빚: run 중 멈춤이면 자식 요약이 'Subagent cancelled'로 남을 수 있음, ready로 옮긴 때와 agent 멈춤 사이 틈, 검증자·해결자는 멈춤 뒤에도 돎, 보관한 대화의 보드 루프는 멈추지 않음. 첫 실행에서 1건 flaky(재실행 통과)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 069  | 채팅 run이 작업 폴더를 바꾸기 직전에 되돌리기 지점을 숨은 git ref에 찍고, CLI로 되돌린다                                                                                                                                                                                                       | P1       | M–L    | 없음                                                         | DONE (2026-12-06 merge `0a9807d9`. commit `ab92fac6`·`02e5d180`·`55839098`·`ec000590`, 내 수정 `f92cb196`(되돌리기가 지점의 규칙이 무시하는 파일을 지우지 않음). CLI는 `context-agent memory checkpoints list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | restore`(기존 명령이 모두 `memory`아래라 그 자리에 둠). 찍기는 이 저장소 사본에서 0.2초. 빚: CLI는 도는 run을 DB의`chat_runs.status`로 봐서, 앱이 비정상 종료해 `running`으로 남은 run은 앱을 다시 켤 때까지 되돌리기를 막고, 확인과 되돌리기 사이에 시작한 run은 막지 못함. `git push --mirror`는 숨은 ref도 보냄. 확인 못 한 것: 실행 파일로 명령을 직접 띄우기, Linux·Windows, `node_modules`가 든 폴더에서의 시간) |
| 070  | 호스트 명령을 스캔으로 가르고(읽기만 하는 스크립트는 묻지 않음) OS 샌드박스와 호스트 허용 목록을 걷어낸다                                                                                                                                                                                      | P1       | L      | 069                                                          | TODO                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Status values: TODO | IN PROGRESS | DONE | BLOCKED (한 줄 이유) | REJECTED (한 줄 이유)

## 실행 방식 (2026-11-15, 004–017)

사용자가 004–017을 모두 실행하라고 했다. 계획마다 실행 에이전트 하나가 자기 worktree에서 고치고
commit한다. 조언자(improve)는 diff를 검토하고 이 표를 고친다. main에 merge하거나 push하지 않는다.

- worktree는 늘 main의 commit(`d65cc285`)에서 만들어진다. 앞선 계획 위에 서야 하는 계획은 시작할
  때 앞선 계획의 브랜치로 fast-forward한다.
- 기준 commit에서 `vp run agent#typecheck`가 오류 12개로 실패한다(테스트 두 파일). 계획을 쓸 때 이
  검사를 돌려 보지 않아 놓쳤다. 018이 먼저 고치고, 두 줄 모두 018의 브랜치 위에서 시작한다.
  `memory-agent#typecheck`와 `vp check`는 기준 commit에서 통과한다.
- 줄 A: 018 → 004 → 005 → 006 → 007 → 008 → 009 → 010. 줄 B: 018 → 012 → 013 → 014 → 015 → 017.
  012와 013은 018을 기다리지 않고 기준 commit 위에서 먼저 했다. 018이 고치는 두 파일은 줄 B가 건드리지 않는다.
  그동안 줄 B의 typecheck 기준은 "그 두 파일 밖에 `error TS` 줄이 없다"이다. 018은 014를 시작할 때 merge한다.
  011은 혼자다.
- 016은 줄 A의 끝에서 시작해 줄 B의 끝과 011을 merge한 뒤에 한다. `ko.po`의 충돌은 한쪽을 고른 뒤
  `vp run agent#i18n:extract`로 다시 만들고, `docs/decisions.md`의 충돌은 양쪽 항목을 모두 남긴다.
- 끝나면 016의 브랜치 하나에 004–017이 모두 들어 있다. merge는 사용자가 정한다.

### main에 merge (2026-11-16)

사용자가 "main 머지"를 요청했다. PR 셋을 차례로 merge commit으로 `main`에 넣었다.

- #44 → `d65e2ce8`, #45 → `c40aae1e`(base를 `main`으로 바꾼 뒤), #46 → `82d5cd4d`(base를 `main`으로 바꾼 뒤).
- 원격 `main`은 `82d5cd4d`다. 그 파일 내용은 내가 검토한 끝 commit `78ad4f66`과 똑같다(`git diff --stat` 출력 없음).
- 사용자의 로컬 `main`은 건드리지 않았다(`2b70376e`, 원격보다 commit 90개 뒤). `git pull --ff-only`는 사용자가 한다.
- 사용자의 요청으로 2026-11-16에 정리했다. 원격 브랜치 `CreeJee/ui-usability-rework`, `CreeJee/remove-btw`, `CreeJee/image-generation-in-conversation`을 지웠다. 이 작업의 로컬 브랜치 22개(`t3/…`)와 그 worktree를 지웠다. 버린 `t3/settings-dialog-project-pick`의 commit하지 않은 수정 3개 파일도 함께 지웠다(004가 대신했다). 다른 세션의 `t3/*` 브랜치와 worktree는 건드리지 않았다. 이 문서의 worktree 경로와 브랜치 이름은 이제 없다. commit id는 `main`의 기록에 남아 있다.
- 받은 뒤 개발 서버를 다시 시작하면 migration 둘이 돈다: `sessions.model_selection` 열을 더하고, BTW 표 셋을 지운다(저장된 BTW 스레드는 되살릴 수 없다).

### 새 main 위로 옮김과 PR (2026-11-16)

- 2026-11-16에 `main`이 rebase되어 `d65cc285`에서 `2b70376e`로 바뀌었다. 두 commit의 파일 차이는
  `docs/decisions.md`뿐이다(몇 항목이 파일 끝으로 옮겨졌다).
- 실행자가 `d65cc285..510b0aed`를 `git rebase --rebase-merges --onto 2b70376e d65cc285`로 다시 쌓았다.
  결과는 `t3/rebase-boards-onto-new-main`(끝 `7696fc99`, commit 73개)이다. 충돌은 5번, 모두
  `docs/decisions.md`였고 양쪽 줄을 모두 남겼다.
- 내가 확인한 것: `510b0aed`와의 차이가 `docs/decisions.md` 한 파일뿐이다. 새 main의 줄이 하나도
  지워지지 않았다. 더해진 줄이 옮기기 전과 똑같다. `vp check` 통과(새 worktree에서
  `pnpm install --frozen-lockfile`과 `react-router typegen`을 한 뒤).
- 사용자의 요청으로 원격에 `CreeJee/ui-usability-rework`로 올리고 PR을 열었다:
  https://github.com/CreeJee/context-generactive-ai-agent/pull/44 (base `main`, commit 73개, 파일 91개).
  SSH push가 거절되어 `gh` 인증의 HTTPS로 올렸다. `main`에는 push하지 않았다.
- 아래 "실행 결과 (2026-11-15)"의 "받을 브랜치"는 이제 `t3/rebase-boards-onto-new-main`이다.
  `t3/boards-in-main-area`는 옛 main 위의 것이라 더 쓰지 않는다.

### 실행 결과 (2026-11-15)

004–019를 모두 실행했고 검토를 통과했다. main에는 아무것도 merge하지 않았다.

- **받을 브랜치는 하나다**: `t3/boards-in-main-area`(HEAD `510b0aed`). 기준 commit `d65cc285` 위에
  commit 73개이고 004–019를 모두 담는다. worktree는
  `/Users/creejee/.t3/worktrees/context-generactive-agent/t3-b0fcf408-f17d88ec88782b71`이다.
- 그 브랜치에서 내가 다시 돌린 것: `vp run agent#typecheck`와 `vp run memory-agent#typecheck`(오류와
  경고 없음), `vp check`, `vp run agent#i18n:check`, `vp run memory-agent#i18n:check`,
  문구 내용 검사, `apps/agent`의 jsdom 테스트 106개, 브라우저 테스트 40개, 서버의 해당 테스트 59개.
  서버 전체 테스트는 돌리지 않았다.
- 계획마다의 브랜치는 위 표에 있다. 줄 A의 끝은 `t3/settings-menu-regroup`, 줄 B의 끝은
  `t3/card-panel-work-folder`이고, 019는 `t3/drawing-pictures-survive-cleanup`, 011은
  `t3/image-generation-conversation-design`이다. 모두 최종 브랜치에 들어 있다.
- 서버가 바뀌었다(008, 017, 019). 개발 서버를 다시 시작해야 적용된다. 다시 시작하면 migration이
  `sessions.model_selection` 열을 더한다.
- 실행하다 찾아 함께 고친 것: 기준 commit의 typecheck 오류 12개(018), 기준 commit부터 실패하던
  사이드바 브라우저 테스트 6개(005·006), draw skill의 그림이 앱을 다시 시작하면 지워지던 것(019),
  008에서 공급자를 못 찾으면 새 대화 만들기가 죽던 것(009의 첫 commit), 쓰는 곳 없는 파일과 낡은
  README 문장(010·016).
- 자동 테스트가 없어 화면에서 봐야 하는 것:
  1. 보드: 프로젝트 보드를 연 채 사이드바에서 다른 대화를 누르면 보드가 닫히고 그 대화가 열린다.
     보드를 닫으면 쓰던 글과 스크롤 위치가 그대로다. 사이드바를 접었을 때 펼치기 버튼이 보드
     제목을 가리지 않는다. 손잡이에서 Space로 카드를 집고 화살표를 한 번 누르면 한 칸만 움직인다.
     보드를 연 채 Work Trace 패널이 열린다(016).
  2. 카드 패널: 열 높이 스크롤, 가로 스크롤, 패널 안 스크롤, 끌 때 카드 모양, Esc(015).
  3. 대화의 모델: 대화 A와 B의 모델이 따로 저장된다. 새 대화는 계정 관리 창의 "새 대화의 기본
     모델"로 시작한다. 실제 run이 그 대화의 모델을 쓴다(008·009. run 쪽은 테스트가 없다).
  4. 설정 창: 쪽을 바꿀 때 내용이 따라 바뀐다. 프로젝트 고르기 줄은 프로젝트 쪽에서만 보인다(010).
- 계획과 다르게 들어간 동작:
  - 보드의 카드를 누르면 열려 있던 새 카드 폼이 닫히고 쓰던 내용이 사라진다(015).
  - 보관된 프로젝트를 해제해도 그 프로젝트로 옮겨 가지 않는다(005).
  - 다른 탭이 쥔 대화에서도 모델 선택기와 세션 보드 버튼이 눌린다. 서버가 거절하고 문구가 나온다
    (009·016).
- 남은 worktree: 실행 에이전트의 worktree 18개가 `~/.t3/worktrees/context-generactive-agent/`에
  있다. `t3/settings-dialog-project-pick`(004의 첫 실행)은 commit 없이 고치다 만 변경만 있다. 최종
  브랜치를 받은 뒤에는 모두 지워도 된다.
- 사용자의 답을 기다리는 것: 이미지 생성의 방법(011 문서 6절의 질문 5개), BTW를 남길지.

## Dependency notes

### 004–011 (화면 사용성)

- 권하는 순서: 004 → 005 → 006 → 007 → 008 → 009 → 010 → 011.
- 008은 서버만 바꾸고 004–007과 닿지 않는다. 먼저 하거나 나란히 해도 된다. 다만 같은 checkout을
  쓰므로 한 번에 한 계획만 실행한다.
- 005, 009, 010은 모두 `apps/agent/app/entry/index.tsx`를 고친다. 순서를 바꾸면 각 계획의 발췌가
  실제 코드와 달라져 Drift check에서 멈춘다. 번호 순서를 지킨다.
- 006과 007은 서로 닿지 않는다. 둘 다 005가 바꾼 `navigation/sidebar.tsx`와 `index.tsx` 위에 선다.
- 011은 코드를 고치지 않는다. 언제 해도 된다. 008 뒤에 하면 대화의 모델을 설계에 반영할 수 있다.
- 008은 migration 하나를 더하고 백엔드를 바꾼다. 반영하려면 dev를 다시 시작해야 한다. 004–007,
  009, 010은 화면 코드라 dev가 바로 반영한다.

### 012–017 (칸반 보드 안쪽)

- 권하는 순서: 012 → 013 → 014 → 015 → 016 → 017. 여섯 계획이 같은 파일들
  (`chat/board/project-board.tsx`, `chat/board/card-peek.tsx`, `chat/board/board-surface.tsx`,
  `chat/board-panel.tsx`)을 차례로 고친다. 뒤의 계획은 앞의 계획이 바꾼 모양을 "앞선 계획이 바꾼
  것"으로 적어 두었다. 순서를 바꾸면 Drift check에서 멈춘다.
- 012–015와 017은 004–011과 닿는 파일이 없다. 004–011보다 먼저 해도 된다.
- 016만 `apps/agent/app/entry/index.tsx`와 `chat/chat-panel.tsx`를 고친다. 005·009·010이 모두 끝난
  뒤에 한다. 먼저 하면 그 계획들의 발췌가 실제 코드와 달라진다.
- 017은 016을 기다리지 않는다. 015 뒤면 된다. 017은 백엔드를 바꾸므로 반영하려면 dev를 다시
  시작해야 한다. 012–016은 화면 코드라 dev가 바로 반영한다.
- 015와 016은 화면을 띄워 보지 않고 썼다. 각 계획의 "Maintenance notes"에 운영자가 dev에서 볼
  목록이 있다. 015를 한 뒤 그 목록을 보고 나서 016으로 가기를 권한다.

### 001–003 (성능)

- 세 계획은 서로 닿지 않는다. dev 직후의 첫 화면이 느린 것은 003이 다루므로 003을 먼저 한다.
- 001은 로드 직후의 요청 수를 줄일 뿐, 첫 화면이 그려지기까지의 시간은 줄이지 않는다.
- 셋 다 백엔드 코드를 바꾼다. dev 백엔드는 dev 시작 때 한 번만 빌드되므로 반영하려면 dev를
  다시 시작해야 한다.

## 성능 감사에서 찾았고 아직 계획으로 만들지 않은 것

선택을 기다린다. 숫자는 위 span에서 왔다.

1. 세션 lease 갱신(20초)마다 `run-state`를 발행한다 — 유휴 탭이 20초마다 GET 5–7개(코드 추정). `apps/agent/app/.server/api/sessions.ts:287`
2. `run_skill` 한 번에 skill 전체 목록을 두 번 읽는다 — 중복 123회, 8.9초. `packages/memory-agent/src/tools/code.ts:266`, `tools/approved.ts:124`
3. import pass가 5분마다 프로젝트 78개의 node를 모두 센다 — pass당 6–20초(import worker). `packages/memory-agent/src/imports/pass.ts:296`
4. 카드 큐 taker가 일이 없어도 5초마다 문장 3개를 돌린다. `packages/memory-agent/src/kanban/persisted-queue-store.ts:200`
5. 보드를 볼 때마다 활성 Goal 전부의 상태를 다시 읽는다 — look당 문장 약 58개. `packages/memory-agent/src/kanban/scheduler.ts:152`
6. run마다 프로젝트 전체 폴더를 훑어 AGENTS.md를 찾는다 — 첫 요청 p50 168 ms, p95 1.9초. `packages/memory-agent/src/agent/project-instructions.ts:28`
7. 모델 요청마다 세션의 tool 결과 전부를 읽는다 — 긴 대화에서 p50 20 ms, 최대 1초. `packages/memory-agent/src/memory/nodes.ts:432`
8. run log 읽기가 페이지마다 `BEGIN IMMEDIATE`를 연다 — 16,554페이지. `packages/memory-agent/src/workflow/durable-stream.ts:165`
9. git 실행 파일을 호출마다 PATH에서 다시 찾는다 — `Host.fileExists` 12,703회. `packages/memory-agent/src/runtime/host.ts:54`
10. `ChatPanel`이 대화 상태 전체를 구독한다. `apps/agent/app/entry/chat/use-agent-chat.ts:69`
11. (계획 003이 됐다) 첫 `/api` 요청이 runtime 전체 구성을 기다린다 — 표본 2회 5.4초, 5.6초. `apps/agent/app/.server/agent.ts:59`
12. Work Trace 이벤트마다 트리 전체를 다시 읽는다. `apps/agent/app/entry/session/work-trace.ts:79`
13. dev 시작마다 쓰이지 않는 memory-agent 번들을 만든다. `apps/agent/package.json:9`
14. 루트 `typecheck`가 같은 tsc 프로젝트를 두 번 검사한다. `package.json:12`
15. `docs/app-state-streams.md`가 코드와 다르다("50 ms 묶음", "유휴 세션은 주기 GET 없음").

측정 기반: SQL span이 연결 대기를 포함한다. 4, 5, 8번의 전후를 견주려면 Effect의
`SpanPropagationEnabled`로 대기 시간을 따로 남기는 일이 먼저다.

## 성능 감사: Findings considered and rejected

- sandbox worker 재사용: 실행마다 worker 하나는 allowlist 격리를 위한 설계다 (`docs/shell-skill-sandbox.md:93`).
- skill 카탈로그 캐시: 2026-11-09에 두지 않기로 했다 (`docs/decisions.md:4516`).
- MCP 설정 파일 감시: `configured`가 이미 run마다 두 파일을 읽고 바뀐 연결을 닫는다 (`packages/memory-agent/src/mcp/servers.ts:495`).
- 대화 목록 가상화, `content-visibility`: 이전에 검토하고 버렸다.
- `CardWorktrees.settle`의 27–52초: `e9345b08`에서 고쳤다.
- migration 110의 61초와 그 직후의 `incremental_vacuum` 763회: 업그레이드당 한 번이다.
- 메모리 검색·임베딩·rerank: 재설계 중이라 보지 않았다.

## 화면 사용성 감사 (2026-11-14)

요청: 화면 전체의 사용성을 T3 Code와 비슷하게 다시 정리한다. 프로젝트 고르기가 뜻이 없어
보이고, 뜻 없는 기능을 정리한다. 코드는 commit `d65cc285`에서 읽었다.

근거로 쓴 로컬 DB의 수(2026-11-14, 읽기 전용): 프로젝트 78개(숨김 59, 목록 19), 대화 800개(보관
238), 가장 큰 프로젝트의 보관하지 않은 대화 230개, 외부 에이전트 대화 4개, BTW 스레드 2개, 제보
대화 2개, 칸반 Goal 7개와 카드 75개.

### 사용자가 정한 것

- 모델은 대화마다 둔다(008, 009).
- 사이드바 헤더의 제보 아이콘을 뺀다. `/report` 명령과 설정의 링크는 남긴다(010).
- 프로젝트 개선을 설정에서 빼 프로젝트 `…` 메뉴로 옮긴다(010).
- 이미지 생성은 없애지 않고 제대로 만든다(011이 설계를 정한다).
- BTW는 정하지 않았다(다른 대화에서 묻는 것과 비슷해 보여 고민 중). 그래서 기능은 그대로 두고
  009가 버튼의 자리만 채팅 헤더로 옮긴다.

### 계획을 쓰며 내가 고른 기본값

사용자가 따로 정하지 않은 것이다. 바꾸려면 해당 계획을 고친 뒤 실행한다.

- URL의 `project` 값은 "열린 대화의 프로젝트"라는 뜻으로 남긴다(005).
- 외부 에이전트 대화는 `/agent` 명령으로만 만든다. 사이드바의 드롭다운은 없앤다(005).
- 칸반 보드의 카드 수는 프로젝트 `…` 메뉴의 항목에 붙인다(005).
- 프로젝트 그룹은 대화 8개를 먼저 보이고 나머지는 "N개 더 보기"로 편다. 답변 중인 대화와 열린
  대화는 늘 보인다(006).
- 대화의 모델이 비어 있으면 앱의 기본값을 따른다. 화면에서 만든 대화는 만들 때의 기본값을 적어
  둔다. 입력창에서 고르면 그 대화에만 적는다(008, 009).
- 앱의 기본 모델은 계정 관리 Sheet의 "새 대화의 기본 모델"에서 바꾼다(009).
- 구독 계정 고르기는 지금처럼 공급자마다 하나다(008).
- 설정 메뉴는 일반 / 도구 / 기억 / 프로젝트 / 실행으로 묶고, 처음 쪽은 "일반"이다(010).

### 찾았고 아직 계획으로 만들지 않은 것

1. 입력창 둘레에 층이 많다(대기열, 알림, 하위 에이전트, 백그라운드 작업, 이미지 결과, 첨부 등이
   입력창 위에 쌓인다). `apps/agent/app/entry/chat/chat-panel.tsx`, `chat/chat-composer.tsx`.
   009가 헤더와 아래줄을 정리한 뒤에 다시 본다.
2. 하위 에이전트가 서너 곳에 보이고 라벨이 서로 다르다. 한 곳으로 모을지 정해야 한다.
3. slash 명령에 같은 일을 하는 것이 겹치고 `/mode`의 이름이 하는 일과 다르다.
   `apps/agent/app/entry/chat/slash-commands.ts`. 009가 `/model`, `/effort`의 뜻을 바꾸므로 그 뒤에 본다.
4. 채팅 단계에서 세션 보드로 가는 길이 없어 보인다(확신 중간. 확인이 더 필요하다).
5. BTW를 남길지 없앨지. 사용자의 결정을 기다린다.
6. 설정 쪽의 남은 정리: 임베딩 쪽의 진단 표시, 이미지 생성 쪽의 키 유무 표시(011의 "곁가지 3"이
   다룬다), "긴 대화"와 "기억 범위"를 한 쪽으로 합치기.
7. 005–010이 지운 뒤에 남는 쓰이지 않는 코드와 문구의 정리.
8. `apps/agent/app/entry/navigation/sidebar.browser.tsx`의 테스트 6개가 기준 commit `d65cc285`에서
   이미 실패한다(2026-11-15, 018 검토 때 직접 돌려 확인. 16개 중 10개 통과). 실패하는 테스트는
   551, 608, 675, 711, 745, 825행에서 시작한다. 모두 프로젝트 그룹 헤더를
   `getByRole("button", { name: "Alpha" })`처럼 이름 전체로 찾는다. 헤더 버튼의 이름에는 접힌
   그룹의 "대화 N개"와 고른 프로젝트의 "사용 중"이 붙으므로 맞지 않는다. 같은 테스트 안에서
   `/^Alpha/`로 찾는 줄은 통과한다. 005가 이 파일을 고치므로 005에서 함께 고친다(005의 실행
   지시에 넣었다). 005 뒤에도 남으면 따로 계획을 쓴다.
9. 011의 조사가 찾은 것 둘(2026-11-15, 근거 줄은 내가 다시 읽어 확인했다).
   - 생성한 이미지는 어디에도 묶이지 않은 첨부로 저장된다. 앱을 다시 시작하면 지워진다.
     `packages/memory-agent/src/attachments/attachments.ts:143-152`(묶이지 않은 첨부를 지우는 조건,
     만든 시각을 보지 않는다), `packages/memory-agent/src/agent/chat.ts:665`(시작 때 정리).
     011의 구현 계획이 고친다.
   - 같은 원인으로 `draw` skill이 그린 SVG 그림도 지워지는 것으로 보인다.
     `packages/memory-agent/src/attachments/previews.ts:43`이 `saveDrawing`만 부르고, 첨부를 묶는
     `link`는 사용자 턴을 기록하는 세 곳만 부른다(`agent/chat.ts:1472`, `queue/delivery.ts:63`,
     `btw/chat.ts:185`). 이것은 011의 선택과 상관없는 버그다. 계획 019로 쓴다.
10. 계획들이 적은 문구 내용 검사 명령 `node lint/wording/check/main.ts check`는 파일 인자가 없으면
    "Missing required argument: file"로 끝난다. commit 훅은 staged `.po`를 인자로 준다
    (`vite.config.ts:32`). 아직 실행하지 않은 계획(005–010, 014–017)의 명령에
    `apps/agent/app/locales/ko.po`를 붙였다.

### Findings considered and rejected

- 대기 중인 메시지를 고치다 Esc를 누르면 그 메시지가 없어진다: `apps/agent/README.md`가 적어 둔
  동작이다("Esc는 그 메시지 제거").
- 사이드바의 "다른 프로젝트 기억" 스위치가 듣지 않는다: 전체 설정 `crossProjectRecall`이 꺼져
  있을 때만 그렇고, 그것은 설계다. 005가 스위치를 프로젝트 `…` 메뉴로 옮긴다.
- 사이드바가 프로젝트를 모두 보이는 것: 2026-11-12의 결정이다. 문제는 그 위에 남은 "고른
  프로젝트" UI였고 005가 그것을 없앤다.

### 칸반 보드 안쪽 (2026-11-14 감사, 2026-11-15 계획 012–017)

찾은 것과 계획의 짝: 1번 → 015·016, 2번·3번·9번 → 012, 4번 → 014, 5번·6번 → 013, 7번 → 013(실패
횟수 표시)과 017(작업 폴더), 8번 → 016이 절반을 푼다(보드가 다른 패널을 가리지 않는다). 나머지
절반은 아래 "아직 계획으로 만들지 않은 것"에 있다.

사용자가 정한 것(2026-11-15):

- 보드는 화면을 덮는 Sheet가 아니라 본문 영역의 보기로 둔다(016). 카드 패널은 보드 옆 칸으로
  둔다(015). "칸반 보드 화면 (2026-10-18)"의 두 Sheet를 바꾼다.
- 카드 작업 폴더의 경로와 브랜치는 판단 내용에 넣지 않고, 카드 패널이 따로 읽는 항목으로
  보인다(017).

계획을 쓰며 내가 고른 기본값:

- 프로젝트 보드의 상태 패널은 사람을 기다리는 대화가 있을 때만 펼친 채로 연다. 일시 중지한 Goal도
  "기다리는 대화"로 센다(012).
- 의존 카드는 검색되는 고르기가 아니라 토글 목록으로 고른다. Plan 하나의 카드가 2–21장이다(013).
- 보드가 열린 동안 대화 화면은 언마운트하지 않고 숨긴다. 대화의 lease와 실행이 이어진다(016).
- Esc는 카드 패널만 닫는다. 본문 영역의 보드는 "보드 닫기"나 뒤로 가기로 닫는다(016).
- 세션 보드는 `disabled`를 받지 않는다. 다른 창이 그 대화를 쓰고 있으면 서버가 거절하고 알림이
  뜬다. 프로젝트 보드가 이미 그렇게 한다(016).
- 작업 폴더는 보드 전체 읽기에 넣지 않고 카드 하나를 따로 읽는 endpoint로 둔다. 보드를 읽을
  때마다 카드 수만큼 git이 도는 것을 피한다(017).

아직 계획으로 만들지 않은 것:

- 진행 중인 카드가 지금 무엇을 하는지 보드에서 보기. 카드와 Work Trace 작업을 잇는 값을 서버가
  주어야 한다(`kanban_card_runs.trace_attempt_id`가 있다). 017과 같은 방식(카드 하나를 따로 읽기)이
  맞아 보인다. 016과 017이 들어간 뒤에 다시 본다.
- 칸반이 끝난 뒤의 merge 결과 표시. `/kanban`이 `{ active: false }`를 줄 때는 014의 배지가 나오지
  않는다. merge된 Goal의 보드가 언제 비활성이 되는지는 읽지 않았다.
- 완료 열을 처음에 접거나 최근 몇 장만 보이기(완료가 카드의 71%다).
- "내 차례" 필터: 판단, 승인, 확인이 필요한 카드만 보이기.

읽은 것: `apps/agent/app/entry/chat/board/*`, `chat/board-panel.tsx`, `chat/workflow-panel.tsx`,
`chat/decision-prompt.tsx`, 서버 계약 `packages/memory-agent/src/kanban/contracts.ts`,
`workflow/contracts.ts`. 로컬 DB의 수(읽기 전용): 지금 Plan의 카드 161장 가운데 완료 114장,
Plan 하나에 카드 2–21장, 보드 변경 저장 가운데 사용자 59건·오케스트레이터 936건, 판단 요청 49건
(RetryExhausted 32, MergeConflict 9, UncertainSideEffect 5, IntegrationConflict 2,
ProtectedBranchMerge 1), 카드 161장 가운데 위험 2장·경계 0·필요한 근거 0·사람 판단 0.

1. 카드 패널이 보드를 가린다. 카드 패널은 보드 Sheet 위에 뜨는 두 번째 Sheet이고, 그 배경은
   검정 80%에 흐림이다(`components/ui/sheet.tsx:29`, `board/card-peek.tsx:432-439`). 카드를 연 동안
   보드가 보이지 않고, 다른 카드를 보려면 닫고 다시 눌러야 하며, j/k 이동이 듣지 않는다. 카드 패널을
   Sheet로 둔 것은 2026-10-18의 결정이다(`docs/decisions.md:994`). 사용자가 2026-11-15에 바꾸기로 했다.
2. 프로젝트 보드가 멈춘 상태를 숨긴다. 보드 루프 멈춤과 다시 시작, 자동 Plan 작성 멈춤, 일시 중지,
   변경 요청 대기, 카드 추가, 칸반으로 전환이 모두 처음에 접혀 있는 "대화 순서와 상태" 안에 있다
   (`board/project-board.tsx:197-295`). 머리줄에는 수 넷만 있다. 확인이 필요한 카드 수
   (`ReplanWaitBadge`)는 프로젝트 보드에 아예 없다.
3. Goal 수준의 판단을 프로젝트 보드에서 답할 수 없다. 머리줄의 "판단 대기" 수에는 들어가지만
   (`project-board.tsx:168`), 카드 id가 `@goal`이라 어느 카드의 패널에도 나오지 않는다
   (`board/board-surface.tsx:297`). 사이드바의 판단 대기 함에서는 답할 수 있다.
4. Goal의 끝 결과(merge됨, PR 주소, PR 실패)가 세션 보드의 접힌 "Goal 스케줄" 안에만 있다
   (`chat/board-panel.tsx:774`). PR 주소는 누를 수 없는 글자다(`:730`). 칸반 Goal이 멈춘 뒤에는
   `/kanban`이 `{ active: false }`를 주므로 그 결과가 화면 어디에도 남지 않을 수 있다(확인 필요).
5. 승인을 기다리는 카드를 거절하려면 편집 → 카드 취소 → 확인의 세 단계를 거친다
   (`card-peek.tsx:251-253`의 안내문). 승인은 버튼 하나다.
6. 카드 편집기: 의존 카드를 카드 id의 쉼표 목록으로 적는다(`card-peek.tsx:672-686`). 거의 쓰이지
   않는 네 항목(경계, 위험, 필요한 근거, 사람 판단)이 늘 펼쳐져 있다.
7. 카드가 왜 멈췄고 어디서 고치는지 알기 어렵다. 서버가 주는 `failures`, `replans`,
   `conflictRounds`를 보드가 보이지 않는다(`kanban/contracts.ts:114-123`. 제보 화면만
   비슷한 수를 보인다, `report/report-bundle.tsx:411`). 판단 문구가 "카드 작업 폴더에서 확인", "직접 해결함"을 말하지만
   그 폴더의 경로와 브랜치가 화면에도 API에도 없다. 판단 내용에서 경로를 뺀 것은 의도다
   (`kanban/human-decision-schema.ts:8`). 서버에 읽기를 더한다(017).
8. 진행 중인 카드가 무엇을 하는지 보드에서 볼 수 없다. Work Trace는 채팅 쪽 패널이라 보드 Sheet
   뒤에 깔리고, 카드와 Work Trace 작업을 잇는 값이 화면 계약에 없다(서버에는
   `kanban_card_runs.trace_attempt_id`가 있다). 서버와 화면을 함께 바꿔야 한다.
9. 같은 표시가 여러 벌이다. "자동 Plan 작성 멈춤"의 설명문이 세 곳, 보드 루프 상태가 네 곳,
   "칸반으로 전환"이 세 곳에 있다(`board-panel.tsx:164,315,489`, `project-board.tsx:417`).

버린 것(설계다): 펼친 열이 모두 같은 폭인 것(`docs/decisions.md:2097`). 다른 대화의 카드 위에
놓는 드롭을 거절하는 것과 이관을 카드 패널에서만 하는 것(2026-10-22).

### 보지 않은 것

- Work Trace 패널의 안쪽, 제보 화면의 안쪽.
- 접근성(키보드 순서, 화면 읽기 프로그램)과 좁은 화면 배치는 훑어보기만 했다.
- 브라우저에서 실제로 띄워 보지 않았다. 운영자의 dev가 같은 checkout을 쓴다. 판단은 코드와 DB의
  수에서 나왔다.
- 서버 쪽은 008에 필요한 만큼만 읽었다.

## 기능 중복 정리 (2026-11-21)

기준 commit `df4e066f`(브랜치 `goal-alignment-terms`). 사용자 요청: 중복된 기능은 합치고, 겹치는
기능은 상위 추상화로 묶는다. 조사는 도메인 넷(오케스트레이션, 채팅 런타임, 기억·도구, 공급자·설정)으로
나눠 했고, 계획마다 인용한 코드는 조언자가 직접 다시 읽었다.

군집 11개와 다룰 계획(번호는 쓰는 대로 붙인다):

1. 사람에게 묻는 통로 6개 이상(정적 승인, permission gate, RelayedApprovals, CardApproval, HumanDecision,
   불확실 부작용 3벌). 판단 대기 함은 둘만 센다. → `WaitingForUser` 하나와 함 하나. 계획 예정.
2. 작업 끝·끼어들기 장부 4개(`work_tasks` 알림, `background_tasks.delivered_*`, `session_dispatches`,
   `queued_messages`) + 메모리 `kanbanAttention`. → 세션 inbox 표 하나. 계획 예정.
3. 위임 4길, 카드 시도 한 번이 5곳에 기록, `"kanban:"` 접두사. 계획 예정.
4. Goal/Plan 모드 차이 소멸, durable 스택 2벌, 카드 보류 개념 4개, GoalOrder·GoalSchedules. 모드는 없애기로 사용자가 정했다(2026-11-21). 처음 Plan의 승인을 누가 하는지가 남은 질문이다. 계획 예정.
5. 모델 고르기 대여섯 갈래. 요약이 전역 모델로 돎 → **024**. 역할 모델 API·화면 통합은 계획 예정.
6. "배운 것" 저장소 8곳, improve 결과가 복사 버튼뿐(섬), improve가 앱 자신의 반복 실패를 버림. 계획 예정.
7. 코드 실행 4길, 카드 지침(`save_code_skill`)과 `project_command` 거부의 모순, 카드에 `find_skill` 없음.
   사용자 결정(검증자도 같은 권한) → **027**.
8. RRF 2벌, 기억 단서 주입 2벌, 쓰이지 않는 정책 상수 → **025**.
9. 이미지·provider tools의 닿지 않는 경로, `OPENAI_API_KEY` 환경 변수. 계획 예정.
10. worktree 정체성 2벌, hidden=보관=자동 접힘, 비밀값 저장소 4벌, 설정 범위 혼재. 계획 예정.
11. 상태 읽기 4길 + 사이드바 2초 폴링, lease 제거 중단, 컨텍스트 표시 불일치 → **026**(표시). 폴링·lease는 계획 예정.

### 실행 방식

계획마다 실행 에이전트 하나가 자기 worktree에서 고치고 commit한다. worktree는 `df4e066f`에서
만든다. 조언자는 diff를 검토하고 이 표를 고친다. 조언자는 merge·push하지 않는다.

2026-11-22: 사용자가 요청해 024–027을 `goal-alignment-terms`에 merge하고 `main`을 그 지점(`92e33b52`)으로
올렸다. push는 하지 않았다. merge 뒤 두 typecheck, 루트 lint, 바뀐 테스트(서버 157개, jsdom 11개, 브라우저
9개)가 통과했다.

## 일관성 규칙 구현 (2026-11-22)

규칙은 `plans/consistency-rules.md`의 R1–R16이다. 기능 그래프의 충돌 군집 11개를 사용자와 토론해 정했다.
계획은 규칙이 서로 기대는 순서로 쓴다. 계획마다 `docs/decisions.md` 항목을 함께 넣는다.

| 묶음                | 규칙                                                                 | 계획                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 바닥             | R15 lease 제거                                                       | **028**(동작), **029**(코드 걷어내기)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 1. 바닥             | R8 앱이 모델에게 전할 알림은 한 표에                                 | **030**(표와 서비스, 다른 대화의 메시지), **035**(이름을 orchestrator notifications로, 사용자 메시지는 따로), **033**(끝난 백그라운드 작업, merge됨). **036**(시작하지 못한 자동 run이 잡은 알림을 돌려준다, merge됨). **037**(전했는지를 대화에서 읽고 claim을 없앤다, merge됨), **038**(답 못 받은 알림 메시지는 요청을 줄일 때도 보낸다, merge됨). **039**(하위 작업의 상태 알림을 같은 표로). **040**(보드의 호출을 같은 표로). **041**(사용자 메시지 큐가 같은 전달 값 쓰기). **042**(`notify_session` 깨우기, merge됨). **045**(기다리는 알림의 화면, merge됨) |
| 2. 사람에게 묻기    | R1 처음 Plan의 승인자                                                | **031**(동작과 입력창, 병합됨), **032**(저장된 `mode` 값과 move `"plan"`을 지운다)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2. 사람에게 묻기    | R2 판단 대기 함에 전부, R3 같은 질문 같은 선택지                     | **034**(도구 승인의 답을 승인/거절 둘로). **046**(판단 대기 함에 도구 승인, merge됨). **047**(함에 Plan 승인, merge됨), 메인 대화의 승인을 함에서 답하기, 경로 셋 합치기, 끊긴 실행을 묻지 않고 이어 가기(부작용 불확실 확인 셋을 없앰, 2026-11-29 결정)는 쓸 예정                                                                                                                                                                                                                                                                                                   |
| 3. 모델             | R9 역할 표와 "모델" 페이지, R10 계정 포함, R16 이미지 역할           | 쓸 예정                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 4. 스크립트와 명령  | R12 파서와 예외 기준, R13 "묻지 않음", R11 개선 항목의 "Goal로 시작" | 쓸 예정                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 5. 맡긴 일과 저장소 | R5 맡긴 일 한 종류, R4 플래너 쓰기 거절, R6·R7 저장소 단위           | 쓸 예정                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 6. 화면 범위        | R14 설정 창을 앱과 프로젝트로 나누기                                 | 쓸 예정                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 계획을 쓰며 확인한 것

- 028: 한 대화의 run은 lease 없이도 한 번에 하나다(`liveRuns.claim`, `run_in_progress`). 화면은 거절된
  메시지를 대기열에 넣는다(`chat-panel.tsx`의 `onNotTaken`). `dev-agent-chat-boundary.test.ts`의 423 단언은
  보안 경계가 아니라 탭 사이의 양보를 본 것이고, 다른 origin을 막는 403 단언은 그대로 남는다.
- 028: 독립 검토(새 문맥의 에이전트)를 한 번 거쳐 다시 썼다. 빠진 호출 자리 둘, 깨질 테스트 둘, 맞지 않던 Verify를
  고쳤다. 같은 승인에 두 번째로 온 답은 `no_user_turn`으로 거절될 것으로 보고, 새 테스트가 확인하게 했다.
- 030: 장부 다섯을 조사했다. 끝난 하위 작업의 장부는 `work_tasks`가 아니라 `parent_notifications` 표다. 알림
  멈춤(`parent_notification_holds`)은 세 장부가 함께 읽는다. 보드의 호출(`kanbanAttention`)은 메모리에만
  있지만 보드 루프가 저장된 보드 상태에서 매번 다시 만들므로 재시작해도 잃지 않는다. 그래서 R8의 내 기본값
  "보드 호출도 영속으로 둔다"는 내구성이 아니라 한 곳에서 보이게 하려는 것이다. 그 단계의 계획에서 다시 본다.
  `notify_session`은 지금 어느 권한 모드에서도 승인을 묻지 않고, 쉬는 대화를 깨우지 못한다.
- 030: 독립 검토를 한 번 거쳐 고쳤다(2026-11-22). 옛 표를 직접 읽는 테스트 파일 하나
  (`notify-session-record.test.ts`)가 빠져 있었고, 테스트의 SQL은 표 이름만 바꿔서는 돌지 않았다. 테스트 수는
  20이 아니라 19다. migration 테스트는 단계를 "마지막"이 아니라 이름으로 찾는다.
- 032: 독립 검토를 한 번 거쳐 고쳤다(2026-11-22). 상태 수 문서 `docs/goal-transitions.md`와 golden 파일 셋이
  `mode`를 담고 있어 테스트가 깨질 곳이었다.
- 033: 장부마다 "알렸다"를 적는 때가 다르다. 백그라운드 작업은 run이 잡는 순간 적고 재시작 때 되돌리지 않는다.
  끝난 하위 작업은 잡는 순간 적고 재시작 때 끝나지 못한 run의 것을 되돌린다. inbox는 run이 끝날 때 적는다.
  알림 멈춤도 inbox의 `claim`만 본다. 033은 백그라운드 작업을 inbox의 규칙으로 맞추고 달라지는 동작 다섯을
  계획에 적었다. 그중 "멈춘 대화의 run은 끝난 백그라운드 작업도 듣지 않는다"는 조언자가 정한 기본값이다.
- 033: 독립 검토를 한 번 거쳐 고쳤다(2026-11-23). 끝을 적는 `UPDATE`와 inbox 넣기를 한 transaction으로 묶으면
  `background-tasks.test.ts`의 "an end that cannot be saved …"가 세는 TEMP 표의 행이 rollback으로 사라진다.
  묶지 않고, id가 이미 있으면 그대로 두는 넣기(`putOnce`)와 시작할 때 빠진 행 채우기로 바꿨다. 폴더 README
  셋의 고칠 줄, 재시작 뒤 서비스를 다시 얻는 것, lint가 막는 타입 좁히기 꼴도 적었다.
- 034: 계획의 검색이 `-g '!*.md'`라서 `packages/memory-agent/src/loop/README.md:33`의 `editedArgs` 구절을
  놓쳤다. 실행자가 commit 전에 멈춰 물었고, 그 구절만 지워 Step 1 commit에 넣게 했다. 계획에서 남은 곳을 셀 때는
  문서도 함께 찾는다.
- 034: 이미 저장된 옛 승인 요청은 `responseSchema`에 `editedArgs`가 남아 있어, 그것을 담은 답이 검사를 지난다.
  서버는 그 값을 버리고 보여 준 인자로 돌린다. 화면은 그 값을 보낸 적이 없다.
- 034, 035: 두 브랜치가 `docs/decisions.md` 끝에 각자 항목을 더해 둘째 merge에서 충돌했다. 두 항목을 모두
  남겼다. 함께 실행하는 계획이 둘 다 그 파일 끝에 쓰면 매번 이렇게 된다.
- 035: 옛 migration 단계 안의 `session_inbox`와 주석(`migrations.ts` 1838행 근처의 "durable inbox row")은
  그대로 두었다. 이미 적용된 단계의 글이다.
- 037, 038: 사용자가 "근본적인 문제를 고치려면 어떻게해야한다고봐?"라고 물어(2026-11-25) 알림을 전했는지를
  적는 방식을 다시 봤다. 코드에서 읽은 것: (1) `chat_runs.status`는 뒤에 바뀐다(재시작과 승인 버리기가
  `interrupted`도 `failed`로 바꾸고, 멈춘 run은 같은 `run_id`로 이어진다). 그래서 status에서 읽는 방식은 안 된다.
  (2) 실패하거나 취소된 run도 알림 메시지가 든 대화를 저장하고(`loop/run.ts`의 `stoppedAt`), 다음 요청은
  사용자 역할 메시지를 모두 다시 보낸다(`model/history.ts`). 그래서 지금 규칙(실패하면 돌려준다)은 같은 알림을
  모델에게 두 번 보인다. (3) 요청을 줄이는 코드는 저장된 대화를 바꾸지 않는다. 그래서 기준을 "대화에 무엇이
  있는가"로 옮겼다. 사용자의 말: "여기서 들었다의 기준이 머인지봐야되, 모델에게 채팅통해서 전달하는거하고
  다른거아냐?", "메세지를 보내는즉시 트리거 메세지가 요약되면 난감하긴할것같은데 고려해서만들어야될듯".
  끝난 하위 작업(`parent_notifications`)과 보드의 호출은 037 뒤에 같은 방식으로 옮긴다.
- 037, 038: 독립 검토를 한 번 거쳐 고쳤다(2026-11-25). (1) 전한 것으로 적는 일을 모델 호출 전(`joining`)에
  하면 대화를 저장하기 전에 적게 돼, 그 뒤 프로세스가 죽으면 알림을 잃는다. run이 끝나 저장한 뒤(`ended`)에만
  적게 했다. (2) 모델이 아무것도 쓰지 않고 `completed`로 끝나면 assistant 메시지가 없어 "답이 있다"가 성립하지
  않고 자동 run이 되풀이된다. 끝난 run(`completed`, `interrupted`)은 대화가 전하는 알림을 모두 전한 것으로
  적게 했다(내 기본값). (3) golden `goal-restart.json`의 메시지 하나에 새 키가 더해진다. (4) 038을 먼저 한다.
- 038: 실행자가 `main`의 화면 typecheck가 이미 깨져 있어 멈췄다(2026-11-25). 다른 세션의 commit `e66e1ee5`가
  전달 방식 `steer`를 없애면서 `apps/agent/app/entry/chat/queue-panel.tsx`의 문구 표와 `ko.po`의 항목을 남겼다.
  038 branch의 첫 commit(`12b8dcdc`)이 그 한 줄과 카탈로그 항목을 지운다. 계획의 Scope 밖이고 내가 정했다.
- 037: 실행자가 계획과 다르게 한 곳(2026-11-25, 검토에서 받아들였다). (1) `heardBy`는 lint 규칙
  (`missing-pipeable-signature`) 때문에 같은 파일의 다른 함수처럼 `EffectFunction.dual`로 썼다. (2) 테스트용
  모델은 빈 답에도 assistant 메시지를 남겨서, "아무것도 쓰지 않고 completed로 끝난 run"의 통합 테스트는 쓰지
  못했다. 그 기본값은 `heardBy` 단위 테스트만 받친다. (3) 재시작할 때 claim을 정리하는 테스트는 지웠다
  (정리 자체가 없어졌다).
- 039: 조사(2026-11-26). `parent_notifications`를 읽는 코드는 전달뿐이다. 화면도 도구도 읽지 않는다. 그 표를
  가리키던 `final_answer_notifications`는 2026-11-12의 단계가 이미 지웠다. 그래서 표를 통째로 옮기고 없앤다.
  알림의 id는 한 번만 넣으려고 쓰던 키(`attempt:<id>:<kind>` 등)로 한다. 끝난 백그라운드 작업이 task의 id를
  알림의 id로 쓰는 것과 같은 방식이다. Work Trace 저장소는 상태를 적는 transaction 안에서 같은 연결로 알림을
  넣는다(`taskStatusWrites`). 서비스를 거치면 실패 타입이 바뀌어 부르는 쪽 여러 곳을 고쳐야 했다.
- 039: 내가 정한 기본값 둘(사용자가 바꿀 수 있다). (1) 부르는 쪽의 도구 결과가 이미 전하는 상태 변화는
  알림으로 남기지 않는다. 지금 코드에서는 없어진 subagent의 재시도를 거두는 `stopped` 하나다. 전에는 그 run이
  실패하면 다음 run에게 전해졌다. (2) 옛 행을 옮길 때 `completed`와 `interrupted`로 끝난 run이 들은 것을
  전한 것으로 본다. 2026-11-23의 기준이고 계획 037의 단계와 같다. 옛 하위 작업 코드는 `completed`만 봤다.
- 039: 독립 검토를 한 번 거쳐 고쳤다(2026-11-26). 막히는 곳 셋이었다. 이미 지워진 표를 다시 지우는 문장,
  golden의 `<id-N>` 번호가 당겨지는 것을 허락한 차이에 넣지 않은 것, 시계가 멈춘 테스트에서 순서가 무작위인
  단언. 그 밖에 끝까지 migrate하는 테스트 20여 개를 고른 테스트에 더했고, 낡게 되는 주석과 README를 더했다.
- 039: 알려진 차이. 한 메시지 안에서 알림의 순서가 넣은 순서(`seq`)에서 넣은 시각, 그다음 id의 순서로
  바뀐다. 같은 밀리초에 넣은 둘은 id의 글자 순서다.
- 039: 실행자가 계획과 다르게 한 것 셋(2026-11-26, 검토에서 받아들였다). (1) `async-subagents.test.ts`의
  `deliveredCompletions` 두 곳을 `until`로 기다리게 했다. `loop/run.ts`가 `endRun` 뒤에 `ended` hook을 불러서,
  도는 run이 없다고 보여도 알림이 아직 전한 것으로 적히지 않은 틈이 있다. (2) lifecycle의 새 테스트는 파일에
  있던 `start(trace)` helper를 썼다. (3) commit의 scope는 모듈 이름(`sessions`, `work-trace`)이다.
- 039: 실행자가 찾은 것(고치지 않았다). `src/sessions/README.md`의 `OrchestratorNotifications` 줄이 task의
  payload를 `BackgroundTaskEnd` 하나로 적는다(계획 040이 그 README를 고칠 때 같이 고친다).
  `store.ts`의 `RecoveryRow.project_id`는 더 읽히지 않는다. "도는 run이 없다"만 보고 알림이 전해졌다고 보는
  코드나 테스트는 위 틈을 가진다.
- 040: 조사(2026-11-26). 보드의 호출은 저장된 보드 상태로 look마다 다시 계산되지만, "이 상황을 이미
  알렸다"는 사실은 계산할 수 없다. 그래서 표에 저장한다. 찾은 문제 넷. (1) 자동 run이 호출을 메모리에서
  먼저 지우고 시작해서, 시작을 거절당하면 호출이 사라지고 보드가 멈춘다. (2) 재시작하면 같은 상황을 다시
  알린다. (3) 그때마다 planner 라운드가 하나 늘어, 재시작 몇 번으로 보드가 planner를 부르지 않게 된다.
  (4) 멈춘 보드를 다시 세는 `resumePlanner`를 부르는 곳이 외부 에이전트 대화의 가지에만 있어서 실제 앱에서는
  불리지 않는다(독립 검토가 찾았다. `chat.ts:1609`, 처음 넣은 commit부터 그렇다).
- 040: 설계. 호출은 `orchestrator_notifications`의 `board` 행이다. 루프가 본 상황은 Goal의 행
  (`kanban_goals.planner_situation`)에 두고 호출과 한 transaction으로 쓴다(`CardAttempts.recordPlanner`,
  `boardCallWrites`). 표만으로는 안 됐다. planner가 멈춘 동안에는 알릴 이유가 없어 행을 넣지 않는데, 그
  상황을 본 것은 기억해야 look마다 라운드를 세지 않는다. `wakes`는 보드의 호출을 세지 않는다. 세면 보드 run이
  막힌 동안 호출을 전하지 않는 알림 run이 되풀이해 시작한다.
- 040: 내가 정한 기본값(사용자가 바꿀 수 있다). 상황이 바뀌면 그 Goal의 아직 전하지 않은 호출을 거두고 새
  호출 하나만 둔다. 알릴 이유가 없어지면(일시정지, planner 멈춤 포함) 기다리는 호출도 없다. 전에는 낡은
  이유로 run이 한 번 돌았다. 보드의 호출은 지금처럼 보드 run이 시작할 때만 전한다(`docs/decisions.md`의
  "두 이유는 받는 쪽이 달라 한 run으로 합치지 않는다").
- 040: 독립 검토를 한 번 거쳐 고쳤다(2026-11-26). 막히는 곳 하나(Done 기준의 `rg`가 무관한 주석의
  `announced`에 걸린다). 그 밖에 새 테스트의 틀(`testAgent({ testProvider: {} })`, `move("goal")`, 선례
  `async-subagents.test.ts:320-351`), 바꿀 줄의 범위, 적지 않은 동작 차이 넷을 고쳤다.
- 040: 실행자가 계획과 다르게 한 것 넷(2026-11-27, 검토에서 받아들였다). (1) `WaitingBoardCall`을 export했다
  (`tests/chat/tab.ts`가 `TS4023`으로 깨졌다). (2) `waitingSessions` 테스트는 결과를 그 테스트의 두 대화로
  걸러 비교한다(한 블록의 테스트가 표를 같이 쓴다). (3) `board-call-delivery.test.ts`의 준비는
  `dispatch-delivery.test.ts`의 틀을 따라 서비스를 바로 읽는다. (4) `sessions/README.md`의 Side Effects 줄에
  `DELETE`와 `waitingSessions`를 더했다.
- 040: 검토자가 branch에서 고친 것(문서와 주석뿐). `docs/decisions.md`의 039 항목 "아직 이 방식이 아닌 것:
  보드의 호출"에 040이 옮겼다고 덧붙였다. `src/agent/README.md`의 "자동 run은 시작을 준비하며 알림을
  잡으므로…"를 지금 동작으로 고쳤다. `sessions/dispatches.ts` 머리 주석을 새 전달 기준으로 고쳤다(037의 남은
  것).
- 044: 사용자가 정한 것(2026-11-28). 프로그램은 돌 코드를 검토한다("에초에 검토거칠때 코드모드의 경우
  돌릴코드를 검토시키면되는거아닌가"). 미리 읽을 수 없는 값으로 부르는 호출은 거절한다("논리적으로 알수없거나
  사전에읽을수없는 값을 실행하는건 기본적으로 거절로 둘까해"). 앞서 낸 안(프로그램에서 `notify_session`을 뺀다,
  도는 중의 호출마다 검토 모델을 부른다)은 고르지 않았다.
- 044: 내가 정한 기본값(사용자가 바꿀 수 있다). 검토 대상 도구의 이름을 적은 프로그램은 읽기 전용 호출만 해도
  검토를 받는다. 문자열만 검사하고 숫자는 지난다. escape가 든 literal은 세지 않는다. `save_code_skill`은
  프로그램에서 계속 못 부른다. ts 스킬은 범위 밖이다. 새 의존성 `acorn`.
- 044: 독립 검토가 찾은 것(2026-11-28, 고쳤다). 막히는 곳은 없었다. object의 key를 검사하지 않았다. escape로
  쓴 literal은 읽는 사람이 값을 볼 수 없다. `save_code_skill`이 프로그램에 열리면 뒤의 실행을 묻지 않는 승인이
  프로그램 카드로 넘어간다. 이름의 앞부분만 같은 도구가 딸려 왔다. `forRunTools`를 부르는 테스트 하나,
  `tests/model/__golden__/requests`, `packages/memory-agent/README.md:91`이 범위에 없었다. 계획 번호가 다른
  세션의 043과 겹쳐 044로 바꿨다.
- 044: 실행 중에 찾은 것(2026-11-28). 계획이 key를 검사하면서 식별자로 쓴 key를 적힌 것으로 세지 않아 호출이
  거의 모두 거절됐다. object literal의 속성 이름을 구문 tree에서 읽어 key로 세도록 계획을 고쳤다(값과 key를 따로
  견준다. `acorn-walk`를 더한다). 사용자의 "사전에 읽을 수 없는 값은 거절"에서 따라 나오는 것으로 보고 내가 정했다.
- 044: 검토에서 본 것. 새 worktree에서 feature 테스트를 돌리려면 `packages/turbovec/memory-turbovec.node`가 있어야 해, 실행자가 main checkout의 것을 복사해 썼다(gitignore 대상). 계획의 done criteria 중 `definitions.ts`에 `code.ts`가 없다는 검색은 계획이 정한 주석과 부딪혔다(import는 없다).
- 044: 사용자가 정한 것(2026-11-28, 검토 뒤). 파서를 `acorn`에서 `oxc-parser`로 바꾼다("에초에 typed-error가 기조라서 throw 가 좋은건 아닌것같아"). 내가 알린 것: 이 크기의 코드에서는 oxc가 더 빠르지 않고(0.18ms 대 0.09ms), native addon이라 실행 파일 묶기에 한 줄이 든다. 내가 정한 기본값: 파서를 불러오지 못하면 검토 대상 도구의 이름을 적은 `run_code`만 실패하고, 이름을 적지 않은 프로그램은 parse 없이 돈다.
- 042: 계획 043·044가 merge된 뒤 `8ca8840b`에서 다시 맞췄다(2026-11-28, 독립 감사 한 번). 고친 것: 044에 기댄 확인(`writtenIn`), `gatedToolNames`의 `"run_code"`를 지우지 않게 한 것, 프로그램의 규칙(값과 key), `code-tool` 테스트의 모양, 검토 안내·승인 카드의 자리, 줄 번호. 설계는 그대로다.
- 046: 조사(2026-11-29). 함은 프로젝트마다 `decisions`와 `boards` 둘을 읽는다. 메인 대화의 기다리는 승인은 thread 하나씩만 읽을 수 있고 프로젝트 단위의 읽기가 없다. 중계된 승인의 읽기는 대화 하나씩이지만 밑에서는 모든 실행을 읽어 거른다. 처음 Plan 승인은 기다리는 기록이 없고 대화의 run 상태에서 계산된다. 부작용 불확실 확인은 길이 셋이다(`uncertainRuns`, `HumanDecision.UncertainSideEffect`, 사용자가 누른 resume의 `confirmUncertain`). "멈춰서 사람을 기다리는 대화"를 주는 읽기는 없다. `auto` 모드에서 검토 중인 새 카드도 "승인 대기"로 함에 보인다(`approval`이 있는지만 본다. 빚으로 둔다).
- 046: 검토에서 본 빚. `tools/delegate.ts:117`의 `delegate_to_agent`가 띄운 외부 에이전트의 권한 요청은 `relayed.ask`만 부르고 `relayed-approvals` event를 내지 않는다. 그 요청은 함과 대화 화면 모두 다음 event까지 낡는다. 테스트 없는 것: 외부 에이전트가 중계한 승인이 함에 보이는 것, 한 run에 요청이 여럿인 경우의 `toolNames`.
- 046: 내가 정한 순서. R2를 나눈다. 046은 도구 승인 둘. 다음은 처음 Plan 승인과 `uncertainRuns`. 메인 대화의 승인을 함에서 답하는 것은 그 뒤다(답이 새 run을 시작하고 응답이 그 대화의 stream이다).
- 045: 사용자가 정한 것(2026-11-29, "A"). 기다리는 알림을 대화 안에 읽기 전용으로 보인다. 지우기(B)와 화면 없음(C)은 고르지 않았다. 내가 정한 기본값: run이 답을 쓰는 동안 숨긴다, 알림을 멈춘 대화도 보인다, 보드의 호출은 지금 Goal의 것만, 사이드바 표시는 R2 계획으로 미룬다.
- 042의 빚(`plan`과 handler가 사슬을 따로 읽는 틈)은 작은 수정이 아니다(2026-11-29에 다시 봄). `runTool`에 `plan`이 본 것을 handler로 넘길 길이 없다. `plan`에서 `delivery`를 낮춰 넘기면 틈은 막히지만 모델에게 주는 `note`가 사라진다. `runTool`의 `plan`을 손보는 R12·R13 계획에서 함께 고친다.
- 042: 검토에서 본 빚. `notify_session`의 `plan`과 handler가 사슬을 따로 읽는다. `plan`이 "고리라 아무도 깨우지 않는다"고 보고 승인 없이 넘긴 직후 사용자가 그 대화에 말하면 사슬이 끊겨 handler가 승인 없이 깨울 수 있다(같은 호출 안의 짧은 틈). 반대쪽(승인받은 `wake`가 낮춰지는 것)은 안전하다. `DispatchDelivery`가 `src/index.ts`에서 export되지 않는다.
- 044 뒤의 일: ts 스킬에 같은 규칙을 넓힌다(저장 때의 검토 안내와 승인 카드의 글, 이미 승인된 스킬의 처리를
  함께 정해야 한다).
- 042: 사용자가 정한 것(2026-11-28). 서로 깨우는 고리는 순환을 감지해 막는다("그냥 circular 를 감지할수
  있으면되는거고 노드간의 간선의 순환참조를 감시하는건 충분히 가능해보이는데"). 내가 낸 안(사용자가 시작한
  run만 깨운다, 횟수 한도, 바로 앞 대화만 막는다)은 고르지 않았다.
- 042: 설계. 메시지마다 지나온 대화의 목록(`path`)을 싣는다. 대화의 사슬은 자기와, 마지막 사용자 턴 뒤에 온
  메시지들의 `path`를 합친 것이다. 사슬에 있는 대화를 깨우려 하면 `next_run`으로 낮춘다. 재귀 없이 한 번
  읽어 판정한다.
- 042: 독립 검토가 찾은 것(2026-11-28, 고쳤다). 막히는 곳 셋. (1) 깨우지 않는 메시지에 `path`가 없으면 하위
  작업의 끝으로 다시 도는 run이 상대를 다시 깨워 사람 없이 끝없이 돈다. 모든 메시지가 `path`를 갖게 했다.
  (2) 하위 agent도 같은 도구를 받는데 `ask` 모드의 `needsApproval`이 child의 run을 답할 화면 없이 멈춘다.
  child에는 `needsApproval` 없는 도구를 주고 child의 gate가 부모로 넘겨 묻게 했다. (3) 자동 run의 머리말을
  바꾸면 테스트의 responder가 자동 run을 못 알아본다. 머리말은 두고 한 문장을 더하게 했다. 그 밖에 브라우저
  모듈에 서버 코드를 들이는 길, 없는 `CallView.note`, 놓친 golden(`tool-schema.json`), 승인 전에 받는 대화를
  검사하기, 테스트의 본보기를 고쳤다.
- 042: 내가 정한 기본값(사용자가 바꿀 수 있다). 고리는 거절하지 않고 낮춘다. 사용자의 턴이 사슬을 끊는다.
  승인은 보내는 대화에서 묻는다. 깨우지 않는 메시지도 사슬에 든다(그래서 B가 A에 무엇이든 보낸 뒤에는
  사용자가 A에 말할 때까지 A가 B를 깨우지 못한다). 지금 run을 시작할 수 없는 받는 쪽에도 `wake`로 남긴다.
- 041: 조사(2026-11-28). `steered` 값은 동작을 가르지 않는다. 읽는 곳은 `toMessage`, 화면의 "끼어들기"
  꼬리표, golden driver의 기다림 확인뿐이다. 답을 끊는 판단은 요청의 값에서 바로 한다. 기다리는 메시지는
  2026-11-02부터 종류와 상관없이 서버가 다음 턴으로 보낸다(`NextDelivery.server`).
- 041: 내가 정한 기본값(사용자가 바꿀 수 있다). 사용자 메시지에는 `next_run`을 두지 않는다
  (`UserMessageDelivery`는 `interrupt`와 `wake`). 사용자는 답을 기다리고 있다.
- 041: 독립 검토를 한 번 거쳐 고쳤다(2026-11-28). 막히는 곳은 없었다. `MessageQueue.add`에 boolean을 넘기는
  테스트 호출 15곳과 범위에 없던 파일 `attachments.test.ts`, 문서 줄 셋, `Schema.Literals`의 `pick` 쓰기,
  golden 이름과 쌍의 구분을 고쳤다. 검토자가 migration의 세 문장을 같은 표로 SQLite에서 돌려 통과를 확인했다.
- 041: 실행자가 계획과 다르게 한 것(2026-11-28, 검토에서 받아들였다). `tests/golden/driver.ts:93`의 주석
  "no steered message waits"를 새 낱말로 고쳤다. 앱은 `UserMessageDelivery`를 `entry/api.ts`가 다시 내보낸
  것으로 읽는다(그 폴더의 방식). `run-and-queue.test.ts:357`의 기다림 설명 "both steered turns"는 설명 글이라
  그대로 뒀다.
- 040: 남은 것. 재시작 테스트("calls the planner once for a situation across a restart")는 둘째 owner가 look을
  돌았는지를 직접 보지 않는다. 400ms 뒤에 행과 라운드가 그대로인지만 본다. owner는 열릴 때 도는 Goal의 루프를
  시작하고 루프는 곧바로 한 번 보지만, 그 look을 테스트가 관찰할 길이 지금은 없다. 계획의 테스트 명령에서
  `tests/agent`는 `tests/agents/**`도 함께 돌린다(경로 앞부분이 같다).
- 037: 남은 것(040의 검토에서 고쳤다). `sessions/dispatches.ts` 머리 주석의 "the target conversation's next run delivers it"는 새
  기준(모델이 답하면 전한 것)보다 덜 정확하다. 끝난 하위 작업과 보드의 호출을 옮기는 계획에서 같이 고친다.
- 037, 038: 답으로 치는 기준이 "실패 표시가 없는 assistant 메시지"다. 모델을 부르지 않고 붙는 assistant
  메시지(`agent/image-record.ts`의 `imageMessages`)와 model handoff가 글로 바꿔 싣는 실패한 답
  (`agent/model-handoff.ts`의 `assistantText`)도 답으로 보인다. 모델이 쓴 답만 가리는 표시가 메시지에 있어야
  고칠 수 있다(빚).
- 033: 사용자가 알림 규칙 하나를 정했다(2026-11-23, `plans/consistency-rules.md` R8). 규칙과 어긋나는 곳이
  하나 남는다. `chat.ts`의 `runContext`가 자동 run의 첫 글을 만들며 알림을 잡은 뒤 그 run이 거절되면
  (`runContext` 뒤의 `refused(…)` 자리들) 돌려주는 코드가 없어, 재시작까지 잡힌 채 남는다. 033은 이것을
  고치지 않는다. 따로 계획을 써서 거절하는 자리에서 `notifications.release`를 부르게 한다(빚).
  계획 036이 이것이다. 거절하는 자리마다 부르지 않고 `start`의 finalizer 하나로 돌려준다. 거절 말고도
  모델 준비 실패(`ProviderUnavailable`, `ModelUnavailable`)와 중단이 같은 길이기 때문이다.
- 033: merge할 때 `docs/decisions.md`가 다시 충돌했다(2026-11-24). 다른 세션의 commit 둘(`11f2ee1f`,
  `abba815f`)이 그 사이 같은 파일 끝에 항목을 더했기 때문이다. 모든 항목을 남겼다.
- 033: 끝은 저장됐는데 알림 행 넣기가 실패하면 `finish`가 "Background task end not recorded"를 적고, 그 끝은
  다음 시작 때에야 알려진다. 적는 글이 실제(끝은 저장됨, 알림만 못 넣음)와 다르다(빚).
- 035: 서버가 모델 입력에 넣는 것 다섯 종류를 코드에서 읽어 견줬다(2026-11-23). 여섯 군데가 다르다.
  (1) "전했다"를 적는 때: 사용자 메시지는 넣는 순간 적고 되돌리지 않는다. 하위 작업과 백그라운드는 잡는 순간
  적고 run이 못 끝나면 되돌린다. 다른 대화의 메시지는 run이 끝날 때 적는다. 보드의 호출은 run을 시작하기 전에
  지우고 시작이 거절돼도 돌려놓지 않는다. (2) 재시작: 사용자 메시지는 모두 보류가 된다. 하위 작업은 들은 run이
  `completed`가 아니면 되돌린다. 백그라운드는 되돌리지 않는다. 다른 대화의 메시지는 들은 run이 `completed`나
  `interrupted`면 전한 것으로 둔다. (3) 승인 대기로 멈춘 run이 들은 것을 하위 작업의 재시작 처리만 "못 들었다"로
  본다. (4) 사용자가 멈춘 대화에서 다른 대화의 메시지는 잡지 않고, 하위 작업과 백그라운드는 run이 돌면 듣는다.
  (5) 사용자 메시지만 tool 결과 직후에 들어가고 나머지는 모델 호출 전마다 들어간다. (6) 자동 run이 알림을 잡은
  뒤 시작을 거절당하면 돌려주는 코드가 없다. 깨우는 순서는 사용자 메시지, 보드의 호출, `wake` 알림이고 한 번에
  하나다.
- 035: 사용자 메시지의 `steer`는 쓰던 답을 끊고(tool 호출을 시작한 답은 못 끊는다) run이 끝나면 서버가 다음
  turn으로 보낸다. `queue`는 끊지 않고 다음 tool 결과 직후에 넣거나 run이 끝난 뒤 다음 turn으로 보낸다. 둘 다
  쓴 쪽은 사용자이고, 갈리는 것은 "언제 전하나"다. 그래서 표는 둘로 두고 전달 값만 같이 쓰기로 했다.
- 029: 독립 검토를 한 번 거쳐 고쳤다(2026-11-22). endpoint가 `headers`·`query` schema를 선언하는 동안에는 client
  요청에서 그 키를 지울 수 없어, 앞 단계는 `headers: {}`·`query: {}`를 두고 마지막 서버 단계에서 지우게 했다.
  Verify의 `rg`가 README를 잡던 것, 없는 테스트 폴더 이름, `holder`를 예시 값으로만 쓰는 전송 테스트의 처리를
  고쳤다.
- 028: route 핸들러 폴더 `apps/agent/app/.server`는 이름이 점으로 시작해 `rg`가 기본으로 건너뛴다. 같은 lease
  검사(`checkHolder`)가 거기에 하나 더 있었다. 이 저장소에서 쓰임을 찾을 때는 `rg --hidden`을 쓴다.
- 047: 조사(2026-11-29). 처음 Plan 승인은 기다리는 기록이 없고 대화의 run 상태에서 계산된다(`workflowActions`의 `run`). 기준을 대화의 "승인하고 실행" 버튼과 같게 잡았다. 그래서 권한 모드를 따로 보지 않고, 돌고 있는 보드에서 고친 Plan의 승인도 함께 보인다. 기본값(보고함): 함에서 승인하지 않고 "대화 열기"만. 부작용 불확실 확인은 2026-11-29 결정으로 R2 대상에서 빠졌다(셋 다 없애는 계획을 따로 쓴다).
- 끊긴 실행을 묻지 않고 이어 가기(2026-11-29 결정, 계획은 아직 안 씀): 조사(2026-11-29).
  - 도구 호출을 실행 전에 적는 방식이 셋으로 다르다. Goal run은 `owner_rpc_operations`(이름과 call id, 인자 없음. `workflow/tool-ledger.ts`), 서브에이전트와 카드는 `attempt_pending_tool_calls`(call id만, 읽기 전용 도구도 포함. `work-trace/store.ts`), Goal이 아닌 메인 대화의 run은 아무것도 적지 않는다(`agent/chat.ts`의 ledger 연결이 Goal run에만 있다).
  - 끊긴 단계의 도구 호출은 저장된 대화에 없다. 호출은 단계가 끝날 때 대화에 들어가고(`loop/run.ts`), 인자는 단계 끝에 memory node로 적힌다. 그래서 지금은 "결과 모름"을 넣을 자리가 없다. 다시 이어질 때 모델은 끊긴 호출을 보지 못한다(메인 대화), call id만 적힌 user 메시지를 받는다(서브에이전트 `retryMessage`), 사람이 고른 답의 메모를 받는다(카드).
  - 다시 뜰 때 자동으로 이어지는 것은 지금 하나다: 효과가 다 알려진 Goal 실행(`workflow/execution.ts` `afterRestart`의 `retrying`). 서브에이전트는 `interrupted`/`resumable`/`blocked`로 남고 "다시 시도"는 사람이나 부모 모델이 한다. 큐에 넣은 재시도도 그 대화의 다음 run이 시작해야 집힌다.
  - 종료 신호: SIGINT·SIGTERM·SIGHUP에서 backend를 닫는다(`apps/agent/server/main.ts`). 기다리는 시간 한도는 없다. 그때 멈춘 서브에이전트는 `cancelled`로 적혀 사용자가 멈춘 것과 구분되지 않는다. run은 `failed`/`server_restarted`로 적힌다.
  - 끊긴 까닭: `resume_reason`에 `connection_lost`·`user_cancelled` 값이 있지만 쓰는 코드가 없다. 연결 끊김은 `ModelStreamFailed`·`ModelRunError`로만 남는다.
  - 명령 실행의 출력과 종료 코드는 서버 메모리에만 있다(`shell/run.ts`). background 작업만 결과를 DB에 남긴다. 파일 쓰기는 결과에 sha256이 있고, `write_file`의 인자에 내용이 있지만 숨긴 값을 되돌려 쓰므로 인자와 디스크가 다를 수 있다. `edit_file`의 인자는 최종 내용이 아니다.
  - 진행을 견줄 기록이 없다. heartbeat은 덮어쓰는 글이고 `work_checkpoints`는 쓰는 코드가 없다.
  - 사용자가 쓰기 도구 도중 멈춘 것도 지금은 `uncertain`이 된다(`tool-ledger.ts` `settledOf`).
  - 순서(내 판단): ① 도구 호출을 실행 전에 이름·인자와 함께 한 방식으로 적고, 끊긴 호출에 "결과 모름" 결과를 만들어 주는 바탕 → ② 서브에이전트(버튼·경고 없애고 자동으로 이어 감, 종료 신호 때의 기록 구분 포함) → ③ 메인 대화(`uncertainRuns` 없앰) → ④ 카드(`UncertainSideEffect` 없앰) → ⑤ 다시 뜬 뒤 서버가 스스로 정하기(파일, 명령) → ⑥ 진행이 없으면 멈추는 규칙.
- 047 검토(2026-11-29): 실행자가 다르게 한 것(받아들임): Step 2 commit에 함의 `Plan: () => null` 한 줄(commit마다 build), 저장 시각을 읽지 못하면 `requestedAt` 0, 서버 테스트는 하나에 두 경우. 빚: `ready` Plan마다 `workflows.get`을 한 번씩 더 읽는다. 테스트 없음: 돌고 있는 보드에서 고친 Plan, 다시 떠서 시작하지 못한 Plan.
- 047 merge(2026-11-30): 사용자 결정으로 서버와 화면의 commit을 하나로 합쳤다(`75c2212d`). 따로 두면 서버 commit에 함의 임시 줄 `Plan: () => null`이 남아 수와 줄이 맞지 않았다. 계획의 잘못: union에 종류를 더하면 화면의 match가 깨지는 것을 놓쳤다. 뒤의 계획은 union에 종류를 더하는 서버 변경과 그것을 다루는 화면 변경을 한 commit에 둔다. 새 세션의 검토(막아야 함 없음)에서 찾아 `0ff5914d`로 고친 것: 보관·삭제·복원이 `project.approvals`를 다시 읽게 하지 않던 것(046부터 있던 구멍), Plan 줄의 제목 출처, 한 대화의 상태를 읽지 못하면 목록 전체가 실패하던 것. 남은 것: 대화가 chat 모드이면 함에는 Plan이 보이는데 대화에는 승인 버튼이 없다(사용자 결정 대기). 테스트 없음: run이 도는 대화, outdated Plan, 끝난 Goal, 도구 승인과 섞인 정렬.
- 049 검토(2026-11-30): 실행자가 다르게 한 것(받아들임): 단계 1 테스트가 도구 대신 둘째 모델 호출을 붙잡는다, 한 run 안에서 이미 알린 호출을 거른다, `tests/support/loop-run.ts`와 테스트의 `holdWrites`. 내 검토에서 고친 것(`c5b8199d`): 알렸다는 표시와 대화 Ref를 함께 바꾼다, 대화 삭제가 `run_tool_calls`도 지운다, 비밀 sweep 대상과 trigger, `drainedTables`. 새 세션의 검토에서 고친 것(`ccc518d2`): 답 snapshot이 알림을 저장할 때 알린 줄도 지운다(kill 뒤 두 번 알림), 결과가 이미 대화에 있는 호출의 줄은 알리지 않고 지운다(단계 저장 실패나 저장 직전 멈춤). 받아들이지 않은 것: provider가 호출 id를 다시 쓰는 경우(대화 전체가 id가 한 대화에서 하나라는 전제 위에 있다), 알림을 사용자 turn 뒤에 두는 것(끝에만 붙여 prompt cache를 깨지 않는다).
  - 빚: 승인을 기다리는 호출이 있는 단계가 background로 저장된 뒤 interrupt를 만들기 전에 프로세스가 죽으면, 그 호출은 묻지 않은 채 남는다(실행 전이라 부작용 없음, replay가 "No result provided"를 채운다).
  - 빚(계획 ④에서): 카드 verifier와 merge agent는 run마다 thread 이름이 새로 생기고, 카드 agent도 generation이 바뀌면 새 thread다. 그 thread의 끊긴 줄은 알려지지 않고 세션을 지울 때까지 남는다.
  - 빚: resume 단계가 끊기면 다음 resume이 그 호출을 다시 실행하고 줄을 덮어써 앞의 실행은 알려지지 않는다(이전부터의 동작). 같은 호출이 `owner_rpc_operations`·`attempt_pending_tool_calls`와 `run_tool_calls` 두 곳에 적힌다(계획 ②–④까지).
  - 테스트 없음: `call_not_recorded`, 끝나지 않은 읽기 도구의 글, resume 단계 끝의 줄 삭제, subagent run이 알림을 받는 것, 대화 삭제가 줄을 지우는 것, 화면의 "끊긴 도구 호출 N개 알림". 확인 못 함: 실제 프로세스 kill, 실제 provider, 긴 대화에서 단계마다 저장하는 비용.
  - 사고: 검토 중 worktree에서 쓴 임시 `git stash`를 다른 세션이 main checkout에서 `stash pop`해 `run.ts`가 충돌했다(stash는 worktree 사이에 공유된다). 그 파일만 HEAD로 되돌렸다. 뒤로는 공유 checkout과 같은 저장소에서 `git stash`를 쓰지 않는다.
- 050 검토(2026-12-02): 실행자가 다르게 한 것(받아들임): `runTooling` 말고 `runContext`·`redactReport`·`memoryScopeFor`·`linkedFor`도 꺼냈다, 아이의 메모리 도구는 `replyTo`를 쓰지 않아 넣지 않았다, 재시작 binding은 `workflows.get`만 읽고 이미지 provider 도구는 끈다, `retryForRun`의 시작을 `startClaimed`로 꺼내 같이 쓴다, queued였던 아이도 다음 시작에 이어 간다. 새 세션의 검토에서 고친 것(`509bfa6d`): 보관한 대화의 작업은 claim에서 막는다(`origin_archived`), 대화마다 defect를 따로 잡는다, 같은 대화는 queued 순서대로 하나씩, claim 뒤 시작 실패는 failed로 끝낸다, 이미 이어 갔거나 보관된 경우는 알리지 않는다, 끝 상태는 run이 끝난 때의 abort로 정한다.
  - 빚: 부모 대화의 마지막 run이 재시작으로 끊겼으면 이어 간 아이가 끝나도 부모를 깨우지 않는다(계획 ③). 이어 가지 못한 대화의 작업은 "도구 호출이 실행됐을 수 있다" 경고 없이 `resumable`이다(계획 051에서 확인 자체를 없앤다). 재시작 binding의 cancellation은 서비스가 끝날 때까지 남는다. 재시작 대상 대화가 많으면 시작 때 MCP 탐색이 몰릴 수 있다(project 단위 캐시 여부 미확인).
  - 테스트 없음: 이어 갈 수 없는 대화(외부 에이전트, 모델 없음), 정상 종료 때 보드 아이가 `cancelled`로 남는 것, 종료와 사용자 취소가 겹칠 때. 재시작 테스트가 부하에서 5초 제한을 넘는다(빚 (b)). 확인 못 함: 실제 provider, dev 서버.

## 끊긴 실행 이어 가기와 ratchet (2026-12-04)

사용자가 ratchet을 쓰고, 그것을 바탕으로 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 남은 일(③~⑥)을 계획으로 쓰라고
했다. 정한 것은 `docs/decisions.md`의 "ratchet 규칙은 코드 규칙은 저장소에, 명령 금지는 개인 설정에 둔다
(2026-12-04)"와 "끊긴 실행은 사람에게 묻지 않고 이어 간다"의 2026-12-04 항목 셋(일반 대화도 혼자 이어 감, 진행은
저장된 단계 수, 카드는 바깥 원인만)에 있다.

- 순서: 052 → 053 → 060 → 054 → 055 → 056, 그리고 057(독립), 058 → 059. 060은 053을 실행하다 찾은 빈 곳(정상 종료)이다. 057은 049만 있으면 되지만 053~056 뒤에 한다.
- 052 뒤의 모든 계획은 완료 조건에 `ratchet check --base <계획을 시작한 HEAD> --head HEAD`가 exit 0인 것을 넣었다.
  검토자도 merge 전에 main checkout에서 같은 명령을 돌린다.
- 명령 금지 규칙(`git stash`, 전체 stage, main의 `vp install`)은 개인 설정 `.ratchet/checks.yaml`에 넣었다(커밋하지
  않음). 그 파일은 main checkout에만 있으므로 실행자의 worktree에는 적용되지 않는다.
- ③을 053(이어 가기)과 054(확인과 거절 제거)로 나눴다. 원장 표는 카드가 아직 읽어서 056에서 따로 지운다.
- ⑥을 058(메인 대화·Goal)과 059(서브에이전트·카드)로 나눴다.
- 계획을 쓰며 내가 고른 기본값: 카드의 새 thread는 같은 카드·역할의 앞 thread에 남은 끊긴 줄을 옮겨 받는다(055).
  서버의 확인은 다음 run이 알림을 만들 때 하고 DB를 바꾸지 않는다(057). 바깥 원인 목록에 rate limit을 넣고 인증
  실패·할당량 소진은 뺐다(058). 진행 없이 또 끊긴 카드는 그때 사다리에 들어간다(059).

## 끊긴 실행 이어 가기의 남은 빚 (2026-12-05)

059까지 끝낸 뒤 남은 빚 다섯(카드 끝없는 재배달, Goal 재시작 멈춤과 카드 진척, 검증 agent의 사다리, Goal 시작 막힘,
드문 틈 둘)을 사용자가 계획으로 쓰라고 했다. 횟수 한도는 두지 않고 "진행이 있는 동안"(`madeProgress`) 규칙만 쓴다.

- 순서: 064(독립) → 061 → 065 → 063 → 062. 061·065·063은 kanban의 같은 파일을 고치므로 차례로 한다.
  062는 063 뒤에 하면 검증자 run도 진척 query에 넣을 수 있다(thread 조건 하나).
- 계획을 쓰며 고른 기본값: 진행 없는 재배달의 실패 code는 기존 `not_started`(061), 진척으로 세는 run은 planner와
  카드 agent run(062), 진행 없이 끊겨 끝난 검증은 지금처럼 `NotFinished`(063), generation이 없는 옛 카드 run 행은
  다른 generation으로 본다(065), 강제 종료로 이미 멈춘 서브에이전트 task는 고치지 않고 개수만 보고(065).
- 검토(2026-12-05): 다섯 계획 모두 다른 에이전트가 코드와 맞춰 읽고 "고친 뒤 실행 가능"으로 판정했고, 지적을 모두
  반영했다. 검토로 정한 것: 062는 진척을 지금 Goal instance의 run만 센다, 063은 다시 돌기 전에 Goal instance가
  그대로인지와 사용자가 그 task를 멈추지 않았는지 본다, 064는 자기가 넣은 항목만 뺀다(`bind`의 `onEntered`),
  065는 서버 종료면 아무것도 적지 않고 사용자 멈춤이면 부모에게 알린 뒤 끝내며, 다른 generation의 재배달에는 진행
  없는 재배달 멈춤 검사를 하지 않는다. migration은 늘 배열 맨 끝(061 → 065 순서). 계획의 코드 발췌는 언어 없는
  fence로 둔다(pre-commit formatter가 ts fence 안의 `yield*`를 `yield *`로 바꾼다).
- 계획 065에 남긴 빚: `stopTask`는 같은 taskId의 가장 오래된 항목만 멈춘다.
- 066(2026-12-05): 사용자가 서브에이전트 Work Trace의 가시성을 높이라고 했고, 아이 대화 보기와 끝난 작업·시간을
  골랐다(실시간 도구 진행·토큰은 고르지 않음). 검토로 정한 것: 아이 대화는 `chatSnapshot`을 그대로 써 채팅 모양으로
  페이지 단위로 준다, 이름 있는 에이전트는 여러 작업이 한 대화를 쓰므로 "다른 작업 포함"이라고 적는다,
  `resumable`·`interrupted`는 "멈추거나 끝난 작업"에 둔다. 062 뒤에 실행한다.

## 알림이 대화를 깨우는 조건 (2026-12-06)

사용자가 "알림이 다음 채팅까지 밀려 오케스트레이션 알림도 바로 오지 않는다"고 했다. 코드로 본 밀림은 셋이다:
사용자 취소의 hold(모든 알림), 실패한 run 뒤(이른 return), 보드 run이 시작한 작업(`next_run`). T3 Code와 Orca를
조사해 비교했다(T3 Code는 실패 뒤에도 깨우고 Stop은 자식 작업을 멈춰 새 알림을 만들지 않는다. Orca는 orchestration
mail을 사용자 멈춤에서 빼고, 채팅이면 실패한 턴 뒤 붙잡는다).

- 067: 실패 뒤 깨우기. 고리를 막으려고 "실패한 run이 끝난 뒤에 온 것"만 깨운다. 재시도 대기가 있으면 재시도 run이
  먼저다. `aborted`는 바꾸지 않는다.
- 068(쓰지 않음, 사용자 결정 대기): 취소 뒤 보드 호출을 hold에서 빼려 했으나, 채팅 취소(`subagents.stopSession`)가
  같은 대화의 카드 agent까지 멈추고(카드 agent도 `runAttempt`로 그 대화의 live child가 된다) 카드는
  `Failed{Agent cancelled}`로 실패 사다리에 오른다는 것을 찾았다. 보드는 계속 돌고 planner 호출은 hold에 막힌다.
  사용자가 보드도 함께 멈추는 쪽(b)을 골라 068을 썼다. Goal 일시 중지는 돌던 카드를 끝까지 돌게 두므로, 채팅 멈춤은
  같은 `controlGoal("pause")`에 더해 돌던 카드를 `ready`로 옮기고 agent를 interrupt한다(`Stopped`, 실패 없음).
  채팅의 `subagents.stopSession`은 보드가 띄운 자식을 건드리지 않는다. Goal 재개는 hold를 푼다(안 그러면 재개된
  보드의 planner 호출이 막힌다). 관찰만 함: 대화 보관은 보드 loop를 멈추지 않는다.

## 샌드박스를 걷어내고 명령을 스캔으로 가른다 (2026-12-06)

사용자가 OS 샌드박스를 걷어내고 부작용을 더 나은 방식으로 가두고 싶다고 했다. 정한 것: 지키려는 것은 작업 폴더다
(홈 폴더, 로그인 정보, 외부 전송은 OS 차원에서 막지 않는다). 명령은 실행 전에 글을 스캔해 가른다. `git status` 같은
읽기 성격의 명령은 `ask` 모드에서도 묻지 않는다.

- 순서: 069 → 070. 되돌릴 수단이 먼저 있어야 벽을 걷어낸다.
- 069: 채팅 run이 작업 폴더를 바꿀 수 있는 첫 호출 직전에 work tree를 숨은 ref
  (`refs/context-agent/checkpoints/<대화>/<run>`)에 찍는다. 사용자의 index·HEAD·브랜치는 건드리지 않는다. 되돌리기는
  CLI만 둔다(화면은 t3code fork 쪽). 카드는 사본에서 도므로 찍지 않는다.
- 070: `run_command`에서 `access`·`network`를 없애고, 허용 목록 판정(`looksOnly`)이 읽기로 본 스크립트만 묻지 않고
  돌린다. sh 스킬의 호스트 목록, 샌드박스 코드, 런타임 패키지를 지운다.
- 계획을 쓰며 내가 고른 기본값: 읽기 판정은 셸 파서를 들이지 않고 좁은 허용 목록으로 한다(`$`, 백틱, `>`, `<`, 괄호가
  있으면 읽기가 아니다). 찍지 못하면 일을 막지 않고 건너뛴다. 대화마다 지점 50개. 카드에서 사본 경로로 바꿀 수 없는
  사용자 폴더 경로를 적은 스크립트는 경고 대신 거절한다. 검토자의 일상 명령 빠른 경로는 넓히지 않는다.
- 사용자 답(2026-12-06): 인자를 그대로 명령으로 실행하는 스킬(`sh-shell`, `run-shell-script`)은 "없는 게 맞다. 그런
  커맨드가 필요했던 이유는 코드를 과하게 skill로 만든 경우다." 070의 설계 6: 그런 스크립트는 저장도 실행도 거절한다.
  목록에서도 지운다("걍 목록에서 지워버리죠"): 앱이 뜰 때 `promoted_skills`와 `skill_candidates`에서 그런 스크립트를
  가진 행을 코드로 지운다(SQL은 스크립트를 읽지 못해 migration으로 하지 않고, 이름을 코드에 적지 않는다).
- 사용자 답(2026-12-06): 카드가 사본을 벗어나는 것은 스크립트가 적은 경로를 실행 전에 풀어 보고 막는다(070의 설계
  10, `cd`를 따라가는 가상의 pwd). git이 무시하는 파일을 되돌리지 못하는 것과 브랜치를 되돌리지 않는 것은 받아들였다
  (브랜치를 옮기는 일은 worktree에서 한다).
- 남는 한계: 카드의 경로 검사는 글에 적힌 경로만 본다. `$`로 만든 경로나 프로그램이 스스로 고르는 경로는 못 잡는다.
- 감사 안전장치(2026-12-06): 샌드박스가 가려 주던 틈을 감사가 찾아 070에 넣었다. `looksOnly`는 glob 글자·작업 폴더 밖
  경로·재귀 검색 인자·`tree -o`·`sort --compress-program`·패키지 관리자를 false로 본다. `runsArguments`는 허용 목록이다
  (펼친 인자는 `--` 뒤, 셸 낱말, 스크립트 경로 뒤의 `node`/`python` 인자만). 지운 스킬은 이름과 백업 파일을 남긴다.
  검토자의 빠른 경로는 `&`·`>`·`<`·괄호·`exec`·쓰기 `git branch`를 모델 검토로 보낸다. 카드·검증자·해결자 run은 git
  상태를 바꾸는 명령을 거절한다. Windows에서는 `looksOnly`를 쓰지 않는다. 순차 모드 카드의 무방비는 한계로 적었다.
  허용 목록으로 바꾼 `runsArguments`는 저장소의 sh 스킬 여럿을 건다. 사용자 답(2026-12-06): 옵션이 될 수 있는 인자를
  넘기는 스크립트도 "거절하는 게 맞다". 허용 목록을 넓히지 않고, 걸리는 스킬은 백업을 남기고 지운다. 실행자는
  멈추지 않고 걸린 이름만 보고한다.
- 사용자 답(2026-12-06): 셸 실행을 막아 둔 동안 만들어진 스킬이 많으니 사본 정리까지 070에 넣는다. 070의 설계 13: 지금
  저장하면 거절될 sh 스킬(읽기만 하는 것, 파일 도구로 대체되는 것, 명령 목록의 사본, 인자를 넘기는 것)은 시작 때 백업을
  남기고 지운다. 읽기만 하는 스크립트의 저장은 새로 거절한다(`only_looks`).
- t3code 연동과 맞춤(2026-12-06): 069·070을 쓸 때 `docs/t3code-front-design.md`를 읽지 않아 어긋난 곳을 사용자와 정리했다.
  070에 설계 14(보드가 띄운 run은 `ToolFence.boardRun` 표시로 가린다. worktree thread는 카드가 아니다), 15(ACP 승인
  요청에 스크립트·안내·묻는 이유를 싣는다), 16(읽기 스크립트를 묻지 않는 판단을 한 곳에)을 더했다. 설계 문서의
  Checkpoint·Full access 줄과 2·3단계에 한 줄씩 적었다. 남은 것: t3code의 지점이 우리 provider의 turn에서도 찍히는지
  확인, ACP만 쓰는 클라이언트의 되돌리기 길. 070은 사용자의 멈춤으로 Step 1(`b9dc95ca`) 뒤에서 끊겨 다시 맡겼다.
