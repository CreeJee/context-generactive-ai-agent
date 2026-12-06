# routes

## Overview

`apps/agent`의 React Router v7 페이지 라우트 디렉터리다. `_index.tsx`는 루트 경로에서 메인 채팅 앱(`../entry`의 `App`)을 렌더링하고, 서버 loader로 첫 화면의 query 캐시를 채운다. `report.tsx`는 문제 제보 페이지다. 제보 페이지는 증상 입력, 세션 증거 묶음 수집, AI 진단, 복사/파일 저장, 선택적인 Discord 웹훅 전송을 한 화면에서 묶는다. 실제 네트워크 호출과 문안 생성은 `apps/agent/app/entry/report` 모듈이 맡고, HTTP 리소스 라우트는 하위 `api/`에 있다.

## Interface

- `_index.tsx` `loader` — `~/.server/first-screen`의 `firstScreen`으로 첫 화면 query를 서버 QueryClient에 채우고 `dehydrate`한 상태를 돌려준다. 열린 프로젝트는 `?project=`(없거나 목록에 없으면 첫 프로젝트), 열린 대화는 그 프로젝트 active 목록의 `?session=`(없으면 첫 대화)다. 채우는 query는 `../entry/queries/README.md`에 있다. 앱 API가 답하지 못하면 null이다.
- `_index.tsx` `shouldRevalidate` — 언제나 false다. loader는 첫 문서만 채운다.
- `_index.tsx` `default Agent` — 루트 페이지 컴포넌트다. loader 값을 `HydrationBoundary`에 넘기고 `<App />`을 렌더링한다.
- `_index.tsx` `meta` — 제목 `Agent`, description `Run!` 메타를 돌려준다.
- `report.tsx` `default ReportPage` — 문제 제보 페이지다. 쿼리 `?project=&session=`가 모두 있으면 분석 세션을 열고 증거 묶음을 수집한다. 없으면 증상 설명만으로 제보한다.
- `report.tsx` `meta` — 제목 `문제 제보 · Context Agent`를 돌려준다.
- `EvidenceState` (모듈 내부, `Data.taggedEnum`) — `none | loading | failed | collected{bundle: ReportBundle}` 상태다. `draftEvidence`가 이 상태를 `DraftEvidence`로 바꾼다(`loading`은 `none`으로 바뀐다).
- 의존 모듈 — `../entry/report/report-client`(`openReportSession`, `readReportEvidence`, `requestDiagnosis`), `report-draft`(`ReportDraft`, `reportText`, `shareableText`, `DraftEvidence`), `report-diagnosis`(`ReportDiagnosisReview`, `DiagnosisState`, `diagnosisText`, `diagnosisFailure`), `report-bundle`(`ReportBundlePreview`), `report-copy`(`copyReportText`), `report-delivery`(`ReportDelivery`), 타입 `memory-agent/definitions`의 `ReportBundle`
- `mcp.tsx` `loader`/`action` — `/mcp`: 엔진의 로컬 MCP 창구(streamable HTTP)다. 요청을 `~/.server/mcp`의 `serveMcp`로 넘기고, 그것이 `memory-agent/engine-mcp`의 처리기를 첫 요청에 한 번 만든다. 처리기는 Host, Origin, bearer 토큰을 MCP보다 먼저 보고, 보드 도구는 앱 API를 프로세스 안에서(`serveApi`) 부른다. 개발 HMR frontend는 `/api`처럼 `/mcp`도 dev backend로 넘긴다(`vite.config.ts`의 proxy)
- [`api/`](./api/README.md) — `/api/...` 리소스 라우트 모음이다. 각 파일은 `loader`(GET)와 `action`(POST)만 export하는 얇은 HTTP 어댑터다.

## Invariants

