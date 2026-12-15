# subagents

## Overview

`packages/memory-agent/src/subagents`는 부모 에이전트 run이 하위 에이전트에게 일을 맡기는 기능(R18)을 구현한다. 하위 에이전트는 일회성일 수도 있고, 세션 안에서 자기 대화를 유지하는 이름 붙은 helper일 수도 있다. 하위 에이전트는 중첩되지 않는다.

`subagents.ts`의 `Subagents` 서비스는 부모 모델에게 `run_subagent`, `resume_subagent`, `get_subagent_reports` 도구를 제공한다. 자식에게만 주는 도구는 없다. 이 서비스는 자식 run을 백그라운드 fiber로 `runChat`에 돌리고, 그 상태를 SQLite `subagents` 표와 Work Trace(task/attempt)에 기록한다. 자식의 대화는 부모 세션 아래의 세션(`sessions.parent_session_id`)이고, 메시지와 도구 결과는 메인 대화처럼 그 세션의 기억 node가 된다. `role.ts`는 자식에게서 부모 전용 도구를 걸러 내고, `subagent-state.ts`는 채팅 화면(브라우저)이 쓰는 상태 타입을 정의한다.

이 서비스는 `packages/memory-agent/src/layers.ts`의 `memoryAgentLayerBody`, `packages/memory-agent/src/kanban/subagent-card-agent.ts`, `packages/memory-agent/eval/live-delegation.ts`가 사용한다.

## Interface

