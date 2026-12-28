# Context Agent 엔진 어휘

`context-generactive-agent` 엔진(그리고 이를 구동하는 `context-generactive-t3code`)이 함께 쓰는 표준 어휘입니다. 한국어 UI·도구 문구는 `lint/wording/policy.ts`가 자동으로 검사하고, 코드·문서·설계 논의에서는 아래 이름을 기준으로 맞춥니다.

## 실행 단위

| 표준 용어     | 코드 / 영문 | 피할 표현          | 뜻                                                                                                                                                         |
| ------------- | ----------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 실행          | `Run`       | `Turn`             | 에이전트 루프가 시작해 끝나거나 멈추거나 사용자 입력을 기다릴 때까지의 한 번의 실행입니다. 도구 호출·서브에이전트·중간 개입은 모두 한 `Run` 안에 속합니다. |
| 발언 / 메시지 | `Statement` | `Turn`, `Raw turn` | 대화와 기억 그래프에 기록되는 사용자 또는 어시스턴트의 개별 발언입니다.                                                                                    |

`Turn`은 ACP·외부 프로바이더 프로토콜 경계(`PromptTurn` 등)와 그 어댑터에만 남깁니다. 한 번의 실행을 뜻하면 `Run`, 메시지 하나를 뜻하면 `Statement`, 모델이 한 번 답한 것을 뜻하면 응답(`Response`)으로 나눠 적습니다.

| 영역                  | 기존 표현                                     | 표준 표현                                                    |
| --------------------- | --------------------------------------------- | ------------------------------------------------------------ |
| 메시지 전달 방식      | `next_turn`                                   | `next_run`                                                   |
| 채팅 API의 거절 사유  | `no_user_turn`                                | `no_user_statement`                                          |
| 대화 압축             | `summarizedTurns`, `summarizeEarlierTurns`    | `summarizedStatements`, `summarizeEarlierConversation`       |
| 테스트용 모델 응답    | `ScriptedTurn`, `turnGate`, `delayedTurnGate` | `ScriptedResponse`, `responseGate`, `delayedResponseGate`    |
| 기억 검색 평가 질문지 | `eval/search-set/turns.ts`, `turns` 명령      | `eval/search-set/user-statements.ts`, `user-statements` 명령 |

## 2계층 위키·질문·판단·어휘

프로젝트 위키는 코드 경로·확장자·커밋 해시를 포함하지 않는 **도메인 계층**과 아키텍처 결정을 담는 **개발자 계층**을 나누고, 두 계층을 **어휘(`Vocabulary`)**로 잇습니다.

| 계층   | 표준 용어     | 코드 / 영문         | 피할 표현                                                                    | 뜻                                                                                                                           |
| ------ | ------------- | ------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 도메인 | 도메인 페이지 | `DomainPage`        | —                                                                            | 코드 경로 없이 한국어 개념 요약과 `DomainRule` 목록을 담는 주제 페이지입니다.                                                |
| 도메인 | 도메인 규칙   | `DomainRule`        | —                                                                            | `DomainPage`에 속하며 사용자 발언 출처로 뒷받침되는 규범적 제품·비즈니스 규칙입니다.                                         |
| 도메인 | 배경 지식     | `KnowledgeArticle`  | —                                                                            | 규범적 `DomainRule`이나 기술적 `Adr`과 분리된 재사용 가능한 비규범적 배경 지식 문서입니다.                                   |
| 도메인 | 도메인 질문   | `DomainQuestion`    | `StakeholderQuestion`, `이해관계자 질문`                                     | 역할별로 묶이고 코드 용어 없이 읽히는 제품 동작 질문입니다. 기본 선택지와 근거가 있으며 답변은 규칙 출처가 됩니다.           |
| 도메인 | 에이전트 가정 | `AgentAssumption`   | —                                                                            | 계획자나 카드 에이전트가 `DomainQuestion`으로 막지 않고 기록하는 작은 구현 가정입니다.                                       |
| 개발자 | ADR           | `Adr`               | —                                                                            | 모듈 경로, 불변식, 버린 대안을 담는 아키텍처 결정 기록입니다.                                                                |
| 개발자 | 개발자 판단   | `DeveloperDecision` | `HumanDecision`, `human_decision`, `인간 결정`, `사람의 결정`, `사람의 판단` | 충돌·스펙 검사·재시도 소진·보호 브랜치 병합·배포 전 검토처럼 개발자가 고르는 판단입니다. 짧은 화면 라벨로는 `판단`을 씁니다. |
| 연결   | 어휘          | `Vocabulary`        | `Glossary`, `ProjectTerms`, `단어사전`, `용어집`                             | 모든 에이전트(엔진 run, Claude/Codex MCP)가 공유하는 어휘·구문과 피할 표현 목록입니다.                                       |

### 위키 생명주기

