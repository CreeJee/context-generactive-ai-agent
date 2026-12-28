# sessions

## Overview

`sessions` 디렉터리는 프로젝트 안의 대화(세션) 레코드를 SQLite `sessions` 테이블에 만들고, 조회하고, 보관(archive)하는 `Sessions` Effect 서비스를 담는다. `title.ts`는 첫 사용자 메시지로 제목을 만든다. `Sessions`는 `Projects` 서비스와 `SqlClient`에 기대며, 라우터와 워커가 세션 생성, 가져오기(import), 소유권 검사에 쓴다.

## Interface

- `Session` — 세션 Schema.Struct(id, projectId, title, createdAt, agent, archivedAt, importedFrom, worktreePath, branch, model)와 같은 이름의 타입. `model`은 대화가 자기 모델로 가진 `ModelSelection`이고, null이면 앱의 선택된 모델을 따른다. 앱 API 계약이 쓰므로 `contracts.ts`에 두고 `sessions.ts`가 다시 내보낸다
- `SessionOrigin` — 대화가 실행된 worktreePath·branch(둘 다 nullable) 인터페이스
- `ImportedTranscript` — 대화를 옮겨 온 다른 도구 transcript의 source·externalId 인터페이스
- `SessionNotFound` — id를 가진 Schema.TaggedError, get·setArchived가 행이 없을 때 실패로 냄
- `Sessions` — Context.Service("memory-agent/sessions/sessions"); `Sessions.layer`는 NodeCrypto.layer와 `Checkouts.layer`를 제공하고 SqlClient·Projects를 요구
- `Sessions.get(id)` — id로 세션 조회, 없으면 SessionNotFound, 제목 없으면 첫 메시지로 채움
- `Sessions.create(projectId, title?, agent?, model?, permissionMode?, worktreePath?)` — 프로젝트 존재 확인(ProjectNotFound) 뒤 UUIDv4 id·현재 ISO 시각으로 INSERT. `model`을 주면 `model_selection` 열에 JSON으로 적고, 주지 않으면 null이다. `worktreePath`를 주면 그 폴더가 프로젝트 저장소의 다른 checkout인지 git에 물어(`imports/checkouts.ts`의 `Checkouts.projectCheckout`) 실제 경로와 거기 checkout된 브랜치를 적는다. 프로젝트 폴더 자신이면 둘 다 null로 적고, 그 밖의 폴더면 `SessionFolderRejected`로 실패한다
- `SessionForks` (`fork.ts`) — 대화를 고른 메시지에서 갈라 새 대화로 잇는 서비스(docs/decisions.md "대화를 고른 지점에서 갈라 새 대화로 잇는다"). `fork(sourceId, { throughMessageId?, worktreePath? })`는 원본의 프로젝트에 원본의 제목, 모델, 권한 모드로 새 대화를 만들고(`worktreePath`가 없으면 원본의 폴더), 고른 메시지의 run 끝까지의 메시지, 끝이 그 안에 있는 요약, `/compact`와 모델 전환의 metadata를 복사하고, `session_forks`에 원본과 이어받는 마지막 node seq를 적는다. 메시지를 고르지 않으면 전체를 복사한다. 실패는 `SessionNotFound`, `ForkPointNotFound`(그 id의 메시지가 없음), `ExternalAgentFork`(외부 ACP 에이전트의 대화), `SessionFolderRejected`다. `forkCut(messages, throughMessageId)`(dual)는 복사할 메시지 수를 준다
- `SessionFolderRejected` — path를 가진 Schema.TaggedError. 새 대화가 돌겠다고 한 폴더가 프로젝트 저장소의 checkout이 아닐 때 `create`가 낸다
- `sessionFolder(session)` (`contracts.ts`) — 대화의 run이 도는 폴더가 프로젝트 폴더와 다를 때 그 폴더, 아니면 null. 옮겨 온 대화(`importedFrom`이 있는 것)는 여기서 늘 null이다. 그 `worktreePath`는 다른 도구가 돌았던 곳의 기록이라 적힐 때 확인된 것이 아니다. 대신 run이 시작할 때마다 git에 물어, 프로젝트 저장소의 다른 checkout에서 프로젝트가 있는 자리가 맞으면 그 폴더에서 돈다(`run-project.ts`의 `runFolder`, `Sessions.projectForRun`)
- `projectUnder(project, session)` (`contracts.ts`) — 대화의 run이 보는 프로젝트. 대화에 권한 모드가 있으면 그 모드로, `sessionFolder`가 있으면 `root`를 그 폴더로 바꾼다. 폴더가 디스크에 있는지는 보지 않는다
- `runFolder(projectRoot, session)` / `projectForRun(project, session)` (`run-project.ts`) — run이 지금 도는 폴더와 그 폴더를 `root`로 한 프로젝트. 대화의 폴더가 디스크에서 사라졌으면 프로젝트 폴더를 준다. `FileSystem`이 필요하다. 채팅 run, 재시작 뒤 자식의 binding, 보드 시작, 카드·검증자·충돌 해결자, CLI의 되돌리기가 쓴다
- `Sessions.createImported(projectId, title, createdAt, transcript, origin)` — 다른 도구 transcript에서 옮긴 대화를 원래 시작 시각으로 INSERT하고, 같은 transaction에서 transcript 매핑(`imported_sessions`)을 쓴다 (프로젝트 확인 없음)
- `Sessions.recordOrigin(id, origin)` — worktree_path·branch를 coalesce로 비어 있을 때만 채움
- `Sessions.list(projectId, archived = false)` — created_at DESC, id 순; archived=true면 보관된 것만. 하위 에이전트 세션(`parent_session_id`가 있는 행)은 목록에 넣지 않는다
- `Sessions.setArchived(id, archived)` — archived_at을 현재 시각 또는 null로 바꾸고 세션 반환
- `Sessions.setModel(id, model)` — 대화에 자기 모델을 주거나, null이면 지워 앱의 선택된 모델을 다시 따르게 하고 세션 반환(없으면 SessionNotFound). 그 공급자가 모델을 목록에 가지고 있는지는 확인하지 않는다. 호출자가 `ActiveProvider.checked`로 확인한다
- `ClaimResult` — claim 결과 union: { claimed: true } | { claimed: false, heldSince }
- `firstMessageTitle(text)` — 공백을 접고 60자(code point)를 넘으면 잘라 "…"을 붙이며, 빈 문자열이면 "이미지 대화"
- `OrchestratorNotifications` (`orchestrator-notifications.ts`) — 앱의 orchestrator가 사용자 대신 대화의 모델에게 전할 알림(끝난 작업, 다른 대화가 남긴 메시지, 보드의 호출)을 두는 `orchestrator_notifications` 표의 영속 저장소다(docs/decisions.md "앱이 모델에게 전할 알림은 orchestrator notifications에 둔다"). 행은 누가 보냈는가(`sender`: task·conversation·board)와 언제 전달하는가(`delivery`: interrupt·wake·next_run)를 가진다. 사용자가 보낸 메시지는 이 표에 없고 `queued_messages`에 있다. 지금 행을 넣는 보낸 쪽은 conversation(다른 대화가 남긴 메시지, `SessionDispatches`), task(끝난 백그라운드 작업 `tools/background.ts`, Work Trace task의 상태 변화 `work-trace/store.ts`), board(보드의 호출, `kanban/card-attempts.ts`의 `recordPlanner`)다. task 행의 payload는 둘 가운데 하나다: `tools/background-end.ts`의 `BackgroundTaskEnd`와 `work-trace/task-status.ts`의 `TaskStatusChange`. board 행의 payload는 `kanban/attention.ts`의 `BoardCall`이다. `put(entry)`는 waiting 행을 쓰고 쓴 행을 돌려준다. `putOnce(entry)`는 보낸 쪽이 정한 id로 waiting 행을 넣고, 그 id의 행이 이미 있으면 그대로 둔다. 자기 기록을 따로 가진 보낸 쪽이 그 기록의 id로 부른다(끝난 백그라운드 작업은 작업 id). 그래서 기록 하나에 알림 행이 하나다. `pending(sessionId)`은 기다리는 행을 오래된 것부터 돌려준다. `wakes(sessionId)`는 task나 conversation이 보낸 행 가운데 기다리고 `delivery`가 wake인 것이 있는지 답한다. 보드의 호출은 세지 않고, 사용자가 알림을 멈춘 대화에는 false다. `wakesSince(sessionId, since)`는 `wakes`와 같되 `since`(ISO 시각) 뒤에 들어온 행만 센다. `waitingSessions(sender, delivery)`는 그 보낸 쪽이 그 전달 값으로 남긴 기다리는 행이 있는 대화의 id를 준다. `untold(sessionId, sender, told)`는 기다리는 행 가운데 보낸 쪽이 `sender`이고 대화가 아직 전하지 않은 것(`told`에 id가 없는 것)을 그 보낸 쪽의 타입으로 돌려주고 아무것도 쓰지 않으며, `heard(sessionId, runId, delivered)`는 run이 끝났을 때 `delivered`에 id가 있는 기다리는 행을 그 run이 전한 것으로(delivered) 바꾼다. `deliver(sessionId, runId, ids)`는 기다리는 행을 바로 delivered로 바꾼다. `untold`는 사용자가 알림을 멈춘 대화(`parent_notification_holds`)에 아무 행도 주지 않는다. 저장소를 열 때 알림을 따로 정리하지 않는다: 행은 모델이 그 알림을 전하는 메시지에 답할 때까지 기다린다. 실패는 `NotificationStoreFailed`로 낸다
- `NotificationSender`·`NotificationState` — 알림 행의 보낸 쪽과 상태(waiting·delivered)를 적은 Schema.Literals
- `WaitingNotification` / `WaitingNotifications` (`waiting-notifications.ts`) — 대화의 다음 답을 기다리는 알림을 화면이 읽는 모양의 schema다. `WaitingNotification`은 보낸 쪽을 `_tag`로 가르는 tagged union이다: `Conversation`(다른 대화가 남긴 메시지), `BackgroundEnd`(끝난 백그라운드 작업), `TaskStatus`(Work Trace task의 상태 변화), `BoardCall`(보드의 호출). `TaskStatus`는 모델에게 주는 영어 글(`summary`·`detail`)을 싣지 않는다. 서버 코드를 import하지 않아 브라우저 bundle이 읽는다. 값은 `AgentChat.waitingNotifications`가 만든다
- `MessageDelivery` (`message-delivery.ts`) — 메시지를 대화에 언제 전하는가를 적은 Schema.Literals다: interrupt(도는 run을 끊고 바로), wake(쉬는 대화를 깨워서), next_run(어차피 시작하는 다음 run에). 알림 행의 `delivery`가 이 타입이다. 사용자의 대기 메시지는 이 가운데 interrupt와 wake만 쓴다(`UserMessageDelivery`)
- `notificationPayloads` — 보낸 쪽에서 payload Schema로 가는 객체 리터럴. 여기에 있는 보낸 쪽만 저장하고 읽는다. `conversation`의 payload는 `ConversationMessage`(projectId, fromSessionId, fromRunId, body, 선택 `path`: 메시지가 보낸 대화에 닿기까지 지나온 대화들이고 보낸 대화가 끝이다)다. `task`의 payload는 둘 가운데 하나이고 `_tag`가 가른다: 끝난 백그라운드 작업(`BackgroundEnd`, `tools/background-end.ts`)과 Work Trace task의 상태 변화(`TaskStatus`, `work-trace/task-status.ts`). `board`의 payload는 `BoardCall`(goalInstanceId, reasons, `kanban/attention.ts`)이다
- `taskStatusWrites(sql)` — Work Trace 저장소가 자기 연결로 하는 쓰기 둘이다. task의 상태를 적는 transaction 안에서 알림을 같이 넣으려고 서비스를 거치지 않는다. `putOnce`는 정한 id로 waiting인 상태 변화 행을 넣고 그 id의 행이 이미 있으면 그대로 둔다. `redact(taskId)`는 지운 task의 상태 변화 행에서 summary와 detail을 지운다. 실패는 `NotificationStoreFailed`로 감싸지 않고 연결의 실패 그대로 낸다
- `boardCallWrites(sql)` — 칸반 보드가 자기 연결로 하는 쓰기다. Goal의 행에 계획자의 상황을 적는 transaction 안에서 호출을 같이 쓰려고 서비스를 거치지 않는다. `replace({ id, sessionId, call })`는 그 Goal의 아직 기다리는 호출을 지우고, `call`에 이유가 있으면 정한 id로 waiting 행을 넣는다(`delivery`는 wake). 모델이 이미 답한(delivered) 호출은 그대로 둔다. 실패는 연결의 실패 그대로 낸다
- `NotificationEntry`·`NewNotificationEntry` — 읽은 알림 행과 `put`에 넘기는 값의 타입. `sender`가 payload의 모양을 가른다
- `SessionDispatches` (`dispatches.ts`) — 한 대화가 같은 프로젝트의 다른 대화에 남기는 session dispatch에서 받는 대화 검사와 `notify_session` 도구를 맡는다. 저장과 읽기는 `OrchestratorNotifications`가 한다(`sender`가 conversation이고 `delivery`가 next_run이나 wake인 행). `notify(project, { toSessionId, body, delivery })`는 대상 검증(자기 자신·없는 세션·다른 프로젝트·report 대화 거절)을 통과하면 `orchestrator_notifications`에 waiting 행을 넣고 `{ dispatch, loop }`를 돌려준다. 행은 깨우든 아니든 보내는 대화의 지금 사슬을 payload의 `path`에 가진다. 사슬은 그 대화와, 그 대화에 온 메시지 가운데 그 대화의 마지막 사용자 발언(`nodes`의 `kind = 'user'`) 뒤에 만들어진 것의 `path`를 합친 것이다(전해진 행도 센다). `delivery`가 wake인데 받는 대화가 사슬에 있으면 고리다: 행을 next_run으로 낮춰 남기고 `loop`가 true다. `closesLoop(fromSessionId, toSessionId)`는 그 깨우기가 고리인지 미리 답한다. `notifyToolFor`의 binding은 `left(toSessionId)`도 받는다: 도구가 메시지를 남긴 뒤, 깨우기 전에 부르고, `chat.ts`는 여기서 받는 대화에 session event `"notifications"`를 발행한다. `pending`·`untold`(보낸 쪽 conversation으로 부른다)·`heard`·`deliver`는 `OrchestratorNotifications`의 같은 메서드를 부르고, 행을 돌려주는 것은 `SessionDispatch`로 바꿔 돌려준다. `OrchestratorNotifications`의 `NotificationStoreFailed`는 `DispatchStoreFailed`로 바꿔 낸다. `notifyToolFor({ projectId, fromSessionId, fromRunId, needsApproval, wake })`는 run의 `notify_session` 도구를 묶는다. 입력의 `delivery`는 wake나 next_run이고 적지 않으면 next_run이다. 깨우는 호출만 승인과 검토 훅을 거친다: 깨우지 않는 호출, 거절될 호출, 고리인 호출은 `plan`이 `WithoutApproval`로 정한다. wake 행을 넣으면 `wake`로 받는 대화를 깨우고, 고리로 낮춘 호출의 결과에는 `note`가 붙는다. `SessionDispatches.layer`는 SqlClient와 `OrchestratorNotifications`를 요구한다
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다

