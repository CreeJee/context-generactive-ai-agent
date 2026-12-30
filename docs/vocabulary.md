# Context Agent 엔진 어휘

`context-generactive-agent` 엔진(그리고 이를 구동하는 `context-generactive-t3code`)이 함께 쓰는 표준 어휘입니다. 한국어 UI·도구 문구는 `lint/wording/policy.ts`가 자동으로 검사하고, 코드·문서·설계 논의에서는 아래 이름을 기준으로 맞춥니다.

이 문서에는 이름을 짓는 기준과 바탕이 되는 말이 있습니다. 대화, 보드, 메모리, 승인처럼 영역마다 쓰는 말은 [합의한 단어](agreed-words.md)에 있습니다. 파일, 폴더, 표, 도구의 이름도 두 문서의 말로 짓습니다.

일반적인 행동은 누가 무엇을 하는지 그대로 씁니다. 기존 어휘의 뜻을 보충하는 상태나 필드는 그 항목에서 설명합니다. 맞는 말이 없으면 새 말을 짓기 전에 사용자에게 제안하고, 합의한 뒤에 목록에 더합니다.

## 대화와 발언

| 표준 용어 | 코드 / 영문 | 피할 표현          | 뜻                                                                              |
| --------- | ----------- | ------------------ | ------------------------------------------------------------------------------- |
| 발언      | `Statement` | `Turn`, `Raw turn` | 사용자나 에이전트가 대화에서 한 말 한 건입니다.                                 |
| 메시지    | `Message`   | —                  | 대화에 저장되는 기록 한 건입니다. 발언 외에 도구 호출과 도구 결과도 포함합니다. |

`Turn`은 ACP·외부 제공자 프로토콜 경계(`PromptTurn` 등)와 그 어댑터에만 남깁니다. 화면에서는 에이전트가 무엇을 하는지, 무엇을 기다리는지 설명합니다. 사용자나 에이전트가 한 말은 발언(`Statement`), 모델이 한 번 답한 것은 응답(`Response`)입니다.

Context Agent가 ACP 요청에 안내문을 덧붙이면 `<user_request>` 안의 본문만 사용자 발언으로 저장합니다. 일반 요청은 사용자가 보낸 본문을 저장합니다. 앱이 함께 보낸 안내문은 사용자 발언이나 승인의 근거가 될 수 없습니다.

대화 API에서 `sessionId`는 대화 하나를, `runId`는 그 안에서 에이전트가 답변이나 작업을 시작해 마치거나 중단되거나 승인을 기다릴 때까지의 기록을 구분합니다. 한 실행에 여러 모델 호출과 도구 호출이 포함될 수 있습니다. 취소 요청은 `sessionId`로 현재 실행을 찾습니다. 이벤트 연결만 끊기면 같은 `runId`로 마지막 이벤트 다음부터 읽습니다. ACP에서 승인 요청에 답하면 새 `runId`로 이어 가고, 앞선 실행을 `parentRunId`로 가리킵니다.

서브에이전트 위임에서 `parentRunId`는 작업을 맡긴 쪽을 가리킵니다. Goal 보드가 맡겼다면 `board:`로 시작하는 값입니다. 서브에이전트가 실제로 수행한 작업의 이벤트는 위임 기록의 `chatRunId`로 조회합니다. Goal 태스크 대기열과 앱에서는 이 값을 `subagentRunId`로 구분합니다. 재시작 뒤 같은 시도를 다시 전달하면 `attemptNo`가 같아도 새 실행 기록이 생길 수 있습니다.

`Run`이나 `Step`을 별도 작업 단위로 두지 않습니다. Plan에 적은 작업은 Goal 태스크(`GoalTask`), 그 작업을 한 번 맡기는 단위는 Goal 태스크 시도(`GoalTaskAttempt`)입니다. `GoalRun`, `GoalTaskRun`, `PlanStep`은 피합니다. `RunLoop`로 뭉뚱그렸던 실행·검증·병합의 조율은 Goal 오케스트레이션, 재시작 후 이어 가는 구현 방식은 지속 워크플로라고 씁니다. `run tests`, `step by step`, `resume` 같은 일반 표현은 쓸 수 있습니다.

