# workflow

## Overview

`packages/memory-agent/src/workflow`는 세션 단위 Goal/Plan 워크플로를 담당한다. 버전이 붙은 Goal·Plan 산출물과 ledger, 칸반 카드 보드, 실행 상태, 완료 근거, 워크플로 규칙, 모델용 도구·지시문을 Effect 서비스로 제공하고 SQLite에 영속화한다.

`effect/workflow`의 WorkflowEngine은 프로젝트 소유 SQLite 저장소(`owner_workflow_*` 표)로 구현한다. 그 위에서 owner에 묶인 Goal 실행(`GoalExecution`)을 durable하게 감싼다. 또한 run 바인딩, tool ledger, run 이벤트 로그(SSE 재개용), 불확실 run 처리를 묶는다. 이 계층은 에이전트 루프와 HTTP 라우터가 쓰는 백엔드 계층이다.

## Interface

- `Workflows` — 세션 범위의 버전 있는 Goal/Plan 산출물과 실행 ledger 서비스(`layer`, `layerWithOptions({ allowNewGoal })`)
- `WorkflowState` / `GoalArtifact` / `PlanArtifact` / `PlanStep` / `WorkflowPhase` / `WorkflowMove` / `WorkflowAction` / `VerificationStatus` — 워크플로 상태 스키마(phase: chat|planning|running|completed). 예전 버전이 저장한 phase(goal·plan·shaping은 planning, execute·verify는 running)도 읽는다. `stageOnly`(기본 false)는 revision이 아니라 `session_workflows.stage_only`에 두고, planning을 떠나는 저장(Move run·chat, 중지, 완료)이 지운다. `move(sessionId, "goal", stageOnly?)`는 주어지면 저장하고 없으면 유지한다. true면 auto/full 권한 모드에서도 준비된 Plan을 자동 승인하지 않는다.
- `RulePhase` / `rulePhases` — 규칙 파일이 쓰는 어휘(goal|plan|execute|verify)와, phase마다 대화가 읽는 규칙(`rules.ts`)
- `UpdateGoal` / `StartNewGoal` / `UpdatePlan` / `UpdateWorkflowProgress` — 모델 도구 입력 스키마
- `GoalOutcome` / `OutcomeId` — Goal outcome은 `{ id, text }`다. 뜻이 같으면 id를 유지하고 뜻이 바뀌면 새 id를 쓴다. 한 Goal 안에서 id는 한 번만 쓴다. id 없이 문자열로 저장된 옛 outcome은 순서대로 `O1`, `O2`…로 읽는다
- `PlanOutcomesRejected` / `UnknownStepOutcome` / `validateStepOutcomes` / `unknownStepOutcomeText` — step(카드)은 `outcomes`에 자신이 위하는 현재 Goal outcome id를 적는다. `update_plan`은 모든 step을, 보드 편집은 새 카드와 patch가 적은 id를 검사하고 Goal에 없는 id면 아무것도 저장하지 않는다(`step-outcomes.ts`). Goal이 뒤에 outcome을 빼도 카드가 전에 적은 id는 남고, outcomes를 적지 않는 편집은 받는다. 어느 outcome을 위하는지는 step의 일이 아니라서 outcomes만 바뀐 step은 진행과 근거를 유지한다. outcomes 없이 저장된 옛 step은 `[]`로 읽는다
- `OutcomeLedger` / `OutcomeVerdict` / `OutcomeStatus` / `OutcomeStanding` / `outcomeStandings` / `servingCards` — Goal outcome마다 Goal 브랜치가 그 outcome을 이뤘는지 판정한 기록(`workflow_outcome_verdicts`, 고치지 않고 더하기만 한다)과 outcome의 지금 상태(`outcome-ledger.ts`). 판정은 outcome 문장과 그 outcome을 위하는 카드들의 일(`StepWork`)을 함께 적는다. 위하는 카드는 그 outcome을 적은 카드다. 적은 카드가 없고 Plan의 카드가 모두 끝났으면 Plan 전체가 그 outcome을 위한다(`servingSteps`, 검증자는 모든 카드의 일로 판정한다). 상태는 위하는 카드가 없으면 `Unplanned`, 끝나지 않은 카드가 있으면 `InProgress`, 카드가 다 끝났는데 지금 문장·카드 일에 맞는 판정이 없으면 `AwaitingCheck`(예전 판정이 있으면 `stale`), 맞는 판정이 있으면 `Met`/`NotMet`이다. 카드가 다른 outcome도 위하게 되는 것은 일이 바뀐 것이 아니다
- `decodeWorkflowState` — 저장된 상태 JSON 디코드
- `GoalState` / `GoalStateConflict` / `GoalEvent` / `Standing` / `goalTransitions` / `transition` / `decodeGoalState` / `goalStateOf` / `repair` / `reconciledPhase` / `standingOf` / `stepsOf` — Goal 상태 전이 순수 함수(`goal-transitions.ts`)
- `WorkflowStorageError` / `WorkflowTransitionRefused` / `NewGoalTransitionRefused`, `NewGoalResolution` — 워크플로 오류와 새 Goal 정산 결과
- `evaluateWorkflowAction` / `workflowActions` / `WorkflowActionRequest` / `WorkflowActionReason` — 이동(`chat`·`goal`·`run`)·pause/resume/stop 허용 판정(dual API)
- `CardStatus` / `StepProgressStatus` / `stepProgressStatus` / `CardRisk` / `cardContractFields` / `cardContract` / `BoardAuthor` / `CardHold` / `CardApproval` / `CardApprovalReview` / `cardHoldFields` / `cardWaitsForNobody` — 칸반 카드 상태와 카드 계약 스키마. `CardApproval`은 실행 중인 보드에 계획자가 더해 승인을 기다리는 카드의 표시다
- `PlanNodes` / `PlanNodeFailed` — Plan 버전마다 기억 `plan` node 하나(`plan-nodes.ts`). 처음 찾을 때 현재 Goal에서 그 버전을 처음 저장한 revision의 `plan_json`을 그대로 적는다. 새 Goal은 Plan 버전을 1부터 다시 세므로 node는 `planRevisionId`로 찾는다. revision 작성자가 workflow 도구 호출이면(`BoardAuthor.Orchestrator.toolCallId`) 그 `tool_call` node를 `cites`로 가리킨다. 대화 흐름 밖에서 적으므로 `next` edge는 없다. 카드 세션의 지시가 어디서 왔는지 가리키는 근거다
- `Boards` — 프로젝트 보드 뷰 서비스(`BoardView`, `ProjectBoard`, `BoardCard`, `BoardRevision`, `BoardColumnCounts`). `BoardView.outcomes`는 Goal의 outcome마다 장부 상태(`BoardOutcome`의 `OutcomeStatus`)를 싣는다
- `PlanStatus` / `PlanSummary` / `ProjectBoard` — `contracts.ts`의 Schema. Plan 상태, 단계 없는 Plan(version, status, summary), 앱 API projects group `boards`가 돌려주는 프로젝트 보드 행. 이 모듈은 서버 코드를 import하지 않아 브라우저 번들이 쓴다. `PlanArtifact.status`도 `PlanStatus`다
- 페이지가 읽고 보내는 모양도 `contracts.ts`의 Schema다: 워크플로 상태(`WorkflowState`와 그 안의 Goal·Plan·카드 Schema, 예전 Goal이 남긴 완료 근거 `CompletionSnapshot`·`CompletionRequest`·`CriterionMapping`), 보드 편집(`CardDraft`, `CardPatch`, `BoardEdit`, `BoardIntent`, `UserChange`, `UserChangeRequest`), 보드 화면(`BoardCard`, `BoardRevision`, `BoardView`, `BoardOutcome`, `OutcomeStatus`), 편집 결과(`BoardEditApplied`, `BoardEditRequested`), 세션 실행 상태에 실리는 모양(`WorkflowExecutionState`, `WorkflowBlocker`, `WorkflowDisplay`, `WorkflowActions`, `WorkflowActionDecision`, `WorkflowActionReason`, `ProviderRetryView`). `workflow.ts`, `board-edit.ts`, `board.ts`, `execution.ts`, `actions.ts`, `provider-retry.ts`가 이름을 다시 내보내고, `BoardEditResult`의 `Data.taggedEnum` 생성자는 `board-edit.ts`에 있다
- `refuseWorkflowToolCall` / `createWorkflowToolRefusalHook` / `WorkflowToolCall` / `changesProjectFile` / `goalPlanningRefusal` / `boardRunningFileRefusal` / `workflowPhaseRefusalCode` — 대화가 Goal을 정하는 동안(phase planning) 작업 폴더를 바꿀 수 있는 호출(`changesWorkFolder`)을 `goalPlanningRefusal`로, 보드가 도는 동안(phase running)에는 프로젝트 파일을 직접 고치는 호출(`write_file`·`edit_file`·`delete_file`·`write_outside_file`·`delete_outside_file` 및 이를 AST로 참조하는 `run_code`, 그리고 부모 채팅 서브에이전트와 호스트 RPC 디스패치 가드 `refuseCall`의 같은 호출)을 `boardRunningFileRefusal`로 거절하는 `refuseWorkflowToolCall`과, 이를 승인·권한 검토 앞에서 `workflow_phase_refused`로 붙이는 `RunHook`(`createWorkflowToolRefusalHook`, `tool-refusal.ts`). 도구 목록은 phase와 상관없이 같게 두어 prompt cache를 지키고, phase는 호출할 때 읽는다(decisions.md "Goal을 정하는 동안 파일을 바꾸는 호출은 거절한다 (2026-12-07)", consistency-rules R4)
- `GoalEdit` / `EditGoal` / `GoalEditRefused` / `applyGoalEdits` — `edit_goal` 도구의 작은 Goal 편집(statement·status, outcome·질문은 id로, constraints·nonGoals·assumptions 항목은 정확한 문장으로 추가·수정·삭제)과 적용(`goal-edit.ts`). 모델이 Goal 전체를 다시 쓰지 않게 하려는 것이고, 적용 결과는 `update_goal`과 같은 경로로 다음 버전이 된다. 거절된 편집이 있으면 아무것도 저장하지 않고 그 위치를 알린다
- `BoardEdit` / `BoardIntent` / `CardDraft` / `CardPatch` / `UserChange` / `UserChangeRequest` / `BoardEditResult` / `BoardEditRefused` / `BoardEditPlan` — 보드 편집 스키마와 결과
- `planBoardEdit` / `planCardTransition` / `planCardHold` / `planCardApproval` / `CardApprovalChange` / `cardTransitions` / `planEnded` / `closedPlan` — 보드 편집·카드 전이 계획 함수. `Workflows.editPlan`과 `updatePlan`은 실행 중인 보드에 계획자가 더한 카드에 승인 대기를 달고, `resolveCardApproval`이 승인하거나 auto 검토 판정을 남긴다
- `WorkflowExecution` — durable 연속 실행 의도 서비스, `WorkflowExecutionState`(idle|running|ready|retrying|blocked|stopped), `WorkflowBlocker`, `WorkflowExecutionFailed`. 승인한 Plan은 칸반 보드가 실행하므로 채팅은 Plan을 이어서 실행하지 않는다. `ready`·`retrying`인 세션은 run이 끝나면 보드로 옮겨지고, 보드를 시작하지 못하면 `blocked`가 된다. `restartedAgain`은 앞선 시작이 둔 `retrying`을 다음 시작이 볼 때 `retryAt` 이후 시작한 대화의 run이나 지금 Goal instance의 카드 agent run이 단계를 저장했으면 `retryAt`을 이번 시작으로 옮겨 이어 가고, 아니면 `stopped`(`run_failed`)로 둔다
- `GoalExecution` — owner에 묶인 Goal SDK run의 durable `Workflow.make` 정의
- `GoalExecutionCompletion` — SDK 루프가 한 번 완료하는 `DurableDeferred` 대기 지점
- `GoalExecutions` / `goalExecutionLayer` / `GoalExecutionAdmissionRefused` — Goal 실행 admission 서비스와 레이어
- `GoalExecutionIdentity` / `GoalExecutionOwnerIdentity` / `GoalExecutionPayload` / `GoalExecutionSuccess` / `GoalExecutionError` / `GoalExecutionErrorReason` / `GoalExecutionSideEffectState` / `goalExecutionIdempotencyKey` — Goal 실행 계약 스키마와 멱등 키
- `ownerWorkflowEngineLayer` / `workflowName` / `suspendedRetrySchedule` / `OwnerWorkflowEngineError` — SqlClient 기반 프로젝트 소유 WorkflowEngine 레이어
- `WorkflowStartup` — owner 엔진이 workflow를 resume하기 전에 도는 시작 검사(Goal 상태 모순 수리, 자동 실행 정지, 남은 새 Goal 요청 정산)
- `OwnerWorkflowStorage` / `OwnerWorkflowStorageApi` / `ownerWorkflowStorageLayer` / `OwnerWorkflowAdmission` / `OwnerWorkflowAdmissionResult` / `StoredExecution` / `StoredWorkflowResult` / `ScheduledClock` / `OwnerWorkflowStorageError` — 실행·activity·deferred·clock 영속 저장소
- `sqliteRunLog` — session/run 바인딩을 확인하는 owner 전용 AG-UI 이벤트 전달 로그(`RunLog` 구현)
- `endCutRunLogs` — 시작 때 재시작이 끊은 run 로그를 닫고, 보존 시간이 지난 로그의 항목을 지운다
- `RunLogSignals` — 로그에 쓴 run id를 알려 로그 끝의 reader를 깨우는 서비스
- `executionSubjects` / `ExecutionSubject` — owner workflow 실행이 속한 session과 Goal 실행의 bound run을 앱 표(`workflow_execution_subjects`)에 기록한다. 앱 조회는 엔진 payload 대신 이 표를 읽는다
- `workflowRunBindings` / `RunBinding` / `Admission` — run 바인딩 admission. admission은 같은 대화의 다른 run이 승인을 기다리면 `approval_pending`으로, 이 프로세스에서 시작 중인 run(메모리의 '시작 중' 집합, 시작이 끝나면 빠진다)이 있거나 run이 돌고 있으면 `run_in_progress`로 거절한다. 이전 프로세스가 남긴 binding과, 이 프로세스에서 시작하다 끝난 binding은 막지 않는다. 결과 모르는 run은 거절하지 않는다
- `revisionStateSql` / `currentStatesSql` — revision 행에서 워크플로 상태 JSON을 만드는 SQL 조각과, 세션의 현재 revision을 붙인 표(`state-rows.ts`)
- `planSchedule` / `PlanSchedule` / `planDependencyIssues` / `validatePlanDependencies` / `PlanDependenciesRejected` / `notStartedStatus` / `dependenciesDone` / `dependenciesCommitted` / `verifyDependencies` / `startsEarly` / `waitsInVerify` — Plan 의존성 검증과 실행 가능 step 스케줄, 이행적 선행 카드 완료·검증 커밋 여부 조회, 선행 카드가 `verify`에 있을 때 먼저 시작할 수 있는 카드와 `verify`에서 선행 카드를 기다리는 카드 판별
- `workflowRulesFor` / `WorkflowRule` / `RuleSource` / `builtInWorkflowRules` / `projectWorkflowRules` / `structuredWorkflowRules` / `projectWorkflowRulesPath` — 워크플로 규칙 해석과 소스 로딩. 규칙 소스는 내장 규칙과 프로젝트의 `.agents/workflow-rules.json`뿐이다. 스킬은 규칙으로 바꾸지 않고, 모델은 run이 보여 주는 스킬 목록에서 고른다. `workflowRulesFor(projectRules, phases)`는 그 phase의 규칙을 모두 required 먼저 돌려준다. 순위를 매기거나 임베딩하지 않는다. recommended 규칙은 적고 짧아 모두 보내고, 어느 것이 맞는지는 모델이 판단한다. `referencedRules`는 카드의 `ruleRefs`가 가리키는 규칙 중 한 phase(`execute`, `verify`)의 것을 돌려준다. 카드 에이전트와 검증자 메시지에 들어간다
- `WorkflowTools` / `workflowInstructions` / `ProviderRetries` / `providerRetryLayer` / `providerRetryIdempotencyKey` / `providerRetryLimits` / `providerRetryDelay` — 모델용 워크플로 도구, 지시문 생성, 바깥 원인으로 끊긴 run을 다시 돌리기 전의 durable 대기(`wait`, `due`, `pending`, `pendingRuns`, `spend`, `cancelSession`). `providerRetryDelay`는 대기 한 번의 길이(2초 ±20%)로, 서브에이전트와 카드의 다시 돌리기도 쓴다. 대기는 `retryAt`이 지나도 끝나지 않고, 재시도 run이 시작해 끝나거나(`spend`) 취소될 때(`cancelSession`)만 끝난다
- `readWiki` / `editWikiOverlay` / `resolvePlanGraph` / `wikiToolSession` / `WikiToolSession` / `EditWikiOverlayInput` / `ResolvePlanGraphInput` / `wikiToolHandlers` — 계획자용 위키 도구(`wiki-tools.ts`; `wikiGuidance`는 `tools.ts`에 있다). `read_wiki`는 그 Goal의 유효 뷰(Overlay가 바꾼 항목에 `fromOverlay`), Overlay 상태(draft·approved·없으면 null)와 충돌을 돌려준다. `edit_wiki_overlay`는 draft Overlay에 항목 하나를 put/delete하고, 거절은 닫힌 `error` 코드(`overlay_locked`, `domain_impure`, `unverified_memory_node`, `unconfirmed_code_behavior`, `vocabulary_term_taken`, `overlay_not_active`, `no_goal`)로 답한다. provenance `memory`는 이 프로젝트의 기억 node id가 있어야 하고, `code_confirmed`는 Goal이 첫 초안인 동안 거절한다(확인 안 된 코드 동작이 스펙으로 세탁되지 않게). `resolve_plan_graph`는 저장된 Plan step(또는 후보 카드)을 Goal-HEAD 코드그래프로 검사해 빠진 `dependsOn`, boundary 겹침, 예산 경고, 카드에 닿는 ADR을 돌려준다. 입출력에 `_tag`는 없다. `wikiGuidance`는 권위 순서(이 Goal의 사용자 확인 > 기억 그래프의 과거 결정 > Base 위키 > 코드)와 스펙 추출·Plan 검사 지시다. `move("run")`은 `approveOverlay`로 스펙을 잠그며, `OverlayEmpty`·`DomainLayerImpure`는 `WorkflowTransitionRefused`의 `spec_empty`·`spec_impure`로 거절·롤백한다. planning으로 돌아가는 경로는 `reopenOverlay`를 부른다
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다