- `Subagents` — `Context.Service`이며 `Subagents.layer`가 `make`(Effect.gen)로 만든다. 하위 에이전트 도구 묶음과 실행 관리를 제공하고, 의존 서비스는 SqlClient, AppEvents, ActiveProvider, ApiUsage, PermissionClassifier, PermissionReviews, RelayedApprovals, WorkTraceStore, CodeTools, CutCallChecks, RunStore, MessageQueue, QueueDelivery, SecureRandom.SecureRandom이다.
- `subagentToolNames` — 부모 쪽 도구 이름 상수 `["run_subagent", "resume_subagent", "get_subagent_reports"] as const`.
- `subagentInstructions` — 부모 모델에게 위임 규칙(백그라운드 실행, polling 금지, 보고서는 사용자 승인이 아님 등)을 알리는 시스템 프롬프트 문자열.
- `childInstructions` — `EffectFunction.dual(2)`로 만든 함수. `(name, instructions)`를 받아 자식 에이전트의 자기소개 프롬프트를 만든다.
- `SubagentOperationFailed` — `Schema.TaggedError`이며 필드는 `operation: "store"`, `cause: Defect`.
- `childFailureOf` — 자식 run의 `RUN_ERROR` code로 보고서의 실패 이유(`AttemptFailureReason`)를 정한다.
- `subagentThreadId` — `` (subagentId) => `subagent-${subagentId}` ``로 자식 대화 thread id를 만든다.
- `SubagentBinding` — subagent 도구 호출이 속한 부모 run 정보(project, sessionId, runId, selection, abortSignal, tools, systemPrompts, approvalTools, origin, refuseToolCall). `origin`은 자식 지시가 부모의 subagent 호출이 아닌 곳에서 올 때의 출처 node다(카드 에이전트와 검증자의 Plan 버전 node). `refuseToolCall`은 채팅 부모가 물려주는 워크플로 호출 거절 검사다(보드 카드 run에는 없다).
- `SubagentReceipt` — 도구 호출이 부모 모델에게 돌려주는 receipt(status, subagentId, agent, taskId, attemptId, delivery).
- `SubagentReport` — `get_subagent_reports`가 돌려주는 보고서 union 타입이며 `SubagentReceipt`와 `SubagentStatus`를 기반으로 한다. 답이 있는 보고서는 자식 세션의 진행 메모(`memo`, `memoView` 모양)도 담는다.
- `childRunTools` (`role.ts`) — `RunTool` 배열에서 부모 전용 도구(`start_new_goal`, `update_goal`, `edit_goal`, `update_plan`, `edit_plan`, `close_plan`, `delegate_to_agent`, `cancel_background_task`, `get_background_result`, `update_memo`)를 뺀다. 부모의 `update_memo`는 부모 세션의 메모를 쓰므로, 자식은 자기 세션에 묶인 `update_memo`를 따로 받는다.
- `SubagentStatus` (`subagent-state.ts`) — `"running" | "completed" | "failed" | "cancelled" | "interrupted"` Schema.
- `SubagentView` (`subagent-state.ts`) — 하위 에이전트 하나의 상태와 마지막 task·답 Schema(id, name(일회성이면 null), status, lastTask, lastAnswer, error, createdAt, updatedAt, board). 에이전트 하나의 대화 기록 응답(`GET /api/sessions/:session/subagents/:subagent`의 `subagent`)이 이것이고, Work Trace 상세의 "마지막 답"이 읽는다. `board`는 칸반 보드가 띄운 에이전트일 때 `BoardAgent`(goalInstanceId, cardId(Goal 자체의 에이전트면 null), role)이고, 채팅 turn이 띄운 에이전트이면 null이다. 화면이 이름을 해석하지 않도록 서버가 채운다.
- `SubagentStatusView` / `TitledBoardAgent` (`subagent-state.ts`) — task와 answer가 없는 상태 Schema(id, name, status, error, createdAt, updatedAt, board). `board`는 `BoardAgent`에 카드 제목 `cardTitle`을 더한 것이다. 카드가 대화의 지금 Goal의 것이고 Plan에 있을 때만 제목이 있고, Goal 자체의 에이전트, Plan에서 빠진 카드, 앞선 Goal의 카드는 null이다(카드 id는 Plan이 정하므로 앞선 Goal의 카드와 겹칠 수 있다). 제목은 `AgentChat.subagentStatuses`가 Plan에서 채운다.
- `Subagents.statuses(sessionId, ids)` — 세션의 자식이 어디까지 왔는지만(id, name, status, error, createdAt, updatedAt, board) 오래된 것부터 읽는다. task와 answer 컬럼은 읽지 않는다. `ids`가 some이면 그 자식만 읽고, 세션에 없는 id는 빠진다. 화면이 읽는 `GET /api/sessions/:session/subagents/status`(`AgentChat.subagentStatuses`)와 멈춤이 돌고 있는 자식을 찾는 곳이 쓴다.
- `Subagents.followRun(subagentId, runId, offset)` — 자식 run 하나의 run 로그(`RunLog`)를 `offset` 뒤부터 따라 읽는다. 채팅의 run을 따라 읽는 것과 같은 모양이다. run이 그 자식의 것(thread `subagent-<id>`)이 아니면 none이고, 로그의 offset이 아니면 `RunLogFailed`(`invalid_offset`)로 실패한다. 세션에 그 자식이 있는지는 부르는 쪽(`AgentChat.subagentRunEvents`)이 `find`로 본다.
- `Subagents.find(sessionId, subagentId)` / `message(subagentId, text)` — 자식 하나(task와 answer까지, `SubagentView`), 사람이 실행 중인 자식에게 보내는 글. task와 answer를 담는 목록은 없다(2026-12-07에 지웠다). 목록은 `statuses`로 읽고 본문은 자식 하나씩 읽는다. `message`는 자식의 attempt가 돌거나 돌 차례를 기다리는 동안만 자식 세션의 대기열(`MessageQueue`)에 넣고, 아니면 none이다. 끝난 자식에게 보낸 글을 어떻게 할지는 `AgentChat.messageSubagent`가 정한다.
- `endedBeforeReading` — 자식이 읽기 전에 끝나 실패한 글의 `failure` 값 `"agent_ended"`.
- `SubagentMessageSent` (`subagent-state.ts`) — 사람이 서브에이전트에게 보낸 글이 어떻게 됐는지: `Queued`(대기열에 들어감), `CardReopened`(끝난 카드 실행 에이전트의 카드를 다시 엶), `SentToPlanner`(다시 열 수 없는 카드라 대화의 계획자에게 넘김).
- `BoardAgent` / `BoardAgentRole` (`subagent-state.ts`) — 보드 에이전트의 Goal과 역할 Schema. 역할은 `card`(카드 작업), `card_verify`(카드 검증), `goal_verify`(Goal 브랜치 검증), `outcome_verify`(outcome 하나의 판정), `goal_merge`(사용자 브랜치와의 충돌 해결)다.
- 내부 모델 도구 정의(export 아님) — `run_subagent`(task, agent, instructions, ownership, acceptanceCriteria), `resume_subagent`(taskId, expectedAttemptId), `get_subagent_reports`(attempts 1~100).
- 하위 디렉터리 없음.

## Invariants

