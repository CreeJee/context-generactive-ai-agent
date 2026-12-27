# tools

## Overview

`packages/memory-agent/src/tools`는 에이전트 루프(Effect AI)가 모델에 노출하는 내장 도구의 정의·실행·실패 표현을 모은 디렉터리다. `runTool`/`RunTool`은 도구 정의(스키마·설명·승인 여부·lazy)와 핸들러를 묶는다. `failure.ts`는 모든 실패를 경로·시스템 메시지를 가린 `ToolFailed`로 바꾼다.

파일·외부 파일·코드 스킬·백그라운드 작업·메모리·Kagi 검색·위임·리포트 증거 도구는 각각 `Context.Service`(`FileTools`, `ApprovedTools`, `BackgroundTasks` 등)로 제공된다. `definitions.ts`는 브라우저에서도 import 가능한 채팅 UI·서버 공용 계약 모듈이며, 승인 대상 도구의 서버 구현은 `approved.ts`에 있다.

## Interface

- `runTool` — 이름·설명·파라미터 스키마·핸들러(+선택 `jsonSchema`, `needsApproval`, `lazy`, `plan`)로 `RunTool`을 만든다. success는 `JsonValue`, failure는 `ToolFailureResult`, `failureMode: "return"`
- `RunTool` / `ToolCall` / `PreparedCall` — 루프가 쓰는 도구 계약: `tool`(Effect AI `Tool.Any`), `lazy`, `prepare(params)`(스키마 디코드 후 실행 가능한 호출 반환), 선택 `plan(params)`. `ToolCall.showOutput`은 도는 동안의 출력을 사용자에게 보이는 선택 함수다
- `CallPlan` — 호출 하나를 어떻게 돌릴지: `AsGiven`(받은 인수 그대로, 승인과 검토 훅을 거침), `WithoutApproval`(승인 없는 도구가 하는 일만 하는 인수로, 승인 프롬프트도 검토 훅도 묻지 않음), `Rewritten`(바꾼 인수로, 승인과 검토 훅이 바꾼 인수를 봄). 같은 경로를 다른 표기로 적었다는 이유만으로 사용자에게 무언가를 묻거나 보이지 않게 하려고 쓴다
- `preparedCall` — 임의 실패 가능한 핸들러를 모델이 읽는 JSON 결과·`ToolFailed` 실패로 감싼다(인터럽트는 유지)
- `ToolFailed` — `code`/`tag`/`detail`/선택 `refused: true`를 가진 TaggedError. `message`는 `code: detail` 형식
- `ToolFailureResult` / `failureResult` — 모델에 돌려주는 실패 결과 `{ error, cause, detail }` 스키마와 변환 함수
- `toolFailure` / `toolFailedOf` / `errorTag` / `withDetail` / `SystemError` — 임의 Error를 경로 힌트와 함께 가려진 `ToolFailed`로 바꾸는 유틸리티
- `guardedEffect` / `guardedChange` — SDK 경계에서 실패를 `ToolFailed`(`Cause.UnknownError` 안)로 바꾼다. `guardedChange`는 검사 단계 거부를 `refused: true`로 표시
- `builtinToolEffects` / `readOnlyToolNames` — 내장 도구별 `read`/`effectful` 명시 계약과 읽기 전용 도구 이름 집합(은퇴 도구 포함)
- `builtinToolWorkFolder` / `changesWorkFolder({ name, requiresApproval })` — 내장 도구별로 호출이 작업 폴더의 파일을 바꿀 수 있는지 적은 표(`changes` | `changes_when_approval_required` | `keeps`)와 그 판정. `satisfies`로 `builtinToolEffects`의 모든 이름을 요구하므로 새 내장 도구는 이 표에도 줄이 있어야 타입이 통과한다. 채팅 run의 되돌리기 지점 hook(`checkpoints/work-checkpoints.ts`)이 쓴다. `run_command`는 `requiresApproval`이 true인 호출만 센다
- `approvalRequiredToolNamesFor(mode)` — 그 권한 모드에서 승인이나 검토를 거치는 내장 도구. `supervised`에서는 `approvalRequiredToolNames`에 프로젝트 안 파일을 바꾸는 도구(`fileChangeToolNames`: `write_file`, `edit_file`, `delete_file`)가 더해진다
- `approvalRequiredToolNames` — 어떤 권한 모드에서도 승인 없이 실행되지 않는 도구(`save_code_skill`, `run_command`, `write_outside_file`, `delete_outside_file`, `run_code`, `notify_session`). 예외는 셋이다: `run_command`의 읽기 접근 호출, 이 도구들의 이름을 적지 않은 `run_code` 프로그램, 그리고 아무도 깨우지 않는 `notify_session` 호출(`delivery`가 `wake`가 아니거나 고리)
- `saveCodeSkillSpec` / `writeOutsideFileSpec` / `deleteOutsideFileSpec` — 승인 대상 도구의 이름·설명·파라미터 스펙
- `SaveCodeSkillInput` / `RunSkillInput` / `WriteOutsideFileInput` / `DeleteOutsideFileInput` / `TsSkillProgram` / `ShSkillProgram` — 코드 스킬·외부 파일 도구 입력 스키마
- `PermissionReviewPayload` / `PermissionReviewResponse` — 권한 검토 요청(`askedBy: review | every_call`)과 응답 계약
- `definitions.ts` 재수출 묶음 — run-state, report(diagnosis/bundle/delivery), shown-failure, subagent, loop-health, provider-retry, approvals, queue, improve 계약을 채팅 UI와 공유
- `ApprovedTools` — 코드 스킬 저장·`run_skill`(sh 스킬 실행)·`run_command`(저장하지 않는 스크립트의 실행)·외부 파일 쓰기/삭제를 제공하는 서비스(`ApprovedTools.layer`)
- `save_project_commands` — 프로젝트 명령 목록에 줄을 넣고 빼는 도구(`projects/commands.ts`의 `ProjectCommands.toolFor`). 승인 없이 실행된다. 목록은 메모이고, 거기 있는 명령도 `run_command`로 실행한다. 채팅 run과 그 서브에이전트, 카드 에이전트가 받고 검증자는 받지 않는다. 프로그램(`run_code`, ts 스킬)은 부르지 못한다
- `save_vocabulary` — 프로젝트 용어 목록에 낱말의 뜻을 넣고 빼는 도구(`projects/vocabulary-terms.ts`의 `ProjectVocabularyTerms.toolFor`). 승인 없이 실행된다. 채팅 run만 받는다. 카드 에이전트와 검증자는 목록을 읽기만 한다. 프로그램(`run_code`, ts 스킬)은 부르지 못한다
- `RunCommandInput` / `runCommandSpec` — `run_command`의 입력(`script`, `access`: `read`|`write`, `network`, `workdir`, `timeoutSeconds`, `yieldMs`, `reason`)과 이름·설명. `definitions.ts`에 있어 승인 카드가 함께 쓴다
- `BackgroundTasks` / `BackgroundBinding` / `BackgroundResult` / `BackgroundEnd` / `BackgroundOperationFailed` / `BackgroundStoreFailed` / `BackgroundTaskNotFound` — 백그라운드 작업(sh 스킬 실행, 외부 에이전트 턴) 서비스와 그 바인딩(`sessionId`, `runId`, `abortSignal`), 끝난 작업의 결과, 세션에 아직 알리지 않은 끝, 오류. 서비스는 작업 시작·결과 대기(`start`, `waitResult`), 실행 중 목록(`running`), 한 도구 호출이 시작한 작업의 행 읽기(`callTask`, `(parent_run_id, tool_call_id)`로 찾는다. `start`가 작업을 띄우기 전에 행을 넣으므로 행이 없으면 시작하지 않은 것이다)를 맡고, `firstResultPage`는 끝난 작업의 결과 첫 쪽을 `get_background_result`와 같은 모양으로 준다. 서비스는 작업이 끝나면 그 끝을 orchestrator notifications(`sessions/orchestrator-notifications.ts`의 `OrchestratorNotifications`)에 넣는다. 끝을 run에 주고, 전한 것으로 적고, 대화를 깨우는 일은 `OrchestratorNotifications`가 한다(`delivery`가 `wake`인 끝만 대화를 깨운다). `BackgroundTasks.layer`는 `OrchestratorNotifications`를 요구한다
- `BackgroundEndedStatus` / `BackgroundTaskEnd` (`background-end.ts`) — 백그라운드 작업이 끝난 상태(completed·failed·cancelled·interrupted)와, orchestrator notifications의 행이 담는 끝난 작업의 모양(`_tag`가 `BackgroundEnd`)이다. 알림 저장소와 `background.ts`가 둘 다 import한다
- `FileTools` / `fileToolNames` / `listPageSize` / `writeFileInput` / `editFileInput` / `deleteFileInput` — 프로젝트 파일 도구 서비스(`SecretRedactor.layer` 제공), 목록 페이지 크기 500, 쓰기·편집·지우기 도구의 입력 Schema(끊긴 호출 확인 `agent/cut-call-check.ts`도 읽는다)
- `OutsideTools` / `outsideReadToolNames` — 프로젝트 밖 파일 읽기 전용 도구(자격 증명 제외). 프로젝트 안 경로는 `FileTools`의 호출로 돈다
- `byPathPlace` — 밖 파일 도구의 경로가 프로젝트 안이면 파일 도구의 호출을 돌리고 결과에 `insideProject` 문장을 붙인다. 밖이면 밖 파일 도구의 일을 한다
- `CodeTools` — 모델이 쓴 프로그램이 run의 도구를 코드 샌드박스에서 호출하게 하는 서비스(`CodeSandbox.layer` 제공). 그 run에서 묻는 도구(검토 대상 도구)는 코드가 `external_<이름>`을 적은 `run_code` 프로그램에만 주고, 코드에 적힌 문자열과 key로만 부른다
- `MemoryTools` / `memoryRunTools` / `memoryReadRunTools` / `memoryToolNames` / `MemoryToolEnvironment` / `MemoryToolRunBinding` / `MemoryToolScope` / `LinkedSessionIds` — 읽기 전용 메모리 도구와, run이 속한 대화의 저장된 도구 결과를 읽는 `read_tool_result`. `read_tool_result`는 4,000자 페이지를 `offset`부터 읽거나, `search`를 주면 그 글을 대소문자 없이 글자 그대로 `offset`부터 찾아 맞은 곳을 20개까지 준다. 맞은 곳마다 그 줄의 앞뒤를 300자 안쪽으로 자른 글과 그 글이 시작하는 offset을 주고, 더 있으면 `nextOffset`을 준다. `MemoryToolScope`는 `Project`(지금 프로젝트만) 또는 `AllowedProjects{others}`(다른 프로젝트까지 찾기가 허용한 프로젝트도)다. `AllowedProjects`이면 find_memory가 `scope`(`"project"` 기본, `{ projects: [label…] }`, `"all"`)를 받고 설명에 `others`의 label을 싣는다. 모르는 label은 `{ error: "unknown_project", names }`다. `scopeFor(binding, crossProject)`는 대화마다 처음 본 목록 순서를 Cache에 두고, 프로젝트나 label이 바뀔 때만 새 순서로 바꾼다. 도구 설명이 요청마다 앞에 붙어 순서가 바뀌면 prompt cache가 깨지기 때문이다. `toolsFor(binding, scope, linked)`의 `linked`는 사용자가 링크한 대화의 id다. read_evidence와 trace_evidence가 그 대화의 node도 읽는다. `findMemoryUse`(find_memory 답 읽는 법)와 `readEvidence`·`traceEvidence`(이름·설명·입력)는 엔진 MCP 창구(`engine-mcp/server.ts`)가 같은 도구를 내놓을 때 그대로 쓴다
- `KagiTools` / `kagiToolNames` / `kagiInstructions` / `maxPageCharacters` — Kagi 웹 검색(`kagi_search`, `kagi_extract`), 페이지 최대 40,000자
- `WebTools` / `webFetchToolNames` / `webFetchInstructions` / `maxFetchCharacters` — `web_fetch` 내장 도구(키·설정 없이 항상 켜짐). 페이지를 webforai로 마크다운화하고(agent 기본, 출력이 크게 불면 reader로 폴백), 최대 40,000자에서 자른다. 정제와 클라이언트는 `src/web-fetch/`에 있다
- `DelegateTools` / `delegateToolName` / `delegateInstructions` / `DelegateToolset` / `DelegateBinding` 및 `SkillTools` / `skillsInstructions` / `SkillToolset` — 다른 에이전트 위임(`delegate_to_agent`)과 스킬 도구. `find_skill`은 skill router 모델(`ActiveProvider.chosenFor("skillRouter")`)이 없으면 검색 상위 8개를, 있으면 검색 상위 20개 중 router가 고른 것(0~8개)을 준다. router가 실패하면 검색 상위 8개와 맞지 않을 수 있다는 `note`를 준다. layer는 `SkillSearch`와 `SkillRouter`를 함께 준다
- `lazyToolsFor` / `OfferedTools` / `DeferredTool` / `discoveredTools` / `discoveryToolName` / `isDiscoveryCall` 및 `repeatGuardHook` / `RepeatedToolCall` / `repeatedToolCallCode` — history 기반 lazy 도구 발견(discovery로 찾았거나 이름으로 부른 lazy 도구는 그 다음 step부터 schema까지 준다. 아직 열지 않은 lazy 도구를 이름으로 부르면 거절하지 않고 그 호출을 돌린다. 도구를 미뤄 싣는 모델(`RunModel.defersTools`)에는 lazy 도구를 처음부터 모두 `deferredTools`로 주어 step마다 도구 목록이 같다. 무엇이 열렸는지는 discovery의 답이 알린다), 같은 호출 반복과 인자만 바꾼 같은 실패 반복을 막는 `RunHook`
- `reportRunToolsForSession` / `reportBinding` / `initialReportEvidence` / `ReportBinding` 및 `prepareRepaired` / `repairedInput` / `jsonSchemaIssues` — 리포트 세션 증거 도구, 보낸 인수가 안 맞으면 수리된 인수로 호출을 준비하는 입력 수리
- `toolsPrompts` — 리포트 증거 스냅샷에서 모델이 읽는 지침(`prompts.ts`)
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다
- 하위 디렉터리 없음