| 표준 용어    | 코드 / 영문    | 피할 표현                                           | 뜻                                                                                                              |
| ------------ | -------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Goal         | `Goal`         | `목표`                                              | 한 대화에 연결되어 승인된 `Plan`(격리된 Git worktree의 칸반 보드)으로 실행되는 최상위 작업 단위입니다.          |
| Plan         | `Plan`         | `계획`, `플랜`                                      | `Goal`을 실행하는 카드 목록과 의존 관계 계획입니다.                                                             |
| Wiki Base    | `Wiki Base`    | —                                                   | 프로젝트의 단일 정본 LLM 위키 원장(`baseRevision`)입니다. 승격된 `Wiki Overlay`로만 바뀝니다.                   |
| Wiki Overlay | `Wiki Overlay` | —                                                   | `Goal` 단위로 `Wiki Base` 위에 얹는 스펙 변경층(`draft` → `approved` 잠금 → `promoted` 또는 `discarded`)입니다. |
| 위키 제안    | `WikiProposal` | `DistilledOverlay`, `wiki-distill`, `증류 오버레이` | 위키화 잡이 생성해 사람의 승인·폐기를 기다리는 배치 위키 제안입니다. `Wiki Base`에 바로 올리지 않습니다.        |

## 모호한 `settle*` 금지 기준

새 코드와 리팩터링에서는 모호한 `settle` / `settled` / `settlement` 이름을 쓰지 않고, 실제 상태 전이를 드러내는 구체 동사를 씁니다.

| 영역                         | 기존 표현                                                                                   | 표준 표현                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 칸반 worktree 정리           | `CardWorkspace.settle`, `WorktreeSettlement`, `settleCard`, `settleGoal`, `settleDelivered` | `cleanup`, `WorktreeCleanup`, `cleanupCardWorktree`, `cleanupEndedGoal`, `cleanupDeliveredCard` |
| 새 Goal 전환 요청 처리       | `NewGoalSettlement`, `settleNewGoal`, `settleNewGoalRequest`                                | `NewGoalResolution`, `resolveNewGoal`                                                           |
| 칸반 보드 변경 요청 처리     | `settleChangeRequest`, `settle_change_request`                                              | `resolveChangeRequest`, `resolve_change_request`                                                |
| 대화 대기열·요청 후처리      | `settleQueue`, `settleQueueAfter`, `settleRequest`, `settleAfterResponse`                   | `advanceQueue`, `advanceQueueAfterRun`, `completeRequest`, `finalizeResponse`                   |
| OAuth / MCP 로그인 완료      | `settleLogin`                                                                               | `finishLogin`                                                                                   |
| 카드 승인·병합 완료          | `settleCardApproval`, `mergeSettled`, `settledMerge`                                        | `resolveCardApproval`, `mergeCompleted`, `completedMerge`                                       |
| 코드 실행의 도구 호출과 결과 | `settleCall`, `settledOf`                                                                   | `answerCall`, `evaluationResult`                                                                |
| 하위 에이전트의 끝           | `settled`, `callSettled`, `onSettled`, `subagent_settlement_not_recorded`                   | `ended`, `callFinished`, `onEnded`, `subagent_end_not_recorded`                                 |
| 모델 응답 뒤의 도구 실행     | `settled`                                                                                   | `responseEnded`                                                                                 |
| 계정 추가 로그인의 끝        | `settle`, `settled`                                                                         | `finishLogin`, `finished`                                                                       |
| 발언 해석과 색인             | `settled`, `settle`                                                                         | `interpreted`, `writeOutcome`                                                                   |
| 저장된 비밀 가리기           | `settle`                                                                                    | `writeHidden`                                                                                   |
| 백그라운드 작업의 끝         | `settled`                                                                                   | `taskEnds`                                                                                      |
| durable workflow의 한 차례   | `settledResult`                                                                             | `endOfPass`                                                                                     |

업스트림 T3 Code의 스레드 정리(`thread.settle`)와 JavaScript의 `Promise.allSettled`처럼 우리가 정하지 않은 이름은 그대로 둡니다. 정산을 뜻하는 업무 낱말 settlement도 이 기준과 관계없습니다.

## 단계별 전환 원칙

1. **1차 (완료)**: 표준 어휘 정의(`docs/vocabulary.md`, `docs/decisions.md`, 엔진 `save_vocabulary`), 한국어 문구 린트(`lint/wording/policy.ts`) 강제, `knip:check` 도입.
2. **2차 (완료)**: 내부 심볼·서비스 리네임(`settle*` 6개 영역 → `DomainQuestion` / `DeveloperDecision` → `Vocabulary` → 내부 `Turn` 심볼 `Statement`/`WriteSlots`).
3. **3차 (완료)**: HTTP API(`/api/projects/vocabulary`, `/api/projects/:project/vocabulary`), `engine-mcp`(`read_vocabulary`, `save_vocabulary`, `answer_domain_question`), 플래너 도구명(`save_vocabulary`, `resolve_change_request`, `developer_decision`, `vocabulary_term`) 전환 완료. `0.11.4` SQLite DB는 물리 테이블·컬럼을 유지하고 읽기 경계에서 디코딩한다. `context-generactive-t3code` 어댑터는 새 wire 이름과 `0.11.4` fallback을 함께 지원한다.
4. **4차 (완료)**: 앞 단계가 닿지 않은 파일(코드 실행·하위 에이전트·OAuth·색인·평가 도구·테스트·README)의 `settle*`·내부 `turn`·`glossary`를 위 두 표의 이름으로 바꿨다. 파일별 예외를 두지 않는다. 남은 옛 이름은 저장된 DB·workflow 이름, 적용된 마이그레이션, `0.11.4` fallback, 외부 프로토콜·라이브러리 이름, 날짜가 붙은 과거 기록뿐이다.
