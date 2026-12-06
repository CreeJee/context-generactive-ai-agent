# kanban

## Overview

`packages/memory-agent/src/kanban`은 Goal을 칸반 보드로 실행하는 백엔드 계층입니다. 카드 시도는 DurableQueue 항목 하나로 다루고, 카드마다 git worktree를 둡니다. 끝난 카드는 Goal 브랜치에 squash로 하나씩 들어가고, Goal 브랜치는 merge queue를 거쳐 사용자 브랜치로 병합됩니다.

이 디렉터리는 다음을 Effect 서비스(`Context.Service`)와 레이어로 묶습니다. 대상은 결정적 오케스트레이터 루프(`KanbanOrchestrator`), 오케스트레이터 모델이 쓰는 보드 동작과 도구, 실행 기록 SQLite 저장소(`CardAttempts`), 사람 결정 대기, 프로젝트 스케줄러와 Goal 순서·일정입니다. 카드 에이전트와 검증기는 계약(`card-agent.ts`, `worktree.ts`)으로만 의존합니다. 프로덕션에서는 세션 subagent(`subagent-card-agent.ts`)와 git 구현(`git-worktrees.ts`)이 이 계약을 채웁니다.

## Interface

- `KanbanOrchestrator` — 이 owner의 칸반 Goal 오케스트레이터 루프 서비스입니다. `KanbanOrchestrator.layer(options: KanbanOrchestratorOptions)`로 만들고 `stopAttempt(goalInstanceId, cardId)` 등을 제공합니다. `stopCards(sessionId)`는 사용자의 채팅 멈춤에서 그 대화 보드의 `in_progress` 카드를 모두 `ready`로 옮기고 agent를 멈춥니다. delivery는 Stopped로 끝나 실패로 세지 않고, 검증·통합은 끝까지 돕니다. 관련 export로 `KanbanStartRefused`, `KanbanAttention`이 있습니다. `KanbanAttention`은 루프가 호출을 저장한 뒤에 내보내는 값이고, 어느 대화를 깨울지 알립니다. 호출 자체는 `orchestrator_notifications`에서 기다립니다(보낸 쪽 `board`).
- `KanbanAttentionReason` / `BoardCall` / `reasonsOf` (`attention.ts`) — 루프가 모델을 필요로 하는 이유의 목록, 보드의 호출(Goal instance와 그 이유들)의 Schema, 여러 호출의 이유를 한 번씩 모으는 함수입니다. 알림 저장소(`sessions/orchestrator-notifications.ts`)가 `BoardCall`을 `board` 행의 payload로 씁니다.
- `KanbanBoardActions` — 오케스트레이터 모델의 보드 동작 서비스입니다. 카드 분할·병합·취소·이동, 사용자 변경 요청 처리, Goal 변경 분류 적용을 맡습니다. 거절할 때는 `KanbanActionRefused`(reason literal은 `not_kanban`, `card_running`, `card_waiting`, `card_has_dependents`, `transfer_target_invalid` 등)로 실패합니다.
- `ChangeDecision` / `GoalChangeVerdict` — 실행 중인 카드에 대한 사용자 변경 처리(Apply/Reassign/Reject)를 담는 Schema.TaggedUnion입니다. 변경된 Goal에 비춘 카드 판정(Continue/Amend/Stop/Replace/NeedsDecision)도 같은 형식입니다.
- `KanbanBoardView` / `KanbanCardView` / `KanbanScheduleView` / `KanbanGoalOption` / `KanbanStarted` — 보드 화면용 view와 보드 시작 결과입니다. 카드 hold 사유, 실패 횟수, 일정, 대기 중인 Goal, 루프 상태(`LoopHealth`)를 담습니다. `contracts.ts`의 Schema이고 `board-actions.ts`가 타입을 다시 내보냅니다. `AssignmentHold`, `KanbanMode`, `GoalMergeState`도 `contracts.ts`에 두고 `card-attempts.ts`와 `goal-schedules.ts`가 다시 내보냅니다. `contracts.ts`는 서버 코드가 없는 `failures.ts`, `runtime/loop-health.ts`, `workflow/card.ts`만 가져옵니다.
- `CardFolderView` / `KanbanBoardActions.cardFolder(sessionId, cardId)` — 카드 하나의 작업 폴더(`folder`)와 브랜치(`branch`, 차례 실행 모드는 null)입니다. 폴더가 지금 있을 때만 값이 있고, 보드 view나 판단 요청에는 경로를 싣지 않으려고 따로 읽습니다. `contracts.ts`의 Schema이고 `board-actions.ts`가 타입을 다시 내보냅니다.
- `BoardHealth` — 보드별 루프 상태를 메모리에 두는 서비스입니다. `get`, `restart(board)`, `supervise(board, message, annotations)`를 제공하고 `BoardHealth.layer`로 만듭니다. 보드 식별에는 `BoardRef`를 씁니다.
- `boardOps(workflows)` — 단일 카드 변경을 조합하는 헬퍼입니다. `addCard`, `editCard`, `cancelCard`, `replaceCards`를 돌려줍니다.
- `PlannerRounds` / `maxPlannerRounds` / `plannerStalled` — 보드가 새로 met된 outcome 없이 계획자를 깨운 라운드 수입니다(`card-attempts.ts`, `kanban_goals.planner_rounds`). 한도를 넘으면 look이 루프 자신의 이유로는 계획자를 깨우지 않고, 보드 view의 `plannerStalled`가 참이 됩니다. 사용자 턴이 시작되면 `KanbanOrchestrator.resumePlanner`가 다시 셉니다. `PlannerRounds`의 `situation`은 루프가 마지막으로 본 상황이고 `kanban_goals.planner_situation`에 남습니다. 루프는 상황 하나에 계획자를 한 번만 부르므로, 앱을 다시 시작해도 같은 상황으로 다시 부르지 않습니다. `resumePlanner`는 이 값을 비워 다음 look이 다시 알리게 합니다.
- `CardApprovalReviewer` — 계획자가 실행 중인 보드에 더한 카드의 승인입니다(`card-approval.ts`). look은 프로젝트 권한 모드를 따릅니다. full은 승인하고, ask는 사용자를 기다리고, auto는 `CardApprovalReviewer`가 대기 카드를 한 번에 검토합니다. 검토는 루프 옆 fiber에서 계획자 모델의 `PermissionClassifier`로 돌고, 허용하지 않거나 돌지 못하면 사용자를 기다립니다. 사용자는 `BoardIntent.Approve`로 승인합니다.
- `CardAgent` / `CardVerifier` / `GoalVerifier` / `OutcomeVerifier` / `GoalConflictResolver` — 카드 한 번의 delivery 실행, 카드 검증, Goal 브랜치 통합 검증, Goal outcome 하나의 판정, 사용자 브랜치와의 충돌 해결의 서비스 계약입니다. 입력은 `CardAgentRun`, `CardVerification`, `GoalVerification`, `OutcomeVerification`, `GoalConflictResolution`이고 결과는 `CardAgentOutcome`(Finished/Failed)과 `CardVerdict`(Passed/Failed)입니다.
- `CardAttempts` — 칸반 실행 기록 서비스(`CardAttempts.layer`)입니다. owner 연결로 SQLite에 기록하며 `activeGoals`, `goal(goalInstanceId)` 등을 제공합니다. `recordPlanner(goal, planner, call)`은 계획자의 라운드와 상황을 Goal의 행에 적습니다. 상황이 바뀌었으면 그 Goal의 아직 기다리는 호출을 지우고, 알릴 이유가 있으면 새 호출을 `orchestrator_notifications`에 남깁니다(`boardCallWrites`). 둘은 한 transaction으로 씁니다.
- `CardAttemptOutcome` / `AssignmentHold` / `KanbanMode` / `KanbanGoal` / `CardAttempt` / `CardAttemptKey` / `CardLadder` / `DeadLetteredAttempt` — 시도 결과 tagged union(Completed/Failed/Superseded/Stopped), Goal 변경 hold(`cards`: 분류될 때까지 멈추는 카드, 없는 옛 hold는 모든 카드), `worktree`·`sequential` 모드, 카드 실패 사다리를 정의합니다.
- `KanbanStorageFailed` / `KanbanStorageReason` — 칸반 저장소 오류입니다. operation은 goal/attempt/run/card/dead_letters/change_request/decision이고, reason은 Storage/Encode/Missing입니다.
- `CardQueue` / `CardRunPayload` / `cardQueueName` / `cardAttemptKey` — 카드 시도 DurableQueue, 그 payload, 큐 이름, 시도 키입니다.
- `CardAttemptExecution` / `cardAttemptExecutionLayer` — 카드 시도 하나를 기다리는 durable workflow(`KanbanCardAttempt`)와 그 등록 레이어입니다. 시도에 큐 항목 id(`queue_item_id`)를 적고, 항목을 offer하고, 결과를 기다립니다. dead letter는 이 id로 시도를 찾습니다.
- `cardQueueWorkerLayer` / `cardQueueFactoryLayer` — 카드 큐 worker(`handleCardRun`) 레이어입니다. owner용 `PersistedQueueFactory`는 카드 큐에 gate를 적용하고 delivery 한도를 두지 않습니다.
- `CardQueueGate` / `CardRuns` — `CardQueueGate`는 모든 Goal에 걸쳐 동시에 실행할 카드 수를 정하는 Semaphore로, `KanbanSettings`에서 값을 읽습니다. `CardRuns`는 실행 중인 카드 에이전트의 `FiberMap`이며 항목을 건드리지 않고 run을 멈출 때 씁니다.
- `CardFailure` / `CardHoldReason` / `VerdictFailure` / `AgentFailureCode` / `WorktreeFailureReason` — 카드 실패와 hold 사유를 정한 닫힌 태그 집합입니다(`failures.ts`). 변환 헬퍼로 `failureCode`와 `worktreeFailure`가 있습니다. `CardFailure.CutOff`는 바깥 원인으로 끊긴 작업 에이전트로, 사다리에 세지 않습니다. `VerdictFailure.ChangedWork`는 검증자가 판정 대상의 추적 파일을 고친 경우로, 고친 파일 이름을 `files`에 담습니다.
- `CardWorktrees` / `CardWorktreesApi` / `CardWorkspace` — 카드 worktree와 Goal 브랜치의 계약입니다. 메서드는 `lease`, `present`, `settle`, `commitWork`, `syncWithGoal`, `squashIntoGoal`, `prepareGoal`, `currentBranch`, `goalHead`, `mergeTargetIntoGoal`, `advanceTarget`, `goalCheckout`, `conflictCheckout`, `pushGoalBranch`, `goalFolders`, `goalFolder`, `removeGoalFolder`, `staleWorktrees`, `prune`이며, owner 프로세스에서만 씁니다.
- `goalBranchName` / `cardBranchFolder` / `cardBranchName` — Goal 브랜치와 카드 브랜치의 이름입니다. 이름 규칙은 `worktree.ts`에 있고 git 구현과 `cardFolder`가 함께 씁니다.
- `GoalRef` / `CardRef` / `CardWorktree` / `GoalFolder` / `WorktreeDisposition` / `WorktreeSettlement` / `GoalSync` / `CardIntegration` / `TargetSync` / `TargetAdvance` — worktree 계약이 쓰는 값 타입이며 앞의 넷은 interface, 나머지는 `Data.taggedEnum`입니다.
- `CardWorkspaceJanitor` / `SweepMode` / `SweepSummary` — 끝난 Goal의 카드 worktree를 정리하는 서비스입니다(`workspace-janitor.ts`). `settleGoal`은 오케스트레이터가 Plan을 닫거나 새 Goal로 넘어간 보드를 멈춘 뒤 부르고, `settleDelivered`는 card queue가 delivery의 lease를 닫은 뒤 부릅니다. `sweep`은 layer가 만들어질 때 상수 `sweepMode`(`delete`)로 한 번 돕니다.
- `CardWorktreeFailed` / `CardWorktreeFailedReason` / `cardWorktreeFailedReasonName` / `CardIntegrationConflict` / `GoalMergeConflict` — worktree 작업의 실패와 충돌 오류입니다.
- `cardToolProject` / `sequentialWorkspace` / `cardWorkspace` — `cardToolProject`는 프로젝트를 카드 worktree 루트와 `deniedRoots` fence로 좁히고, 원래 프로젝트 root를 fence의 `userRoot`로 남기고, 보드가 띄운 run이라는 표시(`boardRun`)를 붙입니다. 도구는 그 아래 절대 경로를 카드 worktree의 같은 자리로 읽습니다(`files/path-policy.ts`). `sequentialWorkspace`는 worktree 없이 프로젝트 자체에서 실행하는 workspace입니다. `cardWorkspace`는 모드에 따라 workspace를 고릅니다.
- `gitCardWorktreesLayer(worktreesBase)` — `CardWorktrees`의 git 구현 레이어입니다. 카드 worktree는 `worktreesBase` 아래에 만듭니다. 앱은 저장소 폴더 옆(`worktreesBesideStorage`, 저장소 이름 뒤에 `-worktrees`)을 씁니다. 기본 저장소 `~/.context-generactive-agent`이면 `~/.context-generactive-agent-worktrees`이고, 저장소를 따로 둔 앱은 다른 앱의 worktree를 쓰지 않습니다.
- `HumanDecisions` — 칸반 카드의 durable `human_decision` 대기 서비스입니다. `HumanDecisions.layer`는 `HumanDecisionExecution` workflow를 함께 등록합니다. 관련 export로 `DecisionKind`, `DecisionOccasion`, `DecisionAnswer`, `DecisionCloseScope`, `DecisionCloseReason`, `DecisionAnswered`, `HumanDecisionRefused`가 있습니다. 저장 형태(`DecisionKind`, `HumanDecisionPayload`)는 Schema만 쓰는 `human-decision-schema.ts`에 있어 DB 마이그레이션이 서비스 없이 읽습니다. 페이지가 읽고 보내는 모양(`DecisionAnswer`, `DecisionCloseReason`, `DecisionState` 타입, `HumanDecisionRequest`, `DecisionInboxItem`)과 `ProtectedBranches`는 `contracts.ts`의 Schema입니다. 이 모듈은 서버 코드를 import하지 않아 브라우저 번들이 씁니다. `human-decision.ts`와 `goal-schedules.ts`가 이름을 다시 내보내고, `DecisionState`의 `Data.taggedEnum` 생성자는 `human-decision.ts`에 있습니다.
- `GoalSchedules` / `GoalMergeState` / `GoalScheduleRefused` / `GoalScheduleStorageFailed` — 프로젝트 스케줄러가 쓰는 Goal 일정 서비스와 그 타입입니다. 일정에는 대상 브랜치, 의존 edge, merge 상태, 보호 브랜치가 들어갑니다. `board-actions.ts`는 `get`, `edges`, `forProject`를 호출합니다.
- `ProjectScheduler` / `GoalOrder` / `GoalMerges` — `ProjectScheduler`는 프로젝트 스케줄러로, slot을 배정하고 `waitingOn`을 제공합니다. `GoalOrder`는 프로젝트 순서와 프로젝트별 Goal 순서를, `GoalMerges`는 Goal merge queue와 outcome 판정을 맡습니다. 보드의 look은 실행 중인 Goal마다 `checkOutcomes`를 부르고, 위하는 카드가 다 끝났는데 판정이 없는 outcome(`AwaitingCheck`)을 Goal 브랜치 checkout(worktree가 없는 Goal은 카드가 돌지 않을 때 프로젝트 자체)에서 `OutcomeVerifier`로 판정해 `OutcomeLedger`에 적습니다. merge 단계와 같은 Goal 직렬 키로 하나씩 돌고, 판정을 적으면 look을 깨웁니다. 판정 없이 끝난 검사(검증기가 못 돌았거나 판정을 안 남김)는 같은 outcome 문장·Goal head·카드로는 이 프로세스에서 다시 돌리지 않습니다. 카드가 모두 done이고 outcome이 모두 met이어야 look이 merge를 시작합니다. merge가 일을 넘기면(`mergeDelivers`: merge됨, 수동 merge, PR 생성) worktree가 없는 Goal은 바로 look이 Goal과 Plan을 완료합니다. 카드가 모두 done인데 카드가 없거나 not_met인 outcome이 있으면 모델에게 `outcomes_open`으로 알립니다. 셋 다 `.layer`를 가집니다.
- `KanbanTools` / `kanbanAttentionPrompt` — `KanbanTools`는 칸반 세션의 보드 도구(`readBoard`, `editBoard`)입니다. `readBoard`는 카드마다 위하는 outcome id와, Goal outcome마다 `OutcomeLedger`로 낸 상태(unplanned, in_progress, awaiting_check, met, not_met)를 평범한 키로 보여 줍니다. `kanbanAttentionPrompt`는 루프가 모델을 필요로 할 때 보내는 자동 후속 프롬프트입니다.
- `PersistedQueueItems` / `persistedQueueStoreLayer` / `persistedQueueCleanupLayer` / `subagentCardAgentsLayer` — owner 연결의 PersistedQueue 저장소 레이어와 그 dead-letter 조회·requeue 서비스, 완료 항목 정리 레이어입니다. `subagentCardAgentsLayer`는 `CardAgent`·`CardVerifier`·`GoalVerifier`·`OutcomeVerifier`·`GoalConflictResolver`를 세션 subagent로 구현합니다. 카드 에이전트와 충돌 해결 에이전트는 실행자 모델, 세 검증기는 검증자 모델(`ActiveProvider.selectedFor`)로 돕니다. 검증기도 카드 에이전트와 같은 도구 집합(`cardToolNames`)에 `record_card_verdict`를 더해 받고, 검사는 프로젝트 명령 목록의 줄을 `run_command`로 돌립니다. 검증 전후로 작업 폴더의 추적 파일 변경(`CardWorktrees.trackedChanges`)을 비교해 검증자가 판정 대상 작업을 고쳤으면 판정과 관계없이 `VerdictFailure.ChangedWork`로 통과시키지 않습니다. 카드 작업은 검증 전에 카드 브랜치에 commit되어, 검증자가 고친 내용은 통합되지 않기 때문입니다. git을 읽지 못하면 기록한 판정을 그대로 씁니다.
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 풉니다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사합니다.
- 하위 디렉터리 없음

