# tools

## Overview

`packages/memory-agent/src/tools`는 에이전트 루프(Effect AI)가 모델에 노출하는 내장 도구의 정의·실행·실패 표현을 모은 디렉터리다. `runTool`/`RunTool`은 도구 정의(스키마·설명·승인 여부·lazy)와 핸들러를 묶는다. `failure.ts`는 모든 실패를 경로·시스템 메시지를 가린 `ToolFailed`로 바꾼다.

도구 묶음은 각각 `Context.Service`다.

- `files.ts` `FileTools` — 프로젝트 파일
- `outside.ts` `OutsideTools` — 프로젝트 밖 파일 읽기
- `approved.ts` `ApprovedTools` — 승인 대상인 `run_command`, `write_outside_file`, `delete_outside_file`
- `background.ts` `BackgroundTasks` — 백그라운드 작업의 시작·결과·취소
- `code.ts` `CodeTools` — `run_code`
- `memory.ts` `MemoryTools`, `skills.ts` `SkillTools`, `kagi.ts` `KagiTools`, `web-fetch.ts` `WebTools`, `report-evidence.ts`(제보 증거)

도구를 부르는 방식은 `run-tool.ts`(호출 계약과 `CallPlan`), `input-repair.ts`(인수 수리), `discovery.ts`(lazy 도구 찾기), `repeat-guard.ts`(같은 호출 반복 막기), `effects.ts`(도구별 부작용 표)가 정한다. `definitions.ts`는 브라우저에서도 import 가능한 화면·서버 공용 계약이다.

셸 명령을 돌리는 도구는 `run_command` 하나다. 스킬을 저장하거나 실행하는 도구와 외부 에이전트에 일을 맡기는 도구는 없다. 옛 대화 기록에는 그 이름이 남아 있다.

## Invariants

