# work-trace

## Overview

`work-trace`는 하위 에이전트의 작업(Task), 호출(Invocation), 물리적 실행 시도(Attempt), 실행 이벤트, heartbeat, 부모 알림, 보관·삭제 lifecycle을 기록하는 계층이다. `contracts.ts`는 상태 literal, 실패 사유 TaggedUnion, attempt 상태 전이 표를 Effect Schema로 정의한다. `store.ts`는 `SqlClient` 기반 Effect 서비스 `WorkTraceStore`이다. 기록은 엔진이 쓴다. 재시작 뒤 끊긴 하위 에이전트를 되살리고, 결과를 부모 대화에 알리고, 대화를 보관하거나 지울 때 읽는다. 화면에 trace를 보여 주는 API는 없다.

## Interface

- `WorkTraceStore` — `Context.Service` 태그. `WorkTraceStore.layer`는 `SqlClient`를 요구한다
- attempt 메서드 — `startAttempt`, `transitionAttempt`, `attemptReport`, `recoveredAttempts`
- heartbeat 메서드 — `beat`, `keepAlive`. 서브에이전트는 도구 호출의 시작과 끝을 `beat`의 `Running X` / `Finished X`로 남긴다. 끝나지 않은 호출은 `run_tool_calls`(loop)에만 남는다
- task 조회 메서드 — `tasks`, `activeTasks`, `statusOfTask`
- 부모 알림 메서드 — `notifyParent`, `holdParentNotifications`, `resumeParentNotifications`, `parentNotificationsHeld`. `notifyParent`는 task의 상태 알림을 `orchestrator_notifications`에 넣는다(보낸 쪽은 task, payload의 태그는 `TaskStatus`)
- resume·lifecycle 메서드 — `claimResume`, `requestSessionLifecycle`, `finalizeSessionLifecycle`, `requestTaskLifecycle`, `finalizeTaskLifecycle`, `pendingSessionDeletes`, `recoverLifecycleOperations`
- `WorkTraceRejected` — store가 거부한 쓰기 TaggedError. reason은 `origin_missing`, `invalid_transition`, `attempt_not_found`다
- `heartbeatIntervalMs` / `heartbeatLostMs` — live attempt는 10초마다 beat한다. 60초 동안 beat가 없으면 lost로 본다
- `TaskStatusChange` / `TaskStatusNotification` (`task-status.ts`) — `orchestrator_notifications`에 두는 상태 변화 payload와, 그 payload에 알림의 id를 붙인 타입
- `LifecycleIntent` / `LifecycleResult` — 보관·복원·삭제 의도와, 페이지가 읽는 수명주기 결과(`completed`·`waiting_for_stop`·`blocked`)의 Schema다(`contracts.ts`). 앱 API 계약과 브라우저 번들이 쓴다

## Invariants

- attempt 상태 전이는 `contracts.ts`의 `attemptTransitions` 표를 따른다. terminal 상태(interrupted·completed·failed·cancelled)는 어디로도 가지 않는다. 어기면 `invalid_transition`으로 거부한다.
- resume은 새 attempt를 만든다. retry가 안전한지는 attempt status가 아니라 run event로 판단한다(`AttemptStatus` 주석).
- 실패는 정해진 코드와 안전한 필드만 저장한다. provider 응답 본문, 명령 출력, 경로는 저장하지 않는다. 보고에는 `attemptFailureCode`로 case 이름만 쓰고 필드는 쓰지 않는다.
- `RunEventKind`에는 lifecycle 변화만 담는다. attempt의 현재 위치는 이벤트가 아니라 heartbeat에 둔다.
- `failure`와 `payload` 컬럼은 JSON 문자열이다. 저장 형식을 바꾸면 이미 저장된 행을 decode할 수 있어야 한다.
- `work_artifacts`에는 더 이상 쓰지 않는다. 0.11.4까지가 쓴 행이 남아 있으므로 삭제는 그 행의 locator를 계속 비운다.
- `WorkTraceRejected.message`는 모델에 보여도 안전한 문구여야 한다.

## Side Effects

- SQLite 읽기·쓰기(`effect/sql` `SqlClient`): task, invocation, attempt, run event, heartbeat, 부모 알림, lifecycle operation을 다룬다.
- 대화 삭제는 그 대화의 하위 에이전트 세션(`sessions.parent_session_id`)과 그 node·`session_summaries`도 같이 지운다. 그 대화에서 갈라 낸 대화(`session_forks`)는 지운 대화의 원본을 가리키도록 옮기고(지점은 둘 중 앞선 것), 지운 대화에 원본이 없으면 그 행을 지운다. 그 대화의 `queued_message_attachments`, thread별 `chat_metadata`, `workflow_executions`(목록 포함), `session_summaries`, `background_tasks`를 지운다. 그 대화의 Work Trace(task 묘비, attempt, invocation, 이벤트, 산출물, 알림, task lifecycle operation과 영수증)도 지운다. 남는 것은 대화 자신의 lifecycle operation과 개수만 담은 영수증이다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
