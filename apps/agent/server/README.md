# server

## Overview

`apps/agent/server`는 `context-agent` 실행 파일(Node SEA 또는 `vp pack` 번들)의 프로덕션 진입점이다. `main.ts`는 명령줄을 해석해 두 경로 중 하나로 간다. 하나는 웹 앱 서버를 띄우고 에이전트 백엔드를 같은 프로세스에서 구성한 뒤 폴더를 프로젝트로 여는 경로이고, 다른 하나는 실행 중인 앱에 붙는 stdio ACP 에이전트(`acp`)다.

나머지 파일은 이를 돕는다. 저장소 루트 단일 소유 lock, 개발 백엔드 빌드 지문과 요청 차단(dev-safety), SEA 자산(런타임 파일·빌드 설정·릴리스 정보) 풀기, 서명된 릴리스 매니페스트 검증과 업데이트 정책(release-contract), HTTP 서빙(serve)을 맡는다.

## Interface

- `entry.ts` — 번들과 실행 파일의 첫 모듈. 실행 파일이 임베딩·rerank 모델 스크립트를 돌리려고 자기 자신을 다시 띄운 것이면(`runModelProcess()`) 그 스크립트만 돌리고, 아니면 `main.ts`를 읽는다. 모델 프로세스에 앱을 올리지 않으려는 것이라 `main.ts`를 정적으로 import하면 안 된다
- `main.ts` — 앱의 명령줄. 쓰는 법은 `context-agent [folder] [--port 5173] [--no-open] [--storage <폴더>] [--broadcast] [--dev-backend]`, `context-agent acp`, `--version`, `--help`이다
- `serve(options: ServeOptions)` — 노출 범위에 따라 client 정적 파일은 직접 내주고 나머지는 React Router(`#server-build`)로 서빙한다. 호스트 검사와 개발 차단은 Node 콜백에서 먼저 하고, 통과한 요청은 `NodeHttpServer.makeHandler`의 `answer`가 답한다. 응답은 `HttpMiddleware.compression`이 브라우저가 받는 대로 `br`, 그다음 `gzip`으로 압축한다. 스트림(SSE)은 chunk마다 flush한다
- `answer(clientDirectory, handle)` — client 빌드 파일 또는 React Router의 답. React Router에 넘기는 `Request.signal`은 요청 scope에 묶여, 응답을 다 보내거나 클라이언트가 떠나면 abort된다
- `ServeOptions` / `Exposure` — 서버 옵션(build, port, exposure, clientDirectory, developmentBuildId?, runtimeInstanceId)과 노출 범위 `{kind:"loopback"} | {kind:"broadcast"}`
- `launchFolder(argument, cwd, storageRoot, executableFolder)` — 실행 인자와 cwd로 열 프로젝트 폴더를 정한다. 결과는 `LaunchFolder`(folder/none/invalid)이고 dual 함수다
- `isThisApp(baseUrl)` / `openProject` / `openProjectEffect` / `runLaunchRequest` — 이미 떠 있는 앱을 `/api/projects`로 확인한다. 같은 API로 폴더를 프로젝트로 등록하거나 찾고(`OpenedProject`), FetchHttpClient ManagedRuntime으로 실행한다
- `acquireStorageLock(storageRoot, port, instanceId)` — `<storage>/backend.lock`으로 저장소 루트당 백엔드 하나를 확보하고 멱등 release 함수를 돌려준다
- `createDevelopmentBoundary` / `DevelopmentBoundary` / `developmentRequestDecision` / `DevelopmentRequestDecision` — 개발 백엔드의 drain 상태와 `/api/health` 응답을 맡는다. buildId가 다른 변경 요청은 409로, drain 중인 변경 요청은 503으로 거절한다
- `developmentBuildId(appRoot)` / `developmentBackendWatchPaths` / `developmentBuildHeader`(`x-context-agent-build-id`) — no-HMR 백엔드 경계 소스의 SHA-256 지문(24 hex)과 감시 경로, 헤더 이름
- `parseCommandLine(name, config, usage, args)` — Effect CLI built-in 플래그 없이 인자를 해석한다. 도움말과 오류는 stderr로 보낸다
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `memory-agent/i18n`으로 푼다. `locales/ko.po`로 추출되고 `lint/wording`가 검사한다.
- `readBuildConfig` / `BuildConfigInvalid` — SEA 자산의 빌드 설정을 `BuildServerConfig`로 디코드한다. 소스 번들이면 `{}`를 쓴다
- `readReleaseInfo()` / `ReleaseInfo` / `releaseInfoAsset` — SEA 자산 `release/info.json`의 버전·채널·대상을 읽는다. SEA가 아니면 `0.0.0-dev`/prerelease를 쓴다
- `unpackRuntime(storageRoot)` / `RuntimeManifest` / `runtimeManifestAsset` / `runtimeFilePrefix` — SEA에 담긴 런타임 파일을 `<storage>/runtime/<hash>`에 한 번 풀고 그 경로를 돌려준다. SEA가 아니면 null이다
- `ReleaseManifest` / `ReleaseAsset` / `ManifestSignature` / `ReleaseEnvelope` / `ReleaseChannel` / `releaseManifestSchemaVersion`(=1) — 릴리스 매니페스트 계약 스키마다. version·database 호환 범위·플랫폼별 asset·sha256을 담는다
- `acceptRelease(envelope, trustedKeys, options: UpdateDecisionOptions)` — 서명·정책(prerelease, 더 새 버전, minUpdaterVersion, asset 존재와 이름)을 검증하고 받을 플랫폼 asset을 돌려준다
- `signReleaseManifest` / `verifyManifestSignature` — canonical JSON에 Ed25519로 서명하고 검증한다(PEM SPKI/PKCS#8)
- `ReleaseRejected`(`ReleaseRejectedReason`) / `ReleaseSigningFailed`(`ReleaseSigningFailedReason`) — 릴리스 거절과 서명 실패 TaggedError, 그리고 사유 TaggedUnion
- `canonicalJson` / `compareVersions` / `releaseAssetName` — 키를 정렬한 결정적 JSON, SemVer 우선순위 비교, `context-agent-v<ver>-<target>.<zip|tar.gz>` 자산 이름
- `server-build.d.ts` — `#server-build` 모듈 선언. React Router `ServerBuild`에 `entry.module`(`app/entry.server.tsx`)의 타입을 더한다
- [AGENTS.md](./AGENTS.md) — 서버 작업 지침
- `tests/` — 서버 테스트 (문서화 제외)

## Invariants

- `acp` 모드에서는 stdout이 프로토콜 채널이다. 그 밖의 것은 stdout에 쓰면 안 된다. 그래서 CLI 도움말과 파싱 오류도 `Console.log`를 stderr로 돌려 출력한다
- CLI 파싱용 `NodeTerminal`은 파싱 동안만 scoped로 만든다. 서버는 stdin listener를 들고 있지 않는다
- 저장소 루트 하나에는 서버 하나만 둔다. 같은 포트에 이 앱이 이미 응답하면(`isThisApp`) 두 번째 실행은 폴더를 실행 중인 앱에 넘기고 종료한다
- `backend.lock`은 `wx` 플래그(0o600)로 만든다. 디렉터리는 0o700이다. 기존 lock의 소유자가 살아 있으면 인수하지 않는다. 같은 pid라도 `startedAt`(`performance.timeOrigin`)이 다르면 pid가 재사용된 stale lock으로 보고 인수한다. 해제할 때는 instanceId가 자기 것일 때만 파일을 지운다
- 백엔드 종료 정리는 `backendScope` finalizer에 등록하고 역순으로 실행한다. 대상은 storage lock 해제, 시그널과 `beforeExit` 리스너 제거, `disposeAgent`다. `shutdown`은 `stopping` 플래그로 한 번만 실행된다
- `--dev-backend`일 때는 dev 스크립트가 stdin을 열어 둔다. stdin이 끝나거나 읽기가 실패하면 백엔드도 종료한다. 이때 프로젝트 폴더는 열지 않는다(`kind: none`)
- `configureAgentBackend`는 `unpackRuntime`과 `readBuildConfig`가 끝난 뒤, `serve` 전에 호출한다. 단계가 실패하면 `closeBackend`를 먼저 실행하고 오류를 다시 던진다
- `configureAgentBackend` 뒤, `serve` 전에 엔진 MCP 창구의 토큰을 저장소 폴더에 만든다(`memory-agent/engine-mcp`의 `engineMcpToken`, `<storage>/mcp-token`, 0600). 다른 에이전트가 첫 요청 전에 읽을 수 있게 하려는 것이다. 실패하면 경고 로그만 남기고 띄우며, 창구가 첫 요청에서 다시 만든다
- 개발 경계 규칙: `/api/` 아래의 변경 메서드(GET/HEAD/OPTIONS 외)는 drain 중이면 503 `backend_restarting`으로 거절한다. 제시된 buildId가 다르면 409 `backend_restart_required`로 거절한다. 헤더가 없고 `Origin`과 `Sec-Fetch-Site`도 없는 요청은 페이지가 아닌 프로그램(T3, ACP 브리지, 폴더를 넘기는 두 번째 실행)이 보낸 것이라 이 백엔드의 buildId를 제시한 것으로 본다(`presentedBuildId`). `/api/health`는 항상 200이다. OAuth 콜백은 별도 loopback listener를 쓰므로 이 규칙에 포함되지 않는다
- 개발 빌드 지문 대상은 `developmentBackendWatchPaths`가 정한다. 지문에서 `.test.` 파일과 심볼릭 링크는 제외한다
- 런타임 unpack은 `.staging-<pid>`에 쓰고 `.complete` 마커를 만든 뒤 rename으로 승격한다. 마커가 있으면 다시 풀지 않는다. 다른 16 hex 해시 폴더는 지운다
- 릴리스 서명은 canonicalJson(키 정렬) 바이트에 대한 Ed25519 서명이다. trustedKeys에 없는 keyId는 거절한다. 매니페스트 `schemaVersion`은 1로 고정한다
- 업데이트 정책: prerelease 채널은 `allowPrerelease`가 있어야 받는다. `allowDowngrade`가 없으면 현재 버전보다 엄격히 새 버전만 받는다. updater 버전은 `minUpdaterVersion` 이상이어야 한다. asset 이름은 `releaseAssetName(version, target)`과 같아야 한다
- `BuildConfigInvalid`는 내용을 담지 않는다. 빌드 설정 자산에 비밀이 들어 있기 때문이다
- `launchFolder`는 인자 없이 시작했을 때 다음 위치에서 프로젝트를 열지 않는다(`none`): 파일시스템 루트, 홈, 저장소 루트 내부, 실행 파일 폴더. 인자로 준 경로가 디렉터리가 아니거나 없으면 `invalid`이고 종료 코드는 2다
- `--broadcast`는 모든 인터페이스에서 듣고 모든 Host에 응답한다. 인증이 없다는 경고를 stderr에 출력한다. 기본 노출은 loopback이다

## Side Effects

- 파일시스템: `<storage>/backend.lock` 생성·읽기·삭제와 저장소 루트 디렉터리 생성(0o700)
- 파일시스템: `<storage>/mcp-token`(엔진 MCP 창구의 토큰)을 읽거나 처음에 0600으로 쓴다
- 파일시스템: SEA 자산(`runtime/manifest.json`, `runtime/files/*`)을 `<storage>/runtime/<hash>`에 쓰고 rename하며, 다른 빌드 폴더를 지운다
- 파일시스템: 개발 빌드 지문용으로 `packages/memory-agent/src`, `app/routes/api`, `app/.server`, `server` 등을 재귀로 읽는다
- SEA 자산 읽기: `node:sea`의 `getAsset`/`getRawAsset`으로 빌드 설정, `release/info.json`, 런타임 매니페스트와 파일을 읽는다
- 네트워크: `http://127.0.0.1:<port>/api/projects`에 GET(3초 timeout)과 POST를 보낸다(FetchHttpClient)
- 네트워크: HTTP 서버를 listen한다. loopback이 기본이고 `--broadcast`면 모든 인터페이스다. `EADDRINUSE`면 안내 메시지를 출력하고 exit 1이다
- 프로세스: `process.kill(pid, 0)`로 lock 소유자가 살아 있는지 확인한다. `SIGINT`/`SIGTERM`/`SIGHUP`/`beforeExit` 리스너를 등록·해제하고 `process.exit`(0/1/2)를 호출한다
- 프로세스: `memory-agent/open-in-browser`의 `openInBrowser`로 외부 브라우저를 띄운다
- stdio: `acp` 모드에서 stdin/stdout으로 ndJSON ACP를 주고받는다. dev-backend 모드에서는 stdin이 끝날 때까지 drain한다. 사용자 메시지는 stdout과 stderr로 출력한다
- 환경 변수: `CONTEXT_AGENT_BUILD_ID`를 읽는다. `process.execPath`, `process.cwd()`, `process.platform`/`arch`, 홈 디렉터리도 읽는다
- 에이전트 백엔드: `build.entry.module.configureAgentBackend`로 storageRoot·runtimeRoot·buildConfig·release를 설정하고, 종료 때 `disposeAgent`를 호출한다
- 암호: WebCrypto Ed25519 키 import·서명·검증, SHA-256 digest, `SecureRandom.uuidV4`로 runtimeInstanceId를 만든다

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
