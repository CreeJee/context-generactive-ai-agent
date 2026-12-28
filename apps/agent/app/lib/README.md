# lib

## Overview

`apps/agent/app/lib`는 에이전트 앱 프런트엔드(React UI)가 `~/lib/*` 별칭으로 가져다 쓰는 작은 공용 유틸리티 모음이다. `utils.ts`는 외부 `cn` 패키지의 클래스 이름 결합 함수를 다시 내보낸다.

## Interface

- `cn` — `cn` 패키지에서 다시 내보내는 className 결합 함수다. `~/lib/utils`로 UI 컴포넌트 여러 곳이 가져다 쓴다.

## Invariants

- 호출 측은 `~/lib/utils` 경로 별칭으로 가져오므로 파일 이름과 export 이름을 유지한다.

## Side Effects

- DB, 파일, 네트워크 부수 효과는 없다.

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
- Run: `vp run test:browser` (저장소 루트, 브라우저 테스트)
