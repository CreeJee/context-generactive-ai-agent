# native-io

## Overview

`packages/native-io`는 Node와 Effect가 주지 않는 파일 시스템 호출을 Node에 노출하는 로컬 N-API 바인딩 패키지(`native-io`, private, ESM)다. 최상위에는 Rust 크레이트 매니페스트(`native-io`, cdylib), 컴파일된 `native-io.node`를 로드하는 JS 진입점(`index.js`), 그 타입 계약(`index.d.ts`), cargo 빌드 후 애드온을 원자적으로 교체하는 Effect 빌드 스크립트(`build-native-io.ts`)가 있다. 네이티브 로직은 `src/lib.rs`(napi-rs Rust)에 있고, memory-agent가 `requireRuntime("native-io")`로 불러 쓴다. 빌드 산출물은 로컬 머신 전용이며 크로스 플랫폼 바이너리 배포를 뜻하지 않는다.

turbovec과 나눈 이유: turbovec은 Lindera 사전을 넣어 빌드하는 무거운 벡터 색인 모듈이다. 파일 시스템 호출이 바뀔 때 그것을 다시 빌드하지 않게 따로 둔다.

## Interface

- `loadNativeIo()` — `createRequire`로 `native-io.node`를 불러 `NativeIoAddon`을 돌려준다. `vp run build`로 바이너리를 만들지 않았으면 throw한다
- `addonPath` — 로컬 빌드된 애드온(`native-io.node`)의 절대 경로 문자열
- `NativeIoAddon.copyFile(from, to): Promise<void>` — 파일 하나를 `to`에 복사하고 `to`가 있으면 바꾼다. libuv worker thread에서 돈다. Rust `std::fs::copy`가 파일 시스템이 할 수 있으면 clone한다: macOS는 `fclonefileat`(APFS), Linux는 `copy_file_range`(btrfs·XFS에서 reflink), Windows는 `CopyFileExW`(ReFS·Dev Drive에서 block clone). 권한과 시간(접근·수정)을 원본대로 둔다
- `build` (`vite.config.ts` run task) — `node build-native-io.ts`를 실행한다. 캐시 입력은 `src/**`, `build.rs`, `Cargo.toml`, `Cargo.lock`, `build-native-io.ts`, 출력은 `native-io.node`, env는 `CARGO`
- `build-native-io.ts` — CLI 스크립트. `cargo build --release --locked`로 크레이트를 빌드하고 결과 라이브러리를 `native-io.node`로 복사한다. 실패는 `NativeIoBuildFailed`(`reason: "cargo-failed"|"unsupported-host"`, `exitCode?`)
- `native-io` (`Cargo.toml`) — cdylib 크레이트. 의존성은 `napi` 3(napi8)뿐이다. release는 `lto`, `strip`, `codegen-units = 1`로 애드온을 작게 둔다(macOS arm64 약 360 KB)

## Invariants

- `copyFile`은 `to` 옆의 새 파일(`<이름>.<pid>.<순번>.copying`)에 복사한 뒤 rename으로 바꾼다. `fclonefileat`은 이미 있는 대상을 거부하고, 그러면 `std::fs::copy`가 모든 바이트를 쓰기 때문이다. 실패하면 그 파일을 지운다. 그래서 중간에 멈춰도 `to`는 이전 파일이거나 완성된 복사본이다
- clone하지 못하는 곳(다른 볼륨, FAT, NTFS 등)에서는 같은 호출이 일반 복사가 된다. 호출하는 쪽은 clone 여부를 몰라도 된다
- Windows에서는 시간을 따로 맞추지 않는다. `CopyFileExW`가 수정 시간을 둔다