- 엔진 MCP의 `start_goal`은 chat 대화를 Move goal(+`stageOnly`)로, planning 대화는 `stageOnly`가 주어졌을 때만 바꿉니다. `change_goal_board` `start`는 ready Plan을 Move run으로 승인하고(stageOnly를 지움) `pause`·`resume`은 `Control`로 보냅니다.

## Invariants

- `goalExecutionIdempotencyKey`는 sessionId·runId·goalInstanceId·workflowRevisionId만으로 키를 만든다. owner identity와 process generation은 fencing 용도이고 실행 identity가 아니다. 다른 owner의 같은 요청은 두 번째 workflow를 만들지 않고 같은 키로 충돌해야 한다. 키 형식은 `goal-execution-v1-<sha256>`이고 원본 identity나 사용자 내용을 담지 않는다.
- `GoalExecutionSideEffectState`에서 replay할 수 있는 것은 `Succeeded` receipt(`reuse_receipt`)뿐이다. `Pending`과 `Uncertain` 작업은 실행을 멈춘다(`disposition: stop`).
- `GoalExecutionCompletion`은 SDK 루프가 정확히 한 번 완료한다. workflow body를 replay해도 모델이나 tool을 다시 호출하지 않는다.
- owner admission에서 `bind`와 첫 durable workflow 요청은 한 트랜잭션에서 실행된다(`OwnerWorkflowAdmission`, `admitWith`).
- 앱의 `SqlClient`만 연결과 writer를 소유하며 root가 공급한다. `ownerWorkflowEngineLayer`는 engine·admission·storage를 하나의 scoped graph로 묶는다.
- owner 엔진은 `WorkflowStartup`에 의존한다. 그래서 시작 검사가 끝나기 전에는 어느 workflow 등록도 대기 중인 실행을 resume하지 않는다. 검사는 고친 세션과, Goal이 `Running`이 아닌데 `ready`·`retrying`인 세션을 `stopped{state_reconciled}`로 둔다. 검사가 실패해도 앱은 시작한다.
- `sqliteRunLog`는 중앙 DB의 SqlClient를 써야 하며 worker 로컬 DB를 쓰면 안 된다. 인증은 HTTP route가 맡고, 이 로그는 `workflow_run_bindings`로 session/run 바인딩을 추가로 확인한다. 재개 토큰(`sdk-stream:v1:{runId}:{cursor}`)은 그 run의 `workflow_run_log_entries` 행만 가리킨다.
- Goal run의 출력은 이 로그에만 한 번 쓴다. 로그는 `workflow_run_log_closures` 행이 생기면 닫힌다. 닫힌 지 5분(`finishedLogTtl`)이 지나면 읽기는 `unknown_run`으로 실패하고, 다음 close나 시작 때 항목을 지운다. closure는 남아서 닫힌 로그로 읽힌다(decisions.md "Goal run의 출력은 delivery 로그에만 둔다 (2026-11-04)").
- 재시작이 끊은 로그는 시작 시각으로 닫는다. 다시 붙은 page는 transcript에 없던 부분 출력을 끝까지 읽고 끝난다.
- 워크플로 상태는 행으로 저장한다. 세션의 ledger 사건은 `workflow_ledger_events`에 한 번씩 쓰고 고치지 않는다. revision은 phase, Goal·Plan JSON, 자기가 가진 사건 수(`ledger_length`)를 갖고 고치지 않는다. `session_workflows`는 세션의 최신 revision을 가리킨다. ledger는 늘기만 하므로, 저장은 이미 있는 사건 뒤의 것만 쓴다. 상태는 `revisionStateSql`로 읽는다(decisions.md "Workflow ledger는 행으로, 현재 상태는 최신 revision을 가리킨다 (2026-11-04)").
- revision을 저장할 때 세션의 바로 앞 revision과 카드를 비교해, 바뀐 카드 id를 `workflow_board_changes`에 한 행으로 둔다. 바뀐 카드가 없으면 행도 없다. 보드 이력과 카드의 마지막 변경은 이 행만 읽고, 창 안의 Plan을 모두 decode하지 않는다. 이 표 이전에 저장된 revision은 마이그레이션의 `migrateBoardChanges`가 같은 비교로 채운다.
- 카드 이전에 저장된 Plan의 step status(`pending`/`completed`)는 읽기만 하고 제자리에서 다시 쓰지 않는다. 읽을 때 `pending`은 의존성이 끝났으면 ready, 아니면 backlog가 되고, `completed`는 `done`이 된다.
- Goal 상태 전이는 `goal-transitions.ts`의 `goalTransitions` 한 곳에서 정한다. 사건마다 아홉 상태를 모두 적으므로 빠진 쌍은 타입 오류다. `Workflows` 메서드와 `evaluateWorkflowAction`은 저장된 상태를 `Standing`으로 읽어 전이를 부르고, 전이가 정한 phase와 Goal·Plan status를 저장한다. 산출물 내용(버전, 근거, 검증)은 메서드가 만든다.
- 전이는 0.0.17이 남긴 모순 상태(R1 Goal·Plan 완료인데 phase가 running(당시 execute), R2 현재 버전 Plan 완료인데 Goal이 열림)를 만들지 않는다. Goal은 `OutcomesMet`(`Workflows.completeFromOutcomes`)으로만 완료되고, Plan과 phase도 함께 `completed`가 된다. 카드가 모두 done이고 검증자가 outcome을 모두 met으로 판정했을 때 보드 루프가 부른다. 채팅 모델이 완료를 기록하는 도구는 없다. 모순 상태를 읽으면 `repair`가 고친 상태에서 전이한다. `goal-transitions.test.ts`가 새 세션에서 모든 사건을 보내 이것을 확인하고, 그 결과를 `docs/goal-transitions.md`로 만든다.
- 완료되거나 실패한 Goal은 progress 기록으로 다시 열리지 않는다(`goal_terminal`). 새 Goal 버전(`updateGoal`)이나 새 Goal만 연다. 사용자가 멈춘 뒤 끝난 run은 상태를 바꾸지 않는다.
- 칸반 Goal을 고치면 phase는 그대로이고 Plan만 이전 버전이 된다. `Workflows.display`가 그 동안 상태 응답에 `card_reclassifying`을 싣는다. 전이는 화면 문구를 정하지 않는다. 보드는 `Workflows.goalAt`으로 이전 Goal을 읽어 바뀐 outcome을 맡은 카드만 다시 분류한다.
- 분류가 끝나 보류한 카드가 없으면 보드 루프가 `Workflows.cardsReclassified`(전이 `CardsReclassified`)로 Plan의 `goalVersion`을 지금 Goal 버전으로 올린다. 그래서 상태는 `GoalChanged`에서 `Running`으로 돌아가고 다시 승인하지 않아도 된다. 분류하는 동안 `reconcile`은 활성 보드의 running phase를 내리지 않는다(`reconciledPhase`의 `kanban`).
- 처음 Plan의 승인자는 프로젝트 권한 모드가 정한다. Goal을 처음 저장한 run은 Plan을 만들지 않고 보드를 시작하지 않는다. `ask`에서는 사용자가 "승인하고 실행"을 눌러야 시작한다. `auto`·`full`에서는 서버가 시작한다(`agent/chat.ts`의 `planReady`와 `goalsUserAnswered`): 끝난 run이 사용자의 발언으로 시작했고 그때 이미 지금 Goal이 있었으며, Goal에 막는 질문이 없고, 지금 Goal의 ready Plan이 있어야 한다. 서버를 재시작하면 답했다는 기록은 사라지고 사용자의 다음 발언이 다시 만든다
- 사용자는 chat이나 Goal 만들기(`goal`)로 옮기거나 Plan을 실행(`run`)한다. `goal`로 옮기면 planning이 되고, 실행 중인 보드는 다시 승인할 때까지 카드를 배정하지 않는다. `completed`는 서버만 정한다. `run` 외의 이동은 산출물을 승인하거나 바꾸지 않는다.
- `run`(running 진입)은 `plan.goalVersion === goal.version`이고 plan status가 `ready` 또는 `executing`일 때만 허용된다. run이 진행 중이면 이동 요청과 resume이 `run_in_progress`로 거부된다.
- `run`은 전이가 허용된 뒤 같은 트랜잭션에서 세션의 project(`sessions`)와 Goal 인스턴스로 `Wiki.approveOverlay`를 불러 스펙을 잠근다. Overlay가 없거나 이미 활성이 아니면(`OverlayNotActive`) 그대로 실행한다. `OverlayEmpty`는 `spec_empty`, `DomainLayerImpure`는 `spec_impure`의 `WorkflowTransitionRefused`가 되어 롤백되므로 phase는 그대로다. running에서 planning으로 가는 저장은 어느 경로든(`move("goal")`, Plan 되돌림, Goal 개정) `save`에서 `Wiki.reopenOverlay`로 Overlay를 draft로 되돌린다.
- 실행 가능 조건: phase가 running이고, goal status가 active, plan status가 executing이며, plan의 goalVersion이 goal의 version과 같아야 한다.
- 연속 실행의 blocker는 서버만 기록한다(보드를 시작하지 못함, provider 재시도, 재시작). 모델이 `WorkflowBlocker`를 기록하던 때의 사유(`user_decision`·`permission`·`repeated_failure`)와 `dependency_stalled`는 저장된 실행을 읽으려고 남긴다.
- run을 끝내는 모델 텍스트로는 Plan이 완료되지 않는다(`WorkflowExecution` doc).
- hold된 카드는 의존성이 끝나도 backlog에 남고 루프가 배정하지 않는다. 카드 계약 필드(`cardContractKeys`)와 `hold`는 모델이 같은 step id로 replan해도 유지된다.
- `StartNewGoal`은 별도의 독립 성공 기준이다. `updateGoal`을 암묵적으로 해석해 만들어서는 안 된다.
- 발화한 clock은 자신의 deferred를 void 성공으로 완료하고, 그 결과는 엔진이 인코딩하는 Exit 형태로 저장한다. workflow payload는 레코드 필드를 인코딩한 JSON 객체로 저장한다.
- 끝난 owner 실행을 기다리는 호출자는 retry schedule을 기다리지 않는다. 엔진은 실행이 완료되거나 interrupt되면 그 id를 `PubSub`에 발행하고, `awaitComplete` hook이 그 id를 받으면 돌아온다. 호출자를 기다리게 하는 workflow 정의는 `suspendedRetrySchedule`(1초에서 2배씩, 상한 5분, 끝나지 않음)을 둔다. schedule은 hook이 놓친 깨움을 되살리는 안전망이고, 끝나면 호출자가 결함으로 죽으므로 끝나지 않아야 한다.
- 엔진 메모리에는 pass가 있는 실행만 남는다. 실행이 완료되거나 interrupt되면 표에서 지운다. pass마다 `WorkflowInstance`와 scope를 새로 만들고 엔진 scope에 묶지 않는다. 완료된 pass의 scope는 `Workflow.intoResult`가 닫고, 대기로 끝난 pass의 scope는 instance와 함께 사라진다.
- interrupt된 실행은 끝난 실행이다. 엔진은 그 실행의 pass를 다시 시작하지 않고, 그 실행을 다시 `execute`한 호출자는 interrupt로 끝난다.
- workflow 정의의 codec이 결과를 encode하지 못하면 `OwnerWorkflowEngineError{operation: "execution.result", reason: "result_unencodable"}` 결함으로 실행을 완료한다. 다시 돌아도 같은 실패이기 때문이다. 엔진의 SQL 쓰기 실패는 결함으로 끝나고 행이 `running`으로 남아 다음 시작에서 다시 돈다.