| 영역                    | 기존 표현                                     | 표준 표현                                                    |
| ----------------------- | --------------------------------------------- | ------------------------------------------------------------ |
| 메시지 전달 방식        | `next_turn`                                   | `next_run`                                                   |
| 대화 압축               | `summarizedTurns`, `summarizeEarlierTurns`    | `summarizedStatements`, `summarizeEarlierConversation`       |
| 테스트용 모델 응답      | `ScriptedTurn`, `turnGate`, `delayedTurnGate` | `ScriptedResponse`, `responseGate`, `delayedResponseGate`    |
| 메모리 검색 평가 질문지 | `eval/search-set/turns.ts`, `turns` 명령      | `eval/search-set/user-statements.ts`, `user-statements` 명령 |

## Goal의 낱말

뜻 하나에 한국어 이름과 영어 이름을 하나씩만 둡니다. 화면 문구, 문서, 모델에게 주는 지시문이 이 짝을 쓰고, 코드 이름은 영어 이름을 따릅니다.

| 한국어              | 영어                     | 코드                       | 피할 표현                                 | 뜻                                                                                                                                                                        |
| ------------------- | ------------------------ | -------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal                | Goal                     | `Goal`                     | `목표`                                    | 플래너가 Plan을 세우고 보드에서 실행하는 작업입니다. 대화마다 한 번에 하나만 진행합니다. 기대 결과와 지켜야 할 제약, 제외할 범위, 진행 전에 답이 필요한 질문을 적습니다.  |
| Goal 태스크         | Goal task                | `GoalTask`                 | `카드`, `card`, `step`, `태스크`          | Plan을 이루는 작업 하나입니다. 에이전트 하나가 맡고, 완료 조건으로 검증받습니다. 앞의 Goal을 떼지 않습니다.                                                               |
| Goal 태스크 규칙    | Goal Task Rule           | `GoalTaskRule`             | `작업 규칙`, `Work rule`                  | Goal 태스크가 `ruleRefs`로 참조하는 실행·검증 규칙입니다. Goal 정의나 Plan 작성에만 쓰는 규칙은 제외합니다.                                                               |
| Goal 보드           | Goal board               | `goalBoard`, `Board…`      | `칸반`, `kanban`                          | 한 Goal의 Goal 태스크를 상태별로 보여 주고 조작하는 곳입니다. 요약 조회는 주요 정보만 보여 주며, 보드 대기가 끝나면 승인 요청이나 변경 등 대기가 끝난 이유를 알려 줍니다. |
| Goal 오케스트레이션 | Goal orchestration       | `GoalOrchestration`        | `보드 루프`, `board loop`, `run loop`     | 엔진이 정해진 규칙을 따라 Goal 태스크의 실행, 검증과 병합을 진행하고 마지막에 Goal 병합을 처리하는 일입니다.                                                              |
| 플래너              | Planner                  | `planner`                  | `계획자`, `Plan 작성자`, `오케스트레이터` | Plan을 쓰고 고치는 에이전트입니다.                                                                                                                                        |
| 기대 결과           | Expected result          | `expectedResult`           | `outcome`                                 | Goal이 끝났을 때 사용자가 얻어야 할 결과입니다. Goal 하나에 여럿이 있을 수 있고, 각 Goal 태스크가 기여하는 기대 결과를 지정합니다.                                        |
| 완료 조건           | Acceptance criteria      | `acceptanceCriteria`       | —                                         | 개별 Goal 태스크의 작업을 통과로 판단하기 위해 충족해야 하는 기준입니다. Goal 태스크 검증자가 이 기준으로 검증합니다.                                                     |
| Goal 실행 순서      | Goal Execution Order     | `GoalExecutionOrder`       | `Goal order`, `Goal 순서`                 | 프로젝트 안에서 실행 가능한 Goal에 빈자리를 배정하는 순서입니다. 대기 중인 Goal은 건너뜁니다.                                                                             |
| 검증                | Verification             | `verify`, `verification`   | `스펙 검사`, `check`                      | 검증 대상을 기준과 대조하는 일입니다. Goal 태스크에는 완료 조건을, 기대 결과에는 연결된 작업의 결과를, Goal 전체에는 기대 결과와 제약을 적용합니다.                       |
| Goal 검증           | Goal Verification        | `GoalVerification`         | `Verdict`, `판정`                         | 병합 전에 Goal 브랜치 전체를 검증합니다. 검증은 통과·실패(Pass / Fail), 승인 요청은 승인·반려(Approval / Rejection)로 구분합니다.                                         |
| Plan 검증           | Plan Verification        | `verifyPlanDependencies`   | —                                         | Plan을 저장하거나 편집할 때 의존 관계와 기대 결과 참조를 검사합니다. 실행을 허락하는 Plan 승인과 구분합니다.                                                              |
| 미검증              | Unverified               | `Unverified`               | `Unjudged verification`                   | 검증이 결과 없이 끝나 검증만 다시 해야 하는 상태입니다. 검증 대기에는 아직 첫 검증을 시작하지 않은 경우도 포함됩니다.                                                     |
| Goal 브랜치         | Goal Branch              | `goalBranchName`           | Goal 태스크 대상 브랜치                   | 같은 저장소에서 한 Goal의 모든 Goal 태스크가 병합되는 Git 브랜치입니다. Goal 병합은 이 브랜치에서 사용자의 Goal 대상 브랜치로 진행합니다.                                 |
| Goal 병합 브리핑    | Goal Merge Briefing      | `GoalMergeBriefingView`    | 배포 전 브리핑                            | 위키 변경, 도메인 질문과 에이전트 가정을 담은 Goal 병합 검토 자료입니다.                                                                                                  |
| Goal 병합 검토      | Goal Merge Review        | `GoalMergeReview`          | 배포 전 검토, `PreReleaseReview`          | Goal 검증 후 사용자가 Goal 병합 브리핑을 읽고 Goal 병합 방법을 고르거나 플래너에게 재작업을 요청하는 개발자 판단입니다.                                                   |
| Goal 태스크 재조정  | Goal Task Reconciliation | `goal_task_reconciliation` | —                                         | 병합 전에 바뀐 도메인 질문의 답에 맞춰 플래너가 영향을 받는 Goal 태스크를 고칩니다.                                                                                       |
| 결과                | Result                   | `result`                   | `outcome`                                 | 실행이나 요청이 어떻게 끝났는지입니다.                                                                                                                                    |