## Invariants

- 실패 사유와 hold 사유는 닫힌 tag 집합으로 유지합니다(`docs/decisions.md` "칸반 실패 사유는 닫힌 태그로 (2026-10-18)"). 모델이 쓴 문장은 `note`에만 두고 그 값으로 분기하지 않습니다. 이름이 정해지지 않은 실패는 모두 `Defect`입니다. `failureCode`는 tag만 쓰고 모델의 문장은 넣지 않습니다.
- `WorktreeFailureReason` literal은 `satisfies`로 `CardWorktreeFailedReason`의 case 키와 맞춰져 있습니다. 둘 중 하나를 바꾸면 다른 하나도 함께 바꿔야 합니다.
- 오케스트레이터와 큐 handler는 `CardAgent`, `CardVerifier`, `GoalVerifier`, `OutcomeVerifier`, `CardWorktrees` 계약에만 의존합니다. git 구현과 subagent 구현은 레이어로 바꿔 끼울 수 있게 둡니다.
- `CardAgentRun.register`는 agent run에 id가 생긴 직후, 어떤 도구도 호출하기 전에 한 번만 불러야 합니다. `CardAgent.run`이 interrupt되면 run의 checkpoint가 정리된 다음에 effect가 끝납니다.
- `lease`의 scope가 열려 있는 동안에는 그 worktree를 settle로 치울 수 없습니다. `goalCheckout`이 만든 checkout은 scope가 닫힐 때 제거됩니다. 한 Goal의 검사는 checkout 폴더 하나를 같이 쓰므로, 같은 Goal의 두 번째 `goalCheckout`은 첫 검사의 scope가 닫힐 때까지 기다립니다.
- `squashIntoGoal`을 하려면 카드에 이미 Goal HEAD가 들어 있어야 하고, 아니면 `GoalAdvanced`로 실패합니다. 한 Goal의 integration은 한 번에 하나씩만 실행합니다. `syncWithGoal`이 `Merged`를 돌려준 카드는 squash 전에 다시 검증해야 합니다.
- 충돌은 자동으로 해결하지 않고 파일 단위로 보고합니다. `syncWithGoal`은 충돌한 merge를 카드 worktree에 남겨 카드(또는 사람)가 풀게 합니다. `commitWork`는 그 파일에 충돌 표시가 남아 있으면 커밋하지 않고 `ConflictUnresolved`로 실패하고, 풀린 merge는 merge commit으로 커밋합니다. `mergeTargetIntoGoal`은 충돌이 나면 아무것도 쓰지 않고 어떤 checkout도 건드리지 않습니다. `conflictCheckout`은 그 충돌을 Goal 단위 checkout에 merge로 남기고, 돌려준 `commit`은 충돌 표시가 남았으면 아무것도 쓰지 않으며, 풀린 merge를 Goal 브랜치가 merge를 시작한 head에 있을 때만 그 위로 옮깁니다. `advanceTarget`은 uncommitted 변경이 있는 checkout을 덮어쓰지 않고 기다립니다. `pushGoalBranch`는 push를 반복하지 않습니다.
- `prepareGoal`은 사용자의 checkout, index, 현재 브랜치를 바꾸지 않습니다. Goal 브랜치는 Goal의 폴더(`projectRoot`)의 현재 HEAD에서 시작합니다. Goal의 폴더는 보드를 시작한 대화의 폴더입니다(`orchestrator.ts`의 `start`, `sessions/run-project.ts`의 `projectForRun`). 프로젝트 폴더이거나, 대화가 저장소의 다른 worktree에서 시작됐으면 그 worktree입니다. 대상 브랜치도 그 폴더에 checkout된 브랜치입니다.
- 저장소 하나에는 잠금도 한 벌입니다. 대상 브랜치의 잠금(`advanceTarget`의 `target:<저장소>:<브랜치>`, `merge-queue.ts`의 `runFor`)과 "같은 저장소의 다른 Goal" 비교(`announceMerge`, `ProjectScheduler.crossGoalOverlap`)는 폴더 글자가 아니라 저장소 공통 폴더(`git rev-parse --git-common-dir`의 실제 경로)로 합니다. `CardWorktrees.repositoryKey(projectRoot)`가 그 값을 주고(git이 답하지 못하면 폴더 자신), `goalsInRepositoryOf`가 같은 저장소의 Goal을 고릅니다. 주 checkout과 worktree에서 시작한 두 Goal이 서로를 봅니다. id로 거는 잠금(`goal:<id>`, `card:<goal>/<card>`)은 그대로입니다.
- 카드의 `deniedRoots`는 Goal의 폴더, 그 checkout의 꼭대기, worktrees base, 그리고 `git worktree list`가 주는 저장소의 다른 checkout 전부(주 checkout, 다른 thread의 worktree)입니다. base 아래의 것은 base가 덮으므로 따로 넣지 않습니다. 카드는 Goal이 worktree에서 시작했어도 주 checkout에 쓰지 못합니다.
- `WorktreeDisposition`에 따른 보존 규칙은 다음과 같습니다. `Done`이면 worktree와 카드 브랜치를 제거하되, 커밋하지 않은 변경이 남아 있으면 snapshot을 commit하고 브랜치를 남깁니다. `Cancelled`이면 먼저 카드 브랜치에 snapshot을 commit해 복구할 수 있게 한 뒤 worktree를 제거합니다. `Blocked`와 `HumanDecision`이면 worktree를 그대로 둡니다.
- worktree를 제거할 때(settle, Goal checkout)는 폴더를 worktrees base 아래 `.removed`로 옮기고 `git worktree prune`만 기다립니다. 설치된 의존성까지 수만 개 파일을 지우는 일은 백그라운드에서 하고, 앱이 그 전에 멈추면 다음 시작 때 지웁니다. 보드 편집이 삭제를 기다리며 수십 초 걸리던 것을 막습니다.
- worktree는 Goal이 살아 있는 동안 폴더로, Goal이 끝나면 snapshot commit 뒤 카드 브랜치로 남습니다. Goal이 끝났다는 것은 보드가 멈췄고 Plan이 닫혔거나 대화가 다른 Goal instance로 넘어갔다는 뜻입니다. 대화를 지워 멈춘 보드는 디스크를 그대로 둡니다(`docs/decisions.md` "Goal을 실행한 대화를 지우면 Goal 기록도 같이 지운다 (2026-10-25)"). janitor는 브랜치를 지우지 않습니다.
- Goal 폴더가 이 owner의 것인지는 그 goalInstanceId가 이 DB의 `kanban_goals`에 있는지로 판정합니다. 다른 설치본과 지운 대화의 폴더는 건드리지 않습니다. Goal-level check가 쥔 `.goal` checkout은 그 scope가 닫힐 때까지 지우지 않습니다.
- `sequential` 모드(git 없음, git 저장소 아님, commit 없음)에서는 Goal의 카드를 프로젝트 자체에서 한 번에 하나씩 실행합니다. 이때 commit, sync, merge는 no-op입니다.
- `CardWorktrees`는 owner 프로세스에서만 씁니다. `persistedQueueStoreLayer`는 owner 프로세스에서 한 번만 만듭니다.
- `boardOps`는 변경할 때마다 그 순간 Plan의 `planVersion`을 새로 읽어 `editBoard`에 넘깁니다. 그래서 그 사이에 들어온 다른 변경을 덮어쓰지 않습니다. `replaceCards`는 먼저 dependent의 `dependsOn`을 대체 카드로 바꾼 뒤, 대체되는 카드를 leaf부터 취소합니다.
- 보드 동작은 호출한 run의 `Orchestrator` author로 저장합니다. 카드가 `in_progress` 또는 `verify`에 있으면 실행 중으로 보고 `card_running`으로 거절합니다. `interrupt`는 카드 상태를 먼저 전이한 뒤 `stopAttempt`를 부릅니다. 그러면 delivery는 Stopped로 끝나고, 카드는 그 뒤에 다시 배정됩니다.
- 사람 결정 요청의 정체성은 카드와 `DecisionOccasion`(무엇 때문에 묻는지)뿐입니다. 같은 occasion을 다시 물으면 같은 요청이고, 그때 본 사실(`DecisionKind`)이 달라졌을 때만 `human_decision_facts`에 다음 `seq` 행을 더합니다. 답은 화면이 본 `factsSeq`를 함께 보내고, 대기 중인 요청의 최신 `seq`와 다르면 `facts_changed`로 거절합니다. 답한 뒤나 닫힌 뒤에는 사실을 더하지 않습니다.
- 카드를 retire할 때는 열린 사람 결정 대기를 `card_stopped`로 닫습니다. 닫기는 답이 아니므로 카드를 옮기지 않습니다. 그다음 worktree를 `Cancelled`로 settle합니다.
- 대화가 다른 Goal instance로 교체한 Goal은 이 Goal이 기다릴 대상 목록에서 뺍니다. 기준은 `workflows.goalInstanceId(sessionId)`와 같은지입니다.
- `BoardHealth`는 메모리에만 있습니다. 한 번 멈춘 보드는 `restart` 전까지 그 상태를 유지하고, 이후 들어오는 step 보고가 멈춘 이유를 덮지 않습니다. owner를 재시작하면 모든 보드가 healthy로 다시 시작합니다.
- 보드(`kanban_goals`), Goal 일정, 카드 시도는 세션과 프로젝트를 따로 저장하지 않습니다. Goal instance(`workflow_goal_instances`)와 그 세션에 조인해 찾습니다. `project_root`는 보드가 worktree를 만든 저장소 위치라 보드에 남깁니다.
- 시각은 `Clock.currentTimeMillis`로 읽습니다. `CardLadder.notBefore`는 Clock 기준 밀리초입니다. `CardAttemptOutcome`, `AssignmentHold`, `CardHoldReason`, notes는 JSON 문자열 컬럼에 Schema로 encode·decode하므로, 바꿀 때는 저장된 행과의 호환성을 지켜야 합니다.
- 카드 큐에는 delivery 한도가 없습니다(계획 059). 다시 배달되는 것은 충돌, 결과 기록 실패, 저장소 실패뿐이고, 재시작 뒤 같은 시도를 다시 배달하면 `CardAgentRun.previousRun`이 앞선 배달의 run을 알립니다. 그 run이 같은 agent 대화(같은 generation)의 run일 때만 이어 가는 run이 되고, 새 generation의 첫 run은 새 대화라서 이어 가는 run이 아닙니다(`sameGeneration`, `kanban_card_runs.generation`). 그 run이 끊긴 run을 이어 가던 run이고 단계를 하나도 저장하지 못했으면 카드는 agent 실패로 사다리에 들어갑니다. 다시 배달된 배달이 agent run을 남기지 못하고(등록한 run이 없거나 그 run의 `chat_runs` 행이 없고) 또 끊기면, 다음 배달은 agent를 부르지 않고 `Agent { not_started }`로 사다리에 들어갑니다(`CardAttempts.startDelivery`, attempt의 `delivery`·`delivery_run_id`). 읽지 못하는 payload는 dead-letter로 가고 `DeadLettered`로 막힙니다.
- 작업 에이전트가 바깥 원인(`cutFromOutside`)으로 끊기고 그 run이 진행했으면(`madeProgress`) `CardFailure.CutOff { code }`로 끝납니다. `failCard`는 이 실패에 `failureStreak`를 올리지 않고 `providerRetryDelay`만큼 기다린 뒤(`notBefore`, `RetryBackoff`) 같은 카드를 다시 배달합니다. 끊긴 run을 이어 가던 run이 단계 없이 또 끊기면 `Agent { failed }`로 사다리에 들어갑니다. 이어 가는 배달의 run은 `continues_cut`으로 적힙니다(`docs/decisions.md` "끊긴 실행은 사람에게 묻지 않고 이어 간다").
- 검증기(카드, Goal, 결과)와 Goal 충돌 해결 에이전트의 run이 바깥 원인으로 끊기고 진행했으면 `providerRetryDelay`만큼 기다린 뒤 새 run, 새 agent로 다시 돕니다(`subagent-card-agent.ts`의 `whileCutOff`). 이어 가던 run이 단계 없이 또 끊기거나, 검증기가 판정을 이미 기록했거나, 대기 뒤 세션이 다른 Goal을 돌리거나 사람이 Work Trace에서 그 task를 멈추거나 지웠으면 멈춥니다. 호출자는 마지막 run의 결과만 받으므로 카드 사다리, `VerifyFailed`, 충돌 해결 횟수에 세지 않습니다. `ChangedWork`는 첫 run 앞과 마지막 run 뒤를 비교합니다.
- 카드 검증은 최대 3라운드입니다. 라운드마다 카드의 현재 상태를 검증하고, 움직인 Goal 브랜치와 sync하면 다음 라운드가 필요합니다. 3라운드 안에 끝나지 않으면 카드는 `GoalBranchKeptMoving`으로 실패합니다.
- Goal 병합은 한 번에 `mergeRounds`(3)라운드까지 다시 검증하고 대상 브랜치를 전진시킵니다. 모든 라운드에서 대상 브랜치가 움직였을 때만 merge 상태를 `TargetMoving`으로 남기고, 다음 확인 때 다시 시도합니다.