## Side Effects

- SQLite 읽기/쓰기(`owner_workflow_storage`): `owner_workflow_executions`, `owner_workflow_activities`, `owner_workflow_deferreds`, `owner_workflow_clocks`에 INSERT/UPDATE/SELECT. 실행 행의 `created_at`은 admission 때, `updated_at`은 상태가 바뀔 때마다 `Clock`의 millis로 쓴다. 이 열이 생기기 전의 행은 둘 다 NULL이다.
- SQLite 읽기/쓰기(`workflow.ts`): `session_workflows`, `workflow_state_revisions`, `workflow_board_changes`, `workflow_ledger_events`, `workflow_goal_identities`, `workflow_goal_instances`, `workflow_new_goal_requests`, `board_change_requests`에 INSERT/UPDATE. `Wiki`로 `wiki_overlays` 상태를 바꾼다(run에서 approved, running→planning에서 draft). `chat_runs`, `sessions`, `kanban_goals`, `work_tasks`, `workflow_run_bindings`는 조회
- SQLite 쓰기: `run-bindings.ts`는 `workflow_run_bindings`에, `durable-stream.ts`는 `workflow_run_log_entries`·`workflow_run_log_closures`에 INSERT/DELETE, `execution-subjects.ts`는 `workflow_execution_subjects`에 INSERT, `execution.ts`는 `workflow_executions`에 upsert하고 blocker 근거를 `workflow_blocker_evidence`에 지운 뒤 다시 INSERT하며, `retrying`의 진척을 보려고 `chat_runs`와 `kanban_card_runs`를 조회
- SQLite 읽기/쓰기(`plan-nodes.ts`): `workflow_state_revisions`, `workflow_goal_identities`, `sessions`, `nodes`를 조회하고 `Nodes.append`로 `plan` node와 `cites` edge를 INSERT
- SQLite 읽기: `board.ts`가 `kanban_goals`, `sessions`를 조회
- 타이머: `sqliteRunLog`는 열린 로그 끝에 도달한 reader가 자기 run의 `RunLogSignals` 신호를 기다리고, 신호가 없으면 1초 뒤 다시 읽는다. append와 close는 transaction이 commit된 뒤 신호를 보낸다. `appendAll`은 쌓인 이벤트를 `json_each`로 펼친 `INSERT` 한 문장으로 쓰고, 쓰지 못하면 `append`를 차례로 부른다. owner workflow engine은 `Clock`·`FiberMap`으로 durable clock을 예약하고 발화하며 실행 fiber를 관리한다. 대기 중인 호출자는 workflow 정의의 `suspendedRetrySchedule` 간격으로 실행을 다시 돈다
- 암호화: `goalExecutionIdempotencyKey`가 `sha256`을 쓰고, `workflow.ts`는 `SecureRandom`/`NodeCrypto`로 id를 생성한다
- 파일 시스템: `sources.ts`가 프로젝트의 `.agents/workflow-rules.json`(`projectWorkflowRulesPath`)을 워크플로 규칙 소스로 읽는다. 이 항목은 export 이름으로만 확인했고 본문은 읽지 않았다

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