`orchestrator`는 세 가지 의미로 쓰여 혼동을 주므로 쓰지 않습니다. Goal 태스크를 정해진 규칙대로 실행하는 일은 Goal 오케스트레이션(`GoalOrchestration`), 판단하는 에이전트는 플래너, 모델에게 상황을 전하는 쪽은 엔진(`engine`)입니다.

## 도구 이름의 동사

모델이 부르는 도구의 이름은 하는 일을 동사로 드러냅니다. 저장된 것을 읽고 고치는 도구는 아래 셋만 씁니다. `update`, `change`, `save`는 전체를 쓰는지 일부를 고치는지 알 수 없어서 쓰지 않습니다.

| 동사    | 뜻                                                            | 예                                                |
| ------- | ------------------------------------------------------------- | ------------------------------------------------- |
| `read`  | 읽습니다.                                                     | `read_goal_board`, `read_domain_questions`        |
| `write` | 전체를 새로 씁니다.                                           | `write_goal`, `write_plan`                        |
| `edit`  | 일부를 바꿉니다. 더하기, 지우기, 상태 바꾸기도 여기에 듭니다. | `edit_goal_board`, `edit_vocabulary`, `edit_plan` |

## 2계층 위키·질문·판단·어휘

프로젝트 위키는 코드 경로·확장자·커밋 해시를 포함하지 않는 **도메인 계층**과 아키텍처 결정을 담는 **개발자 계층**을 나누고, 두 계층을 **어휘(`Vocabulary`)**로 잇습니다.