## Invariants

- 제목은 이미 redact된 저장 메시지 텍스트로만 만들고 새 모델 요청을 하지 않는다 (`title.ts` 주석).
- 제목 보정(`withTitle`)은 title이 null이고 importedFrom도 null인 세션에만 한다; 가져온 세션은 첫 메시지로 제목을 채우지 않는다.
- `createImported`는 원 도구가 시작한 createdAt을 그대로 쓴다; 목록이 created_at DESC로 정렬되므로 실제 일어난 자리에 놓이게 하기 위함이다.
- `importedFrom`은 세션 열이 아니라 그 세션의 transcript 매핑(`imported_sessions.source`)에서 읽는다. 세션 하나에 매핑은 많아야 하나다.
- `recordOrigin`은 이미 기록된 worktree_path·branch를 덮어쓰지 않는다 (coalesce).
- `model_selection` 열에 적힌 글자가 지금의 `ModelSelection`으로 읽히지 않으면 그 대화의 `model`은 null이다. 한 행 때문에 목록이나 조회가 실패하지 않는다. 옛 대화는 모두 null이다.
- `createImported`는 `model_selection`을 채우지 않는다.
- `setArchived`는 메시지·메모리·검색을 건드리지 않고 archived_at만 바꾼다; 보관된 세션도 메모리의 일부로 남는다.
- `list`는 archived 여부로 서로 배타적인 집합을 돌려준다: 기본은 보관 안 된 것만, archived=true면 보관된 것만.
- `create`는 `projects.get`으로 프로젝트 등록 여부를 먼저 확인한다; `createImported`는 확인하지 않는다.
- `create`가 받는 `worktreePath`는 git이 정한다. 그 폴더와 프로젝트 폴더가 같은 저장소 공통 폴더(`git rev-parse --git-common-dir`)를 답하고, 그 폴더가 그 checkout 안에서 프로젝트가 놓인 자리(`--show-prefix`가 같음)일 때만 받는다. 이름이나 경로 모양으로 맞추지 않는다.
- 대화의 폴더가 사라져도 run은 실패하지 않고 프로젝트 폴더에서 돈다(`runFolder`). 에디터가 thread의 worktree를 지워도 대화는 남기 때문이다.
- 세션 id는 `SecureRandom.uuidV4`로 만들고 시각은 `Clock.currentTimeMillis`에서 ISO 문자열로 만든다 (`Date.now` 직접 사용 없음).
- `contracts.ts`는 브라우저 번들이 쓰므로 서버 코드를 import하지 않는다.
- 갈래는 원본의 Goal, Plan, 카드, 대기열, 승인, 서브에이전트, 되돌리기 지점, context usage를 가져가지 않는다. 복사한 메시지는 기억에 다시 기록하지 않고, 기억은 원본이 기록한 node를 `session_forks`로 읽는다(`memory/nodes.ts`).
- 갈래의 대화는 git이 폴더를 확인하도록 transaction 밖에서 만든다. 메시지, `session_forks`, metadata, 요약은 한 transaction으로 쓰고, 그것이 실패하면 만든 대화를 지운다.
- 알림을 전했는지는 대화에서 읽는다(docs/decisions.md "알림은 대화에 한 번 넣고, 모델이 답하면 전한 것으로 적는다"). 알림을 전하는 메시지가 그 알림의 id를 가진다(`StoredUserMessage.toldNotifications`). 알림 행에는 어느 run이 가져갔는지를 적지 않는다. run이 가진 대화에 id가 있는 알림은 다시 넣지 않으므로 같은 알림이 두 번 들어가지 않는다.
- 알림 행은 전한 것으로 적을 때까지 waiting이다. `untold`는 아무것도 쓰지 않고, `deliver`·`heard`만 state·delivered_run_id·delivered_at을 쓴다. `heard`는 run이 끝나 대화를 저장한 뒤에 불린다: completed·interrupted로 끝난 run은 그 대화가 전하는 알림을 모두, 실패·취소로 끝난 run은 그 메시지 뒤에 모델의 답이 있는 것만 적는다. 메시지가 대화에 저장되지 않았으면 행은 그대로 기다리고 다음 run이 다시 넣는다.
- `pending`과 `wakes`는 run이 메시지를 대화에 넣은 뒤에도 그 행을 센다: 전한 것으로 적을 때까지 기다리는 행이다.
- `wakes`는 보드의 호출을 세지 않는다. 보드 run을 시작하는 문(`agent/chat.ts`의 `nextAutomatic`)이 호출을 따로 읽는다. 보드 run은 큐에 메시지가 있거나 승인이 기다리면 시작하지 않는데, 그때 `wakes`가 호출 때문에 참이면 호출을 전하지 않는 알림 run이 되풀이해 시작한다.
- 기다리는 보드의 호출은 Goal마다 많아야 하나다. 루프가 본 상황이 바뀌면 `boardCallWrites`의 `replace`가 앞의 것을 지우고 새것을 넣는다.
- `untold`는 보낸 쪽 하나의 행만 준다. run의 hook이 보낸 쪽마다 따로 있기 때문이다(`agent/task-notifications.ts`는 task, `agent/dispatch-notifications.ts`는 conversation). `heard`는 보낸 쪽을 가리지 않는다. 두 hook이 각각 불러도 결과가 같다.
- `putOnce`는 이미 있는 행을 건드리지 않는다. delivered가 된 행을 같은 id로 다시 넣어도 delivered로 남는다.
- `untold`는 사용자가 알림을 멈춘 대화(`parent_notification_holds`)에 아무 행도 주지 않고, 멈춤이 풀린 뒤의 run이 그 행을 받는다. 기다리는 행의 delivered_run_id·delivered_at은 null이다.
- dispatch를 보낸 대화와 프로젝트는 알림 행의 payload 안에 있는 값이다. 보낸 대화가 지워져도 이미 남긴 메시지는 전달된다. 받는 대화(`session_id`)가 지워지면 행도 지워진다. 자기에게 보내는 것은 `notify`의 검사만 막는다.

