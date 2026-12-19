# tools

## Overview

`tools`는 저장소 개발 도구를 모아 두는 디렉터리다. 현재 타입 체크 실행 스크립트(`typecheck.ts`)와 프로파일링 CLI([`profile`](./profile/README.md))를 둔다. 저장소 전용 lint 플러그인은 [`lint`](../lint/README.md)에 있고, 문구 검사 CLI도 [`lint/wording`](../lint/wording/README.md)에 함께 둔다.

## Interface

- `typecheck.ts` — `apps/agent`, `packages/memory-agent`, `tools/profile`, `lint/wording`의 타입 검사를 병렬로 실행한다.
- [`profile`](./profile/README.md) — Effect span과 V8 `.cpuprofile`을 수집·요약하는 `profile` CLI

## Verification

- Run: `vp run typecheck` (저장소 루트)