| 계층   | 표준 용어     | 코드 / 영문         | 피할 표현                                                                    | 뜻                                                                                                                                                                                         |
| ------ | ------------- | ------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 도메인 | 도메인 페이지 | `DomainPage`        | —                                                                            | 코드 경로 없이 한국어 개념 요약과 `DomainRule` 목록을 담는 주제 페이지입니다.                                                                                                              |
| 도메인 | 도메인 규칙   | `DomainRule`        | —                                                                            | 제품이 어떤 조건에서 어떻게 동작해야 하는지 출처와 함께 기록합니다. 스펙 승인 시 규칙 본문과 도메인 페이지의 제목·요약에 저장소 경로나 코드 확장자가 있는지 검사합니다.                    |
| 도메인 | 배경 지식     | `KnowledgeArticle`  | —                                                                            | 여러 작업에서 참고할 수 있는 개념 설명이나 배경 자료입니다. 제품의 필수 동작은 도메인 규칙에, 기술 선택은 ADR에 적습니다.                                                                  |
| 도메인 | 도메인 질문   | `DomainQuestion`    | `StakeholderQuestion`, `이해관계자 질문`                                     | 역할별로 묶이고 코드 용어 없이 읽히는 제품 동작 질문입니다. 기본 선택지와 근거가 있으며 답변은 규칙 출처가 됩니다.                                                                         |
| 도메인 | 에이전트 가정 | `AgentAssumption`   | —                                                                            | 플래너나 Goal 태스크 에이전트가 `DomainQuestion`으로 막지 않고 기록하는 작은 구현 가정입니다.                                                                                              |
| 개발자 | ADR           | `Adr`               | —                                                                            | 모듈 경로, 불변식, 버린 대안을 담는 아키텍처 결정 기록입니다.                                                                                                                              |
| 개발자 | 개발자 판단   | `DeveloperDecision` | `HumanDecision`, `human_decision`, `인간 결정`, `사람의 결정`, `사람의 판단` | 충돌·검증 실패·재시도 소진·보호 브랜치 병합·Goal 병합 검토 등에서 개발자가 다음 행동을 선택하는 일입니다. 스펙 검증의 연속 실패로 요청하는 개발자 판단은 `SpecVerificationRejected`입니다. |
| 연결   | 어휘          | `Vocabulary`        | `Glossary`, `ProjectTerms`, `단어사전`, `용어집`                             | 모든 에이전트(엔진 run, Claude/Codex MCP)가 공유하는 어휘 항목의 목록입니다.                                                                                                               |
| 연결   | 어휘 항목     | `VocabularyEntry`   | `VocabularyTerm`, `glossary term`                                            | 프로젝트가 정한 말 한 개의 한국어 이름, 영어 이름, 뜻, 피할 표현을 담습니다. 영어 이름이 없는 항목도 에이전트가 읽을 수 있습니다.                                                          |

### 위키 생명주기

| 표준 용어      | 코드 / 영문    | 피할 표현                                           | 뜻                                                                                                                                                                                                                    |
| -------------- | -------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal           | `Goal`         | `목표`                                              | 한 대화에 연결되어 승인된 `Plan`에 따라 Goal 보드에서 실행되는 최상위 작업 단위입니다.                                                                                                                                |
| Plan           | `Plan`         | `계획`, `플랜`                                      | 플래너가 Goal을 이루기 위해 작성한 계획입니다. Goal 태스크, 의존 관계, 각 태스크가 기여하는 기대 결과, 위험 요소와 미해결 질문을 담습니다.                                                                            |
| Wiki Base      | `Wiki Base`    | —                                                   | 프로젝트에서 확정된 도메인 규칙, 배경 지식, ADR과 어휘를 담는 위키입니다. 위키 승격으로 변경분을 반영할 때마다 개정 번호(`baseRevision`)가 올라갑니다.                                                                |
| Wiki Overlay   | `Wiki Overlay` | —                                                   | Wiki Base 위에 작성한 위키 변경분입니다. Goal에서 읽을 때는 활성 변경분을 Wiki Base에 겹쳐 봅니다. 스펙 승인으로 잠그고 Goal 병합으로 반영하며 Goal 취소 시 폐기합니다. 위키 변경 제안과 사용자 직접 편집에도 씁니다. |
| 위키 변경 제안 | `WikiProposal` | `DistilledOverlay`, `wiki-distill`, `증류 오버레이` | 메모리 배치 위키 초안 작성으로 만든 위키 변경 제안 묶음입니다. 승인하면 위키 승격으로 Wiki Base에 반영하고 폐기하면 원래 내용을 유지합니다.                                                                           |

## 모호한 `settle*` 금지 기준

새 코드와 리팩터링에서는 모호한 `settle` / `settled` / `settlement` 이름을 쓰지 않고, 실제 상태 전이를 드러내는 구체 동사를 씁니다.