## Side Effects

- SQLite `sessions` 테이블 INSERT (create, createImported; RETURNING), `imported_sessions` INSERT (createImported)
- SQLite `orchestrator_notifications` INSERT (put; RETURNING, putOnce·`boardCallWrites`의 replace; ON CONFLICT DO NOTHING), UPDATE (deliver·heard; RETURNING), DELETE (`boardCallWrites`의 replace: 그 Goal의 기다리는 호출), SELECT (pending·untold·heard·wakes·waitingSessions); `parent_notification_holds` SELECT (untold·wakes)
- SQLite `sessions`·`report_sessions` SELECT (dispatch의 받는 대화 검사 `targetOf`)
- SQLite `sessions` 테이블 UPDATE: archived_at (setArchived), model_selection (setModel), worktree_path·branch coalesce (recordOrigin)
- SQLite `sessions`·`imported_sessions` SELECT (get, list) 및 `nodes` 테이블에서 kind='user' 첫 메시지 SELECT (제목 보정)
- SQLite `chat_threads`·`chat_thread_messages`(`RunStore.saveThread`), `session_forks`, `chat_metadata`, `session_summaries` INSERT (`SessionForks.fork`); `nodes` SELECT (이어받을 seq)
- `Projects.get` 호출로 프로젝트 조회
- NodeCrypto로 UUIDv4 난수 생성 (세션 id), UUIDv7 생성 (알림 행 id)
- `Clock.currentTimeMillis`로 현재 시각 읽기

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