- `subagent-state.ts`는 브라우저에서 import해도 안전해야 한다(파일 주석). 이 파일에 서버 전용 의존성을 넣지 않는다.
- 하위 에이전트는 중첩되지 않는다(`Subagents` doc: "never nested", `run_subagent` 설명: "it cannot start subagents"). `childRunTools`는 `delegate_to_agent` 등 부모 전용 도구를 자식에게서 제거한다. 세션 Goal, Plan, workflow 진행, 최종 답은 부모가 맡는다.
- 자식은 부모와 같은 model, project, tools, permissions를 쓴다. 위임으로 권한이 넓어지지 않는다. 부모 에이전트의 task 메시지는 사용자 승인이 아니므로 위험한 동작은 평소대로 approval을 거친다. 자식의 승인 대상 호출은 부모 페이지로 relay되어 묻는다. 도구의 `CallPlan`이 `WithoutApproval`로 정한 호출은 relay하지 않는다.
- 자식 요청은 메인 대화와 같은 `compactionHook`을 거친다. 예산은 같은 모델 창 예산에 입력 상한 `subagentInputTokens`(120,000)를 더한 `subagentBudgetFor`다. 그래서 대화 compaction의 기준이 바뀌면 자식도 같이 바뀐다. 근거도 대화와 같이 자식 세션의 node다(`nodes.toolResultIds`). 뺀 도구 결과는 `read_evidence`/`read_tool_result`로 다시 읽는 pointer가 되고, 아직 node로 기록되지 않은 결과는 대화와 같이 다시 읽을 곳이 없어 빼지 않는다. 자식에게는 모델 handoff가 없다. `/compact` 기록도 쌓이지 않는다. 뺀 부분은 대화와 같이 자식 세션의 요약에 이어 쓰고, 같은 모델의 가장 싼 강도로 요청해 `summary` usage로 기록한다. 앞 요청에 새 메시지만 붙이는 것도 대화와 같지만, 자식은 `LastRequests`를 넘기지 않으므로 run 안에서만 이어 붙인다. 모델 입력만 바꾸고 저장된 자식 transcript는 바꾸지 않는다. compaction 다음에는 대화와 같이 `modelImagesHook`이 도구가 돌려준 첨부 URL 이미지를 data 이미지로 바꿔 보낸다. 카드 에이전트도 이 실행 경로를 쓰므로 MCP 이미지를 이미지로 본다.
- 자식은 named helper와 카드 에이전트까지 모두 prompt cache를 `short`(5분)로 둔다. 자식의 step은 몇 초 간격으로 이어진다. 한 주 동안 자식의 step 사이 4,529번 중 5분을 넘은 것은 9번이었다(docs/decisions.md, 2026-12-08). Anthropic은 1시간 캐시 쓰기를 기본 입력의 2배, 5분 쓰기를 1.25배로 받으므로, 다시 읽지 않을 앞부분을 1시간으로 쓰면 그만큼 더 든다. `none`은 쓰지 않는다. 자식이 한 번의 호출로 끝날지 실행 전에 알 수 없고, 두 번째 턴부터는 캐시 읽기(0.1배)가 다시 보내기(1배)보다 싸다.
- 실패한 자식 보고서의 이유는 `RUN_ERROR` code로만 정한다. `repeated_tool_call`은 `RepeatedToolCall`, `context_limit_exceeded`는 `ContextLimitExceeded`, `server_restarted`는 `ServerRestarted`, 바깥 원인 code(`cutFromOutside`: provider에 닿지 못함·응답 중 끊김·5xx·요청 한도)는 그 code를 가진 `ProviderUnavailable { code }`, 그 밖의 code는 `ModelRunError`다. run의 텍스트는 provider 본문을 담을 수 있어 읽지 않는다. 부모는 `ContextLimitExceeded`를 보면 남은 일을 작게 나눠 다시 맡긴다(`subagentInstructions`).
- 입력 제약이 있다. `agent` 이름은 `/^[A-Za-z0-9_-]{1,40}$/`, `attempts`는 1~100개, `offset`은 0 이상 정수이고 기본값은 0이다. named helper의 `instructions`는 이전 값을 대체하고, 생략하면 기존 값을 유지한다.
- `resume_subagent`는 최신 failed 또는 interrupted attempt(`expectedAttemptId`)만 재시도한다. 사람에게 묻지 않고 새 attempt를 띄운다. 완료된 tool 호출도, 끝나지 않은 tool 호출도 다시 실행하지 않는다. 끝나지 않은 호출은 새 attempt의 아이가 알림으로 받아 스스로 확인한다. 이전 approval은 이어지지 않는다.
- `SubagentRow` status literal 집합은 `SubagentStatus`와 같아야 한다. 이 행은 `subagents` 표 컬럼(id, session_id, name, instructions, status, parent_run_id, last_task, last_answer, error, ...)을 decode한다.
- view의 `board`는 행의 `parent_run_id`(에이전트가 마지막으로 돈 run)와 이름으로 정한다(`kanban/board-run.ts`의 `boardAgentOf`). run id가 보드의 것(`kanban:`)이 아니면 이름이 `card-…`이어도 null이다. 보드가 에이전트 이름을 바꾸면 `boardAgentOf`의 이름 표도 함께 바꾼다.
- 서비스가 시작될 때(`make`) `subagents` 표의 running 행을 `interrupted`로 바꾼다.
- 서비스가 끝날 때(종료 신호) 대화가 띄운 자식은 attempt와 행을 고치지 않고 남긴다. 다음 시작에서 `WorkTraceStore.recoveredAttempts`가 그 attempt를 정리하고, `AgentChat`이 대화마다 binding을 만들어 `continueAfterRestart`로 같은 작업의 새 attempt를 띄운다. 보드 run의 자식은 `cancelled`로 적는다.
- 대화가 띄운 자식의 run이 바깥 원인(`cutFromOutside`)으로 끝나면, 그 attempt가 서버가 스스로 연 attempt(run의 `continues_cut`)가 아니거나 run이 단계를 하나 이상 저장했으면(`retriedAfter`) 부모에게 알리지 않고 `continueCut`이 같은 작업의 새 attempt를 연다. 새 attempt는 `queued`로 바로 적히고 058과 같은 대기(`providerRetryLimits`, 2초 ±20%) 뒤에 돈다. 알리지 않는 실패 기록과 새 attempt는 한 transaction으로 함께 적히므로 그 사이의 강제 종료는 둘 다 남기지 않고, 다음 시작이 옛 attempt를 이어 간다. 실패를 적기 전에 종료 신호가 오면 아무것도 적지 않아 다음 시작이 이어 가고, 사람의 멈춤이 오면 실패를 부모에게 알린다. 새 attempt를 적는 사이에 온 사람의 멈춤은 그 attempt를 `cancelled`로 끝낸다. 대기 중의 재시작은 이 attempt를 끊긴 것으로 보고 다음 시작이 이어 간다. 서버가 연 attempt가 단계를 하나도 저장하지 못하고 또 끊기면 그때 실패로 부모에게 알린다. 재시작 길(`continueAfterRestart`)도 같은 규칙이다(`madeProgress`). run을 시작하지 못한 attempt는 이어 가고, 단계 없이 끊긴 서버의 attempt는 이어 가지 않고 부모에게 `interrupted`로 알린다. 보드 run의 자식은 보드가 정하므로 다시 돌리지 않는다(`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다", 계획 059).
- 같은 이름의 helper 메시지는 `keyedSerialLimit`로 직렬화한다. 직렬화 해제는 자식 run의 실제 결과 시점에 해야 하며, Effect interruption만으로 해제하면 다음 메시지가 겹친다.
- 자식 thread id 형식은 `subagent-${subagentId}`이고 테스트도 이 형식에 의존한다. 자식 세션의 id도 같다. 첫 run 전에 부모 세션의 project로 `sessions` 행을 만든다(`parent_session_id` = 부모).
- 자식 세션의 `user` node는 사람이 그 자식에게 직접 보낸 글뿐이다(docs/decisions.md 2026-11-13). 지시는 사용자가 아니라 부모의 말이라, `user` node면 사용자 말을 정정·철회할 권한이 생긴다.
- 사람이 실행 중인 자식에게 보낸 글은 채팅의 대기열과 같은 `QueueDelivery` hook으로 도구 호출이 돌아온 직후 다음 모델 단계 전에 사용자 turn으로 들어간다. attempt가 시작할 때 받기를 열고, run이 끝나 결과를 알리기 전에 닫는다. 닫을 때 그 자식의 다른 attempt가 열려 있지 않으면 읽지 않은 글을 `failed`(`agent_ended`)로 바꾼다. 받기 확인과 대기열 추가, 닫기와 실패 처리는 같은 `SynchronizedRef` 잠금 안에서 하므로 닫힌 뒤에 들어오는 글은 없다.
- 자식 run이 시작되면(run 기록이 running이 된 뒤, `started` hook) 부모 세션에 `subagent-progress`를 바로 한 번 알린다. 따라 읽는 화면이 첫 단계가 저장되기 전에 대화 기록의 `activeRun`을 읽게 하려는 것이다. 자식이 단계를 저장하면 1초 뒤에 부모 세션에 `subagent-progress`를 한 번 알린다. 그 1초 사이의 단계는 그 한 번에 묶인다. 목록은 바뀌지 않으므로 `subagents`를 쓰지 않는다. 그러면 목록을 읽는 화면이 1초마다 다시 읽는다. 자식의 assistant node는 지시가 나온 node에 `reply` edge를 잇는다. 채팅 자식은 attempt를 시작한 부모의 `run_subagent`/`resume_subagent` 호출 node(`agent_invocations.parent_tool_call_id`)다. 부모는 step이 끝날 때 기록하므로 잠깐(100ms 간격 10번) 다시 찾고, 없으면 edge 없이 남긴다. 카드 에이전트와 검증자는 `SubagentBinding.origin`의 Plan 버전 node다.
- 자식은 자기 세션의 진행 메모(`ProgressMemos`)를 `update_memo`로 쓰고, 그 메모는 대화처럼 compaction 다음에 요청 끝에 붙는다. 보고서는 답과 함께 그 메모를 부모에게 돌려준다.
- 자식은 부모 run의 기억 도구를 그대로 받는다. `read_tool_result`는 세션 트리(부모와 자식들)의 결과를 열므로 자식은 자기 결과를, 부모는 자식 결과를 연다.

## Side Effects

- SQLite `subagents` 표를 다룬다. 시작 시 running 행을 `UPDATE ... status = 'interrupted'`로 바꾼다. `INSERT INTO subagents`로 행을 만들고, status, instructions, last_answer, error, updated_at을 `UPDATE`한다. `SELECT`는 session_id에 name 또는 id를 더해 조회하고, 목록은 `created_at, rowid` 순으로 가져온다.
- `WorkTraceStore`에 task, attempt, event를 기록한다. 실행 중에는 `trace.keepAlive(handle)` heartbeat를 scoped fiber로 fork한다. attempt 종료 event로 `attempt_completed`, `attempt_cancelled`, `attempt_failed`를 쓰고, `write_file`/`edit_file` 결과(path, sha256)를 `ArtifactLocator`로 다룬다.
- SQLite `sessions`에 자식 세션 행을 INSERT한다(있으면 그대로). `Recorder` hook이 자식 세션에 assistant·tool_call·tool_result node와 구조 edge를 쓴다. 출처를 찾으려고 `agent_invocations`를 SELECT한다.
- `RunStore`(`finishedRun`)에 자식 run을 저장한다. `AppEvents.publishSession`으로 세션 이벤트를 발행한다.
- 자식 run의 AG-UI 이벤트를 메모리 run 로그(`memoryRunLogs`, 채팅의 것과 같은 모양)에 남긴다. 로그는 run 시작에 열리고 `run.accepted` 표시로 시작하며 run이 끝나면 닫힌다. 끝난 로그는 5분 남는다. 로그에 쓰지 못해도 자식은 멈추지 않고 경고만 남긴다. 화면은 단계가 저장되기 전의 글과 도구 호출을 이 로그로 본다(`followRun`). 재시작하면 로그는 없어진다.
- 자식 모델 run은 `runChat`과 `ActiveProvider`를 통해 LLM provider를 호출한다(네트워크). `ApiUsage` hook으로 사용량 ledger를 기록한다.
- 자식 tool 호출은 `runTool`과 `CodeTools`를 통해 공유 workspace의 파일을 읽고 쓸 수 있다. 권한은 `PermissionClassifier`, `PermissionReviews`, `RelayedApprovals`(`ApprovalRequester`)를 거친다.
- `Subagents.toolsFor`는 도구만 돌려준다. 끊긴 자식을 다시 시도하는 것은 부모 모델의 `resume_subagent`와 서버 재시작 뒤의 이어 가기다. 상태 알림을 대화에 넣는 일은 `agent/task-notifications.ts`가 백그라운드 작업의 끝과 함께 맡는다.
- 동시성 자원으로 `FiberMap`(activeChildren)을 쓰고, 자식 fiber를 `Effect.forkScoped`/`Effect.forkIn`으로 백그라운드 실행하며 `Deferred`로 결과를 기다린다. `PubSub.unbounded` completions 채널에는 sessionId로 완료 알림을 publish한다. 취소 경로에는 `AbortSignal`과 `Effect.interrupt`가 있다.
- `Clock.currentTimeMillis`로 시각을 읽고, `SecureRandom.SecureRandom`으로 id를 생성한다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
