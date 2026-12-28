# wiki

## Overview

`wiki` 디렉터리는 프로젝트 위키(domain 페이지·규칙, developer ADR, 한영 어휘)를 엔진 SQLite에 저장·조회하는 서비스를 담는다. 진실의 원천은 SQLite의 Base(프로젝트별 `base_revision` 원장)와 Goal마다 하나인 Overlay다. Goal의 유효 뷰는 Base에 그 Goal의 활성 Overlay를 얹은 것이다. 마크다운은 유효 뷰의 순수 투영이며 파일로 쓰지 않는다. 결정 배경은 `docs/decisions.md` "위키는 엔진 SQLite의 Base와 Goal Overlay에 둔다 (2026-12-18)"에 있다.

## Interface

- `Wiki` — `Context.Service` 태그(`memory-agent/wiki/wiki`). `Wiki.layer`는 `SqlClient`만 요구한다.
  - `openOverlay`, `activeOverlay` — Goal의 Overlay를 현재 `base_revision`으로 열거나, draft/approved인 Overlay를 찾는다.
  - `putDomainPage`, `putDomainRule`, `putAdr`, `putVocabularyTerm` — Overlay에 항목을 쓴다. Overlay가 없으면 첫 쓰기가 연다. 키는 slug, (slug, ruleId), adrId, lower(domainTerm)이며 어휘은 유효 뷰에서 domainTerm·codeTerm이 대소문자 무시로 겹치면 거절한다.
  - `deleteDomainPage(projectId, goalInstanceId, slug)`, `deleteDomainRule(…, slug, ruleId)`, `deleteAdr(…, adrId)`, `deleteVocabularyTerm(…, domainTerm)` — Overlay에 그 키의 tombstone(`entry = NULL`)을 쓴다. 유효 뷰에서 항목이 사라지고 승격 때 Base 행을 지운다.
  - `approveOverlay(projectId, goalInstanceId)` — 스펙 승인 잠금. Overlay 없음→`OverlayNotFound`, approved→그대로(멱등), promoted/discarded→`OverlayNotActive`. draft는 non-null domain_page·domain_rule·adr 항목이 없으면 `OverlayEmpty`(어휘만은 비어 있는 것으로 본다), 도메인 계층 순수성을 어기면 `DomainLayerImpure`, 아니면 approved로 바꾼다.
  - `reopenOverlay(goalInstanceId)` — approved만 draft로 되돌린다. 다른 상태는 그대로다.
  - `domainLayerImpurity(fields)` — 순수성 검사 순수 함수. `packages/`·`apps/`·`src/`·`node_modules/` 경로 조각과 `.ts/.tsx/.js/.jsx/.mjs/.cjs` 확장자를 단어 경계로 찾는다(`edit_wiki_overlay`가 재사용).
  - `readBase(projectId)`, `readGoalView(projectId, goalInstanceId)`, `readOverlayView(overlay)` — Base, 또는 Goal의 활성 Overlay를 얹은 뷰(Overlay가 없는 Goal은 Base). Overlay가 바꾼 항목에 표시가 붙는다. `WikiView`는 항목만 담고, 어느 revision과 Overlay에서 읽었는지는 `readBaseRevision`·`activeOverlay`로 따로 묻는다.
  - `promoteOverlay(goalInstanceId)` — 활성 Overlay를 Base에 반영하고 `base_revision`을 1 올린 뒤 promoted로 둔다. 새 revision을 돌려준다. Overlay 없음→`OverlayNotFound`, 닫힌 Overlay→`OverlayNotActive`. merge queue는 위키를 쓰지 않은 Goal의 `OverlayNotFound`를 넘긴다.
  - `readBaseAtRevision(projectId, revision)` — 그 revision까지의 승격만 다시 펼친 Base. 최신 revision에서는 `readBase(projectId)`와 같다. Base가 거친 적 없는 revision이면 `WikiRevisionNotFound`.
  - `listEntryHistory(projectId, kind, entryKey)` — 항목 하나를 쓰거나 지운 승격을 오래된 순으로. `entry`는 `Option`이고, 지운 승격은 `Option.none`이다.
  - `openUserEdit(projectId, editId)` — 사용자가 손으로 고친 변경의 Overlay(origin `user_edit`)를 연다. 부른 쪽이 바로 승격한다(`ProjectVocabulary.edit`).
  - `discardOverlay(goalInstanceId)` — 활성 Overlay를 discarded로 둔다. Base는 그대로다.
  - `detectOverlayConflicts(projectId, goalInstanceId)` — Goal의 활성 Overlay를 연 뒤 Base에서 바뀐 키와 다른 활성 Overlay가 건드린 키를 SQL(`overlayConflictsOf`)에서 정렬된 순서로 돌려준다. 활성 Overlay가 없으면 빈 목록이다.
  - `listOverlays(projectId)` — 프로젝트의 Overlay를 최신순으로, Goal의 대화·항목 수·충돌 수와 함께.
  - `readOverlayChanges(projectId, goalInstanceId)` — 활성 Overlay가 Base에 대해 바꾼 항목(added·modified·removed, ADR은 superseded도). Overlay 항목을 Base 항목에 LEFT JOIN해 구한다.
  - 좁은 조회: `readWikiIndex`(본문 없는 목록), `findDomainPage`·`findKnowledgeArticle`·`findAdr`(하나), `readVocabularyTerms`(검색), `readProjectVocabulary`(`project_terms`의 저장된 용어와 합친 목록. 둘 다 가진 낱말은 저장된 뜻을 쓴다), `listAcceptedAdrs`, `listChallengedProvenance`(인용한 메모리 노드의 정정·철회 요약), `readBaseKeys`(Base의 키). 모두 `(projectId, overlay: Option<Overlay>)`로 Base나 Base+활성 Overlay를 읽고, 앱에서 다시 거르지 않는다.
  - `discardPendingWikiProposals(projectId)` — 결정을 기다리는 위키 제안을 한 번에 discarded로 둔다.