## Side Effects

- SQLite(owner 연결의 `SqlClient`)를 읽고 씁니다. 대상 테이블은 `kanban_goals`, `kanban_card_attempts`, `kanban_cards`이고 change request, run, dead letter 행도 포함합니다(`CardAttempts`). Goal 일정·순서·사람 결정(`human_decision_facts`, `human_decision_closures`)·persisted queue 저장소도 SQL을 씁니다(서비스 doc 기준).
- 프로세스 안의 `PubSub`로 결과가 새로 기록된 Goal instance를 알립니다(`CardAttempts`).
- `AppEvents.publishSession(sessionId, "run-state")`로 보드 상태가 바뀐 것을 발행합니다(`BoardHealth`). 상태는 `Ref`에 둡니다.
- git 명령을 실행하고 파일 시스템을 바꿉니다. worktree 생성·제거, 카드·Goal 브랜치, commit, squash, merge, 사용자 브랜치 전진을 다루며 위치는 home 디렉터리 기준 `defaultWorktreesBase` 아래입니다(`gitCardWorktreesLayer`).
- `pushGoalBranch`가 `origin`으로 네트워크 push를 합니다.
- durable workflow와 DurableQueue를 씁니다(`CardAttemptExecution`, `HumanDecisionExecution`, `CardQueue` worker). 완료된 queue 요소는 정리 레이어가 지웁니다.
- 동시성을 제어합니다. `CardQueueGate`의 Semaphore로 전역 카드 동시 실행 수를 제한하고, `CardRuns`의 `FiberMap`으로 실행 중인 agent fiber를 interrupt합니다.
- 세션 subagent로 LLM 카드 에이전트와 검증기를 실행합니다(`subagentCardAgentsLayer`).

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
