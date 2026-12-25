# runtime

## Overview

`packages/memory-agent/src/runtime`은 memory-agent 백엔드가 Effect 바깥의 호스트·네이티브 경계와 만나는 곳이다. OS 정보, PATH와 셸, 키체인과 암호화 비밀 파일, 네이티브 addon 로딩, AbortSignal을 다룬다. 실행 동시성 제한(`ExecutionAdmission`), 실패 태그 로깅과 defect 보고 같은 공통 런타임 기반도 둔다. 다른 계층은 이 파일들을 통해 node:os·keychain·child process 같은 비-Effect API를 Effect·Layer·Context.Service 형태로 쓴다.

## Interface

- `ExecutionAdmission` — Context.Service(`memory-agent/runtime/execution-admission/ExecutionAdmission`). workflow/model/tool마다 active·queued 게이트를 두고 `acquire`, `run`, `snapshot`, `limits`를 제공함. `ExecutionAdmission.layer(limits?)`는 limits가 없으면 env Config에서 한도를 읽음
- `ExecutionSaturated` / `AdmissionWait`(`forever` | `upTo{duration}`) / `ExecutionAdmissionKind` / `ExecutionAdmissionLimits` / `defaultExecutionAdmissionLimits` / `GateLimits` / `ExecutionAdmissionSnapshot` — 실행 허용 게이트의 오류·대기 정책·한도 스키마와 기본값(workflow 32/64, model 8/16, tool 16/64)
- `DefectReporter` — Context.Reference. `report(DefectEvent)`와 `recent`를 가지며 기본값은 no-op임. 앱이 Discord reporter(`report/defect-reports.ts`)를 제공함. 타입 `DefectEvent`, `RecentDefect`
- `tagOf` / `tagOfUnknown` / `reasonTagOf` / `failureNameOf` / `failureNameOfUnknown` / `causeTagsOf` — 실패의 `_tag`(와 `reason._tag`)를 읽는 유일한 지점. 실패의 이름은 태그에 태그 붙은 reason을 붙인 것임(예: `SqlError:LockTimeoutError`). `causeTagsOf`는 실패 자신의 reason 다음부터 `cause` 사슬을 따라 이름을 모으고, 태그 없는 cause에서 멈춤
- `errorCodesOf` / `withErrorCodes` — 실패의 `cause` 사슬에서 시스템 오류 코드(`ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`처럼 대문자·숫자·`_`로만 된 `code`)를 바깥부터 모음(최대 8단계). 태그는 요청이 실패했다는 것만 말하고, 코드는 어떻게 실패했는지 말함. `withErrorCodes`는 이름 뒤에 `(코드 <- 코드)`를 붙임
- `logFailure` / `fallbackLogged` / `ignoreLogged` / `logDefect` / `failureAnnotations` / `failureTags` — 예상 실패를 태그로만 로그하고 fallback하거나 무시하는 헬퍼, defect 기록, 실패를 로그 주석(`error`, `cause`)으로 바꾸는 함수, Cause를 태그 문자열로 요약하는 함수
- `homeDirectory` / `temporaryDirectory` / `totalMemory` / `availableCores` / `hostPlatform` — node:os 정보를 `Effect.sync`로 감싼 값
- `openInBrowser(url)` — 이 컴퓨터의 시스템 브라우저로 URL을 열고 기다리지 않음. macOS는 `open`, Linux는 `xdg-open`, Windows는 `rundll32 url.dll,FileProtocolHandler`임. Windows에서 `cmd /c start`를 쓰지 않는 까닭은 cmd가 URL을 `&`에서 잘라서인데, 로그인 URL에는 `&`가 여럿 있음. 실행 파일이 페이지를 열 때와 ACP 브리지가 로그인 페이지를 열 때 씀
- `findExecutable` — PATH의 절대 경로 항목에서만 실행 파일을 찾음(Windows는 PATHEXT 포함). 결과는 Effect<string | null>
- `helperEnvironment` — 앱이 띄우는 helper 프로그램용 최소 환경변수. 시스템 변수와 고정 검색 경로만 담고, `user`이면 Windows 사용자 폴더 변수를 더함
- `shellInvocation` / `ShellInvocation` — 사용자 셸로 명령 한 줄을 실행하는 형태. POSIX는 `$SHELL`|`/bin/sh -c`, Windows는 `cmd.exe /d /s /c "..."`(verbatim)
- `keyringEntry` / `openKeyringEntry` / `SecretBackend`(`keychain` | `file`) / `KeyringEntry` / `SecretFileStoreFailed` / `KeyringFailure` / `KeyringOpenFailure` — OS 키체인 또는 AES-GCM 암호화 파일 비밀 저장소 항목을 엶
- `aborted(signal)` / `abortControllerFor(signal)` — AbortSignal이 abort되면 완료되는 Effect, 그리고 signal을 따라가는 TanStack AI용 AbortController
- `RunCancellations` / `RunCancellation` / `linkController` — 실행 취소 할당 서비스(`allocate(shutdownReason)`). 그래프 시그니처만 확인함
- `LoopHealth` / `healthyLoop` / `loopStopped` / `loopRetrySchedule` / `maxLoopRetries` / `superviseLoopStep` / `LoopStep` / `LoopSupervision` / `sameLoopHealth` — 반복 루프 상태 TaggedUnion과 감독·재시도 정책. 그래프 시그니처만 확인함
- `requireRuntime` / `configureRuntimeRoot` / `runtimeRoot` / `runtimeWorker` / `runtimeWorkerOptions` / `RuntimePackages` / `WorkerRuntime` — 런타임 패키지(네이티브 addon 등: turbovec, `@napi-rs/keyring`, sharp, oxc-parser) 루트 설정, require, worker 로딩. 그래프 시그니처만 확인함
- `nativePromise` / `nativeFailure` / `NativeRejection` / `runNativeEffect` — 네이티브 Promise를 Effect로 감싸고 Effect를 Promise로 실행하는 경계. 그래프 시그니처만 확인함
- `modelProcessArgument` / `runModelProcess()` (model-process-entry) — 실행 파일이 자기 자신을 모델 프로세스로 띄울 때 쓰는 첫 인자와, 그 인자로 떴으면 이름 받은 스크립트를 `require`하고 true를 돌려주는 함수. 앱의 첫 모듈이 앱을 읽기 전에 부르므로 이 파일은 Node 내장 모듈만 import한다
- `failedSpansLayer` / `workerFailedSpansLayer` / `processFailedSpansLayer` / `failedSpanRelay` / `FailedSpans` / `FailedSpan` / `SpanTotal` / `RunSpanTotals` / `failedSpanLimits` / `runSpanAttribute` — 실패로 끝난 span만 메모리에 모으는 tracer(결함 알림·리포트 근거용). run이 이름을 단 trace는 성공한 span도 경로별 합계(횟수·실패 수·합계·최대·첫 시작)로 더함(run당 경로 64개, run 500개). 하나씩 남기지는 않음. owner용 layer는 worker가 보낸 span도 받고, worker용 layer는 `BroadcastChannel("context-agent/failed-spans")`로 보내기만 함. 자식 프로세스용 layer는 IPC 채널로 `{ failedSpan }`을 보내고, 앱 쪽의 `failedSpanRelay`가 그것을 골라 같은 `BroadcastChannel`로 넘긴다
- `workerObservabilityLayer` / `processObservabilityLayer` (worker-observability) — worker thread와 모델 프로세스의 진입점이 프로그램 전체에 주는 layer. worker용 실패 span recorder 아래에 OTLP tracer를 깔아, owner 프로세스에서 물려받은 `OTEL_*` 변수가 있으면 worker span도 내보낸다(없으면 아무것도 내보내지 않음). span은 RPC가 넘긴 부모를 이어 owner trace 아래에 붙는다
- `ShownFailure` / `RunFailureCode` / `runFailureCodeOf` / `runFailureText` / `externalAgentFailureText` / `ExternalAgentFailureCode` / `McpFailureCode` / `ConfigFileFailureCode` / `decodeRunFailureCode` / `cutFromOutside` — 사용자에게 보여 줄 실패 코드 리터럴과 문구, 실패 code가 바깥 원인(provider에 닿지 못함·응답 중 끊김·5xx·요청 한도·서버 재시작)인지. 그래프 시그니처만 확인함
- `runProcess` / `CommandOptions` / `runTrace` / `onRun` / `RunTrace` — 프로세스 실행 함수와 실행 trace 헬퍼. 그래프 시그니처만 확인함
- `nodePlatformLayer` / `nodePlatform` / `NodePlatform` / `initializeNodeSqlite(addonPath)` — Node 플랫폼 Layer와 node sqlite addon 초기화. 그래프 시그니처만 확인함
- `sha256` (synchronous-crypto) / `posix`·`win32`·`path` (synchronous-path) — 동기 sha256, 동기 path 모듈. 그래프 시그니처만 확인함
- 문구 — Lingui 런타임 매크로 메시지(`msg`)로 쓰는 곳에 두고 `src/i18n.ts`로 푼다. `src/locales/ko.po`로 추출되고 `lint/wording`가 검사한다. `runFailureText`와 `externalAgentFailureText`는 앱 화면이 문자열로 쓰므로 모듈을 읽을 때 푼 표임
- 하위 디렉터리 없음

