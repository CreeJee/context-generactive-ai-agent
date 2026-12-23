# engine-mcp

## Overview

`packages/memory-agent/src/engine-mcp`는 엔진의 Goal, 보드, 기억을 다른 에이전트(t3code의 Claude·Codex thread, 이 컴퓨터의 MCP 클라이언트)에게 도구로 내놓는 로컬 MCP 창구입니다. 앱 서버가 `/mcp`(streamable HTTP)로 답합니다(`apps/agent/app/routes/mcp.tsx`, `apps/agent/app/.server/mcp.ts`). 도구에는 엔진 로직이 없습니다. 보드는 ACP `/board` 명령과 같은 `../goal-board`로 앱 HTTP API를 거쳐 읽고 고치고, 기억은 `find_memory`와 같은 `MemorySearch`로 찾습니다. `skills/context-agent-goals/SKILL.md`는 이 도구를 언제 어떻게 쓰는지 설명하는 skill이고, 이것도 로직을 갖지 않습니다.

## Interface

- `makeEngineMcpHandler(api)` — `Effect<{ handle, tokenFile }, …, StorageRoot | FileSystem | SecureRandom | MemorySearch | Nodes | Graph | Interpretations | Wiki | SqlClient>`(`Nodes`·`Graph`·`Interpretations`는 `read_evidence`·`trace_evidence`가 노드를 읽는 서비스, `Wiki`·`SqlClient`는 위키 도구가 유효 뷰와 대화의 Goal 인스턴스를 읽는 서비스). `api`는 `EngineMcpApi`(`goal-board`의 `GoalBoardApi`와 `AppApi`의 세션·프로젝트·설정·계정·호환 엔드포인트·서브에이전트 제어 메서드 묶음)입니다. 앱은 프로세스 안의 `serveApi`로 답하는 `createAppApi`를 넘깁니다. `handle(request)`는 web `Request`에 `Response`로 답합니다.
- 도구 열 (`server.ts`, 이름과 설명은 영어):
  - `list_goals({ folder? })` — 폴더가 속한 프로젝트의 열린 Plan마다 `conversation`, 제목, Goal(문장, 상태), Plan(버전, 상태, 요약), 프로젝트의 Goal 순서에서의 자리 `order`(1부터), 열마다 카드 수, `kanbanActive`, 승인을 기다리는 카드. Plan 없이 초안 Goal(완료·실패 아님)만 있는 대화(`AppApi.sessions`로 찾음)도 `plan`·`order` null, `kanbanActive` false, 열마다 0, 빈 `awaitingApproval`로 나옵니다. 항목마다 `goalInstanceId`(`workflow_goal_identities` 또는 돌고 있는 칸반의 것, 없으면 null), `goalBranch`(`goalBranchOf`), `stageOnly`가 붙습니다. `GET /api/projects/:project/boards`는 바꾸지 않습니다. `folder`가 없으면 모든 프로젝트입니다. 폴더는 프로젝트 root, 그 안의 폴더, 또는 그 저장소의 git worktree 꼭대기입니다(`projects/folder-project.ts`). 맞는 프로젝트가 없으면 `{ error: "project_not_found", folder }`입니다.
  - `start_goal({ conversation?, folder?, title?, stageOnly? })` — 대화를 Goal로 시작합니다. 둘 다 없으면 `invalid_input`, `folder`만 있으면 `list_goals`처럼 프로젝트를 찾아(없으면 `project_not_found`) `AppApi.createSession(projectId, { title })`로 새 대화를 만듭니다. chat이면 `changeWorkflow` Move goal(+`stageOnly`), planning이면 `stageOnly`가 주어졌을 때만 바꾸고(생략하면 유지), running이면 `goal_already_running`입니다. 답은 `{ conversation, projectId, phase, stageOnly, goalInstanceId }`입니다.
  - `read_goal_board({ conversation, view? })` — 그 대화의 Goal과 보드(`goal-board`의 `GoalBoard`). 카드는 계약(완료 조건, 경계, 위험, 필요한 근거, 사람 판단)과 루프 상태(`failures`, `notBefore`, `stop`, `commitSha`)를 담습니다. `stop`은 `CardHoldReason`을 `{ reason: <케이스 이름>, ...필드 }`로 바꾼 것입니다. 케이스 이름과 겹치는 필드(Yielded의 `reason`)는 `yieldReason`으로 옮겨 남깁니다: `{ reason: "Yielded", yieldReason: { type: "MissingPrerequisite", note } }`. `view: "summary"`(요약 뷰)는 카드에 number, id, title, status, dependsOn, risk, held, awaitingApproval, failures, notBefore, stop, commitSha만 남기고, 없거나 `"full"`이면 모든 필드를 답합니다. 최상위에 `goalInstanceId`(Goal 전이면 null), `goalBranch`(`goal-board/goal-branch.ts`의 `goalBranchOf`: worktree 모드이거나 프로젝트 저장소에 `refs/heads/ctx/goal/<id>`가 있으면 그 이름, 아니면 null), `stageOnly`가 붙습니다. `running`은 칸반으로 돌 때의 루프·결과·대상 브랜치·다른 Goal에 더해 `goalInstanceId`, `mode`, `goalBranch`, `plannerStalled`, `waitingOn`, `allHeld`, `merge`(`{ state, ...필드 }` 또는 null), `goalCheck`(`{ failure: { reason, ...필드 }, needsUser }` 또는 null)이며, `decisions`는 열린 판단입니다. 판단은 모델이 읽는 모양으로 바꿉니다: `{ request, card, kind, facts, factsChanged, choices }`(`kind`는 판단의 종류 이름이고 `_tag`는 싣지 않습니다). `approvals`는 `AppApi.approvals(conversation)`가 돌려주는 그 대화의 사용자 승인 대기 도구 호출 전체입니다: `{ id, requester, toolName, argumentsJson }`이고 `requester`는 `{ kind: "subagent", subagentId, name }` 또는 `{ kind: "external_agent", agent }`입니다.
  - `wait_goal_board({ conversation, timeoutMs?, waitForChange? })` — 폴링 대신 보드를 기다립니다(읽기 전용, `readOnlyHint`). 스냅샷은 `read_goal_board` full 답에 `overlay`(`{ status, specEntries }`: Overlay 상태와 페이지·규칙·ADR 항목 수)를 더한 것이고 답에 `reason`, `timedOut`이 붙습니다. 깨움 사유는 `wait-board.ts`의 순수 함수 `wakeReason`이 decision → approval → all_held → loop_stopped → planner_stalled → blocked → staged(`running === null`) → merged/completed/closed 순서로 고르고, 변경 비교는 `boardFingerprint`입니다. 기다림(`waitForBoard`)은 프로세스 안에서 `AppEvents.sessionStream(conversation)`을 구독해 `ready` 프레임과 `run-state`·`relayed-approvals`(·`all`) changed 프레임마다 스냅샷을 다시 읽습니다. 첫 읽기는 구독 뒤(`ready`)라 그 사이 변경을 놓치지 않습니다. `waitForChange` false면 사유가 있을 때 바로, true면 지문이 바뀔 때(사유 또는 `changed`) 답하고, `timeoutMs`(기본 30000, 100–120000)가 지나면 `Effect.timeoutOption`으로 끊고 `{ reason: "timeout", timedOut: true }`입니다. 구독 stream은 답·시간 초과·중단(MCP 요청 취소의 `mcpReq.signal`을 `Effect.runPromise`의 signal로 넘김) 때 함께 끝납니다. 이벤트 출처는 인자라 테스트는 가짜 stream과 TestClock을 씁니다.
  - `change_goal_board({ conversation, change })` — `BoardChange` 하나: 카드(`add`, `edit`, `move`, `hold`, `release`, `requeue`, `approve`, `cancel`, `transfer`)와 Plan·보드(`close`, `start`, `restart`, `recheck`, `retarget`, `wait`, `unwait`, `order`, `pause`, `resume`). `requeue`는 하나로 합쳐져 카드의 열린 판단이 RetryExhausted면 그 판단에 requeue로 답하고, 다른 판단이 있으면 `decision_pending`, 없으면 blocked 카드를 되돌립니다. `hold`·`release`는 칸반 전 draft·ready Plan의 backlog/ready 카드에도 되고, `start`는 ready Plan을 승인(Move run, stageOnly 지움)한 뒤 보드를 돌리며, `pause`·`resume`은 Goal을 멈추고 재개합니다. 답은 `{ changed, card, now, requested, other, board }`이고, 거절은 `{ error, card?, conversation? }`입니다.
  - `answer_goal_decision({ conversation, decision, choice })` — 열린 판단 하나에 답합니다(`goal-board`의 `answer`). `decision`은 요청 id, 카드, 또는 `goal`입니다. 답은 `{ answered, decision, card, now, board }`이고, 거절은 `{ error, decision?, choices? }`입니다. 판단은 묻는 것과 사실이 따로 있어 `change_goal_board`의 한 가지로 두지 않고 도구를 나눴습니다.
  - `find_memory({ query, folder, limit? })` — 그 프로젝트의 기억만 찾습니다(`crossProject: false`, 기본 8개, 최대 30개). 엔진의 `find_memory`처럼 reranker로 다시 줄 세웁니다(`rerank: true`). 답은 `MemorySearch.find`의 결과 그대로이고, 설명에 엔진 도구의 답 읽는 법(`tools/memory.ts`의 `findMemoryUse`)을 같이 싣습니다.
  - `read_evidence({ id, folder, offset? })` — 노드 원문 한 쪽과 출처, 기록된 정정·철회(`readStructuredEvidence`). 긴 원문은 `nextOffset`으로 넘기고, `find_memory`의 `matchedSpan.start`를 `offset`으로 주면 맞은 곳부터 읽습니다.
  - `trace_evidence({ id, folder })` — 노드를 원인까지 거슬러 갑니다: 도구 결과 → 도구 호출 → assistant 발언 → 그 발언이 답한 사용자 턴. 그 뒤의 정정·철회와 확인되지 않은 반박도 적습니다(`traceStructuredEvidence`).
  - `read_evidence`와 `trace_evidence`는 엔진 도구(`tools/memory.ts`의 `readEvidence`, `traceEvidence`)의 이름·설명·입력을 그대로 쓰고 `folder`만 더합니다. 노드가 없거나 다른 프로젝트의 것이면 `{ error: "not_found", id }`, 저장소를 읽지 못하면 `{ error: "memory_read_failed" }`입니다.
  - `list_wiki({ folder, conversation? })` — folder의 프로젝트(`projectOfFolder`) 위키 목록: `baseRevision`, 도메인 페이지(slug, title, 규칙 수), ADR(adrId, title, status), 단어사전 항목 수. 읽기 전용(`readOnlyHint`).
  - `read_wiki_page({ folder, kind: "domain" | "adr", slug, conversation? })` — 도메인 페이지 하나(규칙 포함) 또는 ADR 하나(`slug`에 adrId). 없으면 `{ error: "not_found", kind, slug }`.
  - `read_glossary({ folder, query?, conversation? })` — 단어사전. `query`는 domainTerm·codeTerm의 대소문자 무시 부분 일치입니다.
  - `save_project_terms({ folder, terms?, remove? })` — 사용자가 확인한 낱말과 뜻을 그 프로젝트의 용어 목록에 적거나 뺍니다. 엔진 대화의 `save_project_terms`와 같은 저장입니다(`ProjectTerms.save`). 목록이 넘치면 `{ error: "too_many_terms", detail }`입니다.
  - 세 위키 도구는 `Wiki.readView`의 유효 뷰를 돌려주고 `fromOverlay`로 Overlay가 바꾼 항목을 표시합니다. folder가 어떤 프로젝트에도 없으면 `{ error: "project_not_found", folder }`입니다. `conversation`이 있으면 `sessionState`로 Goal이 있는지 보고, 그 대화가 같은 프로젝트에 속할 때만 `workflow_goal_identities`의 goalInstanceId로 Overlay를 얹습니다. 그 밖에는 Base만 보이고, 다른 프로젝트의 데이터는 돌려주지 않습니다. 쓰기 도구는 없습니다.
  - `read_question_bundle({ conversation })` — Goal의 이해관계자 질문·번들·복사 텍스트(에이전트 가정은 `read_pre_release_briefing`에 포함).
  - `answer_stakeholder_question({ conversation, question, choiceId, note? })` — `question`은 questionId 또는 `#번호`. 응답을 기록하고 4-A 결과(confirmed_default, applied_pre_merge, reconciling, unapplied_post_merge와 suggestedGoal)를 돌려줍니다.
  - `read_pre_release_briefing({ conversation })` — 배포 전 브리핑(wikiDiff, questions, assumptions, canRelease).
  - `approve_wiki_overlay({ conversation, action: "approve" | "reopen" })` — Checkpoint ① 스펙 승인/재오픈. 인프로세스에서 `Wiki.approveOverlay`/`Wiki.reopenOverlay` 뒤 세션 `run-state` 발행과 `KanbanOrchestrator.poke`를 수행합니다.
  - `list_provider_accounts({ provider?, includeModels? })` — 구독 제공자(anthropic, openai)마다 `profiles`(id, label, selected), `quota`(`GET /api/accounts/quota`의 계정별 관측) 또는 실패 시 `quotaUnavailable: true`, `selectedModel`, 그리고 `includeModels: true`일 때 선택 가능한 `models`(실패 시 `modelsUnavailable: true`)를 답합니다. `provider`를 주지 않거나 `openai-compatible`이면 등록된 호환 엔드포인트 목록 `compatibleEndpoints`(id, label, selected, 선택적 `baseUrl`·`hasApiKey`·`registeredModels`, `includeModels` 시 `models`)와 `selectedCompatibleModel`도 답합니다. `roleSlots`는 planner·executor·verifier(`/api/settings/kanban`), skillRouter(`/api/settings/skill-router`), improvement(`/api/settings/improvement-model`)의 `model`, `accountMode`(`off` | `follows_selected_model` | `follows_provider_account` | `pinned_account` | `compatible_endpoint`), `inheritsSelectedAccount`입니다. 앱 API의 공개 답만 읽고 keychain·토큰·apiKey·자격 증명 파일은 읽지 않습니다.
  - `select_provider_account({ provider, account })` — `provider`(`anthropic`, `openai`, `openai-compatible`)의 활성 계정 또는 호환 엔드포인트만 전환하고 역할 슬롯은 건드리지 않습니다. `account`는 id, 아니면 대소문자 무시 label 하나로 고릅니다. 답은 그 제공자의 `list_provider_accounts` 결과입니다.
  - `set_model_selection({ target, conversation?, model })` — 타 에이전트가 SQLite나 `config.json`을 직접 건드리지 않고 전역 기본 모델(`default`), 개별 역할(`planner`, `executor`, `verifier`, `skillRouter`, `improvement`), 또는 특정 대화(`conversation`)의 모델·추론 강도·계정/엔드포인트 고정을 명시적으로 바꾸거나 초기화(`null`)합니다. 구독 계정·호환 엔드포인트 `account`는 id 또는 대소문자 무시 label로 고릅니다.
  - `read_engine_settings({ section? })` — `goals`(동시성), `memory`(컨텍스트 엔진·요약 시작 비율·recall·임베딩·모델 다운로드·해석 실패 수·대화 가져오기), `tools`(Kagi 상태·이미지 설정), `improvements`(스캔 상태·마지막 스캔의 저장소별 리포트 파일 경로와 항목 제목)를 읽습니다. 프로젝트 순서는 `list_projects`, 역할 슬롯은 `list_provider_accounts`에서 읽습니다(비밀 없음, `JsonTaggedUnion`은 `type`으로 인코딩).
  - `update_engine_settings({ change })` — `concurrency`, `project_order`, `summary_start`, `recall`, `embedding_mode`, `check_webgpu`, `retry_model_download`, `retry_interpretation`, `imports`, `kagi`(키 등록/삭제 제외, on/off만), `image_generation`, `cross_provider_media`, `improvement_scan`을 앱 API로 갱신합니다.
  - `list_projects({ folder?, includeHidden? })` — 등록된 프로젝트를 Goal 스케줄러가 처리하는 순서로 읽습니다. 프로젝트마다 `id`, `name`, `root`, 순서 위치 `order`(순서에 없으면 생략), 숨긴 프로젝트에만 `hidden: true`를 돌려줍니다.
  - `read_project({ project } | { folder })` — 프로젝트 하나의 권한 모드, `crossRecallExcluded`, `hiddenAt`, `folderMissing`, `protectedBranches`, `goalOrder`를 읽습니다. `project`는 id나 다른 프로젝트와 겹치지 않는 이름입니다.
  - `configure_project({ action: "register" | "update", ... })` — 폴더를 프로젝트로 등록하거나(`project_rejected`의 `reason` 유지), 권한 모드·`crossRecallExcluded`·`hidden`·`protectedBranches`를 바꿉니다.
  - `configure_compatible_endpoint({ change })` — API 키를 받거나 돌려주지 않고 호환 엔드포인트 추가/URL 갱신(저장된 키 유지)/이름 변경/삭제, 구독·호환 계정 이름 변경, 모델 탐색(`discover_models`), 모델 등록/수정(`save_model`)·삭제(`remove_model`)·테스트(`test_model`)를 수행합니다.
  - `read_goal_agents({ conversation, subagent?, card?, limit?, before? })` — Goal 대화의 서브에이전트 목록, 카드 필터·`cardFolder`(worktree 경로/브랜치), 서브에이전트 트랜스크립트 요약(도구 상태 포함, 원시 인자/결과 제외)을 읽습니다.
  - `control_goal_session({ conversation, command })` — `answer_approval`, `message_subagent`, `enqueue_message`, `read_queue`, `remove_queued`, `set_permission_mode`(null로 프로젝트 상속 복원), `read_skills`, `set_disabled_skills`, `rename`, `cancel_run`, `compact`를 앱 API로 실행합니다.
  - 입출력에 `_tag`를 싣지 않습니다.