- `contracts.ts` — 항목·뷰 Schema 계약.
- `renderWikiMarkdown(view)` — 유효 뷰를 경로→마크다운 레코드로 바꾸는 순수 함수(`markdown.ts`).

- 배포 전 브리핑의 위키 diff는 `Wiki.readOverlayChanges`의 결과에 `questions/briefing.ts`의 `wikiDiff(changes)`가 한국어 `summaryMarkdown`을 붙여 만듭니다. 코드 diff가 아닙니다.
- Checkpoint ①(스펙 승인 잠금)은 `POST /api/sessions/:session/wiki`의 ApproveOverlay/ReopenOverlay와 engine-mcp `approve_wiki_overlay`로 바깥에 노출됩니다. 승인은 `Wiki.approveOverlay`, 재오픈은 `Wiki.reopenOverlay`를 그대로 씁니다.

## Invariants

- 승격된 Overlay와 그 항목이 wiki의 이력이고, Base 표는 그 이력을 펼친 현재 모습이다. 이력은 더하기만 한다: 승격된 Overlay와 그 항목은 고치거나 지우거나 더할 수 없고(`wiki_history_*` 트리거, 'wiki history is append-only'), 정정과 삭제는 나중 승격으로 쌓는다. 이전 값으로 돌아가는 것도 그 값을 다시 쓰는 새 승격이다. 이력에서 내용을 없애는 기능은 없고, 프로젝트를 지울 때만 함께 사라진다.
- 한 프로젝트에서 `promoted_revision`은 하나뿐이다(unique index).
- 쓰기(put·delete)는 draft Overlay에만 된다. approved는 `OverlayLocked`, promoted/discarded는 `OverlayNotActive`로 거절한다. 상태 전이는 draft→approved(`approveOverlay`), approved→draft(`reopenOverlay`), 활성→promoted/discarded뿐이다.
- 칸반 Goal 병합(`kanban/merge-queue.ts`)은 사람이 `SpecCheckRejected`에 `update_wiki`로 답하면 `reopenOverlay`로 Overlay를 draft로 열고, Goal 브랜치를 다시 검사·병합하기 전 `approveOverlay`로 다시 잠급니다(재잠금). 재잠금이 `OverlayEmpty`·`DomainLayerImpure`·`OverlayNotActive`로 거절되면 Goal은 `VerifyFailed`로 머물고 draft 스펙으로는 병합·승격하지 않습니다. 다시 잠기면 같은 head에서 인터페이스 검사·행동 스펙·Goal 검증을 처음부터 다시 돕니다(재검증).
- 순수성 검사는 Overlay가 쓴 domain_page(title, summary)와 domain_rule(body)에만 한다. ADR(modulePaths 등)과 어휘은 검사하지 않는다.
- Goal 하나에 Overlay는 하나다(UNIQUE(project_id, goal_instance_id)). 활성 = draft 또는 approved.
- 자동 승격은 `kanban/merge-queue.ts`가 `GoalMergeState.Merged`를 기록할 때만 한다. `Stopped`, Plan close, 새 Goal 교체(`workflow.ts`)는 폐기한다. ManualMerge·PR은 자동 승격하지 않는다.
- `base_revision`은 프로젝트마다 단조 증가하고 승격으로만 바뀐다. Base 행은 `changed_revision`을, 승격한 Overlay는 `promoted_revision`과 항목을 남겨 삭제를 포함한 Base 변경을 찾는다.
- `goal_instance_id`는 외래키가 없다. `project_id`는 projects 삭제에 CASCADE된다.
- `project_terms`와 따로 저장하고, run이 읽을 때만 `readProjectVocabulary`가 합친다. 위키 테이블은 planner-statistics drainedTables에 넣지 않는다.

## Side Effects

- `SqlClient`로 `wiki_*` 테이블을 읽고 쓴다. 승격은 한 트랜잭션 안에서 Base 행·`wiki_base_revisions`·`wiki_overlays`를 바꾼다.
- 파일 쓰기·git 작업은 없다.

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp test src/wiki/wiki.test.ts src/wiki/conflicts.test.ts src/wiki/markdown.test.ts tests/wiki/narrow-reads.test.ts` (`packages/memory-agent`에서)
- Run: `vp test src/kanban/merge-queue.test.ts tests/workflow/goal-transition.test.ts` (`packages/memory-agent`에서, 승격·폐기 연결)