- `_index.tsx` loader는 앱 API를 `serveApi`로 프로세스 안에서 부른다. HMR frontend(`CONTEXT_AGENT_DEV_BACKEND`가 있는 Vite 프로세스)에서는 그 dev backend에 GET으로 묻는다. 이 프로세스에 agent를 띄우지 않는다(`server/runtime-resources-dev.test.ts`).
- loader는 500ms까지만 기다린다. 그때까지 답한 query만 채우고, 실패한 query도 뺀다. 처음 시작한 서버는 agent를 build하는 동안 첫 화면 없이 렌더링한다. 빠진 query는 페이지가 따로 묻고 실패를 보여 준다.
- loader가 채우는 값은 turbo-stream이 그대로 나르는 plain 값이어야 한다(`Plain` 타입 제약). class 인스턴스(`Option`, `DateTime`)는 prototype을 잃으므로 그런 data의 query는 컴파일되지 않는다.
- `HydrationBoundary`는 캐시에 이미 있는 query를 서버가 읽은 시각보다 새 값일 때만 덮는다.
- `shouldRevalidate`가 false라서 nuqs의 `?project=`/`?session=` 변경을 뒤로 가기로 되돌려도 loader 요청(`/_.data`)이 없다. 그 뒤로는 query와 SSE가 캐시를 최신으로 둔다.
- 분석 세션 열기와 증거 수집은 URL 쿼리에 `project`와 `session`이 모두 truthy일 때만 실행된다(`isTruthy`로 검사).
- `Effect.runFork`로 띄운 fiber마다 effect cleanup이나 unmount에서 `Fiber.interrupt`로 중단한다. `sessionRetry`, `evidenceRetry` 값이 바뀌면 이전 작업을 중단하고 다시 실행한다.
- 새 진단을 요청하면 먼저 실행 중인 진단 fiber(`diagnosisTask` ref)를 중단한다. unmount 때도 그 fiber를 중단한다.
- 진단 요청 입력은 잘라서 보낸다. `symptom`은 4,000자까지, `expected`와 `actual`은 각각 2,000자까지 보낸다.
- 사용자가 문안을 직접 편집하면(`editedText !== null`) 그 문안이 우선한다. 증상, 진단, 증거가 바뀌어도 자동으로 반영되지 않는다. 사용자가 다시 생성을 눌러야 `null`로 돌아간다.
- 공유 텍스트(`shareableText`)는 복사나 저장을 누를 때만 만든다. 주석에 따르면 증거 묶음이 수백 KB일 수 있기 때문이다.
- 제보는 자동으로 전송하지 않는다. 사용자가 직접 누를 때만 Discord 웹훅으로 보낸다. 페이지 문구가 이를 밝힌다.
- 작성 시각(`createdAt`)은 처음에 `작성 중`으로 시작한다. mount 후 `useEffect`에서 `DateTime.nowUnsafe()`와 `ko-KR` 형식으로 채운다.
- 증거 수집이나 분석 세션 열기가 실패해도 제보문 작성, 복사, 저장은 계속 쓸 수 있다. 실패하면 재시도 버튼이 나타난다.

## Side Effects

- 네트워크(서버): `_index.tsx` loader가 첫 화면 query의 GET endpoint(projects, sessions, agents, skills, decisions, boards, queue, subagent status, approvals, trace, kanban, image settings)를 부른다. 프로덕션 서버에서는 같은 프로세스의 `serveApi`가 답하고, 첫 요청이면 agent runtime을 build한다.
- 네트워크: `openReportSession`이 원본 세션을 기준으로 별도 분석 세션을 연다. 서버 상태가 바뀐다.
- 네트워크: `readReportEvidence`가 세션 증거 묶음을 읽고, `requestDiagnosis`가 AI 진단을 요청한다.
- 네트워크(하위 컴포넌트): `ReportDelivery`가 사용자가 직접 누를 때 Discord 웹훅으로 보낸다.
- `window.location.search`를 읽는다.
- `navigator.clipboard.writeText`로 클립보드에 쓴다.
- `URL.createObjectURL`과 `Blob`, 임시 `<a>` 클릭으로 `context-agent-report.txt`를 내려받는다. `Effect.sleep("1 second")` 타이머 뒤에 `URL.revokeObjectURL`을 호출한다.

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
- Run: `vp run test:browser` (저장소 루트, 브라우저 테스트)