- `engineMcpToken(storageRoot)` / `mcpTokenFile(storageRoot)` — 토큰을 읽거나 처음에 만들고, 파일 위치 `<storage>/mcp-token`을 돌려줍니다(`token.ts`).
- `skills/context-agent-goals/SKILL.md` — 다른 에이전트가 읽는 skill(영어). 앱이 설치하지 않습니다. 사용자가 에이전트의 skill 폴더(Claude는 `~/.claude/skills`, Codex는 `~/.codex/skills`)에 이 폴더를 링크합니다.
- 하위 디렉터리: `skills/`

## Invariants

- 요청은 MCP가 읽기 전에 세 가지를 거칩니다. `Host`가 loopback 이름(`localhost`, `127.0.0.1`, `[::1]`)이 아니면 403(DNS rebinding 막기), 브라우저가 보낸 `Origin`이 loopback이 아니면 403(다른 사이트 막기), `Authorization: Bearer <token>`이 없거나 다르면 401(`WWW-Authenticate: Bearer realm="context-agent"`)입니다. 앱을 `--broadcast`로 열어도 이 창구는 loopback Host에만 답합니다.
- 토큰은 32바이트 난수의 hex 64자입니다. 앱이 시작할 때(`apps/agent/server/main.ts`) 한 번 만들고 그 뒤로 같은 것을 씁니다. 파일은 0600, 저장소 폴더는 0700입니다. 손으로 만든 파일도 0600으로 고칩니다. 토큰을 바꾸려면 파일을 지우고 앱을 다시 켭니다. 토큰은 로그나 답에 싣지 않습니다. 비교는 처음 다른 자리에 따라 시간이 달라지지 않게 합니다.
- 창구는 요청마다 새 `McpServer`를 만듭니다(SDK의 `createMcpHandler`). 2026-07-28 판과 2025년 판(상태 없는 처리) 요청을 모두 받습니다. 세션을 두지 않습니다.
- 보드 변경은 사람이 보드에서 한 변경과 같습니다. 앱이 작성자를 사람(`User`)으로 적고, 페이지와 브리지에 `run-state`로 알립니다. 카드의 열이 허락하지 않는 변경은 앱이 거절하고, 도구는 그 코드를 `isError` 답으로 돌려줍니다.
- 앱의 거절이나 앱에 닿지 못한 것은 `{ error: <코드> }`입니다. 도구가 예상하지 못한 실패는 로그에 남기고 `{ error: "internal_error" }`로만 답합니다.
- 기억 도구는 `folder`의 프로젝트만 읽습니다. 다른 프로젝트의 기억은 이 창구로 나가지 않습니다.
- 기억 도구는 실행에 묶이지 않은 읽기 묶음(`find_memory`·`read_evidence`·`trace_evidence`, BTW와 같음)입니다. `read_tool_result`는 부른 run의 대화에 저장된 도구 결과를 읽는 도구라 내놓지 않습니다. MCP 클라이언트에게는 엔진 대화가 없고, 기억에 남은 도구 결과 노드는 `read_evidence`로 읽습니다. 어떤 엔진 도구를 왜 내놓지 않는지는 `docs/decisions.md`의 "엔진 MCP 창구가 기억의 원문과 출처도 읽는다 (2026-12-12)"에 있습니다.

## Side Effects

- 파일 시스템: `<storage>/mcp-token`을 읽고, 없거나 형식이 틀리면 씁니다(0600). 도구의 `folder`를 `realPath`로 풀고, worktree인지 보려고 그 폴더의 `.git` 파일을 읽습니다.
- 네트워크: 앱 API(`GoalBoardApi`와 `/api/projects`, `/api/projects/:id/boards`, `/api/sessions/:id`, `/api/version`)를 부릅니다. 앱 안에서는 프로세스 안의 호출입니다.
- 기억: `MemorySearch.find`, `readStructuredEvidence`, `traceStructuredEvidence`로 읽기만 합니다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp test run tests/agents/engine-mcp.test.ts` (`packages/memory-agent`에서)
- Run: `vp test src/engine-mcp/wait-board.test.ts` (`packages/memory-agent`에서)