## Invariants

- ExecutionAdmission의 `admittedPermits`는 `active + queued` 크기임. 먼저 `admit`로 admitted permit을 얻은 뒤 active permit을 기다림. 대기 중 인터럽트되면 `onInterrupt`가 admitted permit 1개를 되돌려 줌
- ExecutionAdmission의 release는 `released` Ref로 한 번만 실행됨(멱등). active 감소, gauge 갱신, activePermits 반환, admittedPermits 반환 순서임
- 포화는 작업 자체의 실패가 아님. `saturatedRetry`(50ms 지수, 최대 2초 간격, jitter)로 재시도함. 이미 실행 중인 작업은 `AdmissionWait.forever`를 쓰고, 새 요청은 `upTo`로 기한을 둬 caller가 busy를 듣게 함
- 포화 metric과 warning 로그는 caller의 대기마다 첫 거절에서만 남김(`reportOnce`)
- `ExecutionAdmissionLimits` 스키마 범위는 active 1..1024, queued 0..16384임. env Config 경로는 active 최소 1, queued 최소 0, 최대 16384로 검사함. 명시 limits의 디코드 실패는 `Config.ConfigError`로 바뀜
- `findExecutable`은 PATH의 절대 경로 항목만 봄. 상대 경로(프로젝트 폴더)가 실행 파일을 가로채지 못하게 하기 위함임
- `helperEnvironment`는 시스템 시작에 필요한 변수와 고정 검색 경로만 넘김. 사용자의 다른 환경변수는 절대 넘기지 않음(R14)
- 로그, 보고, 저장된 요약은 오류를 태그로만 부름. cause와 message에는 경로, SQL, 명령 출력, provider 텍스트가 들어갈 수 있음. 태그 읽기는 `failure-tag.ts`에서만 함
- 실패를 로그하는 곳은 `logFailure`/`ignoreLogged`/`fallbackLogged`를 쓰거나, 직접 로그하면 `failureAnnotations`로 주석을 만듦. `error`에는 실패의 이름을, 실패가 cause를 가지면 그 이름 사슬을 `cause`에 남김(예: `error: IndexingError`, `cause: VectorIndexError < SqlError:LockTimeoutError`). 태그만 남기고 메시지는 남기지 않음
- `logFailure`/`fallbackLogged`/`ignoreLogged`는 예상 실패만 처리함. defect와 인터럽트는 그대로 통과시킴. 프로세스를 끝내지 않고 기록하는 defect는 모두 `logDefect`를 거쳐 `DefectReporter.report`로 감
- `RecentDefect`는 fingerprint(tag, location, count, lastAt)만 담음. message나 stack은 담지 않음
- 비밀 파일 백엔드는 `CONTEXT_AGENT_SECRET_DIRECTORY`가 있을 때만 선택됨. 실패해도 OS 키체인으로 fallback하지 않음. 키는 디렉터리 밖(`CONTEXT_AGENT_SECRET_KEY` 또는 `_KEY_FILE`)에서 가져오며 base64 32바이트여야 함. 키는 사용할 때마다 읽으므로 교체가 즉시 반영됨. `CONTEXT_AGENT_SECRET_MIGRATE_KEYCHAIN`(`1` 또는 `true`)을 켜면 없는 항목을 읽을 때 파일 키를 먼저 검증한 뒤 OS 키체인을 1회 조회해 암호화 파일로 옮기고, 빈 조회·쓰기·삭제 시 `.keychain-migrated/<hash>` 표식을 남겨 OS 키체인을 다시 조회하거나 삭제된 값을 되살리지 않음(OS 키체인 항목은 지우지 않음)
- 비밀 파일 이름은 `sha256(service\naccount).secret`이고 형식은 `v1:<iv>:<ciphertext>`(AES-GCM, 12바이트 IV)임. `service\naccount`를 additionalData로 묶어, 다른 항목에 복사된 파일은 복호화되지 않음
- 비밀 파일 쓰기는 디렉터리 0o700, 임시 파일 `<file>.tmp-<pid>-<nonce>` 0o600에 쓴 뒤 rename함. 실패하면 임시 파일을 지움
- OS 키체인 항목을 열 때 `requireRuntime("@napi-rs/keyring")`로 네이티브 addon을 로드함. 로드에 실패하면 open이 실패함. Windows 키체인이 돌려주는 null은 `?? null`로 정규화함
- node:os 같은 네이티브 호스트 API는 runtime 경계 파일 안에만 두고, 호출자는 Effect로 읽음(`host-system.ts` 주석)
- Service/Reference 키는 `memory-agent/runtime/<file>/<Name>` 형식의 문자열임

