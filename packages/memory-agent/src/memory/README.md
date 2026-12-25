# memory

## Overview

`src/memory`는 memory-agent의 장기 기억 그래프 계층이다. 대화 메시지를 append-only `nodes`와 `edges`(구조 링크와 LLM 링크)로 SQLite에 기록하고(`Nodes`, `Recorder`), 벡터·텍스트 검색으로 찾은 결과를 그래프 탐색의 시드로 쓴다(`MemorySearch`, `Graph`).

저장된 사용자 발화는 LLM이 사후에 해석해 topic·corrects·retracts·related 관계를 붙인다(`Interpreter`, `Interpretations`). 그 결과를 바탕으로 출처 추적, 증거 읽기, 최신 결정 해석, 그래프 수리를 제공한다.

임베딩·네이티브 검색 worker는 하위 디렉터리가 맡고, 이 디렉터리는 그 위에서 저장·질의 규칙을 정한다.

## Interface

- `Nodes` — 모든 메시지를 담는 append-only 저장소 `Context.Service`(`Nodes.layer`). 쓸 때 구조 edge를 함께 만든다. `get`, `page`, `append` 등을 제공한다. 갈라 낸 대화(`session_forks`)에서는 `latestOfKind`, `recentOfKind`, `toolResultIds`, `userMessages`, `carriedTexts`가 원본(과 그 원본)이 갈라진 지점까지 기록한 node를 그 대화의 것처럼 읽는다. `session`은 그 대화가 직접 기록한 node만 준다
- `Node` / `NodeKind` / `NodeDetail` / `NewNode` / `NodeRow` / `nodeOfRow` / `EdgeRow` / `edgeOfRow` — 노드 Schema, SQLite 행 Schema, 행을 도메인 값으로 바꾸는 변환 함수
- `NodeStoreFailed` — 노드 저장소 읽기·쓰기 실패 TaggedError
- `textWindow` / `evidencePageLength`(4000) / `EvidencePage` — surrogate pair 중간에서 끊지 않는 UTF-16 텍스트 창, read_evidence 한 페이지의 글자 수, 페이지 결과 타입
- `Edge` / `EdgeKind` / `EdgeOrigin` / `edgeWeights` / `NodeLink` — edge Schema, 종류(calls·returns·reply·touches·next·corrects·retracts·about·related·cites·supersedes; cites·supersedes는 진행 메모 node `note`가, cites는 Plan 버전 node `plan`도 쓴다)와 출처(structure·llm), 종류별 탐색 신뢰 가중치, writer가 선언할 수 있는 구조 링크(calls·returns는 새 node가 `to`, reply·cites·supersedes는 새 node가 `from`). `NewNode.inFlow: false`인 node는 대화 흐름 밖에서 적혀 세션의 마지막 node에서 `next` edge를 받지 않는다
- `Graph` — 그래프 탐색 서비스(`Graph.layer`, 키 `memory-agent/memory/graph`). `traverse(seeds, options)`는 utility 우선으로 바깥쪽을 탐색하고(`beforeSeq`가 있으면 그 seq 전에 저장된 노드만 방문), `(nodeId, climbedTool)` 상태를 분리해 직접 시드의 외향 확장을 보존한다. `calls`/`returns` 역방향 진입 뒤 형제 호출(`calls` `out`)로 퍼지는 지그재그와 `next` 간선을 통한 `tool_call`/`tool_result` 연속 진입을 막되 `touches`·`cites` 뒤 1:1 `returns` `out`은 허용한다. `trace(id)`는 원인 사슬과 그 사슬을 정정·철회한 노드(`challengedBy`)를 돌려준다
- `GraphReadFailed` / `Hop` / `Visit` / `TraverseOptions` / `TraverseResult` / `Provenance` — 그래프 읽기 실패 오류와 탐색·출처 결과 타입
- `MemorySearch` — 이전 메시지를 찾는 서비스(`MemorySearch.layer`, `MemorySearch.tuned(partial)`). 벡터·텍스트 매치를 시드로 그래프를 탐색한다(`orderedVisits`에서 시드당 최대 2개의 그래프 확장 도구 방문에 감쇠 계수 `0.85`를 적용해 경쟁시키고 3번째 이후만 뒤로 밀어 고신뢰 도구 근거와 직접 시드를 함께 지킨다). `rerank`가 켜진 검색은 채널마다 상위 10개를 합쳐 fused 점수가 높은 20개(`rerankedCandidates`)를 후보로 고르고 `locateMatchWindow`(변별력 높은 질의어를 RegExp로 찾아 앞부분 외 일치 구간을 고르고 `spans`에 캐시)로 잘라 `Reranker`에 넘기고, 비-정확 질의에서는 도구 출력에 `toolRerankPenalty`(1.0)을 둔 `effectiveRerankScore`와 새 순서대로 fused 점수를 다시 배분한다(점수 크기는 그대로라 그래프 탐색의 utility 하한이 같은 뜻이다). `namesSomethingExactly`는 문장부호·조사·선행 `.`/`_` 식별자를 정리하되 다어절 자연어 산문 질의를 정확 식별자 질의로 오인하지 않게 제한한다. `find`, `findMatches`, `allowedProjects`, `otherProjects`를 제공한다. `FindInput.otherProjects`(id 목록)는 다른 프로젝트 중 그것만 읽게 한다. `otherProjects(projectId)`는 다른 프로젝트까지 찾기가 읽는 다른 프로젝트를 가장 새 대화가 있는 것부터 `RecallProject{id, label}`로 돌려준다. label은 이름이고, 이름이 겹치면 `이름 (폴더 경로)`다. 지금 프로젝트의 읽기와 다른 프로젝트들의 읽기는 동시에 보낸다(reader worker 둘). `find`는 매치와 함께 아직 못 덮은 수(`unindexed`, `textUnindexed`, `uninterpreted`)를 세어 모델에 알리는 검색(find_memory, CLI)이 쓴다. `findMatches`는 그 수를 세지 않고 매치만 돌려준다. 턴의 기억 보충, 외부 agent의 기억 단서, 해석 후보 검색이 쓴다. 세는 검색은 읽기가 끝난 뒤 worker에 count를 따로 맡기고, 순위를 매기고 그래프를 걷는 동안 최대 2초(`coverageWait`, 읽기와 reranker가 받는 시간) 기다린다. 그 안에 오지 않거나 실패하면 `FindResult.coverage` 없이 답한다. count는 worker에서 끝까지 돈다. 읽기 안에서 세던 count가 바쁜 머신에서 2.9초 걸려 검색 전체를 실패시켰다(2026-11-23). 질문의 임베딩도 `SearchTuning.queryEmbedWait`(서버 기본 2초, 단발성 CLI는 콜드 CPU 적재를 허용하도록 `cliQueryEmbedWait` 15초)만큼 기다린다. 넘으면 벡터 채널 없이 읽고 `degraded`에 `"vector"`를 적는다. 그 batch는 임베딩 worker에서 끝까지 돈다. ONNX worker(`embed-worker`, `rerank-worker`)는 `onnxWorkerLayer`(`onnx-worker.ts`)로 실행되어 Scope 종료 시 강제 `worker.terminate()` 대신 네이티브 적재·추론이 끝날 때까지 기다린 뒤 정상 종료한다
- `FindInput` / `Match` / `FoundMatches` / `SearchCoverage` / `FindResult` / `SkippedRead` / `NativeMemorySearchFailed` — 검색 입력(`beforeSeq`: 그 seq 전에 저장된 노드만 찾고 그래프로 닿는다. 지난 발언을 해석할 때 쓴다. 찾은 노드의 정정 표시는 지금 기준. `rerank`: reranker가 돌면 상위 결과를 그 순서로 둔다. find_memory, compaction의 기억 보충, 외부 agent의 기억 단서가 켜고, 해석 후보 검색은 끈다)과 결과(`Match.parentSessionId`·`agent`: 하위 에이전트 세션의 매치면 그 대화와 하위 에이전트 이름, 카드 에이전트는 `card-<card>-g<n>`, 대화 자신의 매치면 둘 다 null. `Match.memo`: 진행 메모 node `note`의 매치에만 있고, 사용자가 확인한 말이 아니라는 라벨, 인용한 근거 node id, 그 항목을 대체한 뒤의 항목 id(`replacedBy`, 아직 서 있으면 null)를 담는다), 실패해도 건너뛰고 진행한 읽기의 기록(reason·stage·elapsedMs), 네이티브 검색 실패 오류
- `fuseRanks` (`rank-fusion.ts`) — RRF 순위 병합. 순위만 쓰고 점수를 0–1로 맞춘다. 기억 검색과 스킬 검색이 함께 쓴다
- `searchTerms` / `namesSomethingExactly` / `searchTuning` / `SearchTuning` — 검색어 분리(3자 이상은 lexical 색인의 trigram 구절, 두 글자는 그 글자로 시작하거나 끝나는 gram), 정확한 이름(에러 코드·경로·식별자·버전·해시·포트)이 든 질의인지 판별, 검색 튜닝 값(`queryEmbedWait` 선택 override 포함)
- `readStructuredEvidence` — `Effect.fn("Memory.readStructuredEvidence")`. 노드 원문 페이지에 출처·변경·판정(`evidenceContext`)을 붙여 돌려준다. 노드가 없거나 범위 밖이면 null
- `traceStructuredEvidence` / `EvidenceReadFailed` — 같은 범위·권한 규칙으로 출처 사슬, 적용된 변경(사유 포함), 미확정 변경을 요약한다. 저장소 읽기 실패는 stage만 담은 `EvidenceReadFailed`가 된다
- `isChangeAuthority` / `changeAuthoritySql` / `scopedChain` / `MemoryScope` / `inScope` — 정정·철회 권한 규칙(dual 함수)과 그 SQL 버전, 읽기 범위(허용 프로젝트와 사용자가 링크한 대화) 경계에서 멈추는 출처 사슬, 그 범위와 node가 범위 안인지 보는 dual 함수
- `LinkedSessions` / `LinkedSession` / `SessionLink` / `sessionLinksIn` / `readableSessions` / `linkedSessionsText` (`linked-sessions.ts`) — 사용자가 대화에 붙인 앱 대화 링크(`?project=…&session=…`)를 찾아 그 대화 하나를 여는 서비스(`LinkedSessions.layer`, `SqlClient` 필요). `linked(projectId, sessionId)`는 대화의 사용자 메시지에서 링크를 처음 4개까지 찾아 Open(최근 user·assistant 메시지 24개와 전체 수), Closed(다른 프로젝트 기억에서 빠진 프로젝트), Unknown(링크의 프로젝트에 없는 대화)으로 돌려준다. `hookFor(linked)`는 그 목록을 system 프롬프트 끝에 붙이는 `request` hook이다. Open인 대화는 그 run의 read_evidence·trace_evidence가 `crossProjectRecall`과 관계없이 읽는다. find_memory는 검색하지 않는다 (docs/decisions.md 2026-11-24)
- `Interpretations` / `Interpretation` / `InterpretedKind` / `InterpretationStoreFailed` — LLM 해석 결론 저장소(`record`, `targeting(targetIds, status)`). 상태는 applied·unconfirmed
- `Interpreter` / `InterpretationFailed` — llm-interpret 서비스(`Interpreter.layer(automatic = true)`). 저장된 발화를 topic·correction·relation edge로 바꾼다. 실패 reason은 `model_call_failed` 또는 `unreadable_answer`
- `interpretInstructions` / `normalizeTopic` — 해석 모델의 시스템 지시문, topic 라벨 정규화(한 줄, 앞뒤 공백 제거, 최대 60자)
- `Recorder` / `makeRecordingHook` / `RunBinding` — 채팅 run을 메모리 노드로 바꾸는 서비스(`Recorder.layer`)와 Effect AI run의 `RunHook`을 만드는 함수(`Attachments`·`Nodes`·`PermissionReviews`·`SecretRedactor`·`SqlClient` 필요). 결과 node를 적은 뒤 결과의 `preview.attachmentId`가 가리키는 그림을 그 node에 묶어(`Attachments.linkStored`) 첨부 정리가 지우지 않게 한다. `RunBinding.replyTo`는 run이 답하는 node다. 메인 대화는 사용자 턴, 하위 에이전트 세션은 지시가 나온 부모 쪽 node이고, 없으면 assistant node에 `reply` edge를 달지 않는다. `RunBinding.reviewOf`는 호출의 권한 판정이 run의 세션에 call id로 있지 않을 때 그 위치다(하위 에이전트의 판정은 부모 세션에 `<thread id>:<call id>`로 남는다)
- `ProgressMemos` / `MemoKind` / `MemoEntry` / `MemoBinding` / `memoText` / `memoView` (`progress-memo.ts`) — 세션마다 에이전트가 남기는 진행 메모 서비스(`ProgressMemos.layer`). 항목은 found·done·tried·open 종류의 `note` node이고 근거 node에 `cites` edge를 잇는다. `current(sessionId)`는 지금 서 있는 항목, `toolFor(binding)`은 `update_memo` 도구(add·replace·remove), `noteFor(sessionId)`는 보낼 메시지가 지금 메모를 보이지 않을 때만 메모를 user 메시지로 주는 함수이고, compaction hook이 `CompactionSources.memoNote`로 부른다. `memoText`는 그 메시지, `memoView`는 도구 답과 하위 에이전트 보고서의 모양이다
- `MemoryGraphMaintenance` / `MemoryGraphRepairFailed` — 이전 버전이 잘못 쓴 링크를 자동으로 고치는 로컬 수리 서비스(`MemoryGraphMaintenance.layer`)와 그 실패 오류
- `latestResolver` / `ChainReads` / `LatestEvidence` / `LatestHead` / `BranchHead` / `AppliedChange` / `ChainSource` / `ChangeRelation` — owner 저장소 읽기를 통해 한 발화에 기록된 변경이 어디서 끝나는지 해석한다
- `createResultPageReader` / `ResultPageReadFailed` — append-only 노드 텍스트를 블록 캐시·텍스트 인덱스로 페이지 단위로 읽고(`read`), 글 전체에서 글자 그대로 찾는(`search`, `Nodes.searchToolResult`) 리더와 그 실패 오류
- `createSupersededReads` / `supersededReadSql` — 뒤의 읽기가 대체한 파일 읽기를 판별하는 SQL과 생성 Effect(`memoryGraphRepairVersion` 사용)
- `memoryGraphRepairVersion`(5) / `suppressedMemoryTools` / `isSuppressedMemoryTool` / `suppressedMemoryToolSql` / `isRemovedMemoNode` / `removedMemoSql` / `hasStatementText` / `nonBlankTextSql` / `meaningfulNodeFilter` / `embeddedKinds` / `embeddedKindFilter` — 그래프 수리·검색 제외 규칙의 버전, 자기참조 기억 도구(`find_memory`, `read_evidence`, `trace_evidence`, `read_tool_result` 및 `*__<name>` MCP 접두어 포함) 및 삭제된 진행 메모 tombstone(`memo = 'removed'`) 억제 판별·SQL 조건(`GLOB`), 공백이 아닌 텍스트 판별, SQL 필터(nodes 별칭 `n`), 임베딩 대상 kind(`user`, `assistant`, `topic`)와 그 SQL 필터
- `refsInArguments` — tool call JSON 인자에서 파일·URL 참조를 뽑는다
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다
- `memoryPrompts` (`prompts.ts`) — 모델이 읽는 텍스트. 임베딩·rerank 모델이 적재 직후 한 번 돌리는 준비 입력(`warmUp`)을 담고, `embedding`과 `rerank` 하위 디렉터리도 이 파일을 쓴다
- [`embedding`](./embedding/README.md) — 모델 표(`models.ts`)의 로컬 임베딩 모델(`Embedder`), 토큰 창 청킹, turbovec 위의 `VectorIndex`, nodes와 벡터 색인을 맞추는 `Indexer`
- [`native-search`](./native-search/README.md) — turbovec 벡터 인덱스와 SQLite 읽기 세션을 전용 worker thread에 가두는 `NativeOwner`
- [`rerank`](./rerank/README.md) — 검색 결과를 다시 줄 세우는 로컬 cross-encoder `Reranker`(KURE-Reranker-nano, WebGPU 자식 프로세스)
- `modelProcess({ script, schema, data })` (`model-process.ts`) — 모델 스크립트(`embed-worker`, `rerank-worker`)를 자식 프로세스로 띄우고 그 IPC 채널을 RPC client의 protocol로 준다. `busy(work)`는 일하는 동안에만 앱 프로세스를 붙든다. 임베더와 reranker가 같이 쓴다
- `serveModel(server)` (`model-process-script.ts`) — 모델 스크립트의 RPC 서버를 앱이 닫을 때까지 돌리고 프로세스를 끝낸다
- `modelIdleTime`(5분) / `releaseWhenIdle(release)` (`idle-release.ts`) — 마지막으로 쓴 뒤 5분이 지나면 `release`를 돌린다. 쓸 때마다 다시 센다

