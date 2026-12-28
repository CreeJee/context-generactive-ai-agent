# routes

## Overview

`apps/agent`의 React Router v7 라우트 디렉터리다. 대화와 보드 화면은 여기에 없다(Context Agent 클라이언트에 있다).

- `_index.tsx` — 엔진 상태 페이지. 엔진이 실행 중이라는 안내와 `/report` 링크만 보인다.
- `report.tsx` — 문제 제보 페이지. 증상 입력, 세션 증거 묶음 수집, AI 진단, 복사와 파일 저장, 선택적인 Discord 웹훅 전송을 한 화면에서 한다. 쿼리 `?project=&session=`가 모두 있으면 분석 세션을 열고 증거를 모으고, 없으면 증상 설명만으로 제보한다. 네트워크 호출과 문안은 [`entry/report`](../entry/report/README.md)가 맡는다.
- `mcp.tsx` — `/mcp`: 엔진의 로컬 MCP 창구(streamable HTTP)다. 요청을 `~/.server/mcp`의 `serveMcp`로 넘긴다. 처리기는 첫 요청에 한 번 만들고, Host, Origin, bearer 토큰을 MCP보다 먼저 본다. 보드 도구는 앱 API를 프로세스 안에서(`serveApi`) 부른다. 개발 frontend는 `/api`처럼 `/mcp`도 dev backend로 넘긴다.
- [`api/`](./api/README.md) — `/api/...` 리소스 라우트.

## Invariants (`report.tsx`)

- 띄운 fiber(세션 열기, 증거, 진단)는 `tasks` ref 하나가 든다. 같은 일을 다시 시작하면 앞 fiber를 중단하고, unmount 때 모두 중단한다.
- 진단 요청 입력은 잘라서 보낸다. `symptom`은 4,000자까지, `expected`와 `actual`은 각각 2,000자까지다.
- 사용자가 문안을 직접 고치면(`editedText !== null`) 그 문안이 우선한다. 증상, 진단, 증거가 바뀌어도 반영하지 않고, 사용자가 다시 생성을 눌러야 `null`로 돌아간다.
- 공유 텍스트(`shareableText`)는 복사나 저장을 누를 때만 만든다. 증거 묶음이 수백 KB일 수 있다.
- 제보는 사용자가 직접 누를 때만 Discord 웹훅으로 보낸다.
- 증거 수집이나 분석 세션 열기가 실패해도 제보문 작성, 복사, 저장은 계속 쓸 수 있다.

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
- Run: `vp run test:browser` (저장소 루트, 브라우저 테스트)