- 새 내장 도구를 추가하면 `builtinToolEffects`에 `read`/`effectful`을, `builtinToolWorkFolder`에 작업 폴더를 바꾸는지를 명시해야 한다. 알 수 없는/커스텀/MCP 도구는 effectful로 취급된다.
- 없앤 도구 이름은 기록된 run·history에 남아 있으므로 `retiredToolEffects`에서 지우면 안 된다.
- `definitions.ts`는 브라우저에서 import해도 안전해야 한다. 서버 구현은 `approved.ts`에 둔다.
- `CallPlan`은 호출 하나를 어떻게 돌릴지 정한다. `AsGiven`은 받은 인수 그대로 승인과 검토 훅을 거친다. `WithoutApproval`은 승인 없는 도구가 하는 일만 하는 인수로 묻지 않고 돈다. `Rewritten`은 바꾼 인수를 승인과 검토 훅이 본다.
- `run_command`는 스크립트를 저장하지 않고 한 번 실행한다. OS 샌드박스 없이 사용자 권한으로 돈다(decisions.md "호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)"). 읽기만 하는 스크립트(`shell/read-only.ts`의 `looksOnly`)는 승인 프롬프트와 권한 검토 훅이 묻지 않는다. 그 판단은 `runsUnasked` 한 곳에 있고, Windows에서는 언제나 승인 길로 간다. 결과의 `command`는 스크립트의 첫 줄이다.
- `approvalRequiredToolNames`의 도구(`run_command`, `write_outside_file`, `delete_outside_file`, `run_code`, `notify_session`)는 어떤 권한 모드에서도 승인이나 검토 없이 실행되지 않는다. 예외는 읽기만 하는 `run_command`, 이 도구들의 이름을 적지 않은 `run_code` 프로그램, 아무도 깨우지 않는 `notify_session`이다. `supervised`에서는 `write_file`, `edit_file`, `delete_file`도 더해진다.
- `run_code`는 AST(`code/written-strings.ts`)가 검토 대상 도구의 이름을 참조한 프로그램만 승인이나 검토를 거친다. 도는 중의 검토 대상 호출은 인자의 문자열과 key가 모두 코드에 literal로 적혀 있을 때만 돌고, 아니면 그 호출만 `not_reviewed`로 실패한다. 파서(oxc-parser, runtime 패키지)를 불러오지 못하면 `code_reader_unavailable`로 실패한다.
- 루프는 승인 검사보다 먼저 인수를 디코드한다. 스키마에 맞지 않는 호출은 승인 검사에 닿지 않는다.
- 인터럽트(취소)된 호출은 `ToolFailed`로 바꾸지 않고 인터럽트로 유지한다.
- 모델이 보는 실패에는 호스트 오류의 code만 남긴다. 절대 경로와 시스템 메시지가 대화로 새면 안 된다. `ToolFailed` 메시지는 `code: detail` 형식을 유지한다.
- `guardedEffect`/`guardedChange`는 `ToolFailed`를 `Cause.UnknownError`에 넣어 넘기고, `run-tool.ts`의 `failedCall`이 이를 풀어낸다. 이 짝을 함께 유지해야 한다. `guardedChange`는 파일 연산뿐인 변경에만 쓴다. 아무것도 바뀌지 않은 거부만 `refused: true`로 표시한다.
- 보드가 띄운 run(`project.toolScope?.boardRun`: 카드 agent, 검증자, 충돌 해결자)에서 읽기만 하는 것이 아닌 스크립트는 실행 전에 글로 두 가지를 본다(`cardRefusal`). 스크립트가 적은 경로가 run의 폴더와 임시 폴더 밖으로 나가면 `outside_card_folder`로, 저장소를 바꿀 수 있는 `git` 단계가 있으면 `git_state`로 실행하지 않고 실패시킨다. 벽이 아니라 실수를 잡는 장치다. `$`로 만든 경로, 프로그램이 스스로 고르는 경로, 다른 프로그램이 안에서 부르는 git은 보지 못한다.
- `write_outside_file`은 `expectedSha256`가 없으면 새 파일만 만들고, 있으면 기존 파일이 있어야 한다(없으면 `not_found`).
- 도구의 경로는 모두 `files/path-policy.ts` 한 정책으로 읽는다. 파일 도구와 `run_command`의 `workdir`는 프로젝트 상대 경로와 프로젝트 안 절대 경로를 받고, 그 밖의 절대 경로는 `outside_project`로 거부한다. `workdir`만 임시 폴더 아래 절대 경로도 받는다.
- 밖 파일 도구에 프로젝트 안 경로를 주면 같은 일을 하는 파일 도구로 돌고, 결과에 `insideProject` 문장이 붙는다. 프로젝트 규칙(`.gitignore`, 링크·`.git`·credential 거부, 카드 범위 제한)이 그대로 걸린다. 그런 쓰기와 지우기는 `write_file`·`delete_file`처럼 승인을 묻지 않는다.
- 칸반 카드에서 사용자 프로젝트 폴더 아래 절대 경로는 카드 worktree의 같은 자리로 읽고, 결과에 `pathMapped` 문장을 붙인다. git이 추적하지 않아 카드 worktree에 없는 파일은 사용자 폴더에서 읽는다. 쓰기는 늘 카드 worktree로 간다. credential 거부는 그대로다.
- 카드의 `run_command` 스크립트가 사용자 프로젝트 폴더를 적고 있으면 그 경로를 카드 worktree 경로로 바꿔 실행하고 `pathMapped`에 적는다. 카드 worktree에 없는 경로는 바꾸지 않는다(`mapUserFolderMentions`). 카드 worktree 경로가 스크립트에 그대로 들어갈 수 없으면 `user_folder_path`로 실패시킨다.
- 백그라운드 작업의 상태는 결과의 상태다. 0이 아닌 코드로 끝난 명령도 보고서를 남겼으면 `completed`이고, 보고서 안의 `status`가 그 끝을 말한다. 작업 자체가 실패하면 `failed`, 멈추면 `cancelled`, 프로세스가 재시작되면 `interrupted`다.
- 백그라운드 작업은 Work Trace task가 아니다. 끝은 orchestrator notifications의 행 하나로 세션에 알린다. 끝을 적는 `UPDATE`와 알림 넣기는 한 transaction이 아니므로, 서비스를 시작할 때 끝났는데 알림 행이 없는 작업마다 행을 채운다. `waitResult`로 결과를 받은 run은 그 끝을 이미 안 것이므로 그 행을 바로 delivered로 바꾼다.
- 메모리 도구의 설명은 요청마다 앞에 붙는다. 다른 프로젝트 label의 순서가 바뀌면 prompt cache가 깨지므로 대화마다 처음 본 순서를 지킨다.
- `find_memory`·`read_evidence`·`trace_evidence`의 이름·설명·입력은 엔진 MCP 창구(`engine-mcp/server.ts`)가 그대로 쓴다.
- `reportRunToolsForSession`의 trace 콜백은 소스 세션으로 이미 범위가 정해져 있어야 한다.
- 문구는 Lingui 런타임 매크로(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다.

## Side Effects

- 자식 프로세스: `run_command`가 `shell/run.ts`로 스크립트를 실행하고 `process.env`를 그대로 넘긴다.
- 파일 시스템: `write_outside_file`/`delete_outside_file`이 프로젝트 밖 텍스트 파일을, `write_file`/`edit_file`/`delete_file`이 프로젝트 파일을 바꾼다. 한 step의 호출은 함께 돌므로 같은 파일의 변경은 읽기부터 쓰기까지 한 번에 하나씩 한다.
- SQLite: `BackgroundTasks`가 작업마다 `background_tasks` 한 행을 만들고, 끝나면 마스킹한 결과로 바꾼다. 시작할 때 앞 프로세스가 남긴 실행 중 행을 `interrupted`로 바꾼다. 끝난 작업마다 `orchestrator_notifications`에 한 행을 넣는다. 메모리 도구와 리포트 증거 도구는 SELECT만 한다.
- 네트워크: `kagi_search`/`kagi_extract`가 Kagi API를 부른다. 응답이 실패해도 요금이 나올 수 있다. `web_fetch`는 지정한 http(s) 페이지를 GET한다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