| 영역                            | 기존 표현                                                                                   | 표준 표현                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Goal 태스크의 Git 워크트리 정리 | `CardWorkspace.settle`, `WorktreeSettlement`, `settleCard`, `settleGoal`, `settleDelivered` | `cleanup`, `WorktreeCleanup`, `cleanupGoalTaskWorktree`, `cleanupEndedGoal`, `cleanupDeliveredGoalTask` |
| 새 Goal 전환 요청 처리          | `NewGoalSettlement`, `settleNewGoal`, `settleNewGoalRequest`                                | `NewGoalResolution`, `resolveNewGoal`                                                                   |
| Goal 태스크 변경 요청 처리      | `settleChangeRequest`, `settle_change_request`                                              | `resolveChangeRequest`, `resolve_change_request`                                                        |
| 대화 대기열·요청 후처리         | `settleQueue`, `settleQueueAfter`, `settleRequest`, `settleAfterResponse`                   | `advanceQueue`, `advanceQueueAfterRun`, `completeRequest`, `finalizeResponse`                           |
| OAuth / MCP 로그인 완료         | `settleLogin`                                                                               | `finishLogin`                                                                                           |
| Goal 태스크 승인·병합 완료      | `settleCardApproval`, `mergeSettled`, `settledMerge`                                        | `resolveGoalTaskApproval`, `mergeCompleted`, `completedMerge`                                           |
| 코드 실행의 도구 호출과 결과    | `settleCall`, `settledOf`                                                                   | `answerCall`, `evaluationResult`                                                                        |
| 서브에이전트의 끝               | `settled`, `callSettled`, `onSettled`, `subagent_settlement_not_recorded`                   | `ended`, `callFinished`, `onEnded`, `subagent_end_not_recorded`                                         |
| 모델 응답 뒤의 도구 실행        | `settled`                                                                                   | `responseEnded`                                                                                         |
| 계정 추가 로그인의 끝           | `settle`, `settled`                                                                         | `finishLogin`, `finished`                                                                               |
| 발언 해석과 색인                | `settled`, `settle`                                                                         | `interpreted`, `writeResult`                                                                            |
| 저장된 비밀 가리기              | `settle`                                                                                    | `writeHidden`                                                                                           |
| 백그라운드 작업의 끝            | `settled`                                                                                   | `taskEnds`                                                                                              |
| durable workflow의 한 차례      | `settledResult`                                                                             | `endOfPass`                                                                                             |

업스트림 T3 Code의 스레드 정리(`thread.settle`)와 JavaScript의 `Promise.allSettled`처럼 우리가 정하지 않은 이름은 그대로 둡니다. 정산을 뜻하는 업무 낱말 settlement도 이 기준과 관계없습니다.

## 메모리와 위키 초안

- 메모리 노드(Memory Node, `MemoryNode`)는 메모리에 저장된 기록 한 건이다. 메모리 엣지(Memory Edge, `MemoryEdge`)는 두 노드 사이의 방향이 있는 관계다.
- 메모리 배치 위키 초안 작성(Memory Batch Wiki Drafting, `ProjectMemoryBatches.startWikiDrafting`)은 메모리에서 위키 변경 제안을 만든다. 메모리 검색 색인 갱신 및 발언 정정 추적과 별도로 실행하며, 사용자가 승인한 제안만 Wiki Base에 반영한다.

## 저장하고 주고받는 이름

HTTP 경로·필드·값·거절 사유, DB 표·열·JSON, workflow 이름, 모델에게 보이는 도구 이름·입력·결과도 위 이름을 쓴다. 코드와 데이터의 이름이 같으므로 그 사이를 잇는 변환을 두지 않는다.

- 저장된 이름을 바꿀 때는 마이그레이션으로 한 번에 옮긴다. 두 이름을 모두 읽는 코드나 SQL의 `CASE`를 두지 않는다. JSON 안의 이름은 `src/db/stored-json.ts`로 옮긴다.
- workflow나 큐의 이름을 바꾸면 실행 id와 큐 항목 id도 바뀐다. 저장된 것을 끝난 것까지 함께 옮긴다. 옮기지 않으면 기다리던 실행이 재시작한 뒤 이어지지 않고, 이미 답한 결정을 다시 묻거나 일하던 Goal 태스크를 처음부터 다시 돌린다.
- 주고받는 이름을 바꾸면 Context Agent 앱의 `engineRelease.ts`와 읽는 쪽을 같은 릴리스에서 함께 올린다.
- 사람과 모델이 쓴 글, 메모리 노드, 옛 마이그레이션이 읽는 이름은 기록이므로 그대로 둔다.
- 밖에서 정한 이름은 그대로 둔다. AG-UI의 `RUN_FINISHED.outcome`, ACP의 `outcome`과 `turn`이 여기에 든다. ACP의 turn 하나에 여러 실행이 포함될 수 있다.