## Invariants

- 정정·철회 권한은 같은 프로젝트의 더 뒤(`seq`가 큰) user 노드에만 있다. find_memory, trace_evidence, read_evidence, 그리고 compaction이 빠진 턴의 사용자 말을 고르는 `Nodes.userMessages`가 모두 이 한 규칙을 쓰므로 `isChangeAuthority`와 `changeAuthoritySql`은 같은 조건을 유지해야 한다
- `scopedChain`은 읽기 범위 밖의 node를 만나는 첫 지점에서 멈춘다(takeWhile). 범위는 허용 프로젝트의 node와 사용자가 링크한 대화의 node다. 중간 원인을 거르면서 그 뒤의 조상을 드러내거나, 숨은 조상의 정정을 보이는 출처에 붙이면 안 된다
- 증거 읽기의 저장소 실패는 stage만 담은 `EvidenceReadFailed`로 바꾼다. cause에는 개인 경로나 행 내용이 있을 수 있기 때문이다. 실패한 읽기를 '정정 없음'으로 돌려주면 안 된다
- `readStructuredEvidence`와 `traceStructuredEvidence`는 읽기 시점에 조립만 한다. 새 검색, 모델 호출, 해석, 영속 사실을 만들지 않는다. root·원인·변경에 같은 범위를 적용하고, 노드가 없거나 범위 밖이면 null로 성공한다. 추적할 수 없는 노드도 `untraced` 증거로 보고한다
- 그래프 탐색(`selectNode`)은 `memory_graph_suppressed_nodes`에 있는 노드를 빼지만, `trace`의 시작 노드는 억제 여부와 상관없이 읽는다. 대체된 읽기도 자기 출처는 남는다
- `traverse`에서 노드의 utility는 부모 utility에 edge 가중치를 곱한 값이다. budget(빈 bridge 노드 포함), minUtility, projectIds, beforeSeq를 지켜야 한다. budget이 남은 후보보다 먼저 떨어지면 `complete: false`를 돌려준다
- `edgeWeights` 값은 (0, 1] 범위다. writer가 선언할 수 있는 링크는 calls·returns·reply·cites·supersedes뿐이고, `next`와 `touches`는 규칙으로 파생된다
- `Interpretations.record`는 양 끝 노드가 모두 존재하고 meaningful할 때만(count === 2) 한 트랜잭션 안에서 기록한다. applied 결론만 llm edge로도 넣고(`ON CONFLICT DO NOTHING`), unconfirmed는 사실이 아닌 질문으로 남긴다
- Interpreter는 시작할 때 `running` 작업을 `pending`으로 되돌리고, assistant 노드의 pending 작업을 지운다. 사용자 발화만 해석한다. 삭제는 `EXISTS`로 조회한다. `IN (SELECT ...)` 전체 스캔이 네이티브 인덱스의 시작 deadline을 넘겨 event loop를 막았기 때문이다
- Interpreter의 배치 순서: 생성 시각(`created_at`)이 가장 늦은 pending 발화의 세션을 먼저 고르고, 그 세션 안에서는 seq 오름차순으로 처리한다. 세션 선택에는 seq 순서를 쓰지 않는다. run이 끝난 뒤와, 다른 에이전트의 대화를 가져와 색인한 뒤에 실행한다. 고정값은 batchSize 8, 실행당 5배치, 최대 3회 시도, 모델 호출 타임아웃 90초다. `Semaphore(1)`로 실행은 한 번에 하나만 돈다
- 해석 후보는 seq와 `createdAt`이 모두 앞선 user·assistant 노드로 한정한다. 검색도 `beforeSeq`로 그 발화 전에 저장된 노드만 찾아, 나중 노드가 후보 자리를 차지하지 않는다. 모델이 돌려준 link는 그 발화에 제시한 후보 id만 인정한다. 후보가 없는 발화는 모델을 부르지 않고 done으로 표시한다
- 모델 호출이 실패해(`model_call_failed`) `failed`가 된 작업은 뒤의 모델 호출이 답을 받으면 `pending`으로 돌아간다. 작업마다 3번까지(`automatic_retries`)이고, 시도 수는 그대로라 돌아갈 때마다 한 번만 더 시도한다. 답을 읽지 못한 실패는 자동으로 돌리지 않는다
- `failedCount`는 meaningful 노드의 `failed` 작업 수, `retryFailed`는 그 작업을 모두 `pending`으로 돌리고 시도 수와 `automatic_retries`를 0으로 되돌린다(설정의 다시 시도). 배치를 하나라도 돈 실행과 `retryFailed`는 global `interpretation` 이벤트를 발행한다
- 모델 답은 문장마다 따로 읽는다. 답 전체가 JSON이 아니면 배치 전체가 `unreadable_answer`로 실패하지만, 한 문장의 모양만 틀리면 그 문장만 `unreadable_answer`로, 답에 없는 문장은 `missing_from_answer`로 실패하고 나머지는 기록된다
- 해석 프롬프트는 발화 안의 텍스트를 데이터로 다루고, 그 안의 지시를 따르지 않는다. corrects·retracts는 user 발화만 할 수 있다
- API 사용량(`memory-interpretation`)은 세션이 있는 발화에 대해서만 기록한다
- 진행 메모의 node는 고치지 않는다. 항목을 바꾸거나 지우면 `supersedes` edge로 그 항목을 가리키는 뒤의 `note`를 쓴다(지울 때는 `memo: removed`). 같은 세션의 뒤 note가 대체한 항목과 removed note는 메모에 없다
- `update_memo`는 바꿈 전체를 받거나 전체를 거절한다(`memo_not_updated`와 problems). 거절 이유는 없는 항목 id, 근거 없는 open 아닌 항목, 이 대화의 호출을 가리키지 못하고 이 프로젝트의 node id도 아닌 근거, `summaryCharacters`를 넘으면서 늘어나는 메모다. 줄어드는 바꿈은 한도를 넘어도 받는다. 근거는 도구 이름과 인자의 일부로 호출을 인용하고(`run_command vp test`), 인용한 단어가 모두 앞 400자 안에 있는 가장 최근 호출을 찾는다. 도구 이름만으로는 그 도구를 한 번만 불렀을 때 찾는다. 못 찾으면 최근 호출 목록을 함께 답한다. 아직 기록되지 않은 호출은 1초까지 다시 찾는다
- 메모 node는 `inFlow: false`라 대화 흐름의 `next` edge를 받지 않고, 임베딩 대상이 아니라 lexical 검색으로만 찾힌다
- Layer 요구: `Graph`와 `Interpretations`에는 `SqlClient`가 필요하다. `Interpreter`에는 `SqlClient`, `Nodes`, `MemorySearch`, `Interpretations`, `ActiveProvider`, `ApiUsage`, `AppEvents`, `SecureRandom.SecureRandom`이 필요하다. 증거 함수에는 `Nodes`, `Graph`, `Interpretations`, `MemorySearch`가 필요하다. `MemorySearch`에는 `Reranker`가 필요하다
- 모델은 worker thread가 아니라 자식 프로세스에서 돌린다. 스레드를 끝내면 네이티브 할당자가 최대 1.5 GB를 붙들지만, 프로세스를 끝내면 모두 돌아온다(`docs/decisions.md` 2026-12-25). 앱이 닫기를 요청하면 스크립트는 돌던 batch를 마치고 모델을 해제한 뒤 끝나고, 제한 시간을 넘기면 앱이 SIGKILL로 끝낸다. 앱이 먼저 죽으면(IPC 채널이 끊기면) 스크립트는 자신을 SIGKILL로 끝낸다
- 모델 프로세스의 stdout은 stderr로 잇는다. 앱의 stdout은 ACP 프로토콜이나 명령의 답일 수 있다
- 쉬다가 끝낸 모델을 기다리는 검색은 임베딩을 8초(`wakingEmbedWait`), reranker를 6초(`wakeBudget`)까지 기다린다. 평소의 임베딩 대기는 2초(`queryEmbedWait`)이고, 첫 적재는 다운로드일 수 있어 기다리지 않는다