## Invariants

- 새 내장 도구를 추가하면 `builtinToolEffects`에 `read`/`effectful`을 명시해야 한다. 소스 등록 커버리지 테스트가 이를 요구하고, 계약을 바꿀 때는 구현을 확인해야 한다. 알 수 없는/커스텀/MCP 도구는 effectful로 취급된다.
- 대체된 도구 이름(`get_subagent_report`, `save_shell_skill`, `wait_subagents`, `read_subagent_tool_result`)은 기록된 run·history에 남아 있으므로 `retiredToolEffects`에서 지우면 안 된다.
- `definitions.ts`는 브라우저에서 import해도 안전해야 한다. 서버 구현은 `approved.ts`에 둔다.
- `run_command`는 스크립트를 저장하지 않고 한 번 실행한다(decisions.md "호스트 명령은 접근 수준을 정해 `run_command`로 실행한다 (2026-11-14)"). 스크립트는 OS 샌드박스 없이 사용자 권한으로 돈다(decisions.md "호스트 명령은 샌드박스 없이 돌리고 스캔으로 가른다 (2026-12-06)"). 읽기만 하는 스크립트(`shell/read-only.ts`의 `looksOnly`)는 `plan`이 `WithoutApproval`로 정해 승인 프롬프트와 권한 검토 훅이 묻지 않는다. 그 판단은 `runsUnasked(project, script)` 한 곳에 있고, Windows에서는 언제나 승인 길로 간다. 명령마다 묻는 모드를 만들 때 여기서 정한다. 그 밖의 스크립트는 `save_code_skill`처럼 호출마다 승인이나 검토를 거친다. 옛 대화의 습관으로 `access`·`network` 인자가 붙은 호출은 그 인자를 버리고 돈다. 스크립트의 모든 단계가 내장 도구로 대체되는 프로그램으로 시작하면 `builtin_overlap`으로 거부한다. 결과 형태와 백그라운드 전환은 `run_skill`의 sh 스킬과 같고, 결과의 `command`는 스크립트의 첫 줄이다
- `approvalRequiredToolNames`의 도구는 어떤 권한 모드에서도 승인 없이 실행되지 않는다. `run_code`는 AST(`code/written-strings.ts`의 `externalToolsIn`·`writtenIn`)가 검토 대상 도구의 이름을 참조한 프로그램만 승인이나 검토를 거친다(`plan`이 그 밖의 프로그램을 `WithoutApproval`로 정한다). 도는 중의 검토 대상 호출은 그 도구의 `plan`이 `WithoutApproval`면 바로 돌고, 아니면 인자의 문자열 값이 모두 코드의 문자열 literal로, key가 모두 object literal의 속성 이름이나 문자열 literal로 적혀 있을 때만 돈다(`code/written-strings.ts`). 아니면 그 호출만 `not_reviewed`로 실패한다. 또한 `forRunTools`에 `refuseCall` 가드가 주어지면 호스트 RPC가 `external_<tool>` 호출을 실행하기 직전에도 워크플로 거절 여부를 검사한다. `notify_session`은 `next_run`으로 남기는 호출과 고리를 닫는 `wake` 호출이 `WithoutApproval`이라, 프로그램은 만든 글로도 남기지만 깨우는 것은 코드에 적힌 글로만 한다. 코드는 검토 대상 도구의 이름을 적은 프로그램만 읽는다. 문법이 틀린 코드는 아무것도 적지 않은 것이고, 파서(oxc-parser, runtime 패키지)를 불러오지 못하면 `run_code`가 `code_reader_unavailable`로 실패한다. `run_skill`은 호출마다 승인하지 않고, 저장 시 승인된 프로그램만 실행한다(수정되었거나 승인 안 된 스킬은 다시 저장할 때까지 거부).
- 루프는 승인 검사보다 먼저 인수를 디코드한다. 스키마에 맞지 않는 호출은 승인 검사에 닿지 않는다. 호출 준비는 `prepareRepaired`를 거쳐 TanStack이 수리한 인수도 받는다.
- 인터럽트(취소)된 호출은 `ToolFailed`로 바꾸지 않고 인터럽트로 유지한다. Error가 아닌 throw 값은 모델에 아무것도 보이지 않도록 `new Error("unknown")`로 바꾼다.
- 모델이 보는 실패에는 호스트 오류의 code만 남긴다. 절대 경로와 시스템 메시지가 대화로 새면 안 된다. `ToolFailed` 메시지는 `code: detail` 형식을 유지한다.
- `guardedEffect`/`guardedChange`는 `ToolFailed`를 `Cause.UnknownError`에 넣어 넘기고, `run-tool.ts`의 `failedCall`이 이를 풀어낸다. 이 짝을 함께 유지해야 한다.
- `guardedChange`는 파일 쓰기가 파일 연산뿐인 변경에만 쓴다. 실패가 `TextFileIoFailed`가 아니고 defect도 없을 때만 `refused: true`(아무것도 바뀌지 않음)로 표시한다.
- `PermissionReviewPayload.askedBy`는 이 필드가 생기기 전에 저장된 요청과 호환되도록 optional이다(없으면 review로 간주).
- ts 스킬은 `CodeTools`가 실행한다. 프로그램에서 `ApprovedTools.runSkill`로 ts 스킬에 닿으면 `CodeSkillRejected(reason: "ts_skill")`로 거부한다.
- 보드가 띄운 run(`project.toolScope?.boardRun`: 카드 agent, 검증자, 충돌 해결자)에서 읽기만 하는 것이 아닌 스크립트는 실행 전에 글로 두 가지를 본다(`cardRefusal`). 스크립트가 적은 경로가 run의 폴더와 임시 폴더 밖으로 나가면 `outside_card_folder`로, 저장소를 바꿀 수 있는 `git` 단계가 있으면 `git_state`로 실행하지 않고 실패시킨다(`refused: true`). `git_state`의 답은 걸린 명령과, 다른 커밋을 보는 방법(`git show`, `git archive`)을 말한다. 벽이 아니라 실수를 잡는 장치다. `$`로 만든 경로, 프로그램이 스스로 고르는 경로, 다른 프로그램이 안에서 부르는 git은 보지 못한다. `boardRun`이 없는 run(채팅, 사본에서 도는 채팅)에는 적용하지 않는다.
- `run_skill` 타임아웃은 `[1, maxTimeoutSeconds]`로 고정되고 기본값은 `defaultTimeoutSeconds`다. `yieldMs` 기본값은 1000, 범위는 0~30000이다.
- `write_outside_file`은 `expectedSha256`가 없으면 새 파일만 만들고, 있으면 기존 파일이 있어야 한다(없으면 `not_found`). 외부 경로는 `project.toolScope`로 제한된다.
- 도구의 경로는 모두 `files/path-policy.ts` 한 정책으로 읽는다. 파일 도구와 `run_skill`의 `workdir`는 프로젝트 상대 경로와 프로젝트 안 절대 경로를 받고(결과의 `path`·`workdir`는 상대 경로), 그 밖의 절대 경로는 `outside_project`로 거부한다. `workdir`만 임시 폴더 아래 절대 경로도 받는다.
- 밖 파일 도구에 프로젝트 안 경로(상대 경로, 프로젝트 안 절대 경로, 카드에서는 사용자 프로젝트 폴더 아래 절대 경로)를 주면 같은 일을 하는 파일 도구로 돈다. `list_outside_files`는 `list_files`, `read_outside_file`은 `read_file`, `search_outside_file`은 디렉터리면 `search_files`이고 파일 하나면 그 파일만 프로젝트 규칙으로 찾는다. `write_outside_file`·`delete_outside_file`은 `write_file`·`delete_file`로 돈다. 결과는 파일 도구의 것이고 `insideProject` 문장이 붙는다. 프로젝트 규칙(`.gitignore`, 링크·`.git`·credential 거부, 카드 범위 제한)이 그대로 걸린다.
- 프로젝트 안 경로의 `write_outside_file`·`delete_outside_file`은 `write_file`·`delete_file`처럼 승인을 묻지 않는다. 도구의 `plan`이 경로를 프로젝트 상대 경로로 바꾼 `WithoutApproval` 호출로 정하므로, 승인 없이 돈 호출은 그 사이 경로가 바뀌어도 프로젝트 밖에 쓰지 못한다. 밖 경로를 승인받은 호출이 돌 때 경로가 프로젝트 안이면 파일 도구로 쓴다. 그래도 밖 도구의 경로 해석에 닿은 프로젝트 안 경로는 `inside_project`로 거부한다.
- 칸반 카드에서 사용자 프로젝트 폴더 아래 절대 경로는 카드 worktree의 같은 자리로 읽고, 결과에 `pathMapped` 문장을 붙인다. `read_file`(과 그리로 도는 `read_outside_file`, 파일 하나의 `search_outside_file`)은 사용자 폴더에는 있고 카드 worktree에는 없는 파일(git이 추적하지 않는 `.env`·`node_modules` 같은 것)을 사용자 폴더에서 읽고, `pathMapped`가 그렇게 했다고 적는다. credential 거부는 그대로라 `.env`는 어느 쪽에서도 읽지 않는다. 쓰기는 늘 카드 worktree로 간다.
- 카드에서 sh 스킬의 스크립트가 사용자 프로젝트 폴더를 적고 있으면(`folderMentions`가 찾는 표기), 승인된 텍스트에서 그 경로만 카드 worktree 경로로 바꿔 실행하고 `pathMapped`에 그렇게 했다고 적는다. 파일 도구가 같은 경로를 카드 worktree로 읽는 것과 같다. 경로마다 따로 정해, 사용자 폴더에는 있고 카드 worktree에는 없는 경로는 바꾸지 않아 사용자 폴더에서 읽고 `pathMapped`에 그 경로를 적는다(`mapUserFolderMentions`). 경로는 패턴(`*`·`?`·`[`)이나 변수(`$`)가 든 첫 마디 앞까지만 본다. 보드가 띄운 run의 경로 검사는 이렇게 사용자 폴더에 그대로 둔 경로를 나간 경로로 세지 않는다. 카드 worktree 경로가 스크립트에 그대로 들어갈 수 없으면(`isPlainPath`가 아니면) 스크립트가 사용자 폴더에서 돌게 되므로 실행하지 않고 `user_folder_path`로 실패시킨다(`refused: true`).
- 백그라운드 작업의 상태는 결과의 상태다. 0이 아닌 코드로 끝난 명령이나 답 없이 끝난 외부 에이전트도 보고서를 남겼으면 `completed`이고, 보고서 안의 `status`가 그 끝을 말한다. 작업 자체가 실패하면 `failed`, 멈추면 `cancelled`, 프로세스가 재시작되면 `interrupted`다.
- 백그라운드 작업은 Work Trace task가 아니다(`docs/decisions.md` "백그라운드 작업은 Work Trace에 남기지 않는다"). 끝은 orchestrator notifications의 행 하나로 세션에 알린다(`docs/decisions.md` "알림은 규칙 하나로 전하고, 끝난 백그라운드 작업이 그것을 따른다"). 그 행의 `sender`는 task, id는 작업 id, `delivery`는 작업을 시작할 때 정한 값이다. 끝을 적는 `UPDATE`와 알림 넣기는 한 transaction이 아니다. 끝을 적은 뒤 `putOnce`로 넣고, 서비스를 시작할 때 끝났는데 알림 행이 없는 작업마다 행을 채운다. `waitResult`로 결과를 받은 run은 그 끝을 이미 안 것이므로 그 행을 바로 delivered로 바꾼다. 끝을 저장하지 못한 작업은 알림 행이 없고, 재시작 뒤 `interrupted`로 한 번 알린다.
- 데이터베이스에는 실행 중인데 이 프로세스에서 돌지 않는 작업은 끝을 저장하지 못한 것이므로 `failed`로 읽는다.
- `reportRunToolsForSession`의 trace 콜백은 소스 세션으로 이미 범위가 정해져 있어야 한다. 세션 id를 콜백에 넘기지 않는다.