## Side Effects

- 환경변수 읽기: `CONTEXT_AGENT_WORKFLOW_CONCURRENCY`, `CONTEXT_AGENT_WORKFLOW_QUEUE_CAPACITY`, `CONTEXT_AGENT_MODEL_CONCURRENCY`, `CONTEXT_AGENT_MODEL_QUEUE_CAPACITY`, `CONTEXT_AGENT_TOOL_CONCURRENCY`, `CONTEXT_AGENT_TOOL_QUEUE_CAPACITY`, `CONTEXT_AGENT_SECRET_DIRECTORY`, `CONTEXT_AGENT_SECRET_KEY`, `CONTEXT_AGENT_SECRET_KEY_FILE`, `CONTEXT_AGENT_SECRET_MIGRATE_KEYCHAIN`
- `process.env`의 PATH/Path, PATHEXT, SystemRoot, ComSpec, SHELL과 Windows 사용자 변수 읽기, `process.platform` 읽기
- Metric: gauge `context_agent_execution_active`·`context_agent_execution_queued`, counter `context_agent_execution_saturated_total`(attribute `kind`), span `execution.admission`, warning 로그 `execution admission saturated`
- child process: `runProcess`가 프로세스를 실행함(시그니처만 확인)
- child process: `openInBrowser`가 브라우저를 여는 명령을 detached로 실행함
- 파일시스템(키링): 비밀 파일 `<hash>.secret` 읽기·쓰기·삭제, 키 파일 읽기, 임시 파일 rename
- 파일시스템(호스트): `findExecutable`과 `shellInvocation`이 후보 경로를 `fs.stat`으로 확인함
- OS 키체인: `@napi-rs/keyring` `AsyncEntry`의 getPassword/setPassword/deletePassword/deleteCredential
- 암호화: Web Crypto AES-GCM importKey/encrypt/decrypt, `crypto.getRandomValues`로 IV 생성, 동기 SHA-256(`synchronous-crypto`)으로 비밀 파일 이름 계산
- node:os 읽기: homedir, tmpdir, totalmem, availableParallelism, platform, arch
- AbortSignal에 `abort` 리스너를 등록함(`aborted`는 해제 시 제거, `abortControllerFor`는 once). 새 AbortController를 만듦
- 재시도 타이머: 포화 재시도(50ms 지수, 최대 2초, jitter), 삭제 재시도(200ms×(n+1), 최대 10회), win32 rename 재시도(500ms, 19회)
- 로그와 defect 보고: Effect.logWarning/logDebug/logError, 그리고 `DefectReporter.report`(앱이 제공하면 Discord로 전송)
- 그래프 시그니처만 확인한 전역 상태와 네이티브 로딩: `configureRuntimeRoot`(런타임 루트 설정), `initializeNodeSqlite(addonPath)`(node sqlite addon 초기화), `runtimeWorker`(worker 생성 옵션)

## Verification

- Run: `vp run memory-agent#typecheck`
- Run: `vp run memory-agent#test:unit`
- Run: `vp run memory-agent#test:feature`