## Side Effects

- 자식 프로세스: `model-process.ts`가 `node <스크립트>`(실행 파일이면 자기 자신을 `model-process <스크립트>`로)를 띄운다. macOS에서 해제한 큰 블록을 쥐고 있지 않게 `MallocLargeCache=0`을 준다
- SQLite 읽기: `nodes`, `edges`, `memory_graph_suppressed_nodes`, `interpretations`, `interpret_jobs`
- SQLite 쓰기: `interpretations` INSERT와 applied 결론의 `edges` INSERT(llm origin), `interpret_jobs` 상태 갱신(running/done/failed/pending)과 시작 시 정리(UPDATE·DELETE), topic 노드 append(`nodes.append`)
- SQLite 쓰기: `Nodes`의 append-only 노드와 구조 edge 기록, `Recorder`의 채팅 run 기록과 `node_attachments`(결과가 가리키는 그림 연결), `ProgressMemos`의 메모 `note` node와 cites·supersedes edge, `MemoryGraphMaintenance`의 링크 수리
- 네트워크: `Interpreter`가 `ActiveProvider`가 고른 provider의 가장 싼 effort 모델을 `singleAnswer`로 부르고, `recordUsage`로 API 사용량 ledger에 기록한다
- 네이티브 검색: `MemorySearch`는 native-search owner worker를 거쳐 벡터·controlled 읽기를 하고, 실패한 읽기를 `SkippedRead`로 남긴다
- 난수: `Interpreter`는 모델 호출 threadId에 `uuidV4`를 쓴다
- 시계: `DateTime.now`·`Clock.currentTimeMillis`로 `created_at`·`updated_at`을 기록한다
- 로그: 해석 후보 검색이 실패하면 `interpret_candidates_unavailable`를 debug 로그로 남긴다

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