## Side Effects

- 자식 프로세스: `ApprovedTools.runSkill`과 `runCommand`가 `shell/run.ts`의 `runCommand`로 스크립트를 실행하고 `process.env`를 그대로 넘긴다(`ChildProcessSpawner`).
- 파일 시스템: `write_outside_file`/`delete_outside_file`이 프로젝트 밖 텍스트 파일을 생성·교체·삭제한다(`createTextFileEffect`, `replaceTextFileEffect`, `deleteTextFileEffect`). 작업 디렉터리 해석 때 `/tmp`와 호스트 임시 디렉터리의 canonical 경로를 읽는다(`temporaryRoots`).
- SQLite: `save_code_skill`이 `CodeSkills.save`로 스킬(SKILL.md, scripts/run.ts 또는 run.sh)을 그 대화의 후보로 `skill_candidates`에 저장한다. 사용자 폴더의 `.agents/skills`에는 쓰지 않는다.
- 프로젝트 파일 도구(`FileTools`)가 `write_file`/`edit_file`/`delete_file`로 프로젝트 파일을 바꾼다. 같은 파일의 변경은 읽기부터 쓰기까지 한 번에 하나씩 한다. 한 step의 호출은 함께 돌기 때문이다. `search_files`의 `directory`에 파일을 주면 그 파일 하나만 찾는다. 목록·검색은 파일 시스템 페이징/스냅샷 캐시만 쓴다(`effects.ts` 주석 근거).
- 백그라운드 작업: `BackgroundTasks.start`가 작업 한 개당 `background_tasks` 한 행을 만들고, 끝나면 마스킹한 결과로 그 행을 바꾼다. 시작할 때 앞 프로세스가 남긴 실행 중 행을 `interrupted`로 바꾼다. 끝난 작업마다 `orchestrator_notifications`에 한 행을 넣는다(`OrchestratorNotifications.putOnce`: 작업이 끝날 때, 시작할 때 빠진 행, `waitResult`). `waitResult`는 그 행을 delivered로 바꾼다(`deliver`). 시작과 끝에 세션의 `run-state` 이벤트를 발행한다.
- 메모리 도구와 리포트 증거 도구는 범위가 정해진 SELECT만 하고 아무것도 기록하지 않는다(`effects.ts` 주석 근거).
- 네트워크: `kagi_search`/`kagi_extract`가 원격 Kagi API를 호출한다. 응답이 실패해도 요금이 나올 수 있다(`effects.ts` 주석 근거). `web_fetch`가 지정한 http(s) 페이지를 GET한다(요금 없음).
- 상태: `repeatGuardHook`이 반복 호출 감지 상태를 `Ref`로 보관한다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
